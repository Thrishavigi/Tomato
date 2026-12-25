import pg from 'pg';
import { config } from '../config.js';

// numeric columns (money) come back as strings by default; parse to number.
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
// bigint (count(*), bigserial)
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

// Hosted Postgres (Neon) needs TLS; local does not. We take the TLS decision from the URL and
// then strip the libpq-style params, so pg's changing interpretation of sslmode can't override it.
const dbUrl = new URL(config.databaseUrl);
const wantsTls = dbUrl.searchParams.has('sslmode') || dbUrl.hostname.endsWith('neon.tech');
dbUrl.searchParams.delete('sslmode');
dbUrl.searchParams.delete('channel_binding');

export const pool = new pg.Pool({
  connectionString: dbUrl.toString(),
  max: config.pgPoolMax,
  ssl: wantsTls ? { rejectUnauthorized: true } : undefined, // verify the server certificate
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
