import { redis, keys } from '../../lib/redis.js';
import { pool } from '../../lib/db.js';
import { config } from '../../config.js';

// Rider locations live only in Redis:
//   riders:geo   GEO set   -> GEOSEARCH nearest riders in O(log N + M)
//   riders:seen  ZSET      -> score = last ping time; range query finds silent riders
//   rider:<id>:loc HASH    -> latest lat/lng/speed/heading for tracking + ETA
// One ping = one round trip (a Lua script), no Postgres write. 100k riders pinging every 5 s
// is ~20k writes/s, which a single Redis handles; beyond that, shard by city/geohash.

export interface RiderLocation {
  lat: number;
  lng: number;
  speed: number | null;
  heading: number | null;
  ts: number;
}

// One ping = one round trip: a Lua script runs the rate guard and all the writes atomically
// inside Redis. (All keys are per-rider or global; on Redis Cluster they would need a hash tag.)
const PING_SCRIPT = `
if ARGV[6] ~= '0' then
  local n = redis.call('INCR', KEYS[5])
  if n == 1 then redis.call('PEXPIRE', KEYS[5], ARGV[7]) end
  if n > tonumber(ARGV[6]) then return {-1, redis.call('PTTL', KEYS[5])} end
end
redis.call('GEOADD', KEYS[1], ARGV[1], ARGV[2], ARGV[8])
local added = redis.call('ZADD', KEYS[2], ARGV[5], ARGV[8])
redis.call('HSET', KEYS[3], 'lat', ARGV[2], 'lng', ARGV[1], 'speed', ARGV[3], 'heading', ARGV[4], 'ts', ARGV[5])
redis.call('EXPIRE', KEYS[3], 3600)
return {added, redis.call('SMEMBERS', KEYS[4])}
`;

export type PingResult =
  | { throttled: false; activeOrderIds: string[]; cameOnline: boolean }
  | { throttled: true; retryAfterMs: number };

export async function recordPing(
  riderId: string,
  p: { lat: number; lng: number; speed?: number | null; heading?: number | null },
  opts: { guard?: boolean } = {},
): Promise<PingResult> {
  const now = Date.now();
  const res = (await redis.eval(
    PING_SCRIPT,
    5,
    keys.geo, keys.seen, keys.loc(riderId), keys.riderOrders(riderId), keys.pings(riderId),
    p.lng, p.lat, p.speed ?? '', p.heading ?? '', now, opts.guard === false ? 0 : config.pingMaxPerWindow, config.pingWindowMs, riderId,
  )) as [number, string[] | number];

  if (res[0] === -1) return { throttled: true, retryAfterMs: Math.max(0, Number(res[1])) };
  const cameOnline = res[0] === 1; // ZADD returned 1: the rider was not in the set (= was offline)
  const activeOrderIds = (res[1] as string[]) ?? [];
  if (cameOnline) {
    // Only the offline->online edge touches Postgres, not every ping.
    await pool.query('UPDATE riders SET is_online = true, last_seen_at = now() WHERE id = $1', [riderId]);
  }
  return { throttled: false, activeOrderIds, cameOnline };
}

/** Last ping time (ms) per rider, from the location hash (kept 1 h, unlike the 60 s online set). */
export async function lastSeenMs(riderIds: string[]): Promise<Map<string, number>> {
  if (!riderIds.length) return new Map();
  const p = redis.pipeline();
  riderIds.forEach((id) => p.hget(keys.loc(id), 'ts'));
  const res = (await p.exec()) ?? [];
  return new Map(riderIds.map((id, i) => [id, Number(res[i]?.[1] ?? 0)]));
}

/** Position of the rider who pinged most recently (where the action is), for centring the ops map. */
export async function latestPingPosition(): Promise<{ lat: number; lng: number } | null> {
  const [id] = await redis.zrevrange(keys.seen, 0, 0);
  if (!id) return null;
  const [pos] = (await redis.geopos(keys.geo, id)) as Array<[string, string] | null>;
  return pos ? { lat: Number(pos[1]), lng: Number(pos[0]) } : null;
}

/** Online riders with positions, for the ops map. */
export async function onlineRidersNear(lat: number, lng: number, radiusM: number, count = 1000) {
  const raw = (await redis.call(
    'GEOSEARCH', keys.geo, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', count, 'WITHCOORD',
  )) as Array<[string, [string, string]]>;
  return raw.map(([id, [lo, la]]) => ({ rider_id: id, lat: Number(la), lng: Number(lo) }));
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
