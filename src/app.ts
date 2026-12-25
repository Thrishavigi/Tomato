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
    if (!req.url.startsWith('/health')) touch();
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
