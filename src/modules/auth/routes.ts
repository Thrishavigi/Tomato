import type { FastifyInstance } from 'fastify';
import { pool, tx } from '../../lib/db.js';
import { bearerSecurity, checkPassword, hashPassword, requireRole, signToken } from '../../lib/auth.js';
import { AppError, unauthorized } from '../../lib/errors.js';
import { latLngSchema } from '../schemas.js';

export async function authRoutes(app: FastifyInstance) {
  app.post<{ Body: { role: string; name: string; email: string; password: string; location?: { lat: number; lng: number }; capacity?: number } }>(
    '/api/auth/register',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['auth'],
        summary: 'Register a customer, restaurant or rider (admins are seeded, not self-registered)',
        body: {
          type: 'object',
          required: ['role', 'name', 'email', 'password'],
          additionalProperties: false,
          properties: {
            role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
            name: { type: 'string', minLength: 1, maxLength: 100 },
            email: { type: 'string', format: 'email', maxLength: 200 },
            password: { type: 'string', minLength: 8, maxLength: 200 },
            location: latLngSchema,
            capacity: { type: 'integer', minimum: 1, maximum: 10 },
          },
        },
      },
    },
    async (req, reply) => {
      const b = req.body;
      if (b.role === 'restaurant' && !b.location) throw new AppError(400, 'VALIDATION_ERROR', 'Restaurants need a location');
      const user = await tx(async (c) => {
        const { rows } = await c.query(
          `INSERT INTO users (role, name, email, password_hash) VALUES ($1, $2, lower($3), $4)
           ON CONFLICT (email) DO NOTHING RETURNING id, role, name, email`,
          [b.role, b.name, b.email, hashPassword(b.password)],
        );
        if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
        const id = rows[0].id;
        if (b.role === 'restaurant') await c.query('INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)', [id, b.name, b.location!.lat, b.location!.lng]);
        if (b.role === 'customer') await c.query('INSERT INTO customers (id, lat, lng) VALUES ($1, $2, $3)', [id, b.location?.lat ?? null, b.location?.lng ?? null]);
        if (b.role === 'rider') await c.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [id, b.capacity ?? 2]);
        return rows[0];
      });
      return reply.status(201).send({ token: signToken(user), user });
    },
  );

  app.post<{ Body: { email: string; password: string } }>(
    '/api/auth/login',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['auth'],
        summary: 'Log in with email + password, get a JWT',
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: { email: { type: 'string', maxLength: 200 }, password: { type: 'string', maxLength: 200 } },
        },
      },
    },
    async (req) => {
      const { rows } = await pool.query('SELECT id, role, name, email, password_hash FROM users WHERE email = lower($1)', [req.body.email]);
      const u = rows[0];
      if (!u || !checkPassword(req.body.password, u.password_hash)) throw unauthorized('Wrong email or password');
      return { token: signToken(u), user: { id: u.id, role: u.role, name: u.name, email: u.email } };
    },
  );

  app.get('/api/auth/me', { preHandler: requireRole(), schema: { tags: ['auth'], security: bearerSecurity } }, async (req) => {
    const { rows } = await pool.query('SELECT id, role, name, email, created_at FROM users WHERE id = $1', [req.user!.id]);
    return rows[0] ?? req.user;
  });
}
