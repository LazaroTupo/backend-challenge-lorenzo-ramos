import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.js';
import { ProviderClient, type ProviderOutcome } from './provider.js';
import {
  applyConfirmed,
  applyRejected,
  closeExpiredPromotions,
  leaseDueClaims,
  releaseExpiredQuarantines,
  scheduleRetry,
  stalePendingClaims,
  type DueClaim,
} from './service.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Espacia los POST para no superar `rps` por segundo; un 429 añade una pausa. */
export class Pacer {
  private nextAt = 0;
  constructor(private readonly rps: number) {}
  async take(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.nextAt);
    this.nextAt = at + 1000 / this.rps;
    if (at > now) await sleep(at - now);
  }
  penalize(ms: number): void {
    this.nextAt = Math.max(this.nextAt, Date.now() + ms);
  }
}

/** Circuit breaker simple: tras N fallas técnicas seguidas pausa los envíos y luego prueba con uno. */
export class Breaker {
  private failures = 0;
  private openUntil = 0;
  private probing = false;
  constructor(
    private readonly threshold: number,
    private readonly cooldownMs: number,
  ) {}
  /** Cuántos envíos nuevos se permiten ahora mismo. */
  allowance(max: number): number {
    if (this.failures < this.threshold) return max;
    if (Date.now() < this.openUntil || this.probing) return 0;
    this.probing = true; // medio abierto: una sola prueba
    return 1;
  }
  get isOpen(): boolean {
    return this.failures >= this.threshold;
  }
  success(): void {
    this.failures = 0;
    this.probing = false;
  }
  /** Respuesta que no dice nada de la salud del proveedor (p. ej. un 429): libera la prueba. */
  neutral(): void {
    this.probing = false;
  }
  failure(): boolean {
    this.failures++;
    this.probing = false;
    if (this.failures >= this.threshold) {
      this.openUntil = Date.now() + this.cooldownMs;
      return true;
    }
    return false;
  }
}

/** Espera exponencial con azar ("full jitter"), con tope. */
export function backoffMs(technicalFailures: number, baseMs: number, maxMs: number): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(technicalFailures, 20));
  return Math.max(baseMs / 2, Math.random() * ceiling);
}

export function startWorkers(config: Config, log: FastifyBaseLogger): () => Promise<void> {
  const provider = new ProviderClient(config.providerUrl, config.providerTimeoutMs);
  const pacer = new Pacer(config.providerMaxRps);
  const breaker = new Breaker(config.breakerThreshold, config.breakerCooldownSeconds * 1000);
  // El arriendo cubre un GET y un POST con su timeout, más margen.
  const leaseSeconds = Math.ceil((2 * config.providerTimeoutMs) / 1000) + 10;
  let running = true;
  let inFlight = 0;
  let waitingForPacer = 0;
  const pending = new Set<Promise<void>>();

  async function settle(claim: DueClaim, outcome: ProviderOutcome): Promise<void> {
    if (outcome.kind === 'final') {
      breaker.success();
      if (outcome.status === 'CONFIRMED') await applyConfirmed(claim);
      else await applyRejected(claim, config.quarantineSeconds);
      log.debug({ claim: claim.id, status: outcome.status, http: outcome.httpStatus }, 'provider answered');
      return;
    }
    if (outcome.kind === 'not_found') return; // no debería llegar aquí
    if (outcome.rateLimited) {
      pacer.penalize(1_000);
      breaker.neutral();
    } else if (breaker.failure()) log.warn('provider circuit breaker open: pausing sends');
    const delay = backoffMs(claim.technical_failures, config.retryBaseBackoffMs, config.retryMaxBackoffSeconds * 1000);
    await scheduleRetry(claim, delay, outcome.error);
    log.info({ claim: claim.id, error: outcome.error, retryInMs: Math.round(delay) }, 'provider technical failure, will retry');
  }

  async function handleClaim(claim: DueClaim): Promise<void> {
    // Si ya hubo un intento, puede que el proveedor lo haya registrado aunque no
    // supimos la respuesta (timeout, caída o reinicio nuestro): primero se consulta
    // con GET, que no gasta cupo del limitador del proveedor.
    if (claim.attempts > 1) {
      const known = await provider.getConfirmation(claim.id);
      if (known.kind === 'final' || known.kind === 'technical') return settle(claim, known);
    }
    waitingForPacer++;
    try {
      await pacer.take();
    } finally {
      waitingForPacer--;
    }
    const outcome = await provider.requestConfirmation({
      claim_ref: claim.id,
      user_id: claim.user_id,
      promo_id: claim.promotion_id,
    });
    return settle(claim, outcome);
  }

  async function dispatchLoop(): Promise<void> {
    while (running) {
      try {
        // No arrendar más de lo que el ritmo de envío puede despachar en ~1 s.
        const room = Math.min(
          config.providerMaxInFlight - inFlight,
          config.providerMaxRps - waitingForPacer,
        );
        const allowed = breaker.allowance(room);
        const batch = allowed > 0 ? await leaseDueClaims(allowed, leaseSeconds) : [];
        for (const claim of batch) {
          inFlight++;
          const p: Promise<void> = handleClaim(claim)
            .catch((err) => log.error({ err, claim: claim.id }, 'claim processing failed; lease will expire and retry'))
            .finally(() => {
              inFlight--;
              pending.delete(p);
            });
          pending.add(p);
        }
        // Con lote lleno se vuelve enseguida; el Pacer marca el ritmo real.
        await sleep(batch.length >= allowed && allowed > 0 ? 50 : 250);
      } catch (err) {
        log.error({ err }, 'dispatch loop error');
        await sleep(1_000);
      }
    }
  }

  let lastAlert = 0;
  async function schedulerLoop(): Promise<void> {
    while (running) {
      try {
        const q = await releaseExpiredQuarantines();
        if (q.reassigned || q.freed) log.info(q, 'quarantines ended');
        const expired = await closeExpiredPromotions();
        if (expired) log.info({ expired }, 'promotion window ended: waiting claims failed');
        if (Date.now() - lastAlert > 60_000) {
          const stale = await stalePendingClaims(config.pendingAlertAfterSeconds);
          if (stale.count > 0) {
            lastAlert = Date.now();
            log.warn(
              { stalePending: stale.count, oldestPendingSince: stale.oldest },
              `ALERT: claims pending for more than ${config.pendingAlertAfterSeconds}s (provider failing?)`,
            );
          }
        }
      } catch (err) {
        log.error({ err }, 'scheduler loop error');
      }
      await sleep(config.schedulerIntervalMs);
    }
  }

  const loops = [dispatchLoop(), schedulerLoop()];
  return async () => {
    running = false;
    await Promise.allSettled(loops);
    await Promise.allSettled([...pending]);
  };
}
