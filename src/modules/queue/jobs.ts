import type { Db } from '../../lib/db.js';
import { pool } from '../../lib/db.js';

// A Postgres-backed job queue.
// Why Postgres and not Redis/BullMQ: the job is inserted in the SAME transaction as the
// state change that causes it (order -> READY, offer -> EXPIRED). If the transaction rolls
// back, the job never exists; if it commits, the job cannot be lost. (Transactional outbox.)

export type JobType = 'dispatch' | 'offer_timeout';

export interface Job {
  id: number;
  type: JobType;
  payload: Record<string, any>;
  attempts: number;
}

/**
 * Enqueue a job. With a dedupe_key, at most one live job per key exists; enqueueing again
 * pulls the run time earlier and, if the job is running right now, flags it to run once more
 * so a trigger that arrives mid-run is never lost.
 */
export async function enqueue(
  db: Db,
  type: JobType,
  payload: Record<string, unknown>,
  opts: { runAt?: Date; delayMs?: number; dedupeKey?: string } = {},
) {
  const runAt = opts.runAt ?? new Date(Date.now() + (opts.delayMs ?? 0));
  if (!opts.dedupeKey) {
    await db.query('INSERT INTO jobs (type, payload, run_at) VALUES ($1, $2, $3)', [type, payload, runAt]);
    return;
  }
  await db.query(
    `INSERT INTO jobs (type, payload, run_at, dedupe_key) VALUES ($1, $2, $3, $4)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO UPDATE
       SET run_at = LEAST(jobs.run_at, EXCLUDED.run_at),
           rerun  = jobs.rerun OR (jobs.locked_until IS NOT NULL AND jobs.locked_until > now()),
           dead   = false`,
    [type, payload, runAt, opts.dedupeKey],
  );
}

/** Claim up to `limit` due jobs. SKIP LOCKED lets many workers poll without blocking each other. */
export async function claim(limit: number): Promise<Job[]> {
  const { rows } = await pool.query(
    `UPDATE jobs SET locked_until = now() + interval '30 seconds', attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM jobs
       WHERE NOT dead AND run_at <= now() AND (locked_until IS NULL OR locked_until < now())
       ORDER BY run_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, type, payload, attempts`,
    [limit],
  );
  return rows;
}

/** Done: delete, unless someone re-triggered it while it ran (then run again now). */
export async function complete(id: number) {
  const del = await pool.query('DELETE FROM jobs WHERE id = $1 AND NOT rerun', [id]);
  if (del.rowCount === 0) {
    await pool.query(
      'UPDATE jobs SET rerun = false, locked_until = NULL, run_at = now(), attempts = 0 WHERE id = $1',
      [id],
    );
  }
}

/** Run the same job again later (e.g. no rider free yet). */
export async function reschedule(id: number, delayMs: number) {
  await pool.query(
    `UPDATE jobs SET locked_until = NULL, rerun = false, attempts = 0,
       run_at = now() + ($2::int * interval '1 millisecond') WHERE id = $1`,
    [id, delayMs],
  );
}

/** Failed with an error: exponential backoff, dead-letter after 5 attempts. */
export async function fail(job: Job, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  const dead = job.attempts >= 5;
  await pool.query(
    `UPDATE jobs SET locked_until = NULL, last_error = $2, dead = $3,
       run_at = now() + ($4::int * interval '1 millisecond') WHERE id = $1`,
    [job.id, msg.slice(0, 500), dead, Math.min(30000, 500 * 2 ** job.attempts)],
  );
}
