import { config } from '../config.js';

export interface LatLng {
  lat: number;
  lng: number;
}

/** Great-circle distance in metres. */
export function haversineM(a: LatLng, b: LatLng): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Random point within radiusM of center (used by seeding and the simulator). */
export function randomNear(center: LatLng, radiusM: number): LatLng {
  const r = radiusM * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  const dLat = (r * Math.cos(t)) / 111320;
  const dLng = (r * Math.sin(t)) / (111320 * Math.cos((center.lat * Math.PI) / 180));
  return { lat: center.lat + dLat, lng: center.lng + dLng };
}

export interface EtaInput {
  status: string;
  pickup: LatLng;
  dropoff: LatLng;
  riderId: string | null;
  acceptedAt: Date | null;
  prepMinutes: number;
  rider?: { lat: number; lng: number; speed?: number | null } | null;
  now?: Date;
}

export interface Eta {
  eta_seconds: number;
  eta_at: string;
  remaining_m: number;
  basis: string;
}

const ASSIGN_BUFFER_S = 120; // typical time to find + reach a rider when none is assigned yet

function travelSeconds(meters: number, speedMps: number) {
  return (meters * config.roadFactor) / speedMps;
}

/**
 * ETA = remaining kitchen time + rider legs, based on where the order is in its lifecycle.
 * Road distance = straight line * ROAD_FACTOR. Speed = rider's reported speed when sane, else city average.
 */
export function computeEta(o: EtaInput): Eta | null {
  const now = o.now ?? new Date();
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return null;

  const reported = o.rider?.speed ?? null;
  const speed = reported && reported > 1.5 && reported < 25 ? reported : config.defaultSpeedMps;
  const legRestToCust = haversineM(o.pickup, o.dropoff);

  let seconds: number;
  let remaining: number;
  let basis: string;

  if (o.status === 'PICKED_UP') {
    remaining = o.rider ? haversineM(o.rider, o.dropoff) : legRestToCust;
    seconds = travelSeconds(remaining, speed);
    basis = o.rider ? 'rider_to_customer' : 'restaurant_to_customer_estimate';
  } else if (o.status === 'READY' && o.riderId) {
    const toRest = o.rider ? haversineM(o.rider, o.pickup) : 0;
    remaining = toRest + legRestToCust;
    seconds = travelSeconds(remaining, speed) + 60; // +1 min handover at the counter
    basis = 'rider_to_restaurant_to_customer';
  } else {
    // PLACED / ACCEPTED / READY without rider
    let prepLeft = 0;
    if (o.status === 'PLACED') prepLeft = o.prepMinutes * 60 + 120; // waiting for payment/acceptance
    if (o.status === 'ACCEPTED') {
      const start = o.acceptedAt ?? now;
      prepLeft = Math.max(0, (start.getTime() + o.prepMinutes * 60000 - now.getTime()) / 1000);
    }
    remaining = legRestToCust;
    seconds = prepLeft + ASSIGN_BUFFER_S + travelSeconds(remaining, speed);
    basis = 'kitchen_and_assignment_estimate';
  }

  seconds = Math.round(seconds);
  return {
    eta_seconds: seconds,
    eta_at: new Date(now.getTime() + seconds * 1000).toISOString(),
    remaining_m: Math.round(remaining),
    basis,
  };
}
