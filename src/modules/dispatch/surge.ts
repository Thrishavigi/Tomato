import { pool } from '../../lib/db.js';
import { config } from '../../config.js';
import { nearbyOnlineRiders, onlineCount } from '../riders/locationStore.js';

export interface Surge {
  scope: 'zone' | 'city';
  radius_m?: number;
  waiting: number;
  online: number;
  factor: number;
  surging: boolean;
}

/**
 * Surge = orders waiting for a rider per online rider.
 * With a point it is measured in a zone around it (SURGE_ZONE_M), so a backlog in one part of the
 * city does not widen searches everywhere else; without one it is city-wide (ops overview).
 */
export async function surgeFactor(at?: { lat: number; lng: number }): Promise<Surge> {
  let waiting: number;
  let online: number;
  if (at) {
    const r = config.surgeZoneM;
    const dLat = r / 111320;
    const dLng = r / (111320 * Math.cos((at.lat * Math.PI) / 180));
    const [{ rows }, riders] = await Promise.all([
      pool.query(
        `SELECT count(*)::int AS n FROM orders
          WHERE status = 'READY' AND rider_id IS NULL
            AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4`,
        [at.lat - dLat, at.lat + dLat, at.lng - dLng, at.lng + dLng],
      ),
      nearbyOnlineRiders(at.lat, at.lng, r, 1000),
    ]);
    waiting = rows[0].n;
    online = riders.length;
  } else {
    const [{ rows }, n] = await Promise.all([
      pool.query(`SELECT count(*)::int AS n FROM orders WHERE status = 'READY' AND rider_id IS NULL`),
      onlineCount(),
    ]);
    waiting = rows[0].n;
    online = n;
  }
  const factor = Math.round((waiting / Math.max(1, online)) * 100) / 100;
  return {
    scope: at ? 'zone' : 'city',
    ...(at ? { radius_m: config.surgeZoneM } : {}),
    waiting,
    online,
    factor,
    surging: factor > config.surgeThreshold,
  };
}

/**
 * Surge pricing: the delivery fee multiplier for a zone's surge factor. Stepped, not continuous,
 * so a customer sees a stable price and ops can explain it in one sentence.
 */
export function surgeMultiplier(factor: number): number {
  if (factor > 5) return 2;
  if (factor > 3) return 1.5;
  if (factor > config.surgeThreshold) return 1.25;
  return 1;
}

export async function deliveryFeeAt(at: { lat: number; lng: number }) {
  const surge = await surgeFactor(at);
  const multiplier = surgeMultiplier(surge.factor);
  return { surge, multiplier, fee: Math.round(config.baseDeliveryFee * multiplier * 100) / 100 };
}
