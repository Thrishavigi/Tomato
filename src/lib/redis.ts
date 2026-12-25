import { Redis } from 'ioredis';
import { config } from '../config.js';

export const redis = new Redis(config.redisUrl, {
  maxRetriesPerRequest: 3,
  // Upstash (rediss://) needs TLS; ioredis enables it from the URL scheme.
  lazyConnect: false,
});

// Key names in one place.
export const keys = {
  geo: 'riders:geo', // GEO set: member = riderId
  seen: 'riders:seen', // ZSET: member = riderId, score = last ping (ms)
  loc: (riderId: string) => `rider:${riderId}:loc`, // HASH: lat,lng,speed,heading,ts
  riderOrders: (riderId: string) => `rider:${riderId}:orders`, // SET of active order ids
  pings: (riderId: string) => `rider:${riderId}:pings`, // counter for the ping-rate guard (expires each window)
};
