import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/lib/db.js';
import { sign } from '../src/modules/payments/signature.js';
import { actors, auth, pay, placeOrder, SECRET, setStatus, setup, teardown, type Actors } from './helpers.js';

let app: FastifyInstance;
let a: Actors;

beforeAll(async () => {
  app = await setup();
  a = await actors(app, 2, 2, 2);
});
afterAll(() => teardown(app));

describe('idempotent order creation', () => {
  it('same key + same body returns the same order', async () => {
    const r1 = await placeOrder(app, a.customers[0].token, a.restaurants[0].id, 'key-1');
    const r2 = await placeOrder(app, a.customers[0].token, a.restaurants[0].id, 'key-1');
    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(200);
    expect(r2.headers['idempotent-replayed']).toBe('true');
    expect(r2.json().id).toBe(r1.json().id);
    expect(r1.json()).toMatchObject({ status: 'PLACED', total: 240 });
  });

  it('20 concurrent requests with one key create exactly one order', async () => {
    const res = await Promise.all(Array.from({ length: 20 }, () => placeOrder(app, a.customers[1].token, a.restaurants[0].id, 'burst')));
    expect(new Set(res.map((r) => r.json().id)).size).toBe(1);
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(1);
    const { rows } = await pool.query(`SELECT count(*)::int n FROM orders WHERE idempotency_key = 'burst'`);
    expect(rows[0].n).toBe(1);
  });

  it('same key + different body is rejected', async () => {
    await placeOrder(app, a.customers[0].token, a.restaurants[0].id, 'key-2');
    const r = await placeOrder(app, a.customers[0].token, a.restaurants[1].id, 'key-2');
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('missing Idempotency-Key -> 400 in the standard error format', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/orders', headers: auth(a.customers[0].token), payload: { restaurant_id: a.restaurants[0].id, items: [{ name: 'x', price: 1, quantity: 1 }] } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('roles: a rider cannot place orders, no token -> 401', async () => {
    const r1 = await app.inject({ method: 'POST', url: '/api/orders', headers: { ...auth(a.riders[0].token), 'idempotency-key': 'x' }, payload: { restaurant_id: a.restaurants[0].id } });
    expect(r1.statusCode).toBe(403);
    const r2 = await app.inject({ method: 'GET', url: '/api/orders/00000000-0000-0000-0000-000000000000' });
    expect(r2.statusCode).toBe(401);
  });
});

describe('state machine over HTTP', () => {
  it('rejects skipping and going backwards', async () => {
    const o = (await placeOrder(app, a.customers[0].token, a.restaurants[0].id)).json();
    const r = a.restaurants[0].token;
    expect((await setStatus(app, r, o.id, 'ACCEPTED')).json().error.code).toBe('PAYMENT_REQUIRED');
    await pay(app, o.id, o.total);
    expect((await setStatus(app, r, o.id, 'READY')).json().error.code).toBe('ILLEGAL_TRANSITION');
    expect((await setStatus(app, r, o.id, 'ACCEPTED')).statusCode).toBe(200);
    expect((await setStatus(app, r, o.id, 'PLACED')).statusCode).toBe(409);
    expect((await setStatus(app, r, o.id, 'DELIVERED')).statusCode).toBe(409);
    expect((await setStatus(app, a.restaurants[1].token, o.id, 'READY')).statusCode).toBe(403);
  });

  it('customer can cancel before READY, not after', async () => {
    const o = (await placeOrder(app, a.customers[0].token, a.restaurants[0].id)).json();
    expect((await setStatus(app, a.customers[0].token, o.id, 'CANCELLED')).statusCode).toBe(200);
    expect((await setStatus(app, a.restaurants[0].token, o.id, 'ACCEPTED')).statusCode).toBe(409);
  });
});

describe('payment webhook', () => {
  const post = (raw: string, sig?: string) =>
    app.inject({ method: 'POST', url: '/api/payments/webhook', headers: { 'content-type': 'application/json', ...(sig ? { 'x-signature': sig } : {}) }, payload: raw });

  it('rejects forged, unsigned, tampered and stale (replayed) events', async () => {
    const o = (await placeOrder(app, a.customers[0].token, a.restaurants[0].id)).json();
    const raw = JSON.stringify({ id: 'evt_forge', type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    expect((await post(raw)).statusCode).toBe(401);
    expect((await post(raw, sign('wrong_secret', raw))).json().error.code).toBe('INVALID_SIGNATURE');
    expect((await post(raw.replace(String(o.total), '1'), sign(SECRET, raw))).json().error.code).toBe('INVALID_SIGNATURE');
    const old = Math.floor(Date.now() / 1000) - 600;
    expect((await post(raw, sign(SECRET, raw, old))).json().error.code).toBe('STALE_TIMESTAMP');
    const { rows } = await pool.query('SELECT payment_status FROM orders WHERE id = $1', [o.id]);
    expect(rows[0].payment_status).toBe('PENDING');
  });

  it('a byte-identical resend (replay attack) is rejected with 409, even when fired concurrently', async () => {
    const o = (await placeOrder(app, a.customers[0].token, a.restaurants[0].id)).json();
    const raw = JSON.stringify({ id: 'evt_replay', type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    const sig = sign(SECRET, raw);
    const res = await Promise.all(Array.from({ length: 8 }, () => post(raw, sig)));
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(res.filter((r) => r.statusCode === 409 && r.json().error.code === 'WEBHOOK_REPLAYED')).toHaveLength(7);
    const { rows } = await pool.query(`SELECT count(*)::int n FROM order_events WHERE order_id = $1 AND type = 'PAYMENT_SUCCEEDED'`, [o.id]);
    expect(rows[0].n).toBe(1);
  });

  it('a provider retry (same event id, fresh signature) is accepted idempotently with no side effects', async () => {
    const o = (await placeOrder(app, a.customers[0].token, a.restaurants[0].id)).json();
    const raw = JSON.stringify({ id: 'evt_retry', type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    const now = Math.floor(Date.now() / 1000);
    const first = await post(raw, sign(SECRET, raw, now - 2));
    const retry = await post(raw, sign(SECRET, raw, now));
    expect(first.json()).toMatchObject({ received: true, payment_status: 'PAID' });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ received: true, duplicate: true });
    const { rows } = await pool.query(`SELECT count(*)::int n FROM order_events WHERE order_id = $1 AND type = 'PAYMENT_SUCCEEDED'`, [o.id]);
    expect(rows[0].n).toBe(1);
  });

  it('a rejected delivery (unknown order) is not remembered, so a corrected retry still works', async () => {
    const raw = JSON.stringify({ id: 'evt_unknown', type: 'payment.succeeded', data: { order_id: '00000000-0000-0000-0000-000000000000', amount: 10 } });
    const sig = sign(SECRET, raw);
    expect((await post(raw, sig)).statusCode).toBe(404);
    expect((await post(raw, sig)).statusCode).toBe(404); // not 409: nothing was committed
  });

  it('rejects an amount that does not match the order total', async () => {
    const o = (await placeOrder(app, a.customers[0].token, a.restaurants[0].id)).json();
    const r = await pay(app, o.id, 1);
    expect(r.statusCode).toBe(422);
  });
});
