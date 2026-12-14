// Pruebas unitarias del ritmo adaptativo (AIMD), con un reloj simulado.
//   npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AdaptiveRate } from '../src/rate.ts';

function setup(max = 18) {
  let now = 0;
  const rate = new AdaptiveRate({ max, min: 1, increasePerSecond: 1, decreaseFactor: 0.7, now: () => now });
  return { rate, advance: (ms: number) => (now += ms) };
}

test('arranca en el techo y espacia los envíos 1000/ritmo ms', () => {
  const { rate } = setup(20);
  assert.equal(rate.rate, 20);
  assert.equal(rate.reserve(), 0);
  assert.equal(rate.reserve(), 50);
  assert.equal(rate.reserve(), 100);
});

test('un 429 multiplica el ritmo por 0,7, como mucho una vez por segundo', () => {
  const { rate, advance } = setup(18);
  assert.equal(rate.onRateLimited(), true);
  assert.ok(Math.abs(rate.rate - 12.6) < 1e-9);
  advance(300);
  assert.equal(rate.onRateLimited(), false, 'los 429 del mismo segundo son eco del mismo exceso');
  assert.ok(Math.abs(rate.rate - 12.6) < 1e-9);
  advance(800);
  assert.equal(rate.onRateLimited(), true);
  assert.ok(Math.abs(rate.rate - 8.82) < 1e-9);
});

test('cada segundo sin 429 sube 1 envío/s, sin pasar del techo', () => {
  const { rate, advance } = setup(18);
  rate.onRateLimited(); // 12,6
  advance(1000);
  rate.reserve(); // el segundo con el 429 no cuenta como limpio
  assert.ok(Math.abs(rate.rate - 12.6) < 1e-9);
  advance(3000);
  rate.reserve();
  assert.ok(Math.abs(rate.rate - 15.6) < 1e-9);
  advance(60_000);
  rate.reserve();
  assert.equal(rate.rate, 18);
});

test('nunca baja del mínimo', () => {
  const { rate, advance } = setup(18);
  for (let i = 0; i < 50; i++) {
    rate.onRateLimited();
    advance(1001);
  }
  assert.equal(rate.rate, 1);
});

test('respeta Retry-After: no se envía nada hasta que pase', () => {
  const { rate } = setup(18);
  rate.onRateLimited(5_000);
  assert.ok(rate.reserve() >= 5_000);
});

test('con el límite compartido (otro cliente a 8/s, balde de 20/s) converge sin insistir', () => {
  // Simulación del limitador del proveedor: balde de 20 fichas que se rellena a 20/s.
  const { rate, advance } = setup(18);
  let tokens = 20, ours = 0, limited = 0, t = 0;
  const step = 10; // ms
  let nextOurs = rate.reserve(), nextOther = 0;
  while (t < 60_000) {
    tokens = Math.min(20, tokens + (20 * step) / 1000);
    if (t >= nextOther) { if (tokens >= 1) tokens -= 1; nextOther += 125; } // otro cliente: 8/s
    if (t >= nextOurs) {
      ours++;
      if (tokens >= 1) tokens -= 1; else { limited++; rate.onRateLimited(); }
      nextOurs = t + rate.reserve();
    }
    advance(step); t += step;
  }
  const accepted = ours - limited;
  assert.ok(accepted / 60 > 10, `aprovecha la capacidad libre (~12/s): ${(accepted / 60).toFixed(1)}/s`);
  assert.ok(limited / ours < 0.05, `pocos 429: ${limited} de ${ours}`);
});
