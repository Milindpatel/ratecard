import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';

const db = createPool(loadConfig().DATABASE_URL, 1);
try {
  const applied = await migrate(db);
  console.info(applied.length ? `applied: ${applied.join(', ')}` : 'database is up to date');
} finally {
  await db.end();
}
