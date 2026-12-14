// Test de la cuarentena y de las fallas del proveedor (caja negra, contra el
// sistema levantado con una cuarentena corta y el proveedor con su
// configuración por defecto: ~22 % de rechazos, ~5 % de 503 y respuestas lentas).
//
//   QUARANTINE_SECONDS=5 docker compose up -d --build
//   npm run test:quarantine
import { test } from 'node:test';
import assert from 'node:assert/strict';

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const SLOTS = 30;
const USERS = 60;

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { code: res.status, body: (await res.json()) as any };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('un cupo rechazado pasa por cuarentena y se reasigna al primero de la fila; las fallas técnicas nunca dejan un reclamo en FAILED', { timeout: 180_000 }, async (t) => {
  const endsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const promo = await call('POST', '/v1/promotions', { name: 'quarantine test', total_slots: SLOTS, ends_at: endsAt });
  assert.equal(promo.code, 201);
  const id = promo.body.promotion_id as string;

  const claims = await Promise.all(
    Array.from({ length: USERS }, (_, i) => call('POST', `/v1/promotions/${id}/claims`, { user_id: `q-${i}` })),
  );
  const waiting = claims
    .filter((c) => c.body.status === 'WAITING')
    .sort((a, b) => a.body.waiting_position - b.body.waiting_position)
    .map((c) => c.body.claim_id as string);
  assert.equal(waiting.length, USERS - SLOTS);

  // Esperar a que todo se asiente: sin pendientes ni cupos en cuarentena.
  let report: any;
  const deadline = Date.now() + 150_000;
  for (;;) {
    report = (await call('GET', `/v1/promotions/${id}/report`)).body;
    const s = report.slots;
    assert.equal(s.free + s.reserved + s.delivered + s.in_quarantine, SLOTS, 'los estados de los cupos suman el total');
    assert.ok(report.claims.confirmed + report.claims.pending <= SLOTS, 'nunca más cupos que el total');
    if (s.next_quarantine_release_at && Date.parse(s.next_quarantine_release_at) - Date.now() > 30_000) {
      t.skip('la cuarentena es larga: levanta el sistema con QUARANTINE_SECONDS=5');
      return;
    }
    if (report.claims.failed_rejected > 0 && report.claims.pending === 0 && s.in_quarantine === 0) break;
    assert.ok(Date.now() < deadline, `no se asentó a tiempo: ${JSON.stringify(report)}`);
    await sleep(2_000);
  }

  const rejected = report.claims.failed_rejected as number;
  // Cada rechazo dejó un cupo en cuarentena que, al vencer, pasó al siguiente de la fila.
  const states = await Promise.all(waiting.map((c) => call('GET', `/v1/claims/${c}`)));
  const reassigned = states.filter((s) => s.body.reassigned);
  assert.equal(reassigned.length, rejected, 'un reclamo reasignado por cada cupo rechazado');
  states.forEach((s, i) => {
    const shouldBeReassigned = i < rejected;
    assert.equal(s.body.reassigned, shouldBeReassigned, `orden de llegada: posición ${i + 1} de la fila`);
    if (!shouldBeReassigned) assert.equal(s.body.status, 'WAITING');
  });

  // Solo un rechazo del proveedor deja un reclamo en FAILED: 503, 429 y timeouts se reintentan.
  assert.equal(report.claims.failed, report.claims.failed_rejected, 'ningún FAILED por fallas técnicas');
  assert.equal(report.claims.failed_expired, 0);
  // Con la fila suficientemente larga, al final todos los cupos quedan entregados.
  assert.equal(report.claims.confirmed, SLOTS);
  assert.equal(report.slots.delivered, SLOTS);
});
