# Arquitectura

Complementa la sección "Arquitectura" del [README](../README.md): aquí están los diagramas (contexto, componentes, datos, estados y secuencias) y cómo se consigue cada garantía. La API está en [`openapi.yaml`](openapi.yaml) y, con el sistema levantado, en http://localhost:3000/docs.

## 1. Contexto

```mermaid
flowchart LR
    N["Negocio<br/>crea promociones y mira el reporte"] -->|HTTP| B
    U["Personas<br/>reclaman y consultan su reclamo"] -->|HTTP| B
    B["Backend de cupos"] -->|"confirma cada cupo (POST / GET)"| P["Proveedor externo<br/>contrato fijo, lento, ~20 peticiones/s"]
```

El negocio y las personas usan la misma API; no hay autenticación (la persona se identifica con `user_id`, como pide el reto). El proveedor es un tercero: su contrato no se modifica.

## 2. Componentes

```mermaid
flowchart LR
    U[Personas y negocio] -->|HTTP| API
    subgraph Node ["Un proceso Node.js"]
      API["API HTTP · Fastify<br/>valida, responde en ms, documenta en /docs"]
      W["Worker de confirmaciones<br/>ritmo adaptativo ≤18/s · reintentos · circuit breaker"]
      S["Procesos internos (cada 1 s)<br/>cuarentenas · cierre de vigencia · alerta"]
    end
    API -->|"claim_slot: 1 transacción"| DB[("PostgreSQL<br/>estado + cola + garantías")]
    W -->|"toma pendientes (SKIP LOCKED)"| DB
    S --> DB
    W -->|"POST / GET, mismo claim_ref"| P[Proveedor externo]
```

| Componente | Código | Qué hace |
|---|---|---|
| API HTTP | `src/app.ts` | Rutas, validación con JSON Schema, respuestas y OpenAPI |
| Reglas de negocio | `src/service.ts` | Reclamar, aplicar el resultado del proveedor, cuarentenas, cierre, reporte |
| Esquema y `claim_slot` | `src/db.ts` | Tablas, índices y la función SQL que aparta el cupo |
| Cliente del proveedor | `src/provider.ts` | Traduce cada respuesta del proveedor a "resultado final", "sin registro" o "falla técnica" |
| Worker y procesos internos | `src/workers.ts` | Circuit breaker, reintentos, cuarentenas, cierre de vigencia |
| Ritmo adaptativo | `src/rate.ts` | AIMD: sube +1/s sin `429`, baja ×0,7 con `429`, respeta `Retry-After` |

Todo el estado vive en PostgreSQL: el proceso no guarda nada que no pueda reconstruir tras un reinicio.

## 3. Garantías y cómo se consiguen

| Garantía | Cómo |
|---|---|
| Nunca más cupos que el total | Cada promoción tiene exactamente N filas en `slots`; un reclamo solo ocupa un cupo tomando una de ellas. Toda asignación de una promoción ocurre con su fila de `promotions` bloqueada (`FOR UPDATE`) |
| "Registrado" es verdad | `claim_slot` hace `COMMIT` antes de que la API responda |
| Uno por persona e idempotencia | `UNIQUE (promotion_id, user_id)`; si ya existe, se devuelve el reclamo existente |
| Orden de llegada | `seq` (orden de registro) y `waiting_ticket` se asignan con la promoción bloqueada; la reasignación toma siempre el más antiguo |
| Sobrevive a reinicios | Estado, cuarentenas (`quarantine_until`) y cola (`next_attempt_at`) están en la base de datos; los envíos en curso tienen un arriendo que vence y se reconcilian con GET |
| Una falla técnica no quita el cupo | Solo un `status` del proveedor decide; lo demás reprograma el reintento y el reclamo sigue `PENDING` |
| Sin bloqueos mutuos (deadlocks) | Toda transacción que toca cupos o reclamos bloquea primero la fila de la promoción |

## 4. Modelo de datos

```mermaid
erDiagram
    PROMOTIONS ||--|{ SLOTS : "tiene N"
    PROMOTIONS ||--o{ CLAIMS : recibe
    CLAIMS |o--o| SLOTS : "ocupa si PENDING o CONFIRMED"
    PROMOTIONS {
        uuid id PK
        text name
        int total_slots
        timestamptz starts_at
        timestamptz ends_at
        timestamptz closed_at "cierre de vigencia aplicado"
        bigint waiting_issued "turnos de espera emitidos"
        bigint waiting_served "turnos de espera atendidos"
    }
    CLAIMS {
        uuid id PK "también es el claim_ref del proveedor"
        bigserial seq UK "orden de llegada"
        uuid promotion_id FK
        text user_id "único por promoción"
        text status "PENDING CONFIRMED WAITING FAILED"
        int slot_no
        text failure_reason "REJECTED o EXPIRED"
        bigint waiting_ticket "posición = ticket - waiting_served"
        bool reassigned
        int attempts
        int technical_failures
        timestamptz next_attempt_at "cola del worker"
        timestamptz pending_since
    }
    SLOTS {
        uuid promotion_id PK, FK
        int slot_no PK
        text state "FREE RESERVED DELIVERED QUARANTINE"
        uuid claim_id FK, UK
        timestamptz quarantine_until
    }
```

Restricciones que la base de datos hace cumplir: un cupo `RESERVED` o `DELIVERED` tiene reclamo y uno `FREE` o `QUARANTINE` no; un cupo en `QUARANTINE` tiene hora de fin; un reclamo ocupa como mucho un cupo (`claim_id` único).

## 5. Ciclos de vida

### Reclamo

```mermaid
stateDiagram-v2
    [*] --> PENDING: reclama y hay cupo libre
    [*] --> WAITING: reclama y no quedan cupos
    PENDING --> PENDING: falla técnica del proveedor, se reintenta
    PENDING --> CONFIRMED: el proveedor confirma
    PENDING --> FAILED: el proveedor rechaza (REJECTED)
    WAITING --> PENDING: termina una cuarentena y es el primero de la fila
    WAITING --> FAILED: termina la vigencia (EXPIRED)
    CONFIRMED --> [*]
    FAILED --> [*]
```

`CONFIRMED` y `FAILED` son finales. Un `FAILED` impide volver a reclamar en esa promoción: un nuevo intento devuelve el mismo reclamo.

### Cupo

```mermaid
stateDiagram-v2
    [*] --> FREE: se crea la promoción
    FREE --> RESERVED: un reclamo lo toma
    RESERVED --> DELIVERED: el proveedor confirma
    RESERVED --> QUARANTINE: el proveedor rechaza
    QUARANTINE --> RESERVED: vence, promoción abierta y alguien en espera
    QUARANTINE --> FREE: vence y nadie espera, o la promoción cerró
    DELIVERED --> [*]
```

En todo momento: `FREE + RESERVED + DELIVERED + QUARANTINE = N`. Un cupo en cuarentena cuenta como ocupado.

## 6. Secuencias

### 6.1 Reclamar un cupo

```mermaid
sequenceDiagram
    autonumber
    actor U as Persona
    participant API as API (Fastify)
    participant DB as PostgreSQL
    U->>API: POST /v1/promotions/{id}/claims con user_id
    API->>API: Valida con JSON Schema (400 si no cumple)
    API->>DB: SELECT claim_slot(promoción, user_id, id nuevo)
    activate DB
    Note over DB: Una sola transacción<br/>1. Bloquea la fila de la promoción<br/>2. Si la persona ya reclamó, devuelve ese reclamo<br/>3. Si la promoción no está activa, NOT_ACTIVE<br/>4. Toma el primer cupo FREE o emite un turno de espera<br/>5. COMMIT
    DB-->>API: CREATED, EXISTING, NOT_ACTIVE o NOT_FOUND
    deactivate DB
    API->>DB: Lee el reclamo con su posición en la fila
    alt Reclamo nuevo
        API-->>U: 202 con claim_id y PENDING o WAITING
    else Ya había reclamado
        API-->>U: 200 con su reclamo, en el estado que tenga
    else Promoción cerrada o inexistente
        API-->>U: 409 o 404
    end
    Note over U,API: El proveedor no participa: la respuesta tarda milisegundos
```

### 6.2 Confirmar con el proveedor

```mermaid
sequenceDiagram
    autonumber
    participant W as Worker de confirmaciones
    participant DB as PostgreSQL
    participant P as Proveedor
    W->>DB: Toma pendientes listos (FOR UPDATE SKIP LOCKED) y les pone un arriendo de 30 s
    opt Ya hubo un intento antes (timeout, falla o reinicio)
        W->>P: GET /v1/confirmations/{claim_ref}
        P-->>W: 200 con status, o 404
        Note over W: Con status se aplica el resultado como abajo y no se envía POST.<br/>Con 404 no hay registro y se sigue con el POST.
    end
    W->>W: Espera su turno en el ritmo adaptativo (AIMD, techo 18 por segundo)
    W->>P: POST /v1/confirmations con claim_ref = claim_id
    alt status CONFIRMED (en un 200 o un 409)
        P-->>W: CONFIRMED
        W->>DB: Reclamo CONFIRMED y cupo DELIVERED
    else status REJECTED (en un 422, un 200 o un 409)
        P-->>W: REJECTED
        W->>DB: Reclamo FAILED (REJECTED) y cupo en QUARANTINE hasta ahora + QUARANTINE_SECONDS
    else 429
        P-->>W: too many requests
        W->>W: AIMD baja el ritmo a ×0,7 (como mucho una vez por segundo)
        W->>DB: Sigue PENDING y se reprograma con espera creciente
    else 503, timeout de 10 s, error de conexión o respuesta inesperada
        P-->>W: falla técnica
        W->>W: La cuenta el circuit breaker
        W->>DB: Sigue PENDING con su cupo y se reprograma (espera creciente, máx. 60 s)
    end
```

El `claim_ref` es siempre el `claim_id`, así que repetir el POST es seguro: si el proveedor ya lo registró responde `409` con el estado guardado.

### 6.3 Reinicio del backend a mitad de una confirmación

```mermaid
sequenceDiagram
    autonumber
    participant W as Worker
    participant DB as PostgreSQL
    participant P as Proveedor
    W->>DB: Toma el reclamo C con un arriendo de 30 s
    W->>P: POST con claim_ref C
    Note over W: El backend se reinicia antes de recibir la respuesta
    Note over P: El proveedor ya guardó el resultado de C
    Note over DB: C sigue PENDING con su cupo, nada se perdió
    W->>DB: Al vencer el arriendo vuelve a tomar C (segundo intento)
    W->>P: GET /v1/confirmations/C
    P-->>W: 200 CONFIRMED
    W->>DB: C pasa a CONFIRMED sin un segundo POST
```

### 6.4 Fin de una cuarentena

```mermaid
sequenceDiagram
    autonumber
    participant S as Procesos internos (cada 1 s)
    participant DB as PostgreSQL
    S->>DB: Busca cupos con la cuarentena vencida
    S->>DB: BEGIN y bloquea la fila de la promoción
    loop Cada cupo vencido, por orden de vencimiento
        alt Promoción abierta y alguien en espera
            S->>DB: El reclamo en espera más antiguo pasa a PENDING (reasignado) y el cupo a RESERVED
            Note over S,DB: La persona no reclama de nuevo. El worker lo confirma con su propio claim_ref
        else Nadie en espera o promoción cerrada
            S->>DB: El cupo pasa a FREE
        end
    end
    S->>DB: COMMIT
```

### 6.5 Cierre de vigencia

```mermaid
sequenceDiagram
    autonumber
    participant S as Procesos internos (cada 1 s)
    participant DB as PostgreSQL
    actor U as Persona
    participant API as API
    S->>DB: Busca promociones con ends_at vencido y sin cerrar
    S->>DB: Bloquea la promoción, los WAITING pasan a FAILED (EXPIRED) y marca closed_at
    Note over DB: Los PENDING siguen y el worker los sigue confirmando.<br/>Los cupos en cuarentena ya no se reasignan.
    U->>API: Nuevo reclamo en la promoción cerrada
    API-->>U: 409, la promoción no acepta reclamos
```

## 7. Tecnologías

| Pieza | Versión | Para qué |
|---|---|---|
| Node.js | 24 (imagen `node:24-slim`) | Ejecución de la API y los workers |
| TypeScript | 7 | Tipado del código; se compila a JavaScript en la imagen |
| Fastify | 5 | Servidor HTTP, validación con JSON Schema y logs |
| @fastify/swagger y @fastify/swagger-ui | 9 y 6 | OpenAPI generado desde los esquemas de las rutas y Swagger UI en `/docs` |
| pg (node-postgres) | 8 | Acceso a PostgreSQL con SQL directo, sin ORM |
| PostgreSQL | 17 (`postgres:17-alpine`) | Estado, cola de envíos, garantías de consistencia |
| Docker Compose | — | Levanta backend, base de datos y proveedor con un comando |
| node:test | integrado en Node.js | Test de concurrencia de caja negra |

## 8. Límites conocidos

- **Varias réplicas.** Las garantías de cupos viven en PostgreSQL y valen con varias réplicas. El ritmo de envíos y el circuit breaker son de cada proceso; al ser adaptativo (AIMD), varias réplicas que comparten el límite del proveedor convergen a repartírselo. Para un reparto exacto habría que coordinar el ritmo en la base de datos.
- **Bloqueo por promoción.** Serializa los reclamos de una misma promoción. Medido: p99 de 39 ms a 300 reclamos por segundo. Para picos mucho mayores se podría repartir el bloqueo por grupos de cupos.
- **Procesos internos por sondeo.** Revisan cada segundo: la cuarentena dura como mínimo lo configurado y como máximo un segundo más.
