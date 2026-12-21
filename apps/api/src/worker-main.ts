import { systemClock } from './clock.js';
import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';
import { Worker } from './jobs/worker.js';

const config = loadConfig();
const db = createPool(config.DATABASE_URL, 4);
await migrate(db);

const worker = new Worker(db, {
  clock: systemClock,
  lateWindowDays: config.LATE_EVENT_WINDOW_DAYS,
  workerId: config.WORKER_ID,
  log: (msg, data) => console.info(JSON.stringify({ time: new Date().toISOString(), msg, ...data })),
});
worker.start(config.WORKER_POLL_MS);
console.info(
  JSON.stringify({ msg: 'worker started', worker: config.WORKER_ID, pollMs: config.WORKER_POLL_MS }),
);

const shutdown = async () => {
  await worker.stop();
  await db.end();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
