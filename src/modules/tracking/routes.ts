import type { FastifyInstance } from 'fastify';
import { bearerSecurity, requireRole } from '../../lib/auth.js';
import { bus, type TrackingEvent } from '../../lib/bus.js';
import { uuidParam } from '../schemas.js';
import { etaFor, getOrderForUser, serializeOrder } from '../orders/service.js';
import { getLocation } from '../riders/locationStore.js';
import { invalidateOrder } from './service.js';
import { openSse } from '../../lib/sse.js';

export async function trackingRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    '/api/orders/:id/track',
    {
      preHandler: requireRole(),
      config: { rateLimit: false },
      schema: {
        tags: ['tracking'],
        summary: 'Live tracking stream (Server-Sent Events)',
        description:
          'text/event-stream. Auth with Authorization: Bearer, or ?token=<jwt> for browser EventSource. ' +
          'Events: `snapshot` (full order + eta + rider location, sent first), `status` (status change / rider assigned, with eta), ' +
          '`location` (rider moved: lat, lng, eta), `status` with `reassigning:true` if the rider went silent and the order is being re-dispatched, and `: ping` comments every 15 s. The stream closes after DELIVERED or CANCELLED.',
        security: bearerSecurity,
        params: uuidParam('id'),
        querystring: { type: 'object', properties: { token: { type: 'string' } } },
      },
    },
    async (req, reply) => {
      const order = await getOrderForUser(req.user!, req.params.id);

      const sse = openSse(req, reply);
      const rider = order.rider_id ? await getLocation(order.rider_id) : null;
      sse.send('snapshot', { order: serializeOrder(order, await etaFor(order)), rider_location: rider });

      const unsubscribe = bus.subscribe(order.id, (e: TrackingEvent) => {
        if (e.type === 'status') invalidateOrder(order.id);
        sse.send(e.type, e.data);
        if (e.type === 'status' && ['DELIVERED', 'CANCELLED'].includes(String(e.data.status))) setTimeout(sse.close, 250);
      });
      sse.onClose(unsubscribe);

      if (['DELIVERED', 'CANCELLED'].includes(order.status)) setTimeout(sse.close, 250);
    },
  );
}
