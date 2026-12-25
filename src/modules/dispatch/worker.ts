import type { FastifyBaseLogger } from 'fastify';
import { config } from '../../config.js';
import { claim, complete, fail, reschedule, type Job } from '../queue/jobs.js';
import { expireOffer, reconcile, releaseLostRiders, runDispatch } from './service.js';
import { sweepOffline } from '../riders/locationStore.js';
import { isIdle } from '../../lib/activity.js';
import { pruneWebhookDeliveries } from '../payments/routes.js';

// The async dispatch worker. Runs in the same process as the API in our deployment
// (ROLE=all) but shares nothing with it except Postgres/Redis, so `ROLE=worker`
// can run it as N separate processes. Several workers dispatching at once is safe:
// all correctness comes from row locks + constraints, not from a single worker.

let running = false;
const timers: NodeJS.Timeout[] = [];

async function handle(job: Job, log: FastifyBaseLogger) {
  try {
    if (job.type === 'dispatch') {
      const r = await runDispatch(job.payload.order_id);
      if (r === 'no_rider') return reschedule(job.id, config.dispatchRetryMs); // keep trying until a rider frees up
      return complete(job.id);
    }
    if (job.type === 'offer_timeout') {
      await expireOffer(job.payload.offer_id);
      return complete(job.id);
    }
    log.warn({ job }, 'unknown job type');
    return complete(job.id);
  } catch (err) {
    log.error({ err, jobId: job.id, type: job.type }, 'job failed');
    return fail(job, err);
  }
}

async function loop(log: FastifyBaseLogger) {
  while (running) {
    if (isIdle()) {
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    let jobs: Job[] = [];
    try {
      jobs = await claim(config.workerConcurrency);
      // Jobs in a batch run in parallel on purpose: parallel dispatch must be (and is) safe.
      await Promise.all(jobs.map((j) => handle(j, log)));
    } catch (err) {
      log.error({ err }, 'worker loop error');
    }
    if (jobs.length === 0) await new Promise((r) => setTimeout(r, config.workerPollMs));
  }
}

export function startWorker(log: FastifyBaseLogger, loops = 2) {
  if (running) return;
  running = true;
  for (let i = 0; i < loops; i++) void loop(log);

  timers.push(
    setInterval(async () => {
      if (isIdle()) return;
      try {
        const off = await sweepOffline();
        if (off.length) log.info({ count: off.length }, 'riders marked offline');
      } catch (err) {
        log.error({ err }, 'offline sweep failed');
      }
    }, config.sweepIntervalMs),
    setInterval(async () => {
      if (isIdle()) return;
      try {
        const lost = await releaseLostRiders();
        if (lost) log.warn({ count: lost }, 'orders taken back from silent riders and re-dispatched');
        const n = await reconcile();
        if (n) log.warn({ count: n }, 'reconciler re-queued stranded orders');
        await pruneWebhookDeliveries();
      } catch (err) {
        log.error({ err }, 'reconcile failed');
      }
    }, 15000),
  );
  log.info('dispatch worker started');
}

export function stopWorker() {
  running = false;
  timers.forEach(clearInterval);
  timers.length = 0;
}
