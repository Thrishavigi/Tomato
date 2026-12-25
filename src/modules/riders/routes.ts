import type { FastifyInstance } from 'fastify';
import { pool } from '../../lib/db.js';
import { assertSelfOrAdmin, bearerSecurity, requireRole } from '../../lib/auth.js';
import { AppError, notFound } from '../../lib/errors.js';
import { m } from '../../lib/metrics.js';
import { bus, riderChannel } from '../../lib/bus.js';
import { openSse } from '../../lib/sse.js';
import { uuidParam } from '../schemas.js';
import { getLocation, isOnline, recordPing } from './locationStore.js';
import { publishRiderLocation } from '../tracking/service.js';
import { acceptOffer, listOffers, rejectOffer } from '../dispatch/service.js';
import { serializeOrder } from '../orders/service.js';

export async function riderRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string }; Body: { lat: number; lng: number; speed?: number; heading?: number } }>(
    '/api/riders/:id/location',
    {
      preHandler: requireRole('rider', 'admin'),
      schema: {
        tags: ['riders'],
        summary: 'Location ping (every ~5 s)',
        description:
          'Writes only to Redis (GEO set + last-seen ZSET + latest-location hash) in one atomic Lua script, one round trip. ' +
          'Pushes the new position and ETA to anyone tracking this rider\'s orders. Silent for 60 s = offline; silent for 120 s with an ' +
          'accepted, not-picked-up order = the order is re-dispatched. Ping guard: more than 10 pings in 10 s from one rider gets ' +
          '429 PING_RATE_LIMITED with Retry-After (normal is 1 per 5 s).',
        security: bearerSecurity,
        params: uuidParam('id'),
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90 },
            lng: { type: 'number', minimum: -180, maximum: 180 },
            speed: { type: ['number', 'null'], minimum: 0, maximum: 60, description: 'metres/second' },
            heading: { type: ['number', 'null'], minimum: 0, maximum: 360 },
          },
        },
      },
    },
    async (req, reply) => {
      assertSelfOrAdmin(req.user!, req.params.id);
      const ping = await recordPing(req.params.id, req.body);
      if (ping.throttled) {
        m.pingsThrottled();
        reply.header('Retry-After', Math.max(1, Math.ceil(ping.retryAfterMs / 1000)));
        throw new AppError(429, 'PING_RATE_LIMITED', `Too many location pings; send one every 5 s (retry in ${Math.ceil(ping.retryAfterMs / 1000)}s)`);
      }
      m.pings();
      const { activeOrderIds, cameOnline } = ping;
      if (cameOnline) {
        // First ping after being offline: make sure this is a real rider (cheap, rare).
        const { rowCount } = await pool.query('SELECT 1 FROM riders WHERE id = $1', [req.params.id]);
        if (!rowCount) throw notFound('rider');
      }
      if (activeOrderIds.length) await publishRiderLocation(req.params.id, req.body, activeOrderIds);
      return reply.status(202).send({ ok: true, online: true, active_orders: activeOrderIds.length });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/riders/:id/offers',
    {
      preHandler: requireRole('rider', 'admin'),
      schema: { tags: ['riders'], summary: 'Pending (unexpired) offers for this rider', security: bearerSecurity, params: uuidParam('id') },
    },
    async (req) => {
      assertSelfOrAdmin(req.user!, req.params.id);
      return { offers: await listOffers(req.params.id) };
    },
  );

  app.post<{ Params: { id: string; offerId: string } }>(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: requireRole('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Accept an offer',
        description: 'Exactly one rider can win an order. 409 OFFER_EXPIRED if accepted after the 30 s window (the order has moved to the next rider), 409 ORDER_ALREADY_ASSIGNED, 409 RIDER_AT_CAPACITY.',
        security: bearerSecurity,
        params: uuidParam('id', 'offerId'),
      },
    },
    async (req) => {
      assertSelfOrAdmin(req.user!, req.params.id);
      const { order, eta, rider_load } = await acceptOffer(req.params.id, req.params.offerId);
      return { offer_id: req.params.offerId, status: 'ACCEPTED', order: serializeOrder(order, eta), rider_load };
    },
  );

  app.post<{ Params: { id: string; offerId: string } }>(
    '/api/riders/:id/offers/:offerId/reject',
    {
      preHandler: requireRole('rider'),
      schema: { tags: ['riders'], summary: 'Decline an offer (moves to next rider immediately)', security: bearerSecurity, params: uuidParam('id', 'offerId') },
    },
    async (req) => {
      assertSelfOrAdmin(req.user!, req.params.id);
      return rejectOffer(req.params.id, req.params.offerId);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    '/api/riders/:id/stream',
    {
      preHandler: requireRole('rider', 'admin'),
      config: { rateLimit: false },
      schema: {
        tags: ['riders'],
        summary: 'Offer stream (Server-Sent Events): offers pushed the moment they are made',
        description:
          'Alternative to polling GET /api/riders/:id/offers (which still works). Auth with Bearer or ?token=. Events: ' +
          '`snapshot` {offers} first, then `offer` (new offer, same shape as the offers list), `offer_closed` {offer_id, order_id, reason: ' +
          'expired | rejected | order_cancelled}, `order_revoked` {order_id, reason: rider_lost} when an accepted order is taken back ' +
          'because the rider went silent before pickup. `: ping` every 15 s.',
        security: bearerSecurity,
        params: uuidParam('id'),
        querystring: { type: 'object', properties: { token: { type: 'string' } } },
      },
    },
    async (req, reply) => {
      assertSelfOrAdmin(req.user!, req.params.id);
      // Subscribe BEFORE reading the snapshot so an offer made in between is not lost; events that
      // arrive meanwhile are held and sent right after the snapshot (clients dedupe by offer_id).
      let held: Array<{ type: string; data: unknown }> | null = [];
      const unsubscribe = bus.subscribe(riderChannel(req.params.id), (e) => (held ? held.push(e) : sse.send(e.type, e.data)));
      let snapshot;
      try {
        snapshot = await listOffers(req.params.id);
      } catch (err) {
        unsubscribe();
        throw err;
      }
      const sse = openSse(req, reply);
      sse.onClose(unsubscribe);
      sse.send('snapshot', { offers: snapshot });
      for (const e of held) sse.send(e.type, e.data);
      held = null;
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/riders/:id',
    { preHandler: requireRole('rider', 'admin'), schema: { tags: ['riders'], summary: 'Rider state', security: bearerSecurity, params: uuidParam('id') } },
    async (req) => {
      assertSelfOrAdmin(req.user!, req.params.id);
      const { rows } = await pool.query('SELECT id, capacity, active_orders, last_seen_at FROM riders WHERE id = $1', [req.params.id]);
      if (!rows[0]) throw notFound('rider');
      return { ...rows[0], online: await isOnline(req.params.id), location: await getLocation(req.params.id) };
    },
  );
}
