import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.dbPoolMax });

// Esquema completo. Es idempotente y se aplica al arrancar.
//
// La garantía de "nunca más cupos que el total" vive en la base de datos:
// cada promoción tiene exactamente N filas en `slots`, y un reclamo solo
// ocupa un cupo si toma una de esas filas. Toda asignación de una promoción
// se serializa bloqueando su fila en `promotions`.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS promotions (
  id           uuid PRIMARY KEY,
  name         text NOT NULL,
  total_slots  integer NOT NULL CHECK (total_slots > 0),
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  closed_at    timestamptz,
  -- Turnos de la lista de espera: la fila solo avanza por la cabeza (FIFO), así que
  -- la posición de un reclamo es su turno menos los turnos ya servidos: O(1).
  waiting_issued  bigint NOT NULL DEFAULT 0,
  waiting_served  bigint NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);

CREATE TABLE IF NOT EXISTS claims (
  id                  uuid PRIMARY KEY,
  seq                 bigserial UNIQUE,
  promotion_id        uuid NOT NULL REFERENCES promotions(id),
  user_id             text NOT NULL,
  status              text NOT NULL CHECK (status IN ('PENDING','CONFIRMED','WAITING','FAILED')),
  slot_no             integer,
  failure_reason      text CHECK (failure_reason IN ('REJECTED','EXPIRED')),
  waiting_ticket      bigint,
  reassigned          boolean NOT NULL DEFAULT false,
  attempts            integer NOT NULL DEFAULT 0,
  technical_failures  integer NOT NULL DEFAULT 0,
  last_error          text,
  next_attempt_at     timestamptz,
  pending_since       timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (promotion_id, user_id)
);
CREATE INDEX IF NOT EXISTS claims_dispatch ON claims (next_attempt_at, seq) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS claims_waiting ON claims (promotion_id, seq) WHERE status = 'WAITING';

CREATE TABLE IF NOT EXISTS slots (
  promotion_id      uuid NOT NULL REFERENCES promotions(id),
  slot_no           integer NOT NULL,
  state             text NOT NULL CHECK (state IN ('FREE','RESERVED','DELIVERED','QUARANTINE')),
  claim_id          uuid UNIQUE REFERENCES claims(id),
  quarantine_until  timestamptz,
  PRIMARY KEY (promotion_id, slot_no),
  CHECK ((state IN ('RESERVED','DELIVERED')) = (claim_id IS NOT NULL)),
  CHECK ((state = 'QUARANTINE') = (quarantine_until IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS slots_free ON slots (promotion_id, slot_no) WHERE state = 'FREE';
CREATE INDEX IF NOT EXISTS slots_quarantine ON slots (quarantine_until) WHERE state = 'QUARANTINE';

-- Reclamar un cupo en una sola ida a la base de datos y en una sola transacción.
-- Devuelve NOT_FOUND, NOT_ACTIVE, EXISTING (idempotencia: el reclamo que ya tenía
-- esa persona) o CREATED (PENDING si tomó un cupo libre, WAITING si no quedaba).
CREATE OR REPLACE FUNCTION claim_slot(p_promotion uuid, p_user text, p_claim uuid)
RETURNS TABLE (out_outcome text, out_claim uuid)
LANGUAGE plpgsql AS $$
DECLARE
  v_active   boolean;
  v_existing uuid;
  v_slot     integer;
  v_ticket   bigint;
BEGIN
  SELECT (now() >= p.starts_at AND now() < p.ends_at AND p.closed_at IS NULL)
    INTO v_active
    FROM promotions p WHERE p.id = p_promotion
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::uuid; RETURN;
  END IF;

  SELECT c.id INTO v_existing FROM claims c
   WHERE c.promotion_id = p_promotion AND c.user_id = p_user;
  IF FOUND THEN
    RETURN QUERY SELECT 'EXISTING'::text, v_existing; RETURN;
  END IF;

  IF NOT v_active THEN
    RETURN QUERY SELECT 'NOT_ACTIVE'::text, NULL::uuid; RETURN;
  END IF;

  SELECT s.slot_no INTO v_slot FROM slots s
   WHERE s.promotion_id = p_promotion AND s.state = 'FREE'
   ORDER BY s.slot_no LIMIT 1;

  IF FOUND THEN
    INSERT INTO claims (id, promotion_id, user_id, status, slot_no, next_attempt_at, pending_since)
    VALUES (p_claim, p_promotion, p_user, 'PENDING', v_slot, now(), now());
    UPDATE slots SET state = 'RESERVED', claim_id = p_claim
     WHERE promotion_id = p_promotion AND slot_no = v_slot;
  ELSE
    UPDATE promotions SET waiting_issued = waiting_issued + 1
     WHERE id = p_promotion RETURNING waiting_issued INTO v_ticket;
    INSERT INTO claims (id, promotion_id, user_id, status, waiting_ticket)
    VALUES (p_claim, p_promotion, p_user, 'WAITING', v_ticket);
  END IF;

  RETURN QUERY SELECT 'CREATED'::text, p_claim;
END
$$;
`;

export async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    // Un candado de sesión evita que dos réplicas apliquen el esquema a la vez.
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(SCHEMA);
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    client.release();
  }
}

export async function waitForDatabase(attempts = 60): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      if (i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
}

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
