// Ejecución ligera de carga: reclamos a ritmo fijo (por defecto 300 por segundo
// durante 120 s) sobre una promoción de 500 cupos, cada uno de una persona distinta.
// Mide la latencia de la respuesta al usuario (objetivo: p99 < 1 s).
//
//   docker compose up -d --build
//   npm run load                  # RATE=300 DURATION=120 BASE_URL=http://localhost:3000
const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const RATE = Number(process.env.RATE ?? 300);
const DURATION = Number(process.env.DURATION ?? 120);
const SLOTS = Number(process.env.SLOTS ?? 500);

const endsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const promo = await fetch(`${BASE_URL}/v1/promotions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'load run', total_slots: SLOTS, ends_at: endsAt }),
}).then((r) => r.json() as Promise<{ promotion_id: string }>);
const id = promo.promotion_id;
console.log(`promotion ${id}: ${RATE} claims/s for ${DURATION}s`);

const latencies: number[] = [];
const codes = new Map<string, number>();
const inflight: Promise<void>[] = [];
let n = 0;

async function claim(user: string) {
  const t0 = performance.now();
  try {
    const res = await fetch(`${BASE_URL}/v1/promotions/${id}/claims`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: user }),
    });
    await res.arrayBuffer();
    codes.set(String(res.status), (codes.get(String(res.status)) ?? 0) + 1);
  } catch (err) {
    codes.set('error', (codes.get('error') ?? 0) + 1);
  }
  latencies.push(performance.now() - t0);
}

// Ritmo abierto: cada 10 ms se lanzan RATE/100 reclamos, sin esperar a los anteriores.
const tickMs = 10;
const perTick = RATE / (1000 / tickMs);
let carry = 0;
const start = performance.now();
await new Promise<void>((resolve) => {
  const timer = setInterval(() => {
    if (performance.now() - start >= DURATION * 1000) {
      clearInterval(timer);
      resolve();
      return;
    }
    carry += perTick;
    while (carry >= 1) {
      carry -= 1;
      inflight.push(claim(`load-${n++}`));
    }
  }, tickMs);
});
await Promise.all(inflight);

latencies.sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))]!.toFixed(1);
const elapsed = (performance.now() - start) / 1000;
console.log(`sent ${n} claims in ${elapsed.toFixed(1)}s (${(n / elapsed).toFixed(0)}/s)`);
console.log(`status codes: ${JSON.stringify(Object.fromEntries(codes))}`);
console.log(`latency ms: p50=${pct(50)} p95=${pct(95)} p99=${pct(99)} max=${latencies.at(-1)!.toFixed(1)}`);

const report = await fetch(`${BASE_URL}/v1/promotions/${id}/report`).then((r) => r.json());
console.log('report:', JSON.stringify(report));
