import type { Db, Queryable } from '../db.js';
import { finalizePeriod, NotDueError, type BillingContext } from '../services/billing.js';
import { claim, complete, defer, enqueue, fail, type Job } from './queue.js';

export const FINALIZE_INVOICE = 'finalize_invoice';

const finalizeKey = (subscriptionId: string, periodStart: string) =>
  `finalize:${subscriptionId}:${periodStart}`;

/** Enqueue a finalize job for every active subscription whose current period has ended. Safe to run from many nodes. */
export async function scheduleDuePeriods(db: Queryable, now: Date): Promise<number> {
  const { rows } = await db.query<{ id: string; current_period_start: Date; current_period_end: Date }>(
    `select id, current_period_start, current_period_end from subscriptions
      where status = 'active' and current_period_end <= $1 order by current_period_end limit 500`,
    [now],
  );
  let created = 0;
  for (const s of rows) {
    const periodStart = s.current_period_start.toISOString();
    if (
      await enqueue(db, {
        kind: FINALIZE_INVOICE,
        payload: { subscriptionId: s.id, periodStart },
        dedupeKey: finalizeKey(s.id, periodStart),
        runAt: s.current_period_end,
      })
    ) {
      created += 1;
    }
  }
  return created;
}

export interface WorkerOptions extends BillingContext {
  workerId: string;
  leaseMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export class Worker {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private loop: Promise<void> | null = null;

  constructor(
    private readonly db: Db,
    private readonly opts: WorkerOptions,
  ) {}

  private log(msg: string, data?: Record<string, unknown>) {
    this.opts.log?.(msg, { worker: this.opts.workerId, ...data });
  }

  async handle(job: Job): Promise<void> {
    if (job.kind !== FINALIZE_INVOICE) throw new Error(`unknown job kind ${job.kind}`);
    const { subscriptionId, periodStart } = job.payload as { subscriptionId: string; periodStart: string };
    const outcome = await finalizePeriod(this.db, subscriptionId, periodStart, this.opts);
    if (outcome.status === 'finalized') {
      this.log('invoice finalized', { invoice: outcome.number, subscriptionId });
      if (outcome.nextPeriodDue) await scheduleDuePeriods(this.db, this.opts.clock.now());
    } else {
      this.log('finalize skipped', { subscriptionId, reason: outcome.reason });
    }
  }

  /** Run at most one job. Returns false when there was nothing to do. */
  async runOnce(): Promise<boolean> {
    const now = this.opts.clock.now();
    const job = await claim(this.db, this.opts.workerId, now, this.opts.leaseMs ?? 60_000);
    if (!job) return false;
    try {
      await this.handle(job);
      await complete(this.db, job, this.opts.workerId, this.opts.clock.now());
    } catch (err) {
      if (err instanceof NotDueError) {
        await defer(this.db, job, this.opts.workerId, err.dueAt, this.opts.clock.now());
      } else {
        const outcome = await fail(this.db, job, this.opts.workerId, err, this.opts.clock.now());
        this.log(`job ${outcome === 'dead' ? 'dead-lettered' : 'failed, will retry'}`, {
          jobId: job.id,
          error: (err as Error).message,
        });
      }
    }
    return true;
  }

  /** Schedule due periods then process jobs until the queue has nothing runnable. */
  async drain(maxJobs = 10_000): Promise<number> {
    await scheduleDuePeriods(this.db, this.opts.clock.now());
    let n = 0;
    while (n < maxJobs && (await this.runOnce())) n += 1;
    return n;
  }

  start(pollMs: number): void {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      try {
        await this.drain(100);
      } catch (err) {
        this.log('worker tick failed', { error: (err as Error).message });
      }
      if (this.running) this.timer = setTimeout(() => void (this.loop = tick()), pollMs);
    };
    this.loop = tick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.loop;
  }
}
