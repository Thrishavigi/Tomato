import { pool, tx } from '../../lib/db.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import { haversineM } from '../../lib/geo.js';
import { bus, riderChannel } from '../../lib/bus.js';
import { m } from '../../lib/metrics.js';
import { config } from '../../config.js';
import { enqueue } from '../queue/jobs.js';
import { addActiveOrder, lastSeenMs, nearbyOnlineRiders, removeActiveOrder } from '../riders/locationStore.js';
import { surgeFactor } from './surge.js';
import { addEvent, etaFor, type OrderRow } from '../orders/service.js';

// HOW DOUBLE ASSIGNMENT IS PREVENTED (four layers):
//  1. Offers go out one at a time per order: partial unique index offers(order_id) WHERE PENDING.
//  2. Accept runs in one transaction that locks the order row, then the rider row (always in that
//     order, so no deadlocks), and re-checks: offer PENDING and not expired, order READY with no
//     rider, rider active_orders < capacity.
//  3. Rider capacity is taken with a conditional UPDATE ... WHERE active_orders < capacity.
//  4. The schema refuses bad states anyway: unique index offers(order_id) WHERE ACCEPTED, and
//     CHECK (active_orders <= capacity) on riders.

export type DispatchResult = 'offered' | 'not_needed' | 'no_rider';

interface Candidate {
  riderId: string;
  distanceM: number;
  score: number;
  batched: boolean;
}

export { surgeFactor, type Surge } from './surge.js';

async function findCandidates(order: OrderRow): Promise<Candidate[]> {
  const surge = await surgeFactor({ lat: order.pickup_lat, lng: order.pickup_lng });
  const radii = [...config.dispatchRadiiM];
  if (surge.surging) radii.push(Math.max(...radii) * 1.5); // surge: look further before giving up

  for (const radius of radii) {
    const nearby = await nearbyOnlineRiders(order.pickup_lat, order.pickup_lng, radius);
    if (!nearby.length) continue;
    const ids = nearby.map((n) => n.riderId);

    // Capacity + "declined this order recently" in one query. Pending offers count against
    // capacity so a 2-slot rider is never holding 3 live offers.
    const { rows } = await pool.query(
      `SELECT r.id, r.capacity, r.active_orders,
              (SELECT count(*) FROM offers o WHERE o.rider_id = r.id AND o.status = 'PENDING')::int AS pending,
              EXISTS (SELECT 1 FROM offers o WHERE o.rider_id = r.id AND o.order_id = $2
                        AND o.status IN ('EXPIRED', 'REJECTED') AND o.created_at > now() - interval '2 minutes') AS declined
         FROM riders r WHERE r.id = ANY($1::uuid[])`,
      [ids, order.id],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));

    // Batching: a rider already carrying a not-yet-picked-up order from (almost) the same
    // restaurant, going roughly the same way, gets a big score bonus.
    const batchable = new Set<string>();
    if (config.batchingEnabled) {
      const { rows: carrying } = await pool.query(
        `SELECT rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng FROM orders
          WHERE rider_id = ANY($1::uuid[]) AND status = 'READY'`,
        [ids],
      );
      for (const c of carrying) {
        const samePickup = haversineM({ lat: c.pickup_lat, lng: c.pickup_lng }, { lat: order.pickup_lat, lng: order.pickup_lng }) < 300;
        const sameWay = haversineM({ lat: c.dropoff_lat, lng: c.dropoff_lng }, { lat: order.dropoff_lat, lng: order.dropoff_lng }) < 2000;
        if (samePickup && sameWay) batchable.add(c.rider_id);
      }
    }

    const candidates = nearby
      .filter((n) => {
        const r = byId.get(n.riderId);
        return r && !r.declined && r.active_orders + r.pending < r.capacity;
      })
      .map((n) => {
        const batched = batchable.has(n.riderId);
        return { riderId: n.riderId, distanceM: n.distanceM, batched, score: n.distanceM - (batched ? 2000 : 0) };
      })
      .sort((a, b) => a.score - b.score);
    if (candidates.length) return candidates;
  }
  return [];
}

/** Atomically create one offer for (order, rider). Returns false if the rider just filled up. */
async function tryCreateOffer(
  orderId: string,
  cand: Candidate,
): Promise<{ result: 'created'; offer: { id: string; expires_at: Date } } | { result: 'rider_full' | 'order_gone' }> {
  return tx(async (c) => {
    const { rows: o } = await c.query('SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!o[0] || o[0].status !== 'READY' || o[0].rider_id) return { result: 'order_gone' };
    const { rowCount: hasPending } = await c.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    if (hasPending) return { result: 'order_gone' };

    // Lock the rider row FIRST, then count pending offers in a SEPARATE statement.
    // Under READ COMMITTED a subquery inside the locking SELECT would use the snapshot taken
    // before we waited for the lock, so it could miss an offer another worker just committed.
    const { rows: r } = await c.query('SELECT capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE', [cand.riderId]);
    if (!r[0]) return { result: 'rider_full' };
    const { rows: p } = await c.query(`SELECT count(*)::int AS n FROM offers WHERE rider_id = $1 AND status = 'PENDING'`, [cand.riderId]);
    if (r[0].active_orders + p[0].n >= r[0].capacity) return { result: 'rider_full' };

    const { rows: offer } = await c.query(
      `INSERT INTO offers (order_id, rider_id, distance_m, batched, expires_at)
       VALUES ($1, $2, $3, $4, now() + ($5::int * interval '1 second')) RETURNING id, expires_at`,
      [orderId, cand.riderId, Math.round(cand.distanceM), cand.batched, config.offerTtlSeconds],
    );
    // The timeout is a durable job too: survives a crash/redeploy between offer and expiry.
    await enqueue(c, 'offer_timeout', { offer_id: offer[0].id }, {
      runAt: new Date(new Date(offer[0].expires_at).getTime() + 200),
      dedupeKey: `offer_timeout:${offer[0].id}`,
    });
    await c.query('UPDATE orders SET dispatch_attempts = dispatch_attempts + 1 WHERE id = $1', [orderId]);
    await addEvent(c, orderId, 'OFFERED', { rider_id: cand.riderId, offer_id: offer[0].id, distance_m: Math.round(cand.distanceM), batched: cand.batched });
    return { result: 'created', offer: offer[0] };
  });
}

/** Worker entry point for a `dispatch` job. */
export async function runDispatch(orderId: string): Promise<DispatchResult> {
  const { rows } = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const order = rows[0];
  if (!order || order.status !== 'READY' || order.rider_id) return 'not_needed';
  const { rowCount: pending } = await pool.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
  if (pending) return 'not_needed'; // an offer is live; its timeout job will re-dispatch

  for (const cand of await findCandidates(order)) {
    const r = await tryCreateOffer(orderId, cand);
    if (r.result === 'created') {
      m.offersCreated({ batched: cand.batched });
      // Push to the rider's offer stream (after COMMIT, so the offer is visible when they accept).
      bus.publish(riderChannel(cand.riderId), {
        type: 'offer',
        data: offerPayload({ ...order, offer_id: r.offer.id, expires_at: r.offer.expires_at, distance_m: Math.round(cand.distanceM), batched: cand.batched }),
      });
      return 'offered';
    }
    if (r.result === 'order_gone') return 'not_needed';
    // rider_full: someone else's offer filled this rider between query and lock; try the next
  }
  m.dispatchNoRider();
  return 'no_rider';
}

/** Worker entry point for `offer_timeout`: expire if still pending and move to the next rider. */
export async function expireOffer(offerId: string) {
  const expired = await tx(async (c) => {
    const { rows } = await c.query(
      `UPDATE offers SET status = 'EXPIRED', responded_at = now()
        WHERE id = $1 AND status = 'PENDING' AND expires_at <= now() RETURNING order_id, rider_id`,
      [offerId],
    );
    if (!rows[0]) return null; // already accepted / rejected / cancelled: nothing to do
    await addEvent(c, rows[0].order_id, 'OFFER_EXPIRED', { offer_id: offerId, rider_id: rows[0].rider_id });
    await enqueue(c, 'dispatch', { order_id: rows[0].order_id }, { dedupeKey: `dispatch:${rows[0].order_id}` });
    return rows[0] as { order_id: string; rider_id: string };
  });
  if (expired) {
    m.offersExpired();
    bus.publish(riderChannel(expired.rider_id), { type: 'offer_closed', data: { offer_id: offerId, order_id: expired.order_id, reason: 'expired' } });
  }
}

export async function listOffers(riderId: string) {
  const { rows } = await pool.query(
    `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_m, f.batched,
            o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.total
       FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
      ORDER BY f.created_at`,
    [riderId],
  );
  return rows.map(offerPayload);
}

/** One offer as riders see it (offers list and the offer stream use the same shape). */
function offerPayload(r: {
  offer_id: string; order_id?: string; id?: string; expires_at: Date; distance_m: number; batched: boolean;
  pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number; total: number;
}) {
  return {
    offer_id: r.offer_id,
    order_id: r.order_id ?? r.id!,
    expires_at: r.expires_at,
    distance_m: r.distance_m,
    batched: r.batched,
    pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
    dropoff: { lat: r.dropoff_lat, lng: r.dropoff_lng },
    total: r.total,
  };
}

/**
 * Rider accepts an offer. Every check happens under row locks in one transaction.
 * Late accept (after expires_at) -> 409 OFFER_EXPIRED, and the order moves on to the next rider.
 */
export async function acceptOffer(riderId: string, offerId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(offerId)) throw notFound('offer');
  const result = await tx(async (c) => {
    const { rows: pre } = await c.query('SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
    if (!pre[0]) throw notFound('offer');
    const orderId: string = pre[0].order_id;

    // Lock order FIRST, then offer, then rider (same order everywhere).
    const { rows: o } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const { rows: f } = await c.query(
      'SELECT status, expires_at, expires_at <= now() AS expired FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
    );
    const offer = f[0];

    if (offer.status !== 'PENDING') {
      return { error: conflict(offer.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_PENDING', `Offer is ${offer.status.toLowerCase()}`, { offer_status: offer.status }) };
    }
    if (offer.expired) {
      // Timer job has not run yet but the deadline has passed: expire it here and re-dispatch.
      await c.query(`UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1`, [offerId]);
      await addEvent(c, orderId, 'OFFER_EXPIRED', { offer_id: offerId, rider_id: riderId, late_accept: true });
      await enqueue(c, 'dispatch', { order_id: orderId }, { dedupeKey: `dispatch:${orderId}` });
      return { error: conflict('OFFER_EXPIRED', 'Offer expired before it was accepted; it has moved to another rider'), lateExpired: true };
    }
    if (o[0].status !== 'READY' || o[0].rider_id) {
      await c.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE id = $1`, [offerId]);
      return { error: conflict('ORDER_ALREADY_ASSIGNED', 'Order is no longer available') };
    }
    const cap = await c.query(
      'UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1 AND active_orders < capacity RETURNING active_orders, capacity',
      [riderId],
    );
    if (!cap.rows[0]) {
      await c.query(`UPDATE offers SET status = 'REJECTED', responded_at = now() WHERE id = $1`, [offerId]);
      await enqueue(c, 'dispatch', { order_id: orderId }, { dedupeKey: `dispatch:${orderId}` });
      return { error: conflict('RIDER_AT_CAPACITY', 'You are already carrying your maximum number of orders') };
    }
    await c.query(`UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1`, [offerId]);
    const { rows: up } = await c.query<OrderRow>(
      'UPDATE orders SET rider_id = $2, assigned_at = now(), updated_at = now() WHERE id = $1 RETURNING *',
      [orderId, riderId],
    );
    await addEvent(c, orderId, 'ASSIGNED', { rider_id: riderId, offer_id: offerId });
    return { order: up[0], rider: cap.rows[0] };
  });

  // Errors that still need their side effects committed (expiry, re-dispatch) are thrown after COMMIT.
  if ('error' in result) {
    const err = result.error as AppError;
    m.acceptConflicts({ code: err.code });
    if (err.code === 'OFFER_EXPIRED' && result.lateExpired) m.offersExpired();
    throw err;
  }
  m.offersAccepted();
  if (result.order!.ready_at) m.timeToAssign((Date.now() - new Date(result.order!.ready_at).getTime()) / 1000);
  await addActiveOrder(riderId, result.order!.id);
  const eta = await etaFor(result.order!);
  bus.publish(result.order!.id, { type: 'status', data: { order_id: result.order!.id, status: result.order!.status, rider_id: riderId, assigned: true, eta } });
  return { order: result.order!, eta, rider_load: result.rider };
}

export async function rejectOffer(riderId: string, offerId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(offerId)) throw notFound('offer');
  const out = await tx(async (c) => {
    const { rows } = await c.query(
      `UPDATE offers SET status = 'REJECTED', responded_at = now()
        WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' RETURNING order_id`,
      [offerId, riderId],
    );
    if (!rows[0]) throw conflict('OFFER_NOT_PENDING', 'Offer is not pending');
    await addEvent(c, rows[0].order_id, 'OFFER_REJECTED', { offer_id: offerId, rider_id: riderId });
    await enqueue(c, 'dispatch', { order_id: rows[0].order_id }, { dedupeKey: `dispatch:${rows[0].order_id}` });
    return { offer_id: offerId, order_id: rows[0].order_id as string, status: 'REJECTED' };
  });
  m.offersRejected();
  bus.publish(riderChannel(riderId), { type: 'offer_closed', data: { offer_id: offerId, order_id: out.order_id, reason: 'rejected' } });
  return { offer_id: out.offer_id, status: out.status };
}

/** Safety net: any READY order with no rider, no live offer and no queued job gets a dispatch job. */
export async function reconcile() {
  const { rows } = await pool.query(
    `SELECT o.id FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.dedupe_key = 'dispatch:' || o.id::text)
      LIMIT 200`,
  );
  for (const r of rows) await enqueue(pool, 'dispatch', { order_id: r.id }, { dedupeKey: `dispatch:${r.id}` });
  return rows.length;
}

/**
 * Lost-rider recovery. A rider who accepted an order but has sent no ping for RIDER_LOST_SECONDS
 * (and has not picked the food up) loses it: the assignment is undone and the order goes back to
 * dispatch. After PICKED_UP the food is with the rider, so we never take it back; ops sees
 * RIDER_SIGNAL_LOST in the delay report instead.
 * Runs on the worker's 15 s timer. Same lock order as everywhere else: order, then rider.
 */
export async function releaseLostRiders(): Promise<number> {
  if (!config.reassignLostRiders) return 0;
  const { rows } = await pool.query<{ id: string; rider_id: string }>(
    `SELECT id, rider_id FROM orders
      WHERE status = 'READY' AND rider_id IS NOT NULL
        AND assigned_at < now() - make_interval(secs => $1)
      LIMIT 500`,
    [config.riderLostSeconds],
  );
  if (!rows.length) return 0;
  const seen = await lastSeenMs([...new Set(rows.map((r) => r.rider_id))]);
  const cutoff = Date.now() - config.riderLostSeconds * 1000;
  let released = 0;
  for (const r of rows) {
    if ((seen.get(r.rider_id) ?? 0) >= cutoff) continue;
    if (await releaseOrder(r.id, r.rider_id)) released++;
  }
  return released;
}

async function releaseOrder(orderId: string, riderId: string): Promise<boolean> {
  const out = await tx(async (c) => {
    const { rows: o } = await c.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!o[0] || o[0].status !== 'READY' || o[0].rider_id !== riderId) return null; // picked up / moved on meanwhile
    // Re-check under the lock: the rider may have pinged since we looked.
    const last = (await lastSeenMs([riderId])).get(riderId) ?? 0;
    if (last >= Date.now() - config.riderLostSeconds * 1000) return null;

    await c.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'ACCEPTED'`, [orderId]);
    await c.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1', [riderId]);
    const { rows: up } = await c.query<OrderRow>(
      'UPDATE orders SET rider_id = NULL, assigned_at = NULL, updated_at = now() WHERE id = $1 RETURNING *',
      [orderId],
    );
    const silent = last ? Math.round((Date.now() - last) / 1000) : null;
    await addEvent(c, orderId, 'RIDER_LOST', { rider_id: riderId, silent_seconds: silent });
    await enqueue(c, 'dispatch', { order_id: orderId }, { dedupeKey: `dispatch:${orderId}` });
    return up[0];
  });
  if (!out) return false;
  m.ridersReassigned();
  await removeActiveOrder(riderId, orderId);
  bus.publish(riderChannel(riderId), { type: 'order_revoked', data: { order_id: orderId, reason: 'rider_lost' } });
  bus.publish(orderId, {
    type: 'status',
    data: { order_id: orderId, status: out.status, rider_id: null, reassigning: true, reason: 'Your rider lost signal; finding you a new rider', eta: await etaFor(out) },
  });
  return true;
}
