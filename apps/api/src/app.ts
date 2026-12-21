import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import type { Clock } from './clock.js';
import type { Db } from './db.js';
import { AppError, fromPgError, parse } from './errors.js';
import { jobStats } from './jobs/queue.js';
import { scheduleDuePeriods } from './jobs/worker.js';
import {
  CreateCustomerSchema,
  CreatePlanSchema,
  MeterSchema,
  PublishVersionSchema,
  createCustomer,
  createMeter,
  createPlan,
  getCustomer,
  listCustomers,
  listMeters,
  listPlans,
  metersByKey,
  publishPlanVersion,
} from './services/catalog.js';
import { IngestBatchSchema, ingestEvents } from './services/ingest.js';
import { getInvoice, grantCredit, listCredits, listInvoices, previewInvoice } from './services/billing.js';
import {
  ChangePlanSchema,
  CreateSubscriptionSchema,
  cancelAtPeriodEnd,
  changePlan,
  createSubscription,
  getSubscription,
} from './services/subscriptions.js';
import { usageSeries } from './services/usage.js';

export interface AppDeps {
  db: Db;
  clock: Clock;
  apiKey: string;
  lateWindowDays: number;
  webDist?: string | undefined;
  logger?: boolean | { level: string };
}

const uuid = z.uuid();

function keysMatch(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 5 * 1024 * 1024 });
  const billingCtx = { clock: deps.clock, lateWindowDays: deps.lateWindowDays };

  app.setErrorHandler((err, req, reply) => {
    const appErr = err instanceof AppError ? err : fromPgError(err);
    if (appErr) {
      return reply
        .status(appErr.statusCode)
        .send({ error: { code: appErr.code, message: appErr.message, details: appErr.details } });
    }
    const e = err as { statusCode?: number; message: string };
    if (e.statusCode && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: { code: 'bad_request', message: e.message } });
    }
    req.log.error(err);
    return reply.status(500).send({ error: { code: 'internal', message: 'internal server error' } });
  });

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async () => {
    await deps.db.query('select 1');
    return { ok: true };
  });

  await app.register(
    async (api) => {
      api.addHook('onRequest', async (req) => {
        const header = req.headers['x-api-key'];
        if (!keysMatch(Array.isArray(header) ? header[0] : header, deps.apiKey)) {
          throw new AppError(401, 'unauthorized', 'missing or invalid x-api-key');
        }
      });

      // --- catalog ---
      api.post('/customers', async (req, reply) =>
        reply.status(201).send(await createCustomer(deps.db, parse(CreateCustomerSchema, req.body))),
      );
      api.get('/customers', async () => ({ data: await listCustomers(deps.db) }));
      api.get<{ Params: { id: string } }>('/customers/:id', async (req) =>
        getCustomer(deps.db, req.params.id),
      );

      api.post('/meters', async (req, reply) =>
        reply.status(201).send(await createMeter(deps.db, parse(MeterSchema, req.body))),
      );
      api.get('/meters', async () => ({ data: await listMeters(deps.db) }));

      api.post('/plans', async (req, reply) =>
        reply.status(201).send(await createPlan(deps.db, parse(CreatePlanSchema, req.body))),
      );
      api.get('/plans', async () => ({ data: await listPlans(deps.db) }));
      api.post<{ Params: { key: string } }>('/plans/:key/versions', async (req, reply) =>
        reply
          .status(201)
          .send(await publishPlanVersion(deps.db, req.params.key, parse(PublishVersionSchema, req.body))),
      );

      // --- subscriptions ---
      api.post('/subscriptions', async (req, reply) =>
        reply
          .status(201)
          .send(
            await createSubscription(
              deps.db,
              deps.clock,
              deps.lateWindowDays,
              parse(CreateSubscriptionSchema, req.body),
            ),
          ),
      );
      api.get<{ Params: { id: string } }>('/subscriptions/:id', async (req) =>
        getSubscription(deps.db, req.params.id),
      );
      api.post<{ Params: { id: string } }>('/subscriptions/:id/change-plan', async (req) =>
        changePlan(deps.db, deps.clock, req.params.id, parse(ChangePlanSchema, req.body)),
      );
      api.post<{ Params: { id: string } }>('/subscriptions/:id/cancel', async (req) =>
        cancelAtPeriodEnd(deps.db, req.params.id),
      );
      api.get<{ Params: { id: string } }>('/subscriptions/:id/preview', async (req) =>
        previewInvoice(deps.db, req.params.id, billingCtx),
      );

      // --- usage ---
      api.post('/events', async (req, reply) => {
        const { events } = parse(IngestBatchSchema, req.body);
        const result = await ingestEvents(deps.db, events, {
          clock: deps.clock,
          lateWindowDays: deps.lateWindowDays,
        });
        return reply
          .status(result.rejected.length && !result.accepted && !result.duplicates ? 422 : 202)
          .send(result);
      });
      api.get<{ Params: { id: string }; Querystring: unknown }>('/customers/:id/usage', async (req) => {
        const q = parse(
          z.object({
            meter: z.string().min(1),
            from: z.iso.datetime({ offset: true }),
            to: z.iso.datetime({ offset: true }),
            granularity: z.enum(['hour', 'day']).default('day'),
          }),
          req.query,
        );
        const from = new Date(q.from);
        const to = new Date(q.to);
        if (to <= from || to.getTime() - from.getTime() > 400 * 86_400_000) {
          throw new AppError(400, 'validation_error', '`to` must be after `from` and within 400 days');
        }
        const customer = await getCustomer(deps.db, req.params.id);
        const meter = (await metersByKey(deps.db, [q.meter])).get(q.meter);
        if (!meter) throw new AppError(404, 'not_found', `meter ${q.meter} not found`);
        return {
          meter: meter.key,
          aggregation: meter.aggregation,
          data: await usageSeries(deps.db, customer.id, meter, from, to, q.granularity),
        };
      });

      // --- invoices & credits ---
      api.get<{ Querystring: { customerId?: string; subscriptionId?: string } }>('/invoices', async (req) => {
        const { customerId, subscriptionId } = req.query;
        if (customerId) parse(uuid, customerId);
        if (subscriptionId) parse(uuid, subscriptionId);
        return {
          data: await listInvoices(deps.db, {
            ...(customerId ? { customerId } : {}),
            ...(subscriptionId ? { subscriptionId } : {}),
          }),
        };
      });
      api.get<{ Params: { id: string } }>('/invoices/:id', async (req) => getInvoice(deps.db, req.params.id));

      api.post('/credit-grants', async (req, reply) => {
        const body = parse(
          z
            .object({
              customerId: z.string().min(1),
              amountMinor: z.number().int().positive().max(1e12),
              effectiveAt: z.iso.datetime({ offset: true }).optional(),
              expiresAt: z.iso.datetime({ offset: true }).optional(),
              reason: z.string().min(1).max(500).default('Prepaid credit'),
            })
            .refine(
              (b) => !b.expiresAt || !b.effectiveAt || b.expiresAt > b.effectiveAt,
              'expiresAt must be after effectiveAt',
            ),
          req.body,
        );
        return reply.status(201).send(await grantCredit(deps.db, deps.clock, body));
      });
      api.get<{ Params: { id: string } }>('/customers/:id/credit-grants', async (req) => ({
        data: await listCredits(deps.db, req.params.id),
      }));

      // --- operations ---
      api.post('/admin/schedule', async () => ({
        enqueued: await scheduleDuePeriods(deps.db, deps.clock.now()),
      }));
      api.get('/admin/jobs', async () => jobStats(deps.db));
      api.get('/admin/clock', async () => ({ now: deps.clock.now().toISOString() }));
    },
    { prefix: '/v1' },
  );

  if (deps.webDist && existsSync(deps.webDist)) {
    await app.register(fastifyStatic, { root: deps.webDist, prefix: '/' });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/v1/')
        ? reply.status(404).send({ error: { code: 'not_found', message: 'route not found' } })
        : reply.sendFile('index.html'),
    );
  }

  return app;
}
