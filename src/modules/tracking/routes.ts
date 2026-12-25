import type { FastifyInstance } from 'fastify';
import { bearerSecurity, requireRole } from '../../lib/auth.js';
import { bus, type TrackingEvent } from '../../lib/bus.js';
import { uuidParam } from '../schemas.js';
import { etaFor, getOrderForUser, serializeOrder } from '../orders/service.js';
import { getLocation } from '../riders/locationStore.js';
import { invalidateOrder } from './service.js';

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
          '`location` (rider moved: lat, lng, eta), and `: ping` comments every 15 s. The stream closes after DELIVERED or CANCELLED.',
        security: bearerSecurity,
        params: uuidParam('id'),
        querystring: { type: 'object', properties: { token: { type: 'string' } } },
      },
    },
    async (req, reply) => {
      const order = await getOrderForUser(req.user!, req.params.id);

      reply.hijack(); // we own the socket from here; Fastify will not send a body
      const res = reply.raw;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no', // disable proxy buffering (Render/nginx)
        'Access-Control-Allow-Origin': '*',
      });
      let seq = 0;
      const send = (event: string, data: unknown) => {
        res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      res.write('retry: 3000\n\n');

      const rider = order.rider_id ? await getLocation(order.rider_id) : null;
      send('snapshot', { order: serializeOrder(order, await etaFor(order)), rider_location: rider });

      const close = () => {
        unsubscribe();
        clearInterval(heartbeat);
        if (!res.writableEnded) res.end();
      };
      const unsubscribe = bus.subscribe(order.id, (e: TrackingEvent) => {
        if (e.type === 'status') invalidateOrder(order.id);
        send(e.type, e.data);
        if (e.type === 'status' && ['DELIVERED', 'CANCELLED'].includes(String(e.data.status))) setTimeout(close, 250);
      });
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
      req.raw.on('close', close);

      if (['DELIVERED', 'CANCELLED'].includes(order.status)) setTimeout(close, 250);
    },
  );
}
