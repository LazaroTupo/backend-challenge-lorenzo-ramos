// Ritmo de envío adaptativo AIMD (aumento aditivo, reducción multiplicativa),
// el mismo principio que usa TCP para no saturar la red.
//
// - Arranca en el techo (`max`, el límite acordado con el proveedor).
// - Cada segundo sin 429 sube `increasePerSecond` envíos/s, sin pasar del techo.
// - Ante un 429 multiplica el ritmo por `decreaseFactor` (por ejemplo 0,7), como
//   mucho una vez por segundo: los demás 429 de ese mismo segundo son eco del
//   mismo exceso y castigarlos todos hundiría el ritmo.
// - Si el proveedor envía `Retry-After`, no se envía nada hasta entonces.
//
// Con un límite compartido (el del proveedor es global) o con varias réplicas,
// cada cliente baja al detectar saturación y vuelve a subir cuando hay hueco:
// el ritmo converge a la capacidad que de verdad queda libre.

export interface AdaptiveRateOptions {
  max: number;
  min: number;
  increasePerSecond: number;
  decreaseFactor: number;
  now?: () => number;
}

export class AdaptiveRate {
  rate: number;
  private readonly max: number;
  private readonly min: number;
  private readonly increasePerSecond: number;
  private readonly decreaseFactor: number;
  private readonly now: () => number;
  private nextAt = 0;
  private pausedUntil = 0;
  private lastDecrease = Number.NEGATIVE_INFINITY;
  private windowStart: number;
  private limitedInWindow = false;

  constructor(options: AdaptiveRateOptions) {
    this.max = options.max;
    this.min = Math.min(options.min, options.max);
    this.increasePerSecond = options.increasePerSecond;
    this.decreaseFactor = options.decreaseFactor;
    this.now = options.now ?? (() => performance.now());
    this.rate = options.max;
    this.windowStart = this.now();
  }

  /** Reserva el siguiente hueco de envío y devuelve cuántos ms hay que esperar. */
  reserve(): number {
    const now = this.now();
    this.recover(now);
    const at = Math.max(now, this.nextAt, this.pausedUntil);
    this.nextAt = at + 1000 / this.rate;
    return at - now;
  }

  /** El proveedor respondió 429. Devuelve true si el ritmo bajó. */
  onRateLimited(retryAfterMs?: number): boolean {
    const now = this.now();
    this.recover(now);
    this.limitedInWindow = true;
    if (retryAfterMs !== undefined && retryAfterMs > 0) {
      this.pausedUntil = Math.max(this.pausedUntil, now + retryAfterMs);
    }
    if (now - this.lastDecrease < 1000) return false;
    this.lastDecrease = now;
    this.rate = Math.max(this.min, this.rate * this.decreaseFactor);
    return true; // los próximos huecos ya se reservan con el ritmo nuevo
  }

  /** Aumento aditivo: +increasePerSecond por cada segundo completo sin 429. */
  private recover(now: number): void {
    const seconds = Math.floor((now - this.windowStart) / 1000);
    if (seconds <= 0) return;
    const cleanSeconds = this.limitedInWindow ? seconds - 1 : seconds;
    this.rate = Math.min(this.max, this.rate + cleanSeconds * this.increasePerSecond);
    this.windowStart += seconds * 1000;
    this.limitedInWindow = false;
  }
}
