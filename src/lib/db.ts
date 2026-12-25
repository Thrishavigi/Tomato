import pg from 'pg';
import { config } from '../config.js';

// numeric columns (money) come back as strings by default; parse to number.
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
// bigint (count(*), bigserial)
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.pgPoolMax,
  // Neon / hosted Postgres need TLS; local does not.
  ssl: /sslmode=require|neon\.tech/.test(config.databaseUrl) ? { rejectUnauthorized: false } : undefined,
});

export type Db = pg.Pool | pg.PoolClient;

/** Run fn inside BEGIN/COMMIT; ROLLBACK on any throw. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
