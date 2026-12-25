import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { pool } from '../src/lib/db.js';
import { redis } from '../src/lib/redis.js';
import { sign } from '../src/modules/payments/signature.js';

export const SECRET = 'whsec_aiopen_r2_test';

export async function setup(): Promise<FastifyInstance> {
  await migrate();
  await pool.query('TRUNCATE users, orders, offers, jobs, payment_events, webhook_deliveries, order_events CASCADE');
  await redis.flushdb();
  const app = await buildApp({ logger: false });
  await app.ready();
  return app;
}

export async function teardown(app: FastifyInstance) {
  await app.close();
}

export interface Actors {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

export async function actors(app: FastifyInstance, riders: number, restaurants = 1, customers = 1, capacity = 2): Promise<Actors> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders, restaurants, customers, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: capacity },
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json();
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });

export async function placeOrder(app: FastifyInstance, customerToken: string, restaurantId: string, key = crypto.randomUUID()) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...auth(customerToken), 'idempotency-key': key },
    payload: { restaurant_id: restaurantId, items: [{ name: 'Dosa', price: 120, quantity: 2 }] },
  });
  return res;
}

export async function pay(app: FastifyInstance, orderId: string, amount: number, eventId = `evt_${crypto.randomUUID()}`) {
  const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'content-type': 'application/json', 'x-signature': sign(SECRET, raw) },
    payload: raw,
  });
}

export async function setStatus(app: FastifyInstance, token: string, orderId: string, status: string) {
  return app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: auth(token), payload: { status } });
}

/** Order that is paid, accepted and READY (a dispatch job is queued). */
export async function readyOrder(app: FastifyInstance, a: Actors, customer = 0, restaurant = 0): Promise<string> {
  const c = a.customers[customer];
  const r = a.restaurants[restaurant];
  const o = (await placeOrder(app, c.token, r.id)).json();
  await pay(app, o.id, o.total);
  const acc = await setStatus(app, r.token, o.id, 'ACCEPTED');
  if (acc.statusCode !== 200) throw new Error(acc.body);
  const rdy = await setStatus(app, r.token, o.id, 'READY');
  if (rdy.statusCode !== 200) throw new Error(rdy.body);
  return o.id;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
