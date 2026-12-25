import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../lib/db.js';
import { config } from '../config.js';
import { hashPassword } from '../lib/auth.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export async function migrate() {
  const sql = fs.readFileSync(path.join(here, 'schema.sql'), 'utf8');
  // Transaction-scoped advisory lock so two booting instances do not run DDL at the same time.
  // (xact lock, not session lock: works behind Neon's PgBouncer in transaction mode.)
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(424242)');
    await c.query(sql);
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

// Demo accounts documented in the README ("test logins"). Center: Bengaluru MG Road.
export const DEMO_CENTER = { lat: 12.9756, lng: 77.6057 };

export async function seedDemo() {
  const users: Array<{ role: string; name: string; email: string; password: string }> = [
    { role: 'admin', name: 'Ops Admin', email: config.adminEmail, password: config.adminPassword },
    { role: 'customer', name: 'Demo Customer', email: 'customer@tomato.dev', password: 'Password@123' },
    { role: 'restaurant', name: 'Demo Biryani House', email: 'restaurant@tomato.dev', password: 'Password@123' },
    { role: 'rider', name: 'Demo Rider', email: 'rider@tomato.dev', password: 'Password@123' },
  ];
  for (const u of users) {
    const { rows } = await pool.query(
      `INSERT INTO users (role, name, email, password_hash) VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [u.role, u.name, u.email, hashPassword(u.password)],
    );
    if (!rows[0]) continue; // already seeded
    const id = rows[0].id;
    if (u.role === 'restaurant') {
      await pool.query('INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)', [
        id, u.name, DEMO_CENTER.lat, DEMO_CENTER.lng,
      ]);
    } else if (u.role === 'customer') {
      await pool.query('INSERT INTO customers (id, lat, lng) VALUES ($1, $2, $3)', [id, 12.9352, 77.6245]); // Koramangala
    } else if (u.role === 'rider') {
      await pool.query('INSERT INTO riders (id, capacity) VALUES ($1, 2)', [id]);
    }
  }
}
