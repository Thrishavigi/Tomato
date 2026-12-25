import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/lib/db.js';
import { redis, keys } from '../src/lib/redis.js';
import { bus, type TrackingEvent } from '../src/lib/bus.js';
import { signToken } from '../src/lib/auth.js';
import { config } from '../src/config.js';
import { releaseLostRiders, runDispatch } from '../src/modules/dispatch/service.js';
import { surgeMultiplier } from '../src/modules/dispatch/surge.js';
import { stopWorker } from '../src/modules/dispatch/worker.js';
import { actors, auth, pay, placeOrder, readyOrder, setStatus, setup, sleep, teardown, type Actors } from './helpers.js';

let app: FastifyInstance;
beforeEach(async () => {
  app = await setup();
});
afterEach(async () => {
  stopWorker();
  await sleep(50);
  await teardown(app);
});
afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

const admin = () => auth(signToken({ id: crypto.randomUUID(), role: 'admin' }));
const north = (p: { lat: number; lng: number }, m: number) => ({ lat: p.lat + m / 111320, lng: p.lng });
const ping = (r: { id: string; token: string }, p: { lat: number; lng: number }) =>
  app.inject({ method: 'POST', url: `/api/riders/${r.id}/location`, headers: auth(r.token), payload: p });
const offersOf = async (r: { id: string; token: string }) =>
  (await app.inject({ method: 'GET', url: `/api/riders/${r.id}/offers`, headers: auth(r.token) })).json().offers as Array<{ offer_id: string; order_id: string }>;
const accept = (r: { id: string; token: string }, offerId: string) =>
  app.inject({ method: 'POST', url: `/api/riders/${r.id}/offers/${offerId}/accept`, headers: auth(r.token) });
const pickupOf = async (a: Actors, orderId: string) =>
  (await app.inject({ method: 'GET', url: `/api/orders/${orderId}`, headers: auth(a.customers[0].token) })).json().pickup as { lat: number; lng: number };

/** Ready order, offered to and accepted by riders[0]. */
async function assigned(a: Actors) {
  const orderId = await readyOrder(app, a);
  const pickup = await pickupOf(a, orderId);
  await ping(a.riders[0], north(pickup, 100));
  await runDispatch(orderId);
  const [offer] = await offersOf(a.riders[0]);
  expect((await accept(a.riders[0], offer.offer_id)).statusCode).toBe(200);
  return { orderId, pickup };
}

/** Pretend riders[0] has been silent for `seconds` (and accepted that long ago). */
async function silence(riderId: string, orderId: string, seconds: number) {
  await redis.hset(keys.loc(riderId), 'ts', Date.now() - seconds * 1000);
  await redis.multi().zrem(keys.seen, riderId).zrem(keys.geo, riderId).exec(); // the 60 s sweeper already ran
  await pool.query(`UPDATE orders SET assigned_at = now() - make_interval(secs => $2) WHERE id = $1`, [orderId, seconds]);
}

describe('lost-rider recovery', () => {
  it('a rider silent for 120 s before pickup loses the order; it is re-dispatched to another rider', async () => {
    const a = await actors(app, 2);
    const [lost, backup] = a.riders;
    const { orderId, pickup } = await assigned(a);
    const events: TrackingEvent[] = [];
    const unsub = bus.subscribe(orderId, (e) => events.push(e));

    await silence(lost.id, orderId, config.riderLostSeconds + 5);
    expect(await releaseLostRiders()).toBe(1);
    unsub();

    const { rows: [o] } = await pool.query('SELECT rider_id, assigned_at FROM orders WHERE id = $1', [orderId]);
    expect(o).toEqual({ rider_id: null, assigned_at: null });
    const { rows: [r] } = await pool.query('SELECT active_orders FROM riders WHERE id = $1', [lost.id]);
    expect(r.active_orders).toBe(0);
    expect(await redis.smembers(keys.riderOrders(lost.id))).toEqual([]);
    const { rows: ev } = await pool.query(`SELECT data FROM order_events WHERE order_id = $1 AND type = 'RIDER_LOST'`, [orderId]);
    expect(ev[0].data.rider_id).toBe(lost.id);
    expect(events.find((e) => e.type === 'status')?.data).toMatchObject({ reassigning: true, rider_id: null });

    // The lost rider can no longer pick it up...
    expect((await setStatus(app, lost.token, orderId, 'PICKED_UP')).statusCode).toBeGreaterThanOrEqual(400);
    // ...and the next rider gets it.
    await ping(backup, north(pickup, 300));
    expect(await runDispatch(orderId)).toBe('offered');
    const [offer] = await offersOf(backup);
    expect((await accept(backup, offer.offer_id)).statusCode).toBe(200);
    const { rows: inv } = await pool.query(
      `SELECT (SELECT count(*) FROM offers WHERE order_id = $1 AND status = 'ACCEPTED')::int AS accepted,
              (SELECT rider_id FROM orders WHERE id = $1) AS rider`,
      [orderId],
    );
    expect(inv[0]).toEqual({ accepted: 1, rider: backup.id });
  });

  it('does not take an order from a rider who is still pinging, or who already picked it up', async () => {
    const a = await actors(app, 1, 1, 1);
    const { orderId } = await assigned(a);
    await pool.query(`UPDATE orders SET assigned_at = now() - interval '10 minutes' WHERE id = $1`, [orderId]);
    expect(await releaseLostRiders()).toBe(0); // last ping was just now

    expect((await setStatus(app, a.riders[0].token, orderId, 'PICKED_UP')).statusCode).toBe(200);
    await silence(a.riders[0].id, orderId, 600);
    expect(await releaseLostRiders()).toBe(0); // food is with the rider: never reassigned
    const { rows } = await pool.query('SELECT rider_id, status FROM orders WHERE id = $1', [orderId]);
    expect(rows[0]).toEqual({ rider_id: a.riders[0].id, status: 'PICKED_UP' });
  });
});

describe('surge pricing', () => {
  it('stepped multiplier', () => {
    expect([0, 1.5, 1.6, 3, 3.1, 5, 6].map(surgeMultiplier)).toEqual([1, 1, 1.25, 1.25, 1.5, 1.5, 2]);
  });

  it('orders placed in a surging zone pay a higher delivery fee; webhook accepts total or total + fee', async () => {
    const a = await actors(app, 0, 1, 1);
    const calm = (await placeOrder(app, a.customers[0].token, a.restaurants[0].id)).json();
    expect(calm).toMatchObject({ delivery_fee: config.baseDeliveryFee, surge_multiplier: 1 });
    expect(calm.amount_payable).toBe(calm.total + calm.delivery_fee);

    // 4 orders waiting for a rider in this zone, no riders online -> factor 4 -> x1.5
    for (let i = 0; i < 4; i++) await readyOrder(app, a);
    const hot = (await placeOrder(app, a.customers[0].token, a.restaurants[0].id)).json();
    expect(hot).toMatchObject({ surge_multiplier: 1.5, delivery_fee: config.baseDeliveryFee * 1.5 });

    // Idempotent replay keeps the price it was created with.
    const key = crypto.randomUUID();
    const first = (await placeOrder(app, a.customers[0].token, a.restaurants[0].id, key)).json();
    const again = (await placeOrder(app, a.customers[0].token, a.restaurants[0].id, key)).json();
    expect(again.delivery_fee).toBe(first.delivery_fee);

    expect((await pay(app, hot.id, hot.amount_payable)).statusCode).toBe(200);
    expect((await pay(app, calm.id, calm.total)).statusCode).toBe(200);
    expect((await pay(app, first.id, first.amount_payable + 1)).statusCode).toBe(422);
  });
});

describe('rider offer stream (SSE)', () => {
  it('pushes a new offer, then offer_closed when the rider declines', async () => {
    const a = await actors(app, 1);
    const rider = a.riders[0];
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const ctrl = new AbortController();
    const res = await fetch(`${address}/api/riders/${rider.id}/stream?token=${rider.token}`, { signal: ctrl.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const next = async (event: string) => {
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        const m = buf.match(new RegExp(`event: ${event}\\ndata: (.*)\\n\\n`));
        if (m) {
          buf = buf.slice(buf.indexOf(m[0]) + m[0].length);
          return JSON.parse(m[1]);
        }
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value);
      }
      throw new Error(`no ${event} event`);
    };

    expect(await next('snapshot')).toEqual({ offers: [] });
    const orderId = await readyOrder(app, a);
    await ping(rider, north(await pickupOf(a, orderId), 50));
    await runDispatch(orderId);
    const offer = await next('offer');
    expect(offer).toMatchObject({ order_id: orderId, batched: false });
    expect(offer.offer_id).toMatch(/^[0-9a-f-]{36}$/);

    await app.inject({ method: 'POST', url: `/api/riders/${rider.id}/offers/${offer.offer_id}/reject`, headers: auth(rider.token) });
    expect(await next('offer_closed')).toEqual({ offer_id: offer.offer_id, order_id: orderId, reason: 'rejected' });
    ctrl.abort();
  });

  it('another rider cannot open my stream', async () => {
    const a = await actors(app, 2);
    const r = await app.inject({ method: 'GET', url: `/api/riders/${a.riders[0].id}/stream`, headers: auth(a.riders[1].token) });
    expect(r.statusCode).toBe(403);
  });
});

describe('location ping guard', () => {
  it('allows a burst of 10 pings per 10 s per rider, then 429 with Retry-After; other riders unaffected', async () => {
    const a = await actors(app, 2);
    const p = { lat: 12.97, lng: 77.59 };
    const codes = [];
    for (let i = 0; i < config.pingMaxPerWindow; i++) codes.push((await ping(a.riders[0], p)).statusCode);
    expect(codes).toEqual(Array(config.pingMaxPerWindow).fill(202));
    const over = await ping(a.riders[0], p);
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe('PING_RATE_LIMITED');
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect((await ping(a.riders[1], p)).statusCode).toBe(202);
  });
});

describe('ops map data', () => {
  it('returns online riders with load, active orders and zone surge; admin only', async () => {
    const a = await actors(app, 2);
    const { orderId, pickup } = await assigned(a);
    await ping(a.riders[1], north(pickup, 500));
    const r = await app.inject({ method: 'GET', url: `/api/admin/live?lat=${pickup.lat}&lng=${pickup.lng}&radius_m=5000`, headers: admin() });
    expect(r.statusCode).toBe(200);
    const d = r.json();
    expect(d.riders).toHaveLength(2);
    expect(d.riders.find((x: { rider_id: string }) => x.rider_id === a.riders[0].id)).toMatchObject({ active_orders: 1, capacity: 2 });
    expect(d.orders.map((o: { id: string }) => o.id)).toContain(orderId);
    expect(d.surge).toMatchObject({ scope: 'zone', delivery_fee_multiplier: 1 });

    const denied = await app.inject({ method: 'GET', url: '/api/admin/live', headers: auth(a.customers[0].token) });
    expect(denied.statusCode).toBe(403);
  });
});

describe('/metrics', () => {
  it('exposes Prometheus counters, histogram and gauges', async () => {
    const a = await actors(app, 1);
    await assigned(a);
    const r = await app.inject({ method: 'GET', url: '/metrics' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/plain');
    const body = r.body;
    expect(body).toMatch(/# TYPE tomato_offers_created_total counter/);
    expect(body).toMatch(/tomato_offers_accepted_total \d+/);
    expect(body).toMatch(/tomato_time_to_assign_seconds_bucket\{le="\+Inf"\} \d+/);
    expect(body).toMatch(/tomato_riders_online \d+/);
    expect(body).toMatch(/tomato_http_requests_total\{method="POST",route="\/api\/riders\/:id\/location",status="202"\} \d+/);
  });
});

describe('ops map centring', () => {
  it('without lat/lng centres on the rider who pinged last', async () => {
    const a = await actors(app, 1);
    const spot = { lat: 13.05, lng: 77.62 };
    await ping(a.riders[0], spot);
    const d = (await app.inject({ method: 'GET', url: '/api/admin/live', headers: admin() })).json();
    expect(d.center.lat).toBeCloseTo(spot.lat, 4);
    expect(d.center.lng).toBeCloseTo(spot.lng, 4);
  });
});
