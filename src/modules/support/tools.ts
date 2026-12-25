import { pool } from '../../lib/db.js';
import type { AuthUser } from '../../lib/auth.js';
import { haversineM } from '../../lib/geo.js';
import { etaFor, getOrderForUser, listOrdersForUser, timeline, type OrderRow } from '../orders/service.js';
import { getLocation } from '../riders/locationStore.js';
import { classifyDelay, type DelayReport } from './delay.js';

// Tools the support assistant can call. Every tool reads real data and is scoped to the
// asking user (a customer can only ever see their own orders: getOrderForUser enforces it).

export const TOOL_DEFS = [
  {
    name: 'list_my_orders',
    description: "List the asking user's most recent orders (id, status, created_at). Use when no order id was given.",
    input_schema: { type: 'object' as const, properties: {}, additionalProperties: false },
  },
  {
    name: 'get_order_status',
    description: 'Current status, payment status, key timestamps, promised delivery time and live ETA for one order. Call this before stating any status.',
    input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
  },
  {
    name: 'get_rider_location',
    description: "Assigned rider's latest position, seconds since last ping, and distance to the restaurant and to the customer.",
    input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
  },
  {
    name: 'get_order_timeline',
    description: 'Chronological event log of an order (created, paid, offered to riders, offers expired, assigned, status changes).',
    input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
  },
  {
    name: 'classify_delay',
    description: 'Deterministic delay analysis: is the order late vs. the promised time, by how many minutes, and the classified reasons.',
    input_schema: { type: 'object' as const, properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
  },
];

export async function delayReportFor(o: OrderRow): Promise<DelayReport> {
  const [{ rows }, eta, loc] = await Promise.all([
    pool.query(
      `SELECT count(*) FILTER (WHERE status = 'EXPIRED')::int AS expired,
              count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected
         FROM offers WHERE order_id = $1`,
      [o.id],
    ),
    etaFor(o),
    o.rider_id ? getLocation(o.rider_id) : Promise.resolve(null),
  ]);
  return classifyDelay({
    ...o,
    offers_expired: rows[0].expired,
    offers_rejected: rows[0].rejected,
    rider_last_seen_ms: loc ? Date.now() - loc.ts : o.rider_id ? Number.POSITIVE_INFINITY : null,
    eta_seconds: eta?.eta_seconds ?? null,
  });
}

// Pre-formatted local times so the model never has to convert UTC timestamps (it gets that wrong).
const ist = (d: Date | string | null | undefined) =>
  d ? new Date(d).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }) : null;

export async function runTool(user: AuthUser, name: string, input: Record<string, unknown>): Promise<unknown> {
  if (name === 'list_my_orders') {
    const rows = await listOrdersForUser(user, undefined, 5);
    return rows.map((o) => ({ id: o.id, status: o.status, total: o.total, created_at: o.created_at }));
  }
  const orderId = String(input.order_id ?? '');
  const o = await getOrderForUser(user, orderId); // throws 403/404 -> surfaced to the model as a tool error
  switch (name) {
    case 'get_order_status': {
      const eta = await etaFor(o);
      return {
        order_id: o.id,
        status: o.status,
        now_ist: ist(new Date()),
        eta_minutes: eta ? Math.max(1, Math.round(eta.eta_seconds / 60)) : null,
        eta_time_ist: eta ? ist(eta.eta_at) : null,
        promised_time_ist: ist(o.promised_at),
        delivered_time_ist: ist(o.delivered_at),
        payment_status: o.payment_status,
        rider_assigned: !!o.rider_id,
        total: o.total,
        created_at: o.created_at,
        promised_at: o.promised_at,
        eta,
        timestamps: { paid_at: o.paid_at, accepted_at: o.accepted_at, ready_at: o.ready_at, assigned_at: o.assigned_at, picked_up_at: o.picked_up_at, delivered_at: o.delivered_at, cancelled_at: o.cancelled_at },
        cancel_reason: o.cancel_reason,
      };
    }
    case 'get_rider_location': {
      if (!o.rider_id) return { rider_assigned: false };
      const loc = await getLocation(o.rider_id);
      if (!loc) return { rider_assigned: true, location_known: false };
      return {
        rider_assigned: true,
        lat: loc.lat,
        lng: loc.lng,
        seconds_since_ping: Math.round((Date.now() - loc.ts) / 1000),
        distance_to_restaurant_m: Math.round(haversineM(loc, { lat: o.pickup_lat, lng: o.pickup_lng })),
        distance_to_customer_m: Math.round(haversineM(loc, { lat: o.dropoff_lat, lng: o.dropoff_lng })),
      };
    }
    case 'get_order_timeline':
      return (await timeline(o.id)).map((e) => ({ type: e.type, at: e.created_at, ...(e.data?.to ? { to: e.data.to } : {}) }));
    case 'classify_delay': {
      const r = await delayReportFor(o);
      return { ...r, promised_time_ist: ist(r.promised_at) };
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}
