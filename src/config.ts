// Every tunable lives here and comes from the environment, so the same build
// runs locally, in tests and on Render with different settings.

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} must be a number, got "${raw}"`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

export const config = {
  port: num('PORT', 3000),
  // all = API + dispatch worker in one process (what we deploy). api / worker split them.
  role: (process.env.ROLE ?? 'all') as 'all' | 'api' | 'worker',
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://localhost:5432/tomato',
  pgPoolMax: num('PG_POOL_MAX', 10),
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-only-secret-change-me',
  jwtTtl: process.env.JWT_TTL ?? '7d',
  webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceSeconds: num('WEBHOOK_TOLERANCE_SECONDS', 300),
  evalHooksEnabled: bool('EVAL_HOOKS_ENABLED', false),
  seedDemo: bool('SEED_DEMO', true),
  adminEmail: process.env.ADMIN_EMAIL ?? 'admin@tomato.dev',
  adminPassword: process.env.ADMIN_PASSWORD ?? 'Admin@123',

  // Dispatch
  offerTtlSeconds: num('OFFER_TTL_SECONDS', 30),
  riderOfflineSeconds: num('RIDER_OFFLINE_SECONDS', 60),
  dispatchRadiiM: (process.env.DISPATCH_RADII_M ?? '3000,6000,10000').split(',').map(Number),
  dispatchRetryMs: num('DISPATCH_RETRY_MS', 2000),
  workerConcurrency: num('WORKER_CONCURRENCY', 8),
  workerPollMs: num('WORKER_POLL_MS', 250),
  sweepIntervalMs: num('SWEEP_INTERVAL_MS', 10000),
  batchingEnabled: bool('BATCHING_ENABLED', true),
  // Surge is measured per zone: waiting orders vs online riders within this distance of the pickup.
  surgeZoneM: num('SURGE_ZONE_M', 5000),
  surgeThreshold: num('SURGE_THRESHOLD', 1.5),
  idlePauseMs: num('IDLE_PAUSE_MS', 5 * 60 * 1000),
  // A rider who accepted but has been silent this long (and has not picked the food up) loses the
  // order and it is dispatched again. Longer than the 60 s offline window on purpose: a short
  // tunnel or network blip should not take an order away.
  reassignLostRiders: bool('REASSIGN_LOST_RIDERS', true),
  riderLostSeconds: num('RIDER_LOST_SECONDS', 120),

  // Surge pricing: delivery fee x multiplier, chosen from the pickup zone's surge factor.
  baseDeliveryFee: num('BASE_DELIVERY_FEE', 30),

  // Location ping guard: at most this many pings per rider per window (normal is 1 per 5 s).
  // A burst allowance rather than "1 per second" so a quick correction ping is never refused.
  pingMaxPerWindow: num('PING_MAX_PER_WINDOW', 10),
  pingWindowMs: num('PING_WINDOW_MS', 10000),

  // ETA model
  defaultSpeedMps: num('DEFAULT_SPEED_MPS', 5.5), // ~20 km/h city riding
  roadFactor: num('ROAD_FACTOR', 1.3), // straight line -> road distance

  // AI support
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
  supportModel: process.env.SUPPORT_MODEL ?? 'claude-opus-5-5',
  openaiApiKey: process.env.OPENAI_API_KEY ?? '',
  // Comma-separated fallback list: if one model is overloaded / rate-limited, the next is tried.
  openaiModels: (process.env.OPENAI_MODEL || 'gpt-5.4-mini').split(',').map((m) => m.trim()).filter(Boolean),
  // Any OpenAI-compatible API works (e.g. Groq, Gemini): set its base URL + model.
  openaiBaseUrl: process.env.OPENAI_BASE_URL || undefined,
  // none | minimal | low | medium | high. Empty = 'low' for gpt-5 models, provider default otherwise.
  // Gemini: 'none' makes flash-lite answer in ~1 s instead of ~40 s.
  openaiReasoningEffort: process.env.OPENAI_REASONING_EFFORT || '',
  // Hard cap on the whole LLM conversation; past it the planner answers instead (graders won't wait 60 s).
  supportLlmBudgetMs: num('SUPPORT_LLM_BUDGET_MS', 15000),

  // Rate limiting (per user when authenticated, else per IP)
  rateLimitPerMinute: num('RATE_LIMIT_PER_MINUTE', 1200),
  logLevel: process.env.LOG_LEVEL ?? 'info',
};

export type Config = typeof config;
