// Configuración leída de variables de entorno. Los valores por defecto son los
// que usa docker-compose.yml; ver la tabla del README.

function int(name: string, fallback: number, min = 0, max = Number.POSITIVE_INFINITY): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

function str(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw === '' ? fallback : raw;
}

export const config = {
  port: int('PORT', 3000, 1),
  databaseUrl: str('DATABASE_URL', 'postgres://cupos@localhost:5432/cupos'),
  dbPoolMax: int('DB_POOL_MAX', 20, 1),
  providerUrl: str('PROVIDER_URL', 'http://localhost:9000').replace(/\/+$/, ''),
  // Duración de la cuarentena de un cupo rechazado (el enunciado pide 10 minutos, configurable).
  quarantineSeconds: int('QUARANTINE_SECONDS', 600, 0),
  // Ritmo de POST al proveedor, adaptativo (AIMD): arranca y sube como mucho hasta
  // PROVIDER_MAX_RPS (por debajo de su límite de ~20/s), baja ante cada 429.
  providerMaxRps: int('PROVIDER_MAX_RPS', 18, 1),
  providerMinRps: int('PROVIDER_MIN_RPS', 1, 0.1),
  rateIncreasePerSecond: int('RATE_INCREASE_PER_SECOND', 1, 0.1),
  rateDecreaseFactor: int('RATE_DECREASE_FACTOR', 0.7, 0.1, 0.95),
  // Tiempo máximo de cada llamada al proveedor; al vencer se reconcilia con GET.
  providerTimeoutMs: int('PROVIDER_TIMEOUT_MS', 10_000, 100),
  // Máximo de llamadas al proveedor en vuelo a la vez.
  providerMaxInFlight: int('PROVIDER_MAX_IN_FLIGHT', 200, 1),
  // Espera entre reintentos: crece desde la base hasta el máximo, con azar.
  retryBaseBackoffMs: int('RETRY_BASE_BACKOFF_MS', 1_000, 1),
  retryMaxBackoffSeconds: int('RETRY_MAX_BACKOFF_SECONDS', 60, 1),
  // Circuit breaker: fallas técnicas seguidas para abrirlo y cuánto tiempo pausa los envíos.
  breakerThreshold: int('BREAKER_THRESHOLD', 10, 1),
  breakerCooldownSeconds: int('BREAKER_COOLDOWN_SECONDS', 15, 1),
  // Alerta interna cuando un pendiente lleva más de este tiempo sin resultado final.
  pendingAlertAfterSeconds: int('PENDING_ALERT_AFTER_SECONDS', 900, 1),
  // Cada cuánto revisan los procesos internos (cuarentenas, cierre de vigencia).
  schedulerIntervalMs: int('SCHEDULER_INTERVAL_MS', 1_000, 50),
  logLevel: str('LOG_LEVEL', 'info'),
};

export type Config = typeof config;
