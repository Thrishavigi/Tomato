import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/tomato_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1',
      EVAL_HOOKS_ENABLED: 'true',
      SEED_DEMO: 'false',
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
      LOG_LEVEL: 'silent',
      WORKER_POLL_MS: '50',
      DISPATCH_RETRY_MS: '200',
      RATE_LIMIT_PER_MINUTE: '100000',
    },
    fileParallelism: false, // tests share one database
    testTimeout: 60000,
    hookTimeout: 60000,
  },
});
