import { z } from 'zod';

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1).default('postgres://postgres:postgres@localhost:5432/ratecard'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  API_KEY: z.string().min(8, 'API_KEY must be at least 8 characters').default('rc_demo_key_change_me'),
  /** Events older than this (relative to now) are rejected; it also bounds how far back corrections reach. */
  LATE_EVENT_WINDOW_DAYS: z.coerce.number().int().min(1).max(365).default(35),
  WORKER_POLL_MS: z.coerce.number().int().min(50).default(1000),
  WORKER_ID: z.string().default(`worker-${process.pid}`),
  WEB_DIST: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(
      `Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return parsed.data;
}
