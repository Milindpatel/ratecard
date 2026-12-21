import type { Queryable } from '../db.js';

export interface Job {
  id: number;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

export async function enqueue(
  db: Queryable,
  job: {
    kind: string;
    payload: Record<string, unknown>;
    dedupeKey?: string;
    runAt: Date;
    maxAttempts?: number;
  },
): Promise<boolean> {
  const res = await db.query(
    `insert into jobs (kind, payload, dedupe_key, run_at, max_attempts) values ($1, $2, $3, $4, $5)
     on conflict (dedupe_key) do nothing`,
    [job.kind, job.payload, job.dedupeKey ?? null, job.runAt, job.maxAttempts ?? 8],
  );
  return res.rowCount === 1;
}

/**
 * Claim one runnable job. `FOR UPDATE SKIP LOCKED` lets any number of workers poll the same table
 * without blocking each other; an expired lease makes a crashed worker's job claimable again.
 */
export async function claim(
  db: Queryable,
  workerId: string,
  now: Date,
  leaseMs: number,
): Promise<Job | null> {
  const { rows } = await db.query<Job>(
    `update jobs set status = 'running', attempts = attempts + 1, locked_by = $1,
                     locked_until = $2::timestamptz + make_interval(secs => $3), updated_at = $2
      where id = (
        select id from jobs
         where (status = 'queued' and run_at <= $2) or (status = 'running' and locked_until < $2)
         order by run_at, id
         for update skip locked
         limit 1)
      returning id, kind, payload, attempts, max_attempts`,
    [workerId, now, leaseMs / 1000],
  );
  return rows[0] ?? null;
}

export async function complete(db: Queryable, job: Job, workerId: string, now: Date): Promise<void> {
  await db.query(
    `update jobs set status = 'succeeded', locked_by = null, locked_until = null, updated_at = $3
      where id = $1 and locked_by = $2`,
    [job.id, workerId, now],
  );
}

/** Reschedule without counting an attempt (e.g. the period simply is not due yet). */
export async function defer(
  db: Queryable,
  job: Job,
  workerId: string,
  runAt: Date,
  now: Date,
): Promise<void> {
  await db.query(
    `update jobs set status = 'queued', attempts = attempts - 1, run_at = $3, locked_by = null, locked_until = null, updated_at = $4
      where id = $1 and locked_by = $2`,
    [job.id, workerId, runAt, now],
  );
}

export function backoffMs(attempt: number): number {
  return Math.min(2 ** attempt * 1000, 15 * 60_000);
}

export async function fail(
  db: Queryable,
  job: Job,
  workerId: string,
  error: unknown,
  now: Date,
): Promise<'retry' | 'dead'> {
  const dead = job.attempts >= job.max_attempts;
  await db.query(
    `update jobs set status = $3, run_at = $4, last_error = $5, locked_by = null, locked_until = null, updated_at = $6
      where id = $1 and locked_by = $2`,
    [
      job.id,
      workerId,
      dead ? 'dead' : 'queued',
      new Date(now.getTime() + backoffMs(job.attempts)),
      String((error as Error)?.stack ?? error).slice(0, 4000),
      now,
    ],
  );
  return dead ? 'dead' : 'retry';
}

export async function jobStats(db: Queryable) {
  const { rows } = await db.query<{ status: string; count: number }>(
    'select status, count(*)::int as count from jobs group by status order by status',
  );
  return Object.fromEntries(rows.map((r) => [r.status, r.count]));
}
