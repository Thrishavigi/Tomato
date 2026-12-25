import crypto from 'node:crypto';
import { pool, tx, type Db } from '../../lib/db.js';
import type { AuthUser } from '../../lib/auth.js';
import { AppError, forbidden, notFound } from '../../lib/errors.js';
import { computeEta, haversineM, randomNear } from '../../lib/geo.js';
import { bus, riderChannel } from '../../lib/bus.js';
import { config } from '../../config.js';
import { enqueue } from '../queue/jobs.js';
import { deliveryFeeAt } from '../dispatch/surge.js';
import { getLocation, removeActiveOrder } from '../riders/locationStore.js';
import { assertTransition, TIMESTAMP_COLUMN, type OrderStatus } from './stateMachine.js';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID';
  items: Array<{ name: string; price: number; quantity: number }>;
  total: number;
  delivery_fee: number;
  surge_multiplier: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  prep_minutes: number;
  request_hash: string;
  cancel_reason: string | null;
  cancelled_by: string | null;
  dispatch_attempts: number;
  promised_at: Date;
  created_at: Date;
  updated_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
}

export async function addEvent(db: Db, orderId: string, type: string, data: Record<string, unknown> = {}) {
  await db.query('INSERT INTO order_events (order_id, type, data) VALUES ($1, $2, $3)', [orderId, type, data]);
}

export async function etaFor(o: OrderRow) {
  const rider = o.rider_id && ['READY', 'PICKED_UP'].includes(o.status) ? await getLocation(o.rider_id) : null;
  return computeEta({
    status: o.status,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    riderId: o.rider_id,
    acceptedAt: o.accepted_at,
    prepMinutes: o.prep_minutes,
    rider,
  });
}

/** Public JSON shape of an order. Always includes id, status and total. */
export function serializeOrder(o: OrderRow, eta?: unknown) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    // Surge pricing: fee is fixed when the order is placed. The payment may be for `total` or `amount_payable`.
    delivery_fee: o.delivery_fee,
    surge_multiplier: o.surge_multiplier,
    amount_payable: Math.round((Number(o.total) + Number(o.delivery_fee)) * 100) / 100,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    cancel_reason: o.cancel_reason,
    promised_at: o.promised_at,
    created_at: o.created_at,
    updated_at: o.updated_at,
    timestamps: {
      paid_at: o.paid_at,
      accepted_at: o.accepted_at,
      ready_at: o.ready_at,
      assigned_at: o.assigned_at,
      picked_up_at: o.picked_up_at,
      delivered_at: o.delivered_at,
      cancelled_at: o.cancelled_at,
    },
    ...(eta !== undefined ? { eta } : {}),
  };
}

// ---------- create (idempotent) ----------

export interface CreateOrderInput {
  restaurant_id: string;
  items?: Array<Record<string, any>>;
  total?: number;
  delivery_location?: { lat: number; lng: number };
  dropoff?: { lat: number; lng: number };
  delivery?: { lat: number; lng: number };
}

function normalizeItems(input: CreateOrderInput) {
  // Accept a few common field spellings (qty/quantity, price/unit_price) and normalise.
  const items = (input.items ?? []).map((it) => ({
    name: String(it.name ?? it.item_id ?? it.id ?? 'item'),
    price: Number(it.price ?? it.unit_price ?? 0),
    quantity: Number(it.quantity ?? it.qty ?? 1),
  }));
  for (const it of items) {
    if (!(it.price >= 0) || !Number.isInteger(it.quantity) || it.quantity < 1 || it.quantity > 100) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Each item needs price >= 0 and an integer quantity 1-100');
    }
  }
  const computed = Math.round(items.reduce((s, it) => s + it.price * it.quantity, 0) * 100) / 100;
  const total = items.length ? computed : Number(input.total ?? NaN);
  if (!(total > 0)) throw new AppError(400, 'VALIDATION_ERROR', 'Order needs items with prices, or a positive total');
  return { items, total };
}

export async function createOrder(user: AuthUser, input: CreateOrderInput, idempotencyKey: string) {
  const { rows: rr } = await pool.query('SELECT id, lat, lng, avg_prep_minutes FROM restaurants WHERE id = $1', [
    input.restaurant_id,
  ]);
  const restaurant = rr[0];
  if (!restaurant) throw notFound('restaurant');

  const { items, total } = normalizeItems(input);
  let dropoff = input.delivery_location ?? input.dropoff ?? input.delivery;
  if (!dropoff) {
    const { rows } = await pool.query('SELECT lat, lng FROM customers WHERE id = $1', [user.id]);
    dropoff = rows[0]?.lat != null ? { lat: rows[0].lat, lng: rows[0].lng } : randomNear(restaurant, 2500);
  }

  // Fingerprint of the request body: same key + different body = client bug, reject it.
  const requestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ r: input.restaurant_id, items, total, d: input.delivery_location ?? input.dropoff ?? input.delivery ?? null }))
    .digest('hex');

  const travelMin = (haversineM(restaurant, dropoff) * config.roadFactor) / config.defaultSpeedMps / 60;
  const promisedMin = Math.ceil(restaurant.avg_prep_minutes + travelMin + 10);
  const pricing = await deliveryFeeAt({ lat: restaurant.lat, lng: restaurant.lng });

  return tx(async (c) => {
    // ON CONFLICT DO NOTHING + unique(customer_id, idempotency_key): two concurrent requests with
    // the same key serialise on the unique index; exactly one insert wins.
    const ins = await c.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
                           prep_minutes, idempotency_key, request_hash, promised_at, delivery_fee, surge_multiplier)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() + ($12::int * interval '1 minute'), $13, $14)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [user.id, restaurant.id, JSON.stringify(items), total, restaurant.lat, restaurant.lng, dropoff.lat, dropoff.lng,
        restaurant.avg_prep_minutes, idempotencyKey, requestHash, promisedMin, pricing.fee, pricing.multiplier],
    );
    if (ins.rows[0]) {
      await addEvent(c, ins.rows[0].id, 'CREATED', { total, delivery_fee: pricing.fee, surge_multiplier: pricing.multiplier, surge_factor: pricing.surge.factor });
      return { order: ins.rows[0], created: true };
    }
    const { rows } = await c.query<OrderRow>('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [
      user.id, idempotencyKey,
    ]);
    if (rows[0].request_hash !== requestHash) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
    }
    return { order: rows[0], created: false };
  });
}

// ---------- read ----------

export async function canView(user: AuthUser, o: OrderRow): Promise<boolean> {
  if (user.role === 'admin') return true;
  if (user.role === 'customer') return o.customer_id === user.id;
  if (user.role === 'restaurant') return o.restaurant_id === user.id;
  if (user.role === 'rider') {
    if (o.rider_id === user.id) return true;
    const { rowCount } = await pool.query('SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 LIMIT 1', [o.id, user.id]);
    return (rowCount ?? 0) > 0;
  }
  return false;
}

export async function getOrderForUser(user: AuthUser, orderId: string): Promise<OrderRow> {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw notFound('order');
  const { rows } = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!rows[0]) throw notFound('order');
  if (!(await canView(user, rows[0]))) throw forbidden('This order is not yours');
  return rows[0];
}

export async function listOrdersForUser(user: AuthUser, status?: string, limit = 20) {
  const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id' }[user.role as string];
  const params: unknown[] = [];
  const where: string[] = [];
  if (col) {
    params.push(user.id);
    where.push(`${col} = $${params.length}`);
  }
  if (status) {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  params.push(limit);
  const { rows } = await pool.query<OrderRow>(
    `SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows;
}

// ---------- status transitions ----------

export async function transition(user: AuthUser, orderId: string, to: OrderStatus, reason?: string) {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw notFound('order');
  const updated = await tx(async (c) => {
    // Row lock: concurrent transitions on one order are serialised; each sees the latest status.
    const { rows } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const order = rows[0];
    if (!order) throw notFound('order');
    if (!(await canView(user, order))) throw forbidden('This order is not yours');
    assertTransition(order, to, user);

    const freesRider = order.rider_id && (to === 'DELIVERED' || to === 'CANCELLED');
    let cancelledOffers: Array<{ id: string; rider_id: string }> = [];
    if (to === 'CANCELLED') {
      ({ rows: cancelledOffers } = await c.query(
        `UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'PENDING' RETURNING id, rider_id`,
        [orderId],
      ));
    }
    if (freesRider) {
      // Order lock is held first, rider lock second: the same order as accept/dispatch, so no deadlocks.
      await c.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1', [order.rider_id]);
    }

    const tsCol = TIMESTAMP_COLUMN[to]!;
    const { rows: up } = await c.query<OrderRow>(
      `UPDATE orders SET status = $2, ${tsCol} = now(), updated_at = now(),
         cancel_reason = CASE WHEN $2 = 'CANCELLED' THEN $3 ELSE cancel_reason END,
         cancelled_by  = CASE WHEN $2 = 'CANCELLED' THEN $4 ELSE cancelled_by END
       WHERE id = $1 RETURNING *`,
      [orderId, to, reason ?? null, user.role],
    );
    if (to === 'READY') {
      // Dispatch is NOT done in this HTTP request. We only enqueue, atomically with the status change.
      await enqueue(c, 'dispatch', { order_id: orderId }, { dedupeKey: `dispatch:${orderId}` });
    }
    await addEvent(c, orderId, 'STATUS_CHANGED', { from: order.status, to, by: user.role, reason: reason ?? null });
    return { order: up[0], freedRider: freesRider ? order.rider_id : null, cancelledOffers };
  });
  for (const f of updated.cancelledOffers) {
    bus.publish(riderChannel(f.rider_id), { type: 'offer_closed', data: { offer_id: f.id, order_id: orderId, reason: 'order_cancelled' } });
  }

  if (updated.freedRider) await removeActiveOrder(updated.freedRider, orderId);
  const eta = await etaFor(updated.order);
  bus.publish(orderId, { type: 'status', data: { order_id: orderId, status: to, rider_id: updated.order.rider_id, eta } });
  return { order: updated.order, eta };
}

export async function timeline(orderId: string) {
  const { rows } = await pool.query('SELECT type, data, created_at FROM order_events WHERE order_id = $1 ORDER BY id', [orderId]);
  return rows;
}
