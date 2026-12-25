import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/lib/db.js';
import { redis, keys } from '../src/lib/redis.js';
import { runDispatch } from '../src/modules/dispatch/service.js';
import { startWorker, stopWorker } from '../src/modules/dispatch/worker.js';
import { nearbyOnlineRiders, sweepOffline } from '../src/modules/riders/locationStore.js';
import { actors, auth, readyOrder, setStatus, setup, sleep, teardown, type Actors } from './helpers.js';

let app: FastifyInstance;

beforeEach(async () => {
  app = await setup();
});
afterEach(async () => {
  stopWorker();
  await sleep(100);
  await teardown(app);
});
afterAll(async () => {
  await pool.end();
  redis.disconnect();
});

const accept = (riderId: string, token: string, offerId: string) =>
  app.inject({ method: 'POST', url: `/api/riders/${riderId}/offers/${offerId}/accept`, headers: auth(token) });

const offersOf = async (riderId: string, token: string) =>
  (await app.inject({ method: 'GET', url: `/api/riders/${riderId}/offers`, headers: auth(token) })).json().offers as Array<{ offer_id: string; order_id: string }>;

async function invariants() {
  const { rows } = await pool.query(`
    SELECT
      (SELECT count(*) FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x)::int AS double_assigned,
      (SELECT count(*) FROM riders WHERE active_orders > capacity)::int AS over_capacity,
      (SELECT count(*) FROM riders r WHERE r.active_orders <> (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')))::int AS wrong_load`);
  return rows[0];
}

describe('dispatch under concurrency', () => {
  it('10 parallel dispatch runs for one order create exactly one offer', async () => {
    const a = await actors(app, 10);
    const orderId = await readyOrder(app, a);
    await Promise.all(Array.from({ length: 10 }, () => runDispatch(orderId)));
    const { rows } = await pool.query(`SELECT count(*)::int n FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    expect(rows[0].n).toBe(1);
  });

  it('parallel dispatch of 6 orders never gives a capacity-2 rider more than 2 live offers', async () => {
    const a = await actors(app, 1, 1, 1, 2);
    const orders: string[] = [];
    for (let i = 0; i < 6; i++) orders.push(await readyOrder(app, a));
    for (let round = 0; round < 3; round++) await Promise.all(orders.map((o) => runDispatch(o)));
    const { rows } = await pool.query(`SELECT count(*)::int n FROM offers WHERE rider_id = $1 AND status = 'PENDING'`, [a.riders[0].id]);
    expect(rows[0].n).toBe(2);
  });

  it('the database refuses a second pending or accepted offer for one order', async () => {
    const a = await actors(app, 2);
    const orderId = await readyOrder(app, a);
    await pool.query(`INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', now() + interval '30 s')`, [orderId, a.riders[0].id]);
    await expect(
      pool.query(`INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'PENDING', now() + interval '30 s')`, [orderId, a.riders[1].id]),
    ).rejects.toThrow(/offers_one_pending_per_order/);
  });

  it('one offer accepted 15 times in parallel -> exactly one success', async () => {
    const a = await actors(app, 1);
    const orderId = await readyOrder(app, a);
    await runDispatch(orderId);
    const [offer] = await offersOf(a.riders[0].id, a.riders[0].token);
    const res = await Promise.all(Array.from({ length: 15 }, () => accept(a.riders[0].id, a.riders[0].token, offer.offer_id)));
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(res.filter((r) => r.statusCode === 409)).toHaveLength(14);
    expect(await invariants()).toEqual({ double_assigned: 0, over_capacity: 0, wrong_load: 0 });
  });

  it('a rider with capacity 2 accepting 5 offers in parallel ends up with exactly 2', async () => {
    const a = await actors(app, 1, 1, 1, 2);
    const rider = a.riders[0];
    const orders: string[] = [];
    for (let i = 0; i < 5; i++) orders.push(await readyOrder(app, a));
    // Bypass the dispatcher's own capacity check to simulate the worst case: 5 live offers.
    const offerIds: string[] = [];
    for (const o of orders) {
      const { rows } = await pool.query(`INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now() + interval '30 s') RETURNING id`, [o, rider.id]);
      offerIds.push(rows[0].id);
    }
    const res = await Promise.all(offerIds.map((id) => accept(rider.id, rider.token, id)));
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(2);
    expect(res.filter((r) => r.json().error?.code === 'RIDER_AT_CAPACITY')).toHaveLength(3);
    const { rows } = await pool.query('SELECT active_orders FROM riders WHERE id = $1', [rider.id]);
    expect(rows[0].active_orders).toBe(2);
  });

  it('accept after the 30 s window -> 409 OFFER_EXPIRED and the order moves to the next rider', async () => {
    const a = await actors(app, 2);
    const orderId = await readyOrder(app, a);
    await runDispatch(orderId);
    const { rows } = await pool.query(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    const first = rows[0];
    await pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [first.id]); // time travel
    const late = a.riders.find((r) => r.id === first.rider_id)!;
    const res = await accept(late.id, late.token, first.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('OFFER_EXPIRED');

    await runDispatch(orderId); // the late accept re-queued dispatch; run it now
    const { rows: next } = await pool.query(`SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    expect(next).toHaveLength(1);
    expect(next[0].rider_id).not.toBe(first.rider_id);
  });

  it('end to end: 20 riders (cap 2) race for 60 orders with the real worker -> zero double assignment', async () => {
    const a: Actors = await actors(app, 20, 5, 10, 2);
    startWorker(app.log, 4);
    const orderIds: string[] = [];
    await Promise.all(Array.from({ length: 60 }, async (_, i) => orderIds.push(await readyOrder(app, a, i % 10, i % 5))));

    // Every rider polls and accepts as fast as it can; delivers immediately to free capacity.
    let delivered = 0;
    const deadline = Date.now() + 40000;
    await Promise.all(
      a.riders.map(async (r) => {
        while (delivered < 60 && Date.now() < deadline) {
          for (const offer of await offersOf(r.id, r.token)) {
            const res = await accept(r.id, r.token, offer.offer_id);
            if (res.statusCode === 200) {
              await setStatus(app, r.token, offer.order_id, 'PICKED_UP');
              const d = await setStatus(app, r.token, offer.order_id, 'DELIVERED');
              if (d.statusCode === 200) delivered++;
            }
          }
          await sleep(30);
        }
      }),
    );
    expect(delivered).toBe(60);
    expect(await invariants()).toEqual({ double_assigned: 0, over_capacity: 0, wrong_load: 0 });
    const { rows } = await pool.query(`SELECT count(*)::int n FROM offers WHERE status = 'ACCEPTED'`);
    expect(rows[0].n).toBe(60);
  });
});

describe('location store', () => {
  it('finds nearest online riders and drops riders silent for 60 s', async () => {
    const a = await actors(app, 3);
    const near = await nearbyOnlineRiders(12.9716, 77.5946, 5000);
    expect(near.map((n) => n.riderId).sort()).toEqual(a.riders.map((r) => r.id).sort());
    expect(near[0].distanceM).toBeLessThanOrEqual(near[near.length - 1].distanceM);

    await redis.zadd(keys.seen, Date.now() - 61000, a.riders[0].id); // pretend rider 0 went quiet
    expect((await nearbyOnlineRiders(12.9716, 77.5946, 5000)).map((n) => n.riderId)).not.toContain(a.riders[0].id);
    expect(await sweepOffline()).toEqual([a.riders[0].id]);
    const { rows } = await pool.query('SELECT is_online FROM riders WHERE id = $1', [a.riders[0].id]);
    expect(rows[0].is_online).toBe(false);

    const ping = await app.inject({ method: 'POST', url: `/api/riders/${a.riders[0].id}/location`, headers: auth(a.riders[0].token), payload: { lat: 12.97, lng: 77.59 } });
    expect(ping.statusCode).toBe(202);
    expect((await nearbyOnlineRiders(12.9716, 77.5946, 5000)).map((n) => n.riderId)).toContain(a.riders[0].id);
  });

  it("a rider cannot ping as someone else", async () => {
    const a = await actors(app, 2);
    const r = await app.inject({ method: 'POST', url: `/api/riders/${a.riders[1].id}/location`, headers: auth(a.riders[0].token), payload: { lat: 12.97, lng: 77.59 } });
    expect(r.statusCode).toBe(403);
  });
});

describe('support', () => {
  it('answers from real data and never invents a status', async () => {
    const a = await actors(app, 1);
    const orderId = await readyOrder(app, a);
    const r = await app.inject({ method: 'POST', url: '/api/support/ask', headers: auth(a.customers[0].token), payload: { question: 'where is my order?' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ order_id: orderId, status: 'READY' });
    expect(r.json().answer).toMatch(/ready/i);
    // The answer came through tool calls, and the trace shows the real status the tool returned.
    const calls = r.json().tool_calls as Array<{ name: string; output: any }>;
    expect(calls.map((c) => c.name)).toEqual(['list_my_orders', 'get_order_status', 'classify_delay']);
    expect(calls[1].output.status).toBe('READY');

    const other = await actors(app, 0, 0, 1);
    const denied = await app.inject({ method: 'POST', url: '/api/support/ask', headers: auth(other.customers[0].token), payload: { question: 'why is it late?', order_id: orderId } });
    expect(denied.statusCode).toBe(403);
  });
});

describe('surge-aware assignment (per zone)', () => {
  const off = (p: { lat: number; lng: number }, northM: number) => ({ lat: p.lat + northM / 111320, lng: p.lng });
  const ping = (r: { id: string; token: string }, p: { lat: number; lng: number }) =>
    app.inject({ method: 'POST', url: `/api/riders/${r.id}/location`, headers: auth(r.token), payload: p });
  const pickupOf = async (orderId: string, token: string) =>
    (await app.inject({ method: 'GET', url: `/api/orders/${orderId}`, headers: auth(token) })).json().pickup as { lat: number; lng: number };
  const offerCount = async (riderId: string) =>
    (await pool.query(`SELECT count(*)::int n FROM offers WHERE rider_id = $1`, [riderId])).rows[0].n as number;

  it('a backlog widens the search only in its own zone', async () => {
    const { surgeFactor } = await import('../src/modules/dispatch/service.js');
    const a = await actors(app, 1, 1, 3);
    const first = await readyOrder(app, a, 0);
    const pickup = await pickupOf(first, a.customers[0].token);
    const rider = a.riders[0];

    // Only rider is 12 km away: beyond the normal 10 km max radius. One waiting order = no surge.
    await ping(rider, off(pickup, 12000));
    expect((await surgeFactor(pickup)).surging).toBe(false);
    await runDispatch(first);
    expect(await offerCount(rider.id)).toBe(0);

    // Backlog builds up in this zone -> surge -> the search reaches the 12 km rider.
    await readyOrder(app, a, 1);
    await readyOrder(app, a, 2);
    const zone = await surgeFactor(pickup);
    expect(zone).toMatchObject({ scope: 'zone', waiting: 3, online: 0, surging: true });
    await runDispatch(first);
    expect(await offerCount(rider.id)).toBe(1);

    // A zone 50 km away is unaffected by this backlog.
    const elsewhere = await surgeFactor(off(pickup, 50000));
    expect(elsewhere).toMatchObject({ waiting: 0, surging: false });

    // Ops can see the zone's number next to the city-wide one.
    const { signToken } = await import('../src/lib/auth.js');
    const adminToken = signToken({ id: crypto.randomUUID(), role: 'admin' });
    const stats = await app.inject({ method: 'GET', url: `/api/admin/stats?lat=${pickup.lat}&lng=${pickup.lng}`, headers: auth(adminToken) });
    expect(stats.statusCode).toBe(200);
    expect(stats.json().zone_surge).toMatchObject({ scope: 'zone', radius_m: 5000, waiting: 3, surging: true });
    expect(stats.json().surge).toMatchObject({ scope: 'city' });
  });
});

describe('rate limiting', () => {
  it('support/ask allows 20 calls a minute per user, then 429 in the standard error format', async () => {
    const a = await actors(app, 0, 1, 2);
    const askAs = (token: string) =>
      app.inject({ method: 'POST', url: '/api/support/ask', headers: auth(token), payload: { question: 'where is my order?' } });
    const codes = await Promise.all(Array.from({ length: 22 }, () => askAs(a.customers[0].token)));
    expect(codes.filter((r) => r.statusCode === 200)).toHaveLength(20);
    const limited = codes.find((r) => r.statusCode === 429)!;
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    // The limit is per user (JWT subject), not global.
    expect((await askAs(a.customers[1].token)).statusCode).toBe(200);
  });
});

describe('batching', () => {
  it('a second order from the same restaurant going the same way goes to the rider already carrying one', async () => {
    const a = await actors(app, 2, 1, 2, 2);
    const [near, carrier] = a.riders;
    const off = (p: { lat: number; lng: number }, northM: number, eastM = 0) => ({
      lat: p.lat + northM / 111320,
      lng: p.lng + eastM / (111320 * Math.cos((p.lat * Math.PI) / 180)),
    });
    const ping = (r: { id: string; token: string }, p: { lat: number; lng: number }) =>
      app.inject({ method: 'POST', url: `/api/riders/${r.id}/location`, headers: auth(r.token), payload: p });

    // Order 1: only the carrier is online, so it gets it and accepts.
    const o1 = await readyOrder(app, a, 0);
    const pickup = (await app.inject({ method: 'GET', url: `/api/orders/${o1}`, headers: auth(a.customers[0].token) })).json().pickup;
    await ping(carrier, off(pickup, 50));
    await runDispatch(o1);
    const [f1] = await offersOf(carrier.id, carrier.token);
    expect((await accept(carrier.id, carrier.token, f1.offer_id)).statusCode).toBe(200);

    // Order 2 from the same restaurant: the other rider is now much nearer (20 m vs 900 m)...
    await ping(near, off(pickup, 20));
    await ping(carrier, off(pickup, 900));
    const o2 = await readyOrder(app, a, 0); // same customer = same drop-off direction
    await runDispatch(o2);

    // ...but the carrier gets it, flagged as batched.
    expect(await offersOf(near.id, near.token)).toHaveLength(0);
    const { rows } = await pool.query('SELECT rider_id, batched FROM offers WHERE order_id = $1', [o2]);
    expect(rows).toEqual([{ rider_id: carrier.id, batched: true }]);
    expect(await invariants()).toEqual({ double_assigned: 0, over_capacity: 0, wrong_load: 0 });
  });
});
