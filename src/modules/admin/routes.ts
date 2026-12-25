import type { FastifyInstance } from 'fastify';
import { pool } from '../../lib/db.js';
import { bearerSecurity, requireRole } from '../../lib/auth.js';
import { bus } from '../../lib/bus.js';
import { surgeFactor } from '../dispatch/service.js';
import { delayReportFor } from '../support/tools.js';
import type { OrderRow } from '../orders/service.js';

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
}
