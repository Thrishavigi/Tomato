import type { FastifyInstance } from 'fastify';
import { pool, tx } from '../../lib/db.js';
import { config } from '../../config.js';
import { AppError } from '../../lib/errors.js';
import { bus } from '../../lib/bus.js';
import { verifySignature } from './signature.js';
import { addEvent } from '../orders/service.js';
import { m } from '../../lib/metrics.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

interface WebhookBody {
  id: string;
  type: string;
  data: { order_id: string; amount?: number };
}

/** Signatures older than the tolerance window can never be replayed (they fail the timestamp check). */
export async function pruneWebhookDeliveries() {
  await pool.query(`DELETE FROM webhook_deliveries WHERE received_at < now() - ($1::int * interval '1 second')`, [
    config.webhookToleranceSeconds * 2,
  ]);
}

export async function paymentRoutes(app: FastifyInstance) {
  // Encapsulated scope: only this route keeps the raw body (needed for the HMAC).
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 64 * 1024 }, (req, body, done) => {
      req.rawBody = body as string;
      try {
        done(null, body ? JSON.parse(body as string) : {});
      } catch {
        done(new AppError(400, 'INVALID_JSON', 'Body is not valid JSON'), undefined);
      }
    });

    scope.post<{ Body: WebhookBody }>(
      '/api/payments/webhook',
      {
        schema: {
          tags: ['payments'],
          summary: 'Mock payment provider webhook (HMAC-signed)',
          description:
            'Header X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. ' +
            'Bad signature -> 401 INVALID_SIGNATURE. Timestamp older/newer than 5 min -> 401 STALE_TIMESTAMP. ' +
            'Byte-identical resend of a request already received (replay) -> 409 WEBHOOK_REPLAYED. ' +
            'Same event id re-signed with a new timestamp (provider retry) -> 200 {duplicate:true}, no side effects. ' +
            'payment.succeeded marks the order PAID, which unlocks restaurant acceptance.',
          headers: { type: 'object', properties: { 'x-signature': { type: 'string' } } },
        },
      },
      async (req, reply) => {
        // 1. Authenticate BEFORE trusting anything in the body.
        const check = verifySignature(req.headers['x-signature'] as string | undefined, req.rawBody ?? '', config.webhookSecret, config.webhookToleranceSeconds);
        if (!check.ok) {
          req.log.warn({ code: check.code }, 'webhook rejected');
          m.webhooks({ outcome: 'bad_signature' });
          throw new AppError(401, check.code, check.message);
        }

        // 2. Validate shape.
        const b = req.body as WebhookBody;
        if (!b || typeof b.id !== 'string' || !b.id || typeof b.type !== 'string' || typeof b.data !== 'object' || !b.data) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Expected {id, type, data:{order_id, amount}}');
        }
        const orderId = b.data.order_id;
        if (typeof orderId !== 'string' || !/^[0-9a-f-]{36}$/i.test(orderId)) {
          throw new AppError(400, 'VALIDATION_ERROR', 'data.order_id must be an order id');
        }

        // 3. Replay protection, part 2: the exact same signed request seen before = replay attack.
        //    (A real provider retry re-signs with a fresh timestamp, so its signature differs
        //    and it falls through to the event-id idempotency check below.)
        // 4. Process exactly once per event id. The INSERT ... ON CONFLICT is the idempotency gate:
        //    concurrent deliveries of one event serialise on the primary key; one wins.
        const result = await tx(async (c) => {
          const fresh = await c.query(
            'INSERT INTO webhook_deliveries (signature, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING signature',
            [check.signature, b.id],
          );
          if (!fresh.rows[0]) {
            m.webhooks({ outcome: 'replayed' });
            throw new AppError(409, 'WEBHOOK_REPLAYED', 'This exact signed request was already received; replays are rejected');
          }
          const ins = await c.query(
            `INSERT INTO payment_events (event_id, order_id, type, amount, outcome, payload)
             VALUES ($1, $2, $3, $4, 'processing', $5) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
            [b.id, orderId, b.type, b.data.amount ?? null, b],
          );
          if (!ins.rows[0]) return { status: 200, body: { received: true, duplicate: true }, outcome: 'duplicate' };

          const setOutcome = (o: string) => c.query('UPDATE payment_events SET outcome = $2 WHERE event_id = $1', [b.id, o]);

          if (b.type !== 'payment.succeeded') {
            await setOutcome('ignored');
            return { status: 200, body: { received: true, ignored: true } };
          }
          const { rows } = await c.query('SELECT id, total, delivery_fee, status, payment_status FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
          const order = rows[0];
          if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'order not found'); // rolls back: provider may retry
          const amount = Number(b.data.amount);
          // Accept the food total or total + surge-priced delivery fee, in rupees or in paise (x100).
          const payable = [Number(order.total), Number(order.total) + Number(order.delivery_fee)];
          const matches = Number.isFinite(amount) && payable.some((p) => Math.abs(amount - p) < 0.01 || Math.abs(amount - p * 100) < 0.5);
          if (!matches) {
            throw new AppError(422, 'AMOUNT_MISMATCH', `Paid amount ${b.data.amount} does not match order total ${order.total}`);
          }
          if (order.payment_status === 'PAID') {
            await setOutcome('already_paid');
            return { status: 200, body: { received: true, order_id: orderId, payment_status: 'PAID', note: 'order was already paid' } };
          }
          if (order.status === 'CANCELLED') {
            await setOutcome('order_cancelled_refund_due');
            await addEvent(c, orderId, 'PAYMENT_ON_CANCELLED_ORDER', { event_id: b.id, amount });
            return { status: 200, body: { received: true, order_id: orderId, note: 'order is cancelled; refund required' } };
          }
          await c.query(`UPDATE orders SET payment_status = 'PAID', paid_at = now(), updated_at = now() WHERE id = $1`, [orderId]);
          await addEvent(c, orderId, 'PAYMENT_SUCCEEDED', { event_id: b.id, amount });
          await setOutcome('applied');
          return { status: 200, body: { received: true, order_id: orderId, payment_status: 'PAID' }, publish: true };
        });

        if ('publish' in result) {
          bus.publish(orderId, { type: 'status', data: { order_id: orderId, status: 'PLACED', payment_status: 'PAID' } });
        }
        m.webhooks({ outcome: 'outcome' in result ? String(result.outcome) : 'processed' });
        return reply.status(result.status).send(result.body);
      },
    );
  });
}
