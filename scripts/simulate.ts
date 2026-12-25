/**
 * Load simulator: 100 moving riders + 200 orders (configurable) against any deployment.
 *
 *   BASE_URL=http://localhost:3000 npm run simulate
 *   BASE_URL=https://<your-app>.onrender.com RIDERS=100 ORDERS=300 npm run simulate
 *
 * Riders ping every 5 s while moving, poll offers, accept, ride to the restaurant, pick up,
 * ride to the customer, deliver. Orders are placed with Idempotency-Key, paid through a
 * signed webhook, accepted and marked READY by the restaurant. At the end it prints
 * assignment latency and the server's own integrity check (zero double assignment).
 */
import crypto from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const RIDERS = Number(process.env.RIDERS ?? 100);
const ORDERS = Number(process.env.ORDERS ?? 200);
const RESTAURANTS = Number(process.env.RESTAURANTS ?? 20);
const CUSTOMERS = Number(process.env.CUSTOMERS ?? 60);
const ORDER_WINDOW_S = Number(process.env.ORDER_WINDOW_S ?? 60); // spread order creation over this many seconds
const SPEED_MPS = Number(process.env.SIM_SPEED_MPS ?? 80); // fast-forward riding so the run ends in minutes
const PING_MS = 5000;
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const CENTER = { lat: 12.9716, lng: 77.5946 };

type LatLng = { lat: number; lng: number };
const stats = { http: 0, errors: 0, netRetries: 0, accepted: 0, acceptConflicts: 0, delivered: 0, pings: 0, assignMs: [] as number[] };
const readyAt = new Map<string, number>();

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  stats.http++;
  const init = {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  };
  // Hosting proxies recycle connections (HTTP/2 GOAWAY): retry network-level failures like a real
  // client would. Safe because every write here is idempotent (Idempotency-Key, event ids, state checks).
  let res: Response | undefined;
  for (let attempt = 1; !res; attempt++) {
    try {
      res = await fetch(BASE + path, init);
    } catch (err) {
      stats.netRetries++;
      if (attempt >= 4) throw err;
      await sleep(200 * attempt);
    }
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (res.status >= 500) stats.errors++;
  return { status: res.status, data };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dist = (a: LatLng, b: LatLng) => {
  const dx = (b.lng - a.lng) * 111320 * Math.cos((a.lat * Math.PI) / 180);
  const dy = (b.lat - a.lat) * 111320;
  return Math.hypot(dx, dy);
};
function step(from: LatLng, to: LatLng, meters: number): LatLng {
  const d = dist(from, to);
  if (d <= meters) return { ...to };
  const f = meters / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

async function riderLoop(r: { id: string; token: string }, stopAt: () => boolean) {
  let pos: LatLng = { lat: CENTER.lat + (Math.random() - 0.5) * 0.04, lng: CENTER.lng + (Math.random() - 0.5) * 0.04 };
  const jobs: Array<{ orderId: string; pickup: LatLng; dropoff: LatLng; picked: boolean }> = [];
  let lastPing = 0;
  while (!stopAt()) {
    const now = Date.now();
    // Move toward the current target.
    const job = jobs[0];
    if (job) pos = step(pos, job.picked ? job.dropoff : job.pickup, (SPEED_MPS * 1000) / 1000);
    if (now - lastPing >= PING_MS) {
      lastPing = now;
      stats.pings++;
      await call('POST', `/api/riders/${r.id}/location`, r.token, { lat: pos.lat, lng: pos.lng, speed: 6 });
    }
    // Arrived?
    if (job && !job.picked && dist(pos, job.pickup) < 30) {
      const s = await call('POST', `/api/orders/${job.orderId}/status`, r.token, { status: 'PICKED_UP' });
      if (s.status === 200) job.picked = true; else jobs.shift();
    } else if (job && job.picked && dist(pos, job.dropoff) < 30) {
      const s = await call('POST', `/api/orders/${job.orderId}/status`, r.token, { status: 'DELIVERED' });
      if (s.status === 200) stats.delivered++;
      jobs.shift();
    }
    // Look for offers.
    const off = await call('GET', `/api/riders/${r.id}/offers`, r.token);
    for (const o of off.data?.offers ?? []) {
      const acc = await call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
      if (acc.status === 200) {
        stats.accepted++;
        const t = readyAt.get(o.order_id);
        if (t) stats.assignMs.push(Date.now() - t);
        jobs.push({ orderId: o.order_id, pickup: acc.data.order.pickup, dropoff: acc.data.order.dropoff, picked: false });
      } else stats.acceptConflicts++;
    }
    await sleep(1000);
  }
}

function signedWebhook(orderId: string, amount: number) {
  const raw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  return { raw, sig: `t=${t},v1=${v1}` };
}

async function orderFlow(i: number, customers: any[], restaurants: any[]) {
  const c = customers[i % customers.length];
  const r = restaurants[i % restaurants.length];
  const key = `sim-${crypto.randomUUID()}`;
  const body = { restaurant_id: r.id, items: [{ name: 'Thali', price: 199, quantity: 1 + (i % 3) }] };
  const created = await call('POST', '/api/orders', c.token, body, { 'Idempotency-Key': key });
  if (created.status !== 201) return console.error('create failed', created.status, created.data);
  if (i % 10 === 0) await call('POST', '/api/orders', c.token, body, { 'Idempotency-Key': key }); // retry storm check
  const o = created.data;
  const wh = signedWebhook(o.id, o.total);
  await call('POST', '/api/payments/webhook', undefined, wh.raw, { 'x-signature': wh.sig });
  await call('POST', `/api/orders/${o.id}/status`, r.token, { status: 'ACCEPTED' });
  await sleep(1000 + Math.random() * 3000); // cooking
  const ready = await call('POST', `/api/orders/${o.id}/status`, r.token, { status: 'READY' });
  if (ready.status === 200) readyAt.set(o.id, Date.now());
}

const pct = (arr: number[], p: number) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

async function main() {
  console.log(`Simulating against ${BASE}: ${RIDERS} riders, ${ORDERS} orders`);
  const health = await call('GET', '/health/deep');
  if (health.status !== 200) throw new Error(`Server not healthy: ${JSON.stringify(health.data)}`);

  const a = await call('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: RESTAURANTS, customers: CUSTOMERS, near: CENTER, rider_capacity: 2 });
  if (a.status !== 201) throw new Error(`eval actors failed (is EVAL_HOOKS_ENABLED=true?): ${a.status} ${JSON.stringify(a.data)}`);
  const { riders, restaurants, customers } = a.data;
  const t0 = Date.now();

  let done = false;
  const riderLoops = riders.map((r: any) => riderLoop(r, () => done));

  const orderJobs: Promise<unknown>[] = [];
  for (let i = 0; i < ORDERS; i++) {
    orderJobs.push(orderFlow(i, customers, restaurants));
    await sleep((ORDER_WINDOW_S * 1000) / ORDERS);
  }
  await Promise.all(orderJobs);

  const progress = setInterval(() => {
    console.log(`  t=${Math.round((Date.now() - t0) / 1000)}s accepted=${stats.accepted} delivered=${stats.delivered}/${ORDERS} http=${stats.http} 5xx=${stats.errors}`);
  }, 5000);
  const deadline = Date.now() + Number(process.env.MAX_WAIT_S ?? 240) * 1000;
  while (stats.delivered < ORDERS && Date.now() < deadline) await sleep(1000);
  done = true;
  clearInterval(progress);
  await Promise.all(riderLoops);

  const login = await call('POST', '/api/auth/login', undefined, {
    email: process.env.ADMIN_EMAIL ?? 'admin@tomato.dev',
    password: process.env.ADMIN_PASSWORD ?? 'Admin@123',
  });
  const integrity = login.data?.token ? (await call('GET', '/api/admin/integrity', login.data.token)).data : 'admin login failed';

  console.log('\n===== RESULT =====');
  console.log(`duration           ${Math.round((Date.now() - t0) / 1000)} s`);
  console.log(`orders delivered   ${stats.delivered}/${ORDERS}`);
  console.log(`offers accepted    ${stats.accepted}  (accept conflicts ${stats.acceptConflicts})`);
  console.log(`assign latency     p50 ${pct(stats.assignMs, 50)} ms, p95 ${pct(stats.assignMs, 95)} ms (READY -> rider accepted)`);
  console.log(`http requests      ${stats.http}, 5xx ${stats.errors}, network retries ${stats.netRetries}, pings ${stats.pings}`);
  console.log('integrity          ', integrity);
  process.exit(integrity?.ok && stats.errors === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
