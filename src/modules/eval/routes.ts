import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { tx } from '../../lib/db.js';
import { config } from '../../config.js';
import { signToken } from '../../lib/auth.js';
import { notFound } from '../../lib/errors.js';
import { randomNear } from '../../lib/geo.js';
import { recordPing } from '../riders/locationStore.js';

interface ActorsBody {
  riders?: number;
  restaurants?: number;
  customers?: number;
  near?: { lat: number; lng: number };
  rider_capacity?: number;
}

// Test hook used by the graders. Only mounted behaviour when EVAL_HOOKS_ENABLED=true.
export async function evalRoutes(app: FastifyInstance) {
  app.post<{ Body: ActorsBody }>(
    '/api/eval/actors',
    {
      config: { rateLimit: false },
      schema: {
        tags: ['eval'],
        summary: 'Create test riders / restaurants / customers near a point (EVAL_HOOKS_ENABLED only)',
        description: 'Riders get an initial location ping (online). Restaurants and customers are placed within 3 km of `near`. Returns JWTs for each actor.',
        body: {
          type: 'object',
          properties: {
            riders: { type: 'integer', minimum: 0, maximum: 1000, default: 0 },
            restaurants: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
            customers: { type: 'integer', minimum: 0, maximum: 1000, default: 0 },
            near: {
              type: 'object',
              required: ['lat', 'lng'],
              properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
            },
            rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
          },
        },
      },
    },
    async (req, reply) => {
      if (!config.evalHooksEnabled) throw notFound('route');
      const b = req.body ?? {};
      const near = b.near ?? { lat: 12.9756, lng: 77.6057 };
      const capacity = b.rider_capacity ?? 2;
      const tag = crypto.randomBytes(3).toString('hex');

      const mk = (n: number, role: string) =>
        Array.from({ length: n }, (_, i) => ({ id: crypto.randomUUID(), role, name: `eval-${role}-${tag}-${i + 1}` }));
      const riders = mk(b.riders ?? 0, 'rider').map((r) => ({ ...r, loc: randomNear(near, 2500) }));
      const restaurants = mk(b.restaurants ?? 0, 'restaurant').map((r) => ({ ...r, loc: randomNear(near, 3000) }));
      const customers = mk(b.customers ?? 0, 'customer').map((r) => ({ ...r, loc: randomNear(near, 3000) }));
      const all = [...riders, ...restaurants, ...customers];

      await tx(async (c) => {
        if (!all.length) return;
        // Bulk insert with unnest: one round trip per table regardless of n.
        await c.query('INSERT INTO users (id, role, name) SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[])', [
          all.map((a) => a.id), all.map((a) => a.role), all.map((a) => a.name),
        ]);
        if (riders.length) {
          await c.query('INSERT INTO riders (id, capacity, is_online, last_seen_at) SELECT id, $2, true, now() FROM unnest($1::uuid[]) AS id', [riders.map((r) => r.id), capacity]);
        }
        if (restaurants.length) {
          await c.query('INSERT INTO restaurants (id, name, lat, lng) SELECT * FROM unnest($1::uuid[], $2::text[], $3::float8[], $4::float8[])', [
            restaurants.map((r) => r.id), restaurants.map((r) => r.name), restaurants.map((r) => r.loc.lat), restaurants.map((r) => r.loc.lng),
          ]);
        }
        if (customers.length) {
          await c.query('INSERT INTO customers (id, lat, lng) SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])', [
            customers.map((r) => r.id), customers.map((r) => r.loc.lat), customers.map((r) => r.loc.lng),
          ]);
        }
      });
      // Initial ping so riders are dispatchable straight away (they go offline after 60 s of silence).
      // Initial placement is not a rider ping, so it does not count against the ping guard.
      await Promise.all(riders.map((r) => recordPing(r.id, r.loc, { guard: false })));

      return reply.status(201).send({
        riders: riders.map((r) => ({ id: r.id, token: signToken({ id: r.id, role: 'rider' }), capacity })),
        restaurants: restaurants.map((r) => ({ id: r.id, token: signToken({ id: r.id, role: 'restaurant' }) })),
        customers: customers.map((r) => ({ id: r.id, token: signToken({ id: r.id, role: 'customer' }) })),
      });
    },
  );
}
