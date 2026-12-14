// Test de concurrencia (caja negra, contra el sistema levantado con docker compose):
// muchos reclamos simultáneos nunca asignan más cupos que el total.
//
//   docker compose up -d --build
//   npm test                      # BASE_URL=http://localhost:3000 por defecto
import { test } from 'node:test';
import assert from 'node:assert/strict';

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const SLOTS = Number(process.env.TEST_SLOTS ?? 50);
const USERS = Number(process.env.TEST_USERS ?? 800);
const DUPLICATES = 40;

async function post(path: string, body: unknown) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { code: res.status, body: (await res.json()) as any };
}

async function report(promotionId: string) {
  const res = await fetch(`${BASE_URL}/v1/promotions/${promotionId}/report`);
  assert.equal(res.status, 200);
  return (await res.json()) as any;
}

function assertNeverOverAssigned(r: any) {
  const s = r.slots;
  assert.equal(s.free + s.reserved + s.delivered + s.in_quarantine, SLOTS, 'slot states must add up to the total');
  assert.ok(s.reserved + s.delivered + s.in_quarantine <= SLOTS, 'never more slots taken than the total');
  assert.ok(r.claims.confirmed + r.claims.pending <= SLOTS, 'confirmed + pending never exceed the total');
  assert.equal(r.claims.confirmed, s.delivered, 'every confirmed claim holds a delivered slot');
  assert.equal(r.claims.pending, s.reserved, 'every pending claim holds a reserved slot');
}

test(`${USERS} simultaneous claims on ${SLOTS} slots never over-assign`, async () => {
  const endsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const promo = await post('/v1/promotions', { name: 'concurrency test', total_slots: SLOTS, ends_at: endsAt });
  assert.equal(promo.code, 201);
  const id = promo.body.promotion_id as string;

  // Todos a la vez: personas distintas y, mezclados, varios reclamos de la misma persona.
  const requests = [
    ...Array.from({ length: USERS }, (_, i) => post(`/v1/promotions/${id}/claims`, { user_id: `user-${i}` })),
    ...Array.from({ length: DUPLICATES }, () => post(`/v1/promotions/${id}/claims`, { user_id: 'double-click' })),
  ];
  const results = await Promise.all(requests);

  const distinct = results.slice(0, USERS);
  const dupes = results.slice(USERS);
  const pending = results.filter((r) => r.code === 202 && r.body.status === 'PENDING');
  const waiting = results.filter((r) => r.code === 202 && r.body.status === 'WAITING');

  // Exactamente N reclamos nuevos apartaron cupo; el resto quedó en espera.
  assert.equal(pending.length, SLOTS, 'exactly N claims hold a slot');
  assert.equal(pending.length + waiting.length, USERS + 1, 'every distinct person got one claim');
  assert.ok(distinct.every((r) => r.code === 202), 'distinct people get 202');

  // Idempotencia: los reclamos repetidos devuelven el mismo reclamo y solo uno se creó.
  const dupIds = new Set(dupes.map((r) => r.body.claim_id));
  assert.equal(dupIds.size, 1, 'a repeated claim returns the same claim');
  assert.equal(dupes.filter((r) => r.code === 202).length, 1, 'only the first repeated claim is created');

  // Los cupos apartados son distintos entre sí: ningún cupo se dio dos veces.
  const ids = new Set(pending.map((r) => r.body.claim_id));
  assert.equal(ids.size, SLOTS);

  // La invariante se mantiene mientras el worker confirma o rechaza con el proveedor.
  for (let i = 0; i < 6; i++) {
    assertNeverOverAssigned(await report(id));
    await new Promise((r) => setTimeout(r, 2_000));
  }
  const final = await report(id);
  assertNeverOverAssigned(final);
  assert.equal(final.claims.waiting, USERS + 1 - SLOTS);
});
