# Cupos limitados

Backend para promociones con N cupos limitados (por ejemplo, 500 premios, uno por persona). Cientos de personas reclaman en segundos y cada cupo lo confirma un proveedor externo lento y poco fiable. El sistema:

- responde a cada reclamo **en milisegundos**, con su identificador y si **tiene un cupo apartado** (`PENDING`) o **quedó en lista de espera** (`WAITING`);
- **nunca asigna más cupos que el total**, ni con miles de reclamos simultáneos ni después de un reinicio;
- confirma cada cupo con el proveedor **en segundo plano**, respetando su ritmo y sobreviviendo a sus fallas;
- aplica la **lista de espera**, la **cuarentena** de los cupos rechazados y el **cierre de vigencia**, y ofrece el **reporte** de la promoción.

El resultado final (`CONFIRMED` o `FAILED`) llega después, porque depende del proveedor, y se consulta en cualquier momento.

## Cómo levantarlo

Requisitos: Docker 24 o superior con Docker Compose.

1. **Una sola vez**, cargar la imagen del proveedor desde la carpeta del sandbox, como indica su `PROVIDER_README.md`:

   ```bash
   docker load -i provider-image.tar
   # Si el sandbox trae la imagen ya extraída (carpeta provider-image/ en formato OCI):
   tar -C provider-image -cf - . | docker load
   ```

2. Levantar todo (backend, PostgreSQL y proveedor):

   ```bash
   docker compose up --build
   ```

| Servicio | URL |
|---|---|
| Frontend mínimo (reclamar y ver cambiar el estado sin recargar) | http://localhost:3000/ |
| API | http://localhost:3000 |
| Swagger UI (con ejemplos) | http://localhost:3000/docs |
| OpenAPI (JSON) | http://localhost:3000/openapi.json |
| Proveedor | http://localhost:9000 (dentro del compose: `http://provider:9000`) |

El servicio `provider` del `docker-compose.yml` es una copia literal del compose del proveedor, sin cambios.

### Probarlo a mano

```bash
# 1. Crear una promoción de 500 cupos que dura una hora
curl -s -X POST localhost:3000/v1/promotions -H 'content-type: application/json' \
  -d "{\"name\":\"Promo\",\"total_slots\":500,\"ends_at\":\"$(date -u -d '+1 hour' +%FT%TZ)\"}"

# 2. Reclamar (responde 202 con claim_id y PENDING o WAITING)
curl -s -X POST localhost:3000/v1/promotions/<promotion_id>/claims \
  -H 'content-type: application/json' -d '{"user_id":"u-1"}'

# 3. Consultar el reclamo y el reporte
curl -s localhost:3000/v1/claims/<claim_id>
curl -s localhost:3000/v1/promotions/<promotion_id>/report
```

## API

| Método y ruta | Qué hace |
|---|---|
| `POST /v1/promotions` | Crea una promoción con `name`, `total_slots`, `ends_at` y, opcional, `starts_at` (por defecto, ahora). `201` |
| `POST /v1/promotions/{promotion_id}/claims` | Reclama con `{ "user_id": "..." }`. `202` con el reclamo nuevo (`PENDING` o `WAITING`, con su posición en la fila). Si esa persona ya reclamó, `200` con **su reclamo existente** en el estado que tenga (idempotente: un doble clic no crea otro). `404` si la promoción no existe; `409` si no está activa |
| `GET /v1/claims/{claim_id}` | Estado del reclamo: `PENDING`, `CONFIRMED`, `WAITING` o `FAILED`, con el motivo del fallo (`REJECTED` o `EXPIRED`), si fue reasignado y su posición en la fila |
| `GET /v1/promotions/{promotion_id}/report` | Confirmados; pendientes (incluidos los reasignados tras una cuarentena y los que esperan por fallas técnicas del proveedor, con la antigüedad del más viejo); en espera; fallidos (rechazados o vencidos); cupos en cuarentena (y cuándo se libera el próximo); libres y total |
| `GET /health/live`, `GET /health/ready` | Salud del proceso y de la base de datos |

Todo está documentado con ejemplos en Swagger UI (`/docs`) y en [`docs/openapi.yaml`](docs/openapi.yaml), que se genera desde los mismos esquemas que validan las peticiones (`npm run openapi`).

## Arquitectura

```mermaid
flowchart LR
    U[Personas] -- "reclaman (respuesta < 1 s)" --> API
    subgraph Backend ["Backend (un proceso Node.js)"]
      API[API HTTP · Fastify]
      W[Worker de confirmaciones<br/>≤18 envíos/s · reintentos · circuit breaker]
      S[Procesos internos<br/>cuarentenas · cierre de vigencia · alertas]
    end
    API -- "aparta el cupo en 1 transacción" --> DB[(PostgreSQL<br/>única fuente de verdad)]
    W -- "toma pendientes (SKIP LOCKED)" --> DB
    S --> DB
    W -- "POST / GET con el mismo claim_ref" --> P[Proveedor externo]
```

Los diagramas de secuencia, el modelo de datos, los ciclos de vida del reclamo y del cupo, y cómo se consigue cada garantía están en [`docs/architecture.md`](docs/architecture.md).

**Un proceso Node.js (TypeScript + Fastify) y PostgreSQL.** La API y los workers viven en el mismo proceso; todo el estado vive en PostgreSQL. Son pocas piezas para un equipo de 4 personas: no hay broker de mensajes ni Redis que operar.

### Las decisiones clave

1. **Nunca llamar al proveedor mientras la persona espera.** El proveedor tarda de 2 a 8 s (y a veces ~40 s), y además tiene un límite no documentado de ~20 peticiones por segundo: en el pico del reto (300 req/s) el 92 % de las llamadas directas recibiría `429`. Por eso reclamar solo **guarda el reclamo y aparta el cupo** en la base de datos, responde enseguida y la confirmación se hace en segundo plano.

2. **Los N cupos son N filas.** Al crear la promoción se crean N filas en `slots`. Un reclamo solo ocupa un cupo si toma una de esas filas, así que es **imposible** asignar más de N. Reclamar es una sola llamada a una función de PostgreSQL (`claim_slot`) que, en una transacción, bloquea la fila de la promoción, comprueba si esa persona ya reclamó (idempotencia), toma el primer cupo libre o pone el reclamo en espera, y confirma. El bloqueo por promoción serializa las asignaciones de esa promoción, lo que además garantiza el orden de llegada. Es una sola ida a la base de datos; con 300 reclamos por segundo la respuesta tiene un p99 de 39 ms (ver [Pruebas](#pruebas)).

3. **"Registrado" es verdad.** El reclamo se escribe y se confirma (`COMMIT`) en PostgreSQL **antes** de responder. Tras un reinicio no se pierde nada: los pendientes se retoman solos.

4. **La cola de envíos es la propia tabla de reclamos.** El worker toma pendientes con `FOR UPDATE SKIP LOCKED` y les pone un "arriendo": si el proceso muere a mitad de una llamada, al vencer el arriendo el reclamo vuelve a la cola. No hace falta un broker.

5. **Cómo se trata al proveedor** (detalle en [Proveedor](#proveedor-qué-se-descubrió-y-cómo-se-maneja)):
   - un único punto de salida con **ritmo adaptativo (AIMD)**: arranca en 18 envíos por segundo (configurable, por debajo de su límite de ~20), baja a ×0,7 ante cada `429` y sube +1/s por cada segundo sin `429`, sin pasar del techo; respeta `Retry-After` si llega. Ver [Ritmo adaptativo](#ritmo-adaptativo-aimd);
   - se decide **solo por el `status` del cuerpo**: un `200` puede traer `REJECTED` y un `409` trae el estado ya registrado;
   - `429`, `503`, timeouts, errores de conexión y respuestas inesperadas son **fallas técnicas**: el reclamo **sigue `PENDING`, conserva su cupo y se reintenta sin tope**, con espera exponencial con azar hasta 60 s, siempre con **el mismo `claim_ref`** (el `claim_id`);
   - timeout de 10 s por llamada; en el reintento siguiente se consulta primero con **GET** (que no gasta cupo del limitador): si el proveedor ya lo registró se toma ese resultado, y si responde `404` se reenvía el POST;
   - un **circuit breaker** pausa los envíos si el proveedor falla seguido, para que una caída larga cueste pocas llamadas.

6. **La cuarentena es un estado del cupo, no del reclamo.** Un rechazo deja el reclamo en `FAILED` y el cupo en `QUARANTINE` con la hora en que vence (se guarda en la base de datos, así que sobrevive a un reinicio). Un proceso interno revisa cada segundo: si la promoción sigue abierta, el cupo pasa al reclamo en espera **más antiguo**, que queda `PENDING` (marcado como reasignado) y se confirma con su propio `claim_ref`; si nadie espera o la promoción ya cerró, el cupo queda libre. Un cupo en cuarentena **cuenta como ocupado**: siempre `libres + apartados + entregados + en cuarentena = N`.

7. **Cierre de vigencia.** Al llegar `ends_at` se dejan de aceptar reclamos (`409`), los que siguen en espera pasan a `FAILED` (`EXPIRED`), los pendientes se siguen confirmando y los cupos en cuarentena ya no se reasignan.

### Ritmo adaptativo (AIMD)

El límite del proveedor (~20 envíos por segundo) es **global**: lo comparten todos sus clientes, y también varias réplicas de este backend. Un ritmo fijo no sabe si otro está consumiendo ese cupo. Por eso el worker usa AIMD (aumento aditivo, reducción multiplicativa), el mismo principio que usa TCP para no saturar la red:

```
ritmo = 18 (techo configurable)
cada segundo sin 429:  ritmo = min(18, ritmo + 1)
ante un 429:           ritmo = max(1, ritmo × 0,7)   (como mucho una vez por segundo)
si llega Retry-After:  no se envía nada hasta entonces
```

Comprobado contra el proveedor con **otro cliente consumiendo 8 envíos por segundo** del mismo límite: el backend bajó su ritmo (18 → 12,6 → 8,8 → 11,8 → 8,2 …, subiendo entre medias), resolvió 300 reclamos en unos 35 s sin ningún pendiente atascado, y el otro cliente solo recibió un 2,5 % de `429`. Las pruebas unitarias (`test/rate.test.ts`) cubren la lógica con un reloj simulado, incluida una simulación del limitador compartido.

Con un proveedor real, el límite no se descubre saturándolo: se pide en el contrato y se confirma en su entorno de pruebas. El techo (`PROVIDER_MAX_RPS`) es ese límite acordado con margen, y AIMD se encarga de lo que no se controla.

### Capacidad

- **Respuesta al usuario:** cada reclamo es una sola transacción en PostgreSQL; a 300 reclamos por segundo durante 2 minutos, p99 = 39 ms (ver [Pruebas](#pruebas)).
- **Confirmaciones:** el techo lo pone el proveedor. A 18 envíos por segundo, la primera tanda de 500 cupos tarda como mínimo ~30 s, más los reintentos (~5 % de `503`) y las reasignaciones tras cuarentena (~22 % de rechazos). No se promete cuánto tarda el resultado final: un pendiente suele resolverse en segundos, pero puede tardar más de 40 s si el proveedor responde muy lento o falla, y alguien en espera puede esperar 10 minutos o más (una cuarentena) o no recibir cupo nunca.

## Proveedor: qué se descubrió y cómo se maneja

Probando el sandbox se encontró comportamiento **no documentado**. El diseño no depende de él, pero lo tolera:

| Respuesta | % aprox. | Qué hace el backend |
|---|---|---|
| `200` + `CONFIRMED` | 73 | Reclamo `CONFIRMED`, cupo entregado |
| `422` + `REJECTED` | 14 | Reclamo `FAILED` (`REJECTED`), cupo a cuarentena |
| **`200` + `REJECTED`** (no documentado) | 8 | Igual que el `422`: se decide por el cuerpo, no por el código |
| `409` + estado guardado | — | Es el resultado final: se aplica |
| `503` | 5 | Falla técnica: sigue `PENDING`, se reintenta |
| **`429`** (límite oculto de ~20/s, sin `Retry-After`) | — | Falla técnica: el ritmo de envío baja (AIMD) y se reintenta |
| Respuesta lenta de **~40 s** (no documentada) | 5 | Timeout a los 10 s y reconciliación con GET |
| GET `404` | — | No hay registro: se reenvía el POST con el mismo `claim_ref` |

## Variables de entorno

Todas tienen valor por defecto en `docker-compose.yml` (no hay `.env`). Para cambiar una, se exporta antes de levantar:

```bash
QUARANTINE_SECONDS=60 docker compose up --build    # cuarentena de 1 minuto
```

| Variable | Por defecto | Para qué |
|---|---|---|
| `QUARANTINE_SECONDS` | `600` | **Duración de la cuarentena** de un cupo rechazado (10 minutos). En segundos para poder probarla rápido (por ejemplo, `5`) |
| `PROVIDER_URL` | `http://provider:9000` | Dirección del proveedor |
| `PROVIDER_MAX_RPS` | `18` | Techo del ritmo de envíos por segundo al proveedor (su límite real es ~20) |
| `PROVIDER_MIN_RPS` | `1` | Piso del ritmo adaptativo |
| `RATE_INCREASE_PER_SECOND` | `1` | Cuánto sube el ritmo por cada segundo sin `429` |
| `RATE_DECREASE_FACTOR` | `0.7` | Por cuánto se multiplica el ritmo ante un `429` (como mucho una vez por segundo) |
| `PROVIDER_TIMEOUT_MS` | `10000` | Timeout de cada llamada al proveedor |
| `PROVIDER_MAX_IN_FLIGHT` | `200` | Máximo de llamadas al proveedor en curso a la vez |
| `RETRY_BASE_BACKOFF_MS` | `1000` | Espera base entre reintentos |
| `RETRY_MAX_BACKOFF_SECONDS` | `60` | Espera máxima entre reintentos (los reintentos no tienen tope) |
| `BREAKER_THRESHOLD` | `10` | Fallas técnicas seguidas que abren el circuit breaker |
| `BREAKER_COOLDOWN_SECONDS` | `15` | Cuánto pausa los envíos el circuit breaker antes de probar de nuevo |
| `PENDING_ALERT_AFTER_SECONDS` | `900` | Umbral de la alerta interna (log `ALERT`) por pendientes atascados |
| `DATABASE_URL` | `postgres://cupos@postgres:5432/cupos` | Conexión a PostgreSQL |
| `DB_POOL_MAX` | `20` | Conexiones del pool |
| `API_PORT` | `3000` | Puerto publicado de la API |
| `LOG_LEVEL` | `info` | Nivel de log (`debug` muestra cada respuesta del proveedor) |

PostgreSQL no publica su puerto: solo es accesible dentro de la red del compose, por eso usa autenticación `trust` y no hay contraseñas en el repositorio.

## Pruebas

```bash
docker compose up -d --build
npm install
npm test          # pruebas unitarias del ritmo adaptativo + test de concurrencia (Node.js 22.18+, sistema levantado)
npm run test:unit # solo las unitarias (no necesitan el sistema)
QUARANTINE_SECONDS=5 docker compose up -d --build && npm run test:quarantine   # cuarentena y fallas del proveedor
npm run load      # ejecución ligera de carga: 300 reclamos/s durante 2 min (RATE, DURATION, SLOTS)
```

- **Test de concurrencia** (`test/concurrency.test.ts`): 800 personas y 40 reclamos repetidos de la misma persona, todos a la vez, contra 50 cupos. Comprueba que exactamente 50 apartan cupo, que el resto queda en espera, que los repetidos devuelven el mismo reclamo y que, mientras el worker confirma con el proveedor real, `libres + apartados + entregados + en cuarentena = 50` y nunca más.
- **Test de la cuarentena y de las fallas del proveedor** (`test/quarantine.test.ts`): con la cuarentena en 5 s y el proveedor real en su configuración por defecto, 60 personas contra 30 cupos. Comprueba que cada cupo rechazado vuelve a repartirse al terminar su cuarentena, que los reasignados son exactamente los primeros de la fila (orden de llegada), que ningún reclamo queda `FAILED` por un `503`, un `429` o un timeout, y que al final los 30 cupos quedan entregados.
- **Ejecución ligera de carga** (`scripts/load.ts`): ver resultados abajo.
- **Comprobado a mano** contra el proveedor con su configuración por defecto: la cuarentena con `QUARANTINE_SECONDS=5` (8 rechazos de 40 reasignados a los primeros de la fila, por orden de llegada); un reinicio del backend a mitad de las confirmaciones (ningún reclamo perdido, todos llegaron a su resultado); el cierre de vigencia (los que esperaban pasan a `FAILED` `EXPIRED`, los pendientes siguen, los reclamos nuevos reciben `409`).

### Resultado de la ejecución de carga

`npm run load` contra el sistema completo en una sola máquina (el generador de carga, el backend, PostgreSQL y el proveedor en el mismo portátil), con el proveedor en su configuración por defecto:

| Métrica | Valor |
|---|---|
| Reclamos enviados | 35.613 en 120 s (297 por segundo), cada uno de una persona distinta |
| Respuestas | 35.613 × `202`, ningún error |
| Latencia de la respuesta al usuario | p50 = 6,5 ms · p95 = 12,3 ms · **p99 = 39 ms** · máx. = 416 ms |
| Estado al terminar | 500 cupos: 379 entregados y 121 en cuarentena (0 de más); 0 pendientes; 35.113 en espera |

Una primera ejecución dio **p99 = 1,6 s**: la posición en la lista de espera se calculaba contando los reclamos en espera, y con 35.000 en la fila esa cuenta crecía en cada petición. Se cambió por un **número de turno**: como la fila solo avanza por la cabeza, la posición es el turno del reclamo menos los turnos ya servidos, una resta de coste constante. Con ese cambio se obtuvo el resultado de la tabla.

## Qué se descartó y por qué

| Descartado | Por qué |
|---|---|
| Go (en vez de TypeScript) | El reto permite ambos. TypeScript es el stack habitual del autor y del equipo que lo mantendría, y el trabajo es de entrada y salida, no de CPU: Node.js rinde de sobra (p99 = 39 ms a 300 reclamos por segundo) |
| Llamar al proveedor dentro de la petición | Imposible responder en menos de 1 s (tarda 2–8 s) y el 92 % de las llamadas recibiría `429` en el pico |
| Broker de mensajes (RabbitMQ, Kafka) o Redis para la cola | PostgreSQL ya hace de cola con `SKIP LOCKED` y el volumen de salida es de ~18/s. Una pieza menos que operar y que mantener consistente con la base de datos |
| Separar API y workers en servicios distintos | Más despliegues sin beneficio a esta escala. Como el estado vive en PostgreSQL, se pueden separar más adelante sin cambiar el modelo |
| Un contador de stock en vez de una fila por cupo | La cuarentena es por cupo y tiene su propio reloj; con filas la invariante es comprobable y el reporte es directo |
| Tope de reintentos que deje el reclamo en `FAILED` | `FAILED` es definitivo y el enunciado solo lo prevé por rechazo o vigencia; una falla técnica no debe costarle el cupo a nadie |
| Liberar el cupo si el proveedor no contesta | Una petición vencida pudo quedar confirmada en el proveedor; liberar el cupo podría entregar dos premios por uno |
| Un quinto estado para "pendiente atascado" | El enunciado define cuatro estados. Se da visibilidad sin cambiar el estado: alerta interna y contadores en el reporte |
| Listar, editar, cancelar o cerrar antes promociones; cancelar reclamos; reintentar por API; configurar la cuarentena por API; webhooks | Fuera del enunciado o con reglas que no define. La cuarentena se configura por variable de entorno, como sugiere el reto |
| Depender de las variables `SIM_*` ocultas del proveedor | El evaluador lo corre con sus valores por defecto |

## Supuestos

- **No se promete cuánto tarda el resultado final**; sí que la respuesta al reclamo llega en menos de 1 s.
- **"Uno por persona" es uno por `user_id`**: no hay autenticación, como dice el enunciado.
- **Un reclamo solo pasa a `FAILED` por las dos causas del enunciado**: el proveedor lo rechaza, o sigue en espera cuando termina la vigencia. Las fallas técnicas nunca terminan un reclamo.
- **Mientras no se sabe la respuesta del proveedor, el cupo no se libera.**
- **Si el proveedor se reinicia**, pierde su estado: el GET responde `404`, se reenvía el POST con el mismo `claim_ref` y el proveedor vuelve a decidir, quizás con otro resultado. No afecta a los reclamos cuyo resultado ya guardamos.
- **La cuarentena cuenta como ocupada** y sus 10 minutos son un mínimo: empiezan cuando registramos el rechazo y el cupo se reasigna dentro del segundo siguiente a que venza.
- **Un reclamo reasignado lleva su propio `claim_ref`** (su `claim_id`): es otro reclamo, de otra persona.
- **Si la vigencia dura menos que la cuarentena**, ninguna cuarentena termina a tiempo y los cupos rechazados no se reasignan (la promoción entrega menos de N). No se rechazan promociones cortas: el enunciado no lo prohíbe.
- **Antes de `starts_at`** la promoción no acepta reclamos (`409`).
- **Varias réplicas.** Las garantías de cupos viven en PostgreSQL y valen con varias réplicas. El ritmo de envíos es de cada proceso, pero al ser adaptativo, varias réplicas que comparten el límite del proveedor bajan al recibir `429` y convergen a repartírselo; para un reparto exacto habría que coordinarlo en la base de datos.

## Pendiente

Nada: todo lo obligatorio está hecho, y también los dos opcionales (el test de concurrencia y el frontend mínimo).

## Estructura

```
src/
  main.ts        arranque: migraciones, API y workers
  app.ts         rutas HTTP y OpenAPI
  service.ts     reglas de negocio: reclamar, confirmar, cuarentena, cierre, reporte
  db.ts          esquema de PostgreSQL y función claim_slot
  provider.ts    cliente del proveedor: interpreta cada respuesta
  workers.ts     worker de confirmaciones (reintentos, circuit breaker) y procesos internos
  rate.ts        ritmo de envío adaptativo (AIMD)
  config.ts      variables de entorno
test/            pruebas: concurrencia, cuarentena y fallas del proveedor, ritmo adaptativo
scripts/         ejecución ligera de carga y exportación de OpenAPI
docs/            arquitectura (diagramas) y openapi.yaml
public/          frontend mínimo: una página HTML sin build, servida por el backend en /
```

## Uso de IA

Se usó **Claude Code** (Anthropic) como asistente durante todo el reto:

- **Análisis:** del enunciado y del sandbox del proveedor, incluida la detección de su comportamiento no documentado (límite de ~20/s, `200` con `REJECTED`, cola lenta).
- **Requisitos:** análisis del enunciado punto por punto (qué se le promete a la persona, qué cuenta como rechazo, reintentos sin tope, idempotencia, cuarentena), debatiendo cada decisión: las decisiones las tomó el autor.
- **Código y pruebas:** escritura del código, del test de concurrencia y del script de carga, y su ejecución contra el proveedor real.
- **Documentación:** este README.

Todo el código fue revisado y probado contra el proveedor con su configuración por defecto.
