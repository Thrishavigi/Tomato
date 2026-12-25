import { pool } from '../../lib/db.js';
import { bus } from '../../lib/bus.js';
import { computeEta } from '../../lib/geo.js';
import type { OrderRow } from '../orders/service.js';

// Called on every rider ping. Fast path: if nobody is watching any of the rider's orders,
// it returns without touching the database.

const cache = new Map<string, { row: OrderRow; at: number }>();
const CACHE_MS = 3000;

async function cachedOrder(id: string): Promise<OrderRow | null> {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.row;
  const { rows } = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [id]);
  if (!rows[0]) return null;
  cache.set(id, { row: rows[0], at: Date.now() });
  if (cache.size > 5000) cache.delete(cache.keys().next().value!);
  return rows[0];
}

export async function publishRiderLocation(
  riderId: string,
  loc: { lat: number; lng: number; speed?: number | null; heading?: number | null },
  orderIds: string[],
) {
  for (const orderId of orderIds) {
    if (!bus.hasSubscribers(orderId)) continue;
    const o = await cachedOrder(orderId);
    if (!o || o.rider_id !== riderId) continue;
    const eta = computeEta({
      status: o.status,
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
      dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
      riderId,
      acceptedAt: o.accepted_at,
      prepMinutes: o.prep_minutes,
      rider: loc,
    });
    bus.publish(orderId, {
      type: 'location',
      data: { order_id: orderId, status: o.status, rider_id: riderId, lat: loc.lat, lng: loc.lng, heading: loc.heading ?? null, speed: loc.speed ?? null, eta, at: new Date().toISOString() },
    });
  }
}

export function invalidateOrder(id: string) {
  cache.delete(id);
}
