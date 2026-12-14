import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { pool, withTransaction } from './db.js';

export type ClaimStatus = 'PENDING' | 'CONFIRMED' | 'WAITING' | 'FAILED';

export interface ClaimView {
  claim_id: string;
  promotion_id: string;
  user_id: string;
  status: ClaimStatus;
  failure_reason: 'REJECTED' | 'EXPIRED' | null;
  reassigned: boolean;
  waiting_position: number | null;
  created_at: string;
  updated_at: string;
}

export interface PromotionView {
  promotion_id: string;
  name: string;
  total_slots: number;
  starts_at: string;
  ends_at: string;
  status: 'SCHEDULED' | 'ACTIVE' | 'CLOSED';
  created_at: string;
}

export class NotFoundError extends Error {}
export class ConflictError extends Error {}

// ---------------------------------------------------------------- promociones

export async function createPromotion(input: {
  name: string;
  total_slots: number;
  starts_at?: string;
  ends_at: string;
}): Promise<PromotionView> {
  const id = randomUUID();
  return withTransaction(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO promotions (id, name, total_slots, starts_at, ends_at)
       VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), $5::timestamptz)
       RETURNING *`,
      [id, input.name, input.total_slots, input.starts_at ?? null, input.ends_at],
    );
    // Los N cupos existen desde el principio como filas: es imposible ocupar más de N.
    await c.query(
      `INSERT INTO slots (promotion_id, slot_no, state)
       SELECT $1, n, 'FREE' FROM generate_series(1, $2::int) AS n`,
      [id, input.total_slots],
    );
    return toPromotionView(rows[0]);
  });
}

function toPromotionView(r: any): PromotionView {
  const now = Date.now();
  const status =
    r.closed_at || new Date(r.ends_at).getTime() <= now
      ? 'CLOSED'
      : new Date(r.starts_at).getTime() > now
        ? 'SCHEDULED'
        : 'ACTIVE';
  return {
    promotion_id: r.id,
    name: r.name,
    total_slots: r.total_slots,
    starts_at: new Date(r.starts_at).toISOString(),
    ends_at: new Date(r.ends_at).toISOString(),
    status,
    created_at: new Date(r.created_at).toISOString(),
  };
}

// ------------------------------------------------------------------- reclamos

/** Reclama un cupo. `created` es false cuando la persona ya tenía un reclamo (idempotencia). */
export async function claimSlot(
  promotionId: string,
  userId: string,
): Promise<{ created: boolean; claim: ClaimView }> {
  const { rows } = await pool.query(
    'SELECT out_outcome, out_claim FROM claim_slot($1, $2, $3)',
    [promotionId, userId, randomUUID()],
  );
  const { out_outcome: outcome, out_claim: claimId } = rows[0];
  if (outcome === 'NOT_FOUND') throw new NotFoundError('promotion not found');
  if (outcome === 'NOT_ACTIVE') throw new ConflictError('promotion is not accepting claims');
  const claim = await getClaim(claimId);
  return { created: outcome === 'CREATED', claim };
}

export async function getClaim(claimId: string): Promise<ClaimView> {
  const { rows } = await pool.query(
    `SELECT c.*,
            CASE WHEN c.status = 'WAITING' THEN c.waiting_ticket - p.waiting_served END AS waiting_position
       FROM claims c JOIN promotions p ON p.id = c.promotion_id
      WHERE c.id = $1`,
    [claimId],
  );
  if (rows.length === 0) throw new NotFoundError('claim not found');
  const r = rows[0];
  return {
    claim_id: r.id,
    promotion_id: r.promotion_id,
    user_id: r.user_id,
    status: r.status,
    failure_reason: r.failure_reason,
    reassigned: r.reassigned,
    waiting_position: r.waiting_position === null ? null : Number(r.waiting_position),
    created_at: new Date(r.created_at).toISOString(),
    updated_at: new Date(r.updated_at).toISOString(),
  };
}

// -------------------------------------------------------------------- reporte

export async function promotionReport(promotionId: string) {
  const promo = await pool.query('SELECT * FROM promotions WHERE id = $1', [promotionId]);
  if (promo.rows.length === 0) throw new NotFoundError('promotion not found');

  const claims = await pool.query(
    `SELECT
       count(*) FILTER (WHERE status = 'CONFIRMED')                          AS confirmed,
       count(*) FILTER (WHERE status = 'PENDING')                            AS pending,
       count(*) FILTER (WHERE status = 'PENDING' AND reassigned)             AS pending_reassigned,
       count(*) FILTER (WHERE status = 'PENDING' AND technical_failures > 0) AS pending_with_provider_failures,
       min(pending_since) FILTER (WHERE status = 'PENDING')                  AS oldest_pending_since,
       count(*) FILTER (WHERE status = 'WAITING')                            AS waiting,
       count(*) FILTER (WHERE status = 'FAILED')                             AS failed,
       count(*) FILTER (WHERE status = 'FAILED' AND failure_reason = 'REJECTED') AS failed_rejected,
       count(*) FILTER (WHERE status = 'FAILED' AND failure_reason = 'EXPIRED')  AS failed_expired
     FROM claims WHERE promotion_id = $1`,
    [promotionId],
  );
  const slots = await pool.query(
    `SELECT
       count(*) FILTER (WHERE state = 'FREE')       AS free,
       count(*) FILTER (WHERE state = 'RESERVED')   AS reserved,
       count(*) FILTER (WHERE state = 'DELIVERED')  AS delivered,
       count(*) FILTER (WHERE state = 'QUARANTINE') AS in_quarantine,
       min(quarantine_until) FILTER (WHERE state = 'QUARANTINE') AS next_quarantine_release_at
     FROM slots WHERE promotion_id = $1`,
    [promotionId],
  );
  const c = claims.rows[0];
  const s = slots.rows[0];
  const oldest = c.oldest_pending_since ? new Date(c.oldest_pending_since) : null;
  return {
    promotion: toPromotionView(promo.rows[0]),
    claims: {
      confirmed: Number(c.confirmed),
      pending: Number(c.pending),
      pending_reassigned: Number(c.pending_reassigned),
      pending_with_provider_failures: Number(c.pending_with_provider_failures),
      oldest_pending_seconds: oldest ? Math.round((Date.now() - oldest.getTime()) / 1000) : null,
      waiting: Number(c.waiting),
      failed: Number(c.failed),
      failed_rejected: Number(c.failed_rejected),
      failed_expired: Number(c.failed_expired),
    },
    slots: {
      total: promo.rows[0].total_slots,
      free: Number(s.free),
      reserved: Number(s.reserved),
      delivered: Number(s.delivered),
      in_quarantine: Number(s.in_quarantine),
      next_quarantine_release_at: s.next_quarantine_release_at
        ? new Date(s.next_quarantine_release_at).toISOString()
        : null,
    },
  };
}

// ------------------------------------------------- transiciones de los workers

export interface DueClaim {
  id: string;
  promotion_id: string;
  user_id: string;
  attempts: number;
  technical_failures: number;
}

/**
 * Toma hasta `limit` pendientes listos para enviar y les pone un "arriendo":
 * si el proceso muere a mitad de la llamada, el reclamo vuelve a estar listo
 * al vencer el arriendo y se reconcilia con GET (mismo claim_ref).
 */
export async function leaseDueClaims(limit: number, leaseSeconds: number): Promise<DueClaim[]> {
  if (limit <= 0) return [];
  const { rows } = await pool.query(
    `UPDATE claims SET attempts = attempts + 1,
                       next_attempt_at = now() + make_interval(secs => $2::double precision),
                       updated_at = now()
      WHERE id IN (
        SELECT id FROM claims
         WHERE status = 'PENDING' AND next_attempt_at <= now()
         ORDER BY next_attempt_at, seq
         LIMIT $1
         FOR UPDATE SKIP LOCKED)
      RETURNING id, promotion_id, user_id, attempts, technical_failures`,
    [limit, leaseSeconds],
  );
  return rows;
}

async function lockPromotion(c: pg.PoolClient, promotionId: string) {
  const { rows } = await c.query(
    `SELECT (now() >= starts_at AND now() < ends_at AND closed_at IS NULL) AS active
       FROM promotions WHERE id = $1 FOR UPDATE`,
    [promotionId],
  );
  return rows[0] as { active: boolean } | undefined;
}

export async function applyConfirmed(claim: DueClaim): Promise<boolean> {
  return withTransaction(async (c) => {
    await lockPromotion(c, claim.promotion_id);
    const { rows } = await c.query(
      `UPDATE claims SET status = 'CONFIRMED', next_attempt_at = NULL, updated_at = now()
        WHERE id = $1 AND status = 'PENDING' RETURNING slot_no`,
      [claim.id],
    );
    if (rows.length === 0) return false;
    await c.query(
      `UPDATE slots SET state = 'DELIVERED' WHERE promotion_id = $1 AND claim_id = $2`,
      [claim.promotion_id, claim.id],
    );
    return true;
  });
}

export async function applyRejected(claim: DueClaim, quarantineSeconds: number): Promise<boolean> {
  return withTransaction(async (c) => {
    await lockPromotion(c, claim.promotion_id);
    const { rows } = await c.query(
      `UPDATE claims SET status = 'FAILED', failure_reason = 'REJECTED',
                         next_attempt_at = NULL, updated_at = now()
        WHERE id = $1 AND status = 'PENDING' RETURNING slot_no`,
      [claim.id],
    );
    if (rows.length === 0) return false;
    // El cupo no vuelve a estar libre: entra en cuarentena y sigue contando como ocupado.
    await c.query(
      `UPDATE slots SET state = 'QUARANTINE', claim_id = NULL,
                        quarantine_until = now() + make_interval(secs => $3::double precision)
        WHERE promotion_id = $1 AND claim_id = $2`,
      [claim.promotion_id, claim.id, quarantineSeconds],
    );
    return true;
  });
}

/** Falla técnica: el reclamo sigue PENDING, conserva su cupo y se reintenta más tarde. */
export async function scheduleRetry(claim: DueClaim, delayMs: number, error: string): Promise<void> {
  await pool.query(
    `UPDATE claims SET technical_failures = technical_failures + 1, last_error = $2,
                       next_attempt_at = now() + make_interval(secs => $3::double precision), updated_at = now()
      WHERE id = $1 AND status = 'PENDING'`,
    [claim.id, error.slice(0, 200), delayMs / 1000],
  );
}

/**
 * Cuarentenas vencidas: si la promoción sigue abierta, el cupo pasa al primer
 * reclamo en espera (por orden de llegada) sin que esa persona reclame de nuevo;
 * si nadie espera, o la promoción ya cerró, el cupo queda libre.
 */
export async function releaseExpiredQuarantines(): Promise<{ reassigned: number; freed: number }> {
  const { rows: promos } = await pool.query(
    `SELECT DISTINCT promotion_id FROM slots
      WHERE state = 'QUARANTINE' AND quarantine_until <= now()`,
  );
  let reassigned = 0;
  let freed = 0;
  for (const { promotion_id } of promos) {
    await withTransaction(async (c) => {
      const promo = await lockPromotion(c, promotion_id);
      const { rows: expired } = await c.query(
        `SELECT slot_no FROM slots
          WHERE promotion_id = $1 AND state = 'QUARANTINE' AND quarantine_until <= now()
          ORDER BY quarantine_until, slot_no`,
        [promotion_id],
      );
      for (const { slot_no } of expired) {
        const next = promo?.active
          ? await c.query(
              `SELECT id FROM claims WHERE promotion_id = $1 AND status = 'WAITING'
                ORDER BY seq LIMIT 1`,
              [promotion_id],
            )
          : { rows: [] };
        const waiting = next.rows[0];
        if (waiting) {
          await c.query(
            `UPDATE claims SET status = 'PENDING', slot_no = $2, reassigned = true,
                               next_attempt_at = now(), pending_since = now(), updated_at = now()
              WHERE id = $1`,
            [waiting.id, slot_no],
          );
          await c.query(
            `UPDATE slots SET state = 'RESERVED', claim_id = $3, quarantine_until = NULL
              WHERE promotion_id = $1 AND slot_no = $2`,
            [promotion_id, slot_no, waiting.id],
          );
          await c.query('UPDATE promotions SET waiting_served = waiting_served + 1 WHERE id = $1', [promotion_id]);
          reassigned++;
        } else {
          await c.query(
            `UPDATE slots SET state = 'FREE', quarantine_until = NULL
              WHERE promotion_id = $1 AND slot_no = $2`,
            [promotion_id, slot_no],
          );
          freed++;
        }
      }
    });
  }
  return { reassigned, freed };
}

/** Cierre de vigencia: los que siguen en espera pasan a FAILED; los pendientes siguen su curso. */
export async function closeExpiredPromotions(): Promise<number> {
  const { rows } = await pool.query(
    `SELECT id FROM promotions WHERE closed_at IS NULL AND ends_at <= now()`,
  );
  let failed = 0;
  for (const { id } of rows) {
    await withTransaction(async (c) => {
      await lockPromotion(c, id);
      const res = await c.query(
        `UPDATE claims SET status = 'FAILED', failure_reason = 'EXPIRED', updated_at = now()
          WHERE promotion_id = $1 AND status = 'WAITING'`,
        [id],
      );
      failed += res.rowCount ?? 0;
      await c.query('UPDATE promotions SET closed_at = now() WHERE id = $1', [id]);
    });
  }
  return failed;
}

/** Pendientes que superan el umbral de alerta (para la alerta interna). */
export async function stalePendingClaims(thresholdSeconds: number) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS count, min(pending_since) AS oldest
       FROM claims WHERE status = 'PENDING' AND pending_since < now() - make_interval(secs => $1::double precision)`,
    [thresholdSeconds],
  );
  return rows[0] as { count: number; oldest: Date | null };
}
