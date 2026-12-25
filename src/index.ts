import { buildApp } from './app.js';
import { config } from './config.js';
import { migrate, seedDemo } from './db/migrate.js';
import { startWorker, stopWorker } from './modules/dispatch/worker.js';
import { pool } from './lib/db.js';
import { redis } from './lib/redis.js';

async function main() {
  const app = await buildApp();
  await migrate();
  if (config.seedDemo) await seedDemo();

  if (config.role === 'all' || config.role === 'worker') startWorker(app.log);
  if (config.role === 'all' || config.role === 'api') {
    await app.listen({ port: config.port, host: '0.0.0.0' });
  }

  // Graceful shutdown: stop claiming jobs, finish in-flight requests, close pools.
  const shutdown = async (sig: string) => {
    app.log.info({ sig }, 'shutting down');
    stopWorker();
    await app.close().catch(() => {});
    await pool.end().catch(() => {});
    redis.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('fatal startup error', err);
  process.exit(1);
});
