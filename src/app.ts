import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { pool } from './db.js';
import {
  ConflictError,
  NotFoundError,
  claimSlot,
  createPromotion,
  getClaim,
  promotionReport,
} from './service.js';

const uuidParam = (name: string) => ({
  type: 'object',
  required: [name],
  properties: { [name]: { type: 'string', format: 'uuid' } },
});

const errorSchema = {
  type: 'object',
  properties: { error: { type: 'string' }, message: { type: 'string' } },
  example: { error: 'NOT_FOUND', message: 'promotion not found' },
};

const promotionSchema = {
  type: 'object',
  properties: {
    promotion_id: { type: 'string', format: 'uuid' },
    name: { type: 'string' },
    total_slots: { type: 'integer' },
    starts_at: { type: 'string', format: 'date-time' },
    ends_at: { type: 'string', format: 'date-time' },
    status: { type: 'string', enum: ['SCHEDULED', 'ACTIVE', 'CLOSED'] },
    created_at: { type: 'string', format: 'date-time' },
  },
  example: {
    promotion_id: '3f0c9a52-6f43-4b8e-9c1e-2a7d5b8e4c10',
    name: 'Promo de verano',
    total_slots: 500,
    starts_at: '2026-12-14T15:00:00.000Z',
    ends_at: '2026-12-14T17:00:00.000Z',
    status: 'ACTIVE',
    created_at: '2026-12-14T14:59:00.000Z',
  },
};

const claimSchema = {
  type: 'object',
  properties: {
    claim_id: { type: 'string', format: 'uuid', description: 'Identificador del reclamo; también es el claim_ref enviado al proveedor' },
    promotion_id: { type: 'string', format: 'uuid' },
    user_id: { type: 'string' },
    status: {
      type: 'string',
      enum: ['PENDING', 'CONFIRMED', 'WAITING', 'FAILED'],
      description: 'PENDING: tiene un cupo apartado y espera la confirmación del proveedor. WAITING: en lista de espera. CONFIRMED y FAILED son finales.',
    },
    failure_reason: { type: ['string', 'null'], enum: ['REJECTED', 'EXPIRED', null], description: 'REJECTED: el proveedor lo rechazó. EXPIRED: terminó la vigencia estando en espera.' },
    reassigned: { type: 'boolean', description: 'true si recibió un cupo liberado tras una cuarentena' },
    waiting_position: { type: ['integer', 'null'], description: 'Posición en la lista de espera (1 = el siguiente), solo si está WAITING' },
    created_at: { type: 'string', format: 'date-time' },
    updated_at: { type: 'string', format: 'date-time' },
  },
  example: {
    claim_id: '9b2e4f1a-0c7d-4e8b-a1f3-5d6c7b8a9e01',
    promotion_id: '3f0c9a52-6f43-4b8e-9c1e-2a7d5b8e4c10',
    user_id: 'u-123',
    status: 'PENDING',
    failure_reason: null,
    reassigned: false,
    waiting_position: null,
    created_at: '2026-12-14T15:00:01.120Z',
    updated_at: '2026-12-14T15:00:01.120Z',
  },
};

export async function buildApp(opts: { logLevel?: string } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: opts.logLevel ?? 'info' },
    disableRequestLogging: true,
    // `example` documenta los esquemas en OpenAPI; Ajv debe aceptarlo.
    ajv: { customOptions: { keywords: ['example'] } },
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Cupos limitados API',
        version: '1.0.0',
        description:
          'Reclamo de cupos limitados con confirmación asíncrona ante un proveedor externo lento y poco fiable. ' +
          'Reclamar responde al instante con el identificador y el estado (PENDING o WAITING); el resultado final ' +
          '(CONFIRMED o FAILED) llega después y se consulta con GET /v1/claims/{claim_id}.',
      },
      servers: [{ url: 'http://localhost:3000', description: 'Local (docker compose up)' }],
      tags: [
        { name: 'promotions', description: 'Promociones y su reporte' },
        { name: 'claims', description: 'Reclamos de cupos' },
        { name: 'health', description: 'Salud del servicio' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof NotFoundError) return reply.code(404).send({ error: 'NOT_FOUND', message: err.message });
    if (err instanceof ConflictError) return reply.code(409).send({ error: 'CONFLICT', message: err.message });
    const e = err as { validation?: unknown; statusCode?: number; message: string };
    if (e.validation) return reply.code(400).send({ error: 'BAD_REQUEST', message: e.message });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: 'BAD_REQUEST', message: e.message });
    app.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'INTERNAL', message: 'internal error' });
  });

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  // Frontend mínimo (opcional del reto): una página estática sin build.
  const indexHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.type('text/html; charset=utf-8').send(indexHtml));

  app.post(
    '/v1/promotions',
    {
      schema: {
        tags: ['promotions'],
        summary: 'Crear una promoción con N cupos y una ventana de vigencia',
        body: {
          type: 'object',
          required: ['name', 'total_slots', 'ends_at'],
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 200 },
            total_slots: { type: 'integer', minimum: 1, maximum: 100000 },
            starts_at: { type: 'string', format: 'date-time', description: 'Opcional; por defecto, ahora' },
            ends_at: { type: 'string', format: 'date-time' },
          },
          example: { name: 'Promo de verano', total_slots: 500, ends_at: '2026-12-14T17:00:00Z' },
        },
        response: { 201: promotionSchema, 400: errorSchema },
      },
    },
    async (req, reply) => {
      const body = req.body as { name: string; total_slots: number; starts_at?: string; ends_at: string };
      const start = body.starts_at ? Date.parse(body.starts_at) : Date.now();
      if (Date.parse(body.ends_at) <= start) {
        return reply.code(400).send({ error: 'BAD_REQUEST', message: 'ends_at must be after starts_at' });
      }
      return reply.code(201).send(await createPromotion(body));
    },
  );

  app.post(
    '/v1/promotions/:promotion_id/claims',
    {
      schema: {
        tags: ['claims'],
        summary: 'Reclamar un cupo (uno por persona y promoción)',
        description:
          'Responde en menos de 1 s, sin esperar al proveedor. 202: reclamo nuevo, PENDING (cupo apartado) o WAITING ' +
          '(lista de espera). 200: la persona ya había reclamado; se devuelve su reclamo existente en el estado que tenga ' +
          '(idempotente: un doble clic no crea un segundo reclamo).',
        params: uuidParam('promotion_id'),
        body: {
          type: 'object',
          required: ['user_id'],
          additionalProperties: false,
          properties: { user_id: { type: 'string', minLength: 1, maxLength: 200 } },
          example: { user_id: 'u-123' },
        },
        response: { 200: claimSchema, 202: claimSchema, 400: errorSchema, 404: errorSchema, 409: errorSchema },
      },
    },
    async (req, reply) => {
      const { promotion_id } = req.params as { promotion_id: string };
      const { user_id } = req.body as { user_id: string };
      const { created, claim } = await claimSlot(promotion_id, user_id);
      return reply.code(created ? 202 : 200).send(claim);
    },
  );

  app.get(
    '/v1/claims/:claim_id',
    {
      schema: {
        tags: ['claims'],
        summary: 'Consultar el estado de un reclamo',
        params: uuidParam('claim_id'),
        response: { 200: claimSchema, 404: errorSchema },
      },
    },
    async (req) => getClaim((req.params as { claim_id: string }).claim_id),
  );

  app.get(
    '/v1/promotions/:promotion_id/report',
    {
      schema: {
        tags: ['promotions'],
        summary: 'Reporte de la promoción',
        description:
          'Confirmados, pendientes (incluidos los reasignados tras una cuarentena y los que esperan por fallas técnicas ' +
          'del proveedor), en espera, fallidos y cupos en cuarentena. Siempre: free + reserved + delivered + in_quarantine = total.',
        params: uuidParam('promotion_id'),
        response: {
          200: {
            type: 'object',
            properties: {
              promotion: promotionSchema,
              claims: {
                type: 'object',
                properties: {
                  confirmed: { type: 'integer' },
                  pending: { type: 'integer' },
                  pending_reassigned: { type: 'integer' },
                  pending_with_provider_failures: { type: 'integer' },
                  oldest_pending_seconds: { type: ['integer', 'null'] },
                  waiting: { type: 'integer' },
                  failed: { type: 'integer' },
                  failed_rejected: { type: 'integer' },
                  failed_expired: { type: 'integer' },
                },
              },
              slots: {
                type: 'object',
                properties: {
                  total: { type: 'integer' },
                  free: { type: 'integer' },
                  reserved: { type: 'integer' },
                  delivered: { type: 'integer' },
                  in_quarantine: { type: 'integer' },
                  next_quarantine_release_at: { type: ['string', 'null'], format: 'date-time' },
                },
              },
            },
            example: {
              promotion: promotionSchema.example,
              claims: {
                confirmed: 380,
                pending: 25,
                pending_reassigned: 12,
                pending_with_provider_failures: 3,
                oldest_pending_seconds: 14,
                waiting: 2100,
                failed: 107,
                failed_rejected: 107,
                failed_expired: 0,
              },
              slots: {
                total: 500,
                free: 0,
                reserved: 25,
                delivered: 380,
                in_quarantine: 95,
                next_quarantine_release_at: '2026-12-14T15:10:05.000Z',
              },
            },
          },
          404: errorSchema,
        },
      },
    },
    async (req) => promotionReport((req.params as { promotion_id: string }).promotion_id),
  );

  app.get('/health/live', { schema: { tags: ['health'], summary: 'El proceso está vivo' } }, async () => ({ status: 'ok' }));
  app.get(
    '/health/ready',
    { schema: { tags: ['health'], summary: 'Puede atender: la base de datos responde' } },
    async (_req, reply) => {
      try {
        await pool.query('SELECT 1');
        return { status: 'ok' };
      } catch {
        return reply.code(503).send({ status: 'unavailable' });
      }
    },
  );

  return app;
}
