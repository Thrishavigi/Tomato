import { redis, keys } from '../../lib/redis.js';
import { pool } from '../../lib/db.js';
import { config } from '../../config.js';

// Rider locations live only in Redis:
//   riders:geo   GEO set   -> GEOSEARCH nearest riders in O(log N + M)
//   riders:seen  ZSET      -> score = last ping time; range query finds silent riders
//   rider:<id>:loc HASH    -> latest lat/lng/speed/heading for tracking + ETA
// One ping = one pipelined round trip, no Postgres write. 100k riders pinging every 5 s
// is ~20k writes/s, which a single Redis handles; beyond that, shard by city/geohash.

export interface RiderLocation {
  lat: number;
  lng: number;
  speed: number | null;
  heading: number | null;
  ts: number;
}

export async function recordPing(
  riderId: string,
  p: { lat: number; lng: number; speed?: number | null; heading?: number | null },
): Promise<{ activeOrderIds: string[]; cameOnline: boolean }> {
  const now = Date.now();
  const res = await redis
    .multi()
    .geoadd(keys.geo, p.lng, p.lat, riderId)
    .zadd(keys.seen, now, riderId) // returns 1 if the rider was not in the set (= was offline)
    .hset(keys.loc(riderId), {
      lat: p.lat,
      lng: p.lng,
      speed: p.speed ?? '',
      heading: p.heading ?? '',
      ts: now,
    })
    .expire(keys.loc(riderId), 3600)
    .smembers(keys.riderOrders(riderId))
    .exec();

  const cameOnline = Number(res?.[1]?.[1]) === 1;
  const activeOrderIds = (res?.[4]?.[1] as string[]) ?? [];
  if (cameOnline) {
    // Only the offline->online edge touches Postgres, not every ping.
    await pool.query('UPDATE riders SET is_online = true, last_seen_at = now() WHERE id = $1', [riderId]);
  }
  return { activeOrderIds, cameOnline };
}

export async function getLocation(riderId: string): Promise<RiderLocation | null> {
  const h = await redis.hgetall(keys.loc(riderId));
  if (!h || !h.lat) return null;
  return {
    lat: Number(h.lat),
    lng: Number(h.lng),
    speed: h.speed ? Number(h.speed) : null,
    heading: h.heading ? Number(h.heading) : null,
    ts: Number(h.ts),
  };
}

/** Nearest ONLINE riders within radius, closest first. */
export async function nearbyOnlineRiders(
  lat: number,
  lng: number,
  radiusM: number,
  count = 50,
): Promise<Array<{ riderId: string; distanceM: number }>> {
  const raw = (await redis.call(
    'GEOSEARCH', keys.geo, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count, 'WITHDIST',
  )) as Array<[string, string]>;
  if (!raw.length) return [];
  const ids = raw.map((r) => r[0]);
  // Double-check freshness: the sweeper runs every few seconds, so filter here too.
  const scores = (await redis.call('ZMSCORE', keys.seen, ...ids)) as Array<string | null>;
  const cutoff = Date.now() - config.riderOfflineSeconds * 1000;
  return raw
    .map((r, i) => ({ riderId: r[0], distanceM: Number(r[1]), seen: scores[i] ? Number(scores[i]) : 0 }))
    .filter((r) => r.seen >= cutoff)
    .map(({ riderId, distanceM }) => ({ riderId, distanceM }));
}

/** Riders silent for RIDER_OFFLINE_SECONDS go offline: removed from the GEO set so dispatch skips them. */
export async function sweepOffline(): Promise<string[]> {
  const cutoff = Date.now() - config.riderOfflineSeconds * 1000;
  const stale = await redis.zrangebyscore(keys.seen, '-inf', cutoff);
  if (!stale.length) return [];
  await redis.multi().zrem(keys.seen, ...stale).zrem(keys.geo, ...stale).exec();
  await pool.query('UPDATE riders SET is_online = false WHERE id = ANY($1::uuid[])', [stale]);
  return stale;
}

export async function isOnline(riderId: string): Promise<boolean> {
  const s = await redis.zscore(keys.seen, riderId);
  return !!s && Number(s) >= Date.now() - config.riderOfflineSeconds * 1000;
}

export async function onlineCount(): Promise<number> {
  return redis.zcount(keys.seen, Date.now() - config.riderOfflineSeconds * 1000, '+inf');
}

export async function addActiveOrder(riderId: string, orderId: string) {
  await redis.sadd(keys.riderOrders(riderId), orderId);
}
export async function removeActiveOrder(riderId: string, orderId: string) {
  await redis.srem(keys.riderOrders(riderId), orderId);
}
