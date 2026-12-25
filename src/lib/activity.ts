import { config } from '../config.js';

// Free-tier friendliness: when nobody has called the API for IDLE_PAUSE_MS, the in-process
// worker stops polling Postgres/Redis (so Neon can scale to zero and Upstash commands are not
// burned). The next API request wakes it within a second. Offer expiry is checked against
// the database clock, so pausing never lets a stale offer be accepted.
// Disabled (0) when the worker runs as its own process and cannot see API traffic.

let lastActivity = Date.now();

export function touch() {
  lastActivity = Date.now();
}

export function isIdle(): boolean {
  const pauseMs = config.role === 'all' ? config.idlePauseMs : 0;
  return pauseMs > 0 && Date.now() - lastActivity > pauseMs;
}
