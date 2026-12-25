import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { errorHandler } from './lib/errors.js';
import { pool } from './lib/db.js';
import { redis } from './lib/redis.js';
import { touch } from './lib/activity.js';
import { m, render } from './lib/metrics.js';
import { bus } from './lib/bus.js';
import { onlineCount } from './modules/riders/locationStore.js';
import { authRoutes } from './modules/auth/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { adminRoutes } from './modules/admin/routes.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export async function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({
    logger: opts.logger === false ? false : { level: config.logLevel },
    trustProxy: true, // behind Render's proxy: real client IP for rate limiting
    ajv: { customOptions: { allErrors: false, coerceTypes: 'array', removeAdditional: true, allowUnionTypes: true } },
  });

  app.decorateRequest('user', null);

  // Accept "Content-Type: application/json" with an empty body (common for POST .../accept).
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (!body || !(body as string).trim()) return done(null, undefined);
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(Object.assign(new Error('Body is not valid JSON'), { statusCode: 400, code: 'INVALID_JSON' }), undefined);
    }
  });
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url} not found` } }),
  );

  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitPerMinute,
    timeWindow: '1 minute',
    // Per user when a token is present (the token's subject), otherwise per IP.
    keyGenerator: (req) => {
      const h = req.headers.authorization;
      if (h?.startsWith('Bearer ')) {
        const sub = (jwt.decode(h.slice(7)) as jwt.JwtPayload | null)?.sub;
        if (sub) return `u:${sub}`;
      }
      return `ip:${req.ip}`;
    },
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      code: 'RATE_LIMITED',
      message: `Rate limit exceeded, retry in ${Math.ceil(ctx.ttl / 1000)}s`,
    }),
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        version: '1.0.0',
        description:
          'Order dispatch and live tracking backend. Auth: `Authorization: Bearer <jwt>` (get one from /api/auth/login or /api/eval/actors). ' +
          'Errors always look like `{"error":{"code","message","details"}}`.',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  // Optional demo page (live map). Not needed by the API.
  await app.register(fastifyStatic, { root: path.join(here, '..', 'public'), prefix: '/demo/' });

  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));
  // Any real API call wakes the idle-paused worker. Health checks / uptime pings do not.
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/health') && req.url !== '/metrics') touch();
  });
  // Count every request by route template (not raw URL, so ids don't explode the label set).
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url;
    if (route && route !== '/metrics') m.http({ method: req.method, route, status: reply.statusCode });
  });

  app.get('/metrics', { schema: { tags: ['meta'], summary: 'Prometheus metrics (text format)' }, config: { rateLimit: false } }, async (_req, reply) => {
    const [{ rows: byStatus }, { rows: q }, online] = await Promise.all([
      pool.query(`SELECT status, count(*)::int AS n FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') GROUP BY status`),
      pool.query(`SELECT count(*) FILTER (WHERE NOT dead AND run_at <= now())::int AS due, count(*) FILTER (WHERE dead)::int AS dead FROM jobs`),
      onlineCount(),
    ]);
    const body = render([
      { name: 'tomato_orders_active', help: 'Orders not yet delivered or cancelled, by status', values: byStatus.map((r) => ({ labels: { status: r.status }, value: r.n })) },
      { name: 'tomato_riders_online', help: 'Riders that pinged in the last 60 s', values: [{ value: online }] },
      { name: 'tomato_queue_jobs_due', help: 'Queue jobs ready to run now (backlog)', values: [{ value: q[0].due }] },
      { name: 'tomato_queue_jobs_dead', help: 'Queue jobs that failed permanently', values: [{ value: q[0].dead }] },
      { name: 'tomato_sse_subscribers', help: 'Open tracking / offer streams', values: [{ value: bus.subscriberCount() }] },
      { name: 'tomato_process_uptime_seconds', help: 'Process uptime', values: [{ value: Math.round(process.uptime()) }] },
    ]);
    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(body);
  });

  // Shallow liveness (no DB/Redis calls): safe for Render health checks and uptime pingers.
  app.get('/health', { schema: { tags: ['meta'], summary: 'Liveness' }, config: { rateLimit: false } }, async () => ({ ok: true, time: new Date().toISOString() }));

  app.get('/health/deep', { schema: { tags: ['meta'], summary: 'Liveness + Postgres/Redis check' }, config: { rateLimit: false } }, async (_req, reply) => {
    const [db, rd] = await Promise.allSettled([pool.query('SELECT 1'), redis.ping()]);
    const ok = db.status === 'fulfilled' && rd.status === 'fulfilled';
    return reply.status(ok ? 200 : 503).send({ ok, postgres: db.status === 'fulfilled', redis: rd.status === 'fulfilled', time: new Date().toISOString() });
  });

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(trackingRoutes);
  await app.register(riderRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(evalRoutes);
  await app.register(adminRoutes);

  return app;
}
