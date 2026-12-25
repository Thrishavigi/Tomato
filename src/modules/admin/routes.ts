import type { FastifyInstance } from 'fastify';
import { pool } from '../../lib/db.js';
import { bearerSecurity, requireRole } from '../../lib/auth.js';
import { bus } from '../../lib/bus.js';
import { surgeFactor } from '../dispatch/service.js';
import { delayReportFor } from '../support/tools.js';
import type { OrderRow } from '../orders/service.js';
import { latestPingPosition, onlineRidersNear } from '../riders/locationStore.js';
import { surgeMultiplier } from '../dispatch/surge.js';

// What ops should do about each delay class.
const ACTION: Record<string, string> = {
  PAYMENT_PENDING: 'check payment provider',
  RESTAURANT_ACCEPT_DELAY: 'call the restaurant',
  KITCHEN_PREP_DELAY: 'ask the kitchen for a new ready time',
  NO_RIDER_AVAILABLE: 'add riders / raise surge in this zone',
  RIDERS_DECLINING: 'check offer distance or boost the payout',
  RIDER_PICKUP_DELAY: 'contact the rider',
  RIDER_SIGNAL_LOST: 'contact the rider, check the app',
  IN_TRANSIT_DELAY: 'update the customer ETA',
};

export async function adminRoutes(app: FastifyInstance) {
  const admin = { preHandler: requireRole('admin') };

  app.get<{ Querystring: { lat?: number; lng?: number } }>('/api/admin/stats', {
    ...admin,
    schema: {
      tags: ['admin'],
      summary: 'Live ops numbers + surge',
      description: 'Pass lat & lng to also get the surge of the zone around that point (the value dispatch uses).',
      security: bearerSecurity,
      querystring: {
        type: 'object',
        properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
      },
    },
  }, async (req) => {
    const { lat, lng } = req.query;
    const [{ rows: byStatus }, { rows: riders }, { rows: jobs }, surge] = await Promise.all([
      pool.query('SELECT status, count(*)::int AS n FROM orders GROUP BY status'),
      pool.query('SELECT count(*)::int AS total, sum(active_orders)::int AS carrying FROM riders'),
      pool.query('SELECT type, count(*)::int AS n, count(*) FILTER (WHERE dead)::int AS dead FROM jobs GROUP BY type'),
      surgeFactor(),
    ]);
    return {
      orders: Object.fromEntries(byStatus.map((r) => [r.status, r.n])),
      riders: { ...riders[0], online: surge.online },
      queue: jobs,
      surge,
      ...(lat !== undefined && lng !== undefined ? { zone_surge: await surgeFactor({ lat, lng }) } : {}),
      sse_subscribers: bus.subscriberCount(),
    };
  });

  // Proves the dispatch invariants hold. Every number here must be 0.
  app.get('/api/admin/integrity', { ...admin, schema: { tags: ['admin'], summary: 'Dispatch invariant check (all counts must be 0)', security: bearerSecurity } }, async () => {
    const { rows } = await pool.query(`
      SELECT
        (SELECT count(*) FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x)::int AS orders_with_multiple_accepted_offers,
        (SELECT count(*) FROM riders WHERE active_orders > capacity)::int AS riders_over_capacity,
        (SELECT count(*) FROM riders r WHERE r.active_orders <>
           (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')))::int AS riders_with_wrong_load,
        (SELECT count(*) FROM orders o WHERE o.rider_id IS NOT NULL AND NOT EXISTS
           (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.rider_id = o.rider_id AND f.status = 'ACCEPTED'))::int AS orders_rider_without_accepted_offer
    `);
    const r = rows[0];
    return { ok: Object.values(r).every((v) => v === 0), ...r };
  });

  // Ops view: every active order that is late or at risk, with a classified reason.
  app.get('/api/admin/delays', { ...admin, schema: { tags: ['admin'], summary: 'Active late orders with classified delay reasons', security: bearerSecurity } }, async () => {
    const { rows } = await pool.query<OrderRow>(
      `SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY created_at LIMIT 500`,
    );
    const reports = await Promise.all(rows.map(async (o) => ({ order_id: o.id, status: o.status, ...(await delayReportFor(o)) })));
    const flagged = reports
      .filter((r) => r.is_late || r.reasons.length)
      .sort((a, b) => b.minutes_late - a.minutes_late); // worst first
    const by_reason: Record<string, number> = {};
    for (const r of flagged) for (const x of r.reasons) by_reason[x.code] = (by_reason[x.code] ?? 0) + 1;
    const late = flagged.filter((r) => r.is_late).length;
    const top = Object.entries(by_reason).sort((a, b) => b[1] - a[1]);
    const summary = flagged.length
      ? `${flagged.length} of ${rows.length} active orders need attention (${late} late). ` +
        `Top causes: ${top.slice(0, 3).map(([code, n]) => `${code} ×${n} (${ACTION[code] ?? 'investigate'})`).join('; ')}.`
      : `All ${rows.length} active orders are on track.`;
    return { summary, active_orders: rows.length, flagged: flagged.length, late, by_reason, orders: flagged };
  });

  // Feeds the live ops map (/demo/ops.html): riders and active orders around a point, plus zone surge.
  app.get<{ Querystring: { lat?: number; lng?: number; radius_m?: number } }>('/api/admin/live', {
    ...admin,
    schema: {
      tags: ['admin'],
      summary: 'Live map data: online riders, active orders and surge around a point',
      description: 'Without lat/lng it centres on the rider who pinged most recently (else the newest active order). radius_m defaults to 15000 (max 50000).',
      security: bearerSecurity,
      querystring: {
        type: 'object',
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          radius_m: { type: 'number', minimum: 500, maximum: 50000, default: 15000 },
        },
      },
    },
  }, async (req) => {
    let { lat, lng } = req.query;
    const radius = req.query.radius_m ?? 15000;
    if (lat === undefined || lng === undefined) {
      const latest = await latestPingPosition();
      if (latest) ({ lat, lng } = latest);
    }
    if (lat === undefined || lng === undefined) {
      const { rows } = await pool.query(
        `SELECT pickup_lat, pickup_lng FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY created_at DESC LIMIT 1`,
      );
      lat = rows[0]?.pickup_lat ?? 12.9716;
      lng = rows[0]?.pickup_lng ?? 77.5946;
    }
    const center = { lat: lat!, lng: lng! };
    const dLat = radius / 111320;
    const dLng = radius / (111320 * Math.cos((center.lat * Math.PI) / 180));

    const [riders, { rows: orders }, surge] = await Promise.all([
      onlineRidersNear(center.lat, center.lng, radius),
      pool.query(
        `SELECT id, status, rider_id, payment_status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, promised_at,
                delivery_fee, surge_multiplier, promised_at < now() AS late
           FROM orders
          WHERE status NOT IN ('DELIVERED', 'CANCELLED')
            AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4
          ORDER BY created_at DESC LIMIT 1000`,
        [center.lat - dLat, center.lat + dLat, center.lng - dLng, center.lng + dLng],
      ),
      surgeFactor(center),
    ]);
    const { rows: loads } = riders.length
      ? await pool.query('SELECT id, active_orders, capacity FROM riders WHERE id = ANY($1::uuid[])', [riders.map((r) => r.rider_id)])
      : { rows: [] as Array<{ id: string; active_orders: number; capacity: number }> };
    const load = new Map(loads.map((l) => [l.id, l]));

    return {
      center,
      radius_m: radius,
      surge: { ...surge, delivery_fee_multiplier: surgeMultiplier(surge.factor) },
      riders: riders.map((r) => ({ ...r, active_orders: load.get(r.rider_id)?.active_orders ?? 0, capacity: load.get(r.rider_id)?.capacity ?? 0 })),
      orders: orders.map((o) => ({
        id: o.id,
        status: o.status,
        payment_status: o.payment_status,
        rider_id: o.rider_id,
        late: o.late,
        surge_multiplier: o.surge_multiplier,
        pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
        dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
      })),
    };
  });
}
