import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';
import { isScheduledJob, type ScheduledJob } from './types';

interface JobData {
  jobs: Record<string, ScheduledJob>;
  /** Run state of brain jobs (`jobs.yaml`), keyed by id. Their definitions are never written here. */
  brainState?: Record<string, BrainJobState>;
}

/** What survives a restart for a brain job: everything but its definition. */
export interface BrainJobState {
  nextRunAt?: number;
  /** The cron expression `nextRunAt` was computed from; a changed expression re-arms. */
  expr?: string;
  lastRun?: ScheduledJob['lastRun'];
  failureStreak?: number;
  /** Paused here (`/cron pause`, or auto-disabled after repeated failures). */
  paused?: boolean;
}

/**
 * Durable per-profile list of scheduled jobs.
 *
 * Same shape and durability contract as the session / workspace stores:
 * atomic 0600 writes, serialized persists, and a load that tolerates a
 * truncated or hand-edited file rather than refusing to start the bridge.
 */
export class JobStore {
  private data: JobData = { jobs: {} };
  /** Brain jobs as loaded from `jobs.yaml`, merged with their run state. */
  private brain: Record<string, ScheduledJob> = {};
  private brainState: Record<string, BrainJobState> = {};
  /** Brain jobs the repo itself marks `enabled: false`; a local resume cannot turn them on. */
  private brainOff = new Set<string>();
  /** Why some `jobs.yaml` declarations were skipped, for `/cron list`. */
  brainErrors: string[] = [];
  private saving: Promise<void> = Promise.resolve();
  private readonly path: string;

  constructor(path: string = paths.jobsFile) {
    this.path = path;
  }

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    let parsed: Partial<JobData>;
    try {
      parsed = JSON.parse(text) as Partial<JobData>;
    } catch (err) {
      // A corrupt jobs file must not take the bridge down with it — chat still
      // works, and the operator finds the reason in the log.
      log.warn('scheduler', 'jobs-parse-failed', { path: this.path, err: String(err) });
      return;
    }
    const jobs: Record<string, ScheduledJob> = {};
    let dropped = 0;
    for (const [id, entry] of Object.entries(parsed.jobs ?? {})) {
      if (!isScheduledJob(entry)) {
        dropped++;
        continue;
      }
      jobs[id] = entry;
    }
    this.data = { jobs };
    this.brainState = parsed.brainState && typeof parsed.brainState === 'object' ? { ...parsed.brainState } : {};
    if (dropped > 0) log.warn('scheduler', 'jobs-dropped', { dropped });
  }

  list(): ScheduledJob[] {
    const local = Object.values(this.data.jobs).sort((a, b) => a.createdAt - b.createdAt);
    return [...local, ...Object.values(this.brain).sort((a, b) => a.createdAt - b.createdAt)];
  }

  /** True when `id` is a brain job: its definition lives in the repo's `jobs.yaml`. */
  isBrain(id: string): boolean {
    return id in this.brain;
  }

  /**
   * Replace the brain jobs with a fresh parse of `jobs.yaml`, keeping each
   * one's run state. A job whose cron expression changed loses its planned
   * fire time so the scheduler re-arms it. Returns the ids that need arming.
   */
  setBrainJobs(defs: ScheduledJob[], errors: string[] = []): string[] {
    const next: Record<string, ScheduledJob> = {};
    const problems = [...errors];
    const toArm: string[] = [];
    this.brainOff = new Set(defs.filter((d) => !d.enabled).map((d) => d.id));
    for (const def of defs) {
      if (def.id in this.data.jobs) {
        problems.push(`${def.id}：和本机 /cron 任务的 id 重复，已跳过`);
        continue;
      }
      const state = this.brainState[def.id] ?? {};
      const expr = def.schedule.kind === 'cron' ? def.schedule.expr : undefined;
      const sameSchedule = state.expr === expr;
      const enabled = def.enabled && !state.paused;
      const job: ScheduledJob = {
        ...def,
        enabled,
        ...(enabled && sameSchedule && state.nextRunAt !== undefined ? { nextRunAt: state.nextRunAt } : {}),
        ...(state.lastRun ? { lastRun: state.lastRun } : {}),
        ...(state.failureStreak !== undefined ? { failureStreak: state.failureStreak } : {}),
      };
      next[def.id] = job;
      if (enabled && job.nextRunAt === undefined) toArm.push(def.id);
    }
    this.brain = next;
    this.brainErrors = problems;
    // State of jobs that left the file goes with them.
    for (const id of Object.keys(this.brainState)) if (!(id in next)) delete this.brainState[id];
    this.schedulePersist();
    return toArm;
  }

  /** Jobs owned by one chat — what `/cron list` shows in that chat. */
  listForChat(chatId: string, threadId?: string): ScheduledJob[] {
    return this.list().filter(
      (job) => job.chatId === chatId && (threadId === undefined || job.threadId === threadId),
    );
  }

  get(id: string): ScheduledJob | undefined {
    return this.data.jobs[id] ?? this.brain[id];
  }

  add(job: Omit<ScheduledJob, 'id'> & { id?: string }): ScheduledJob {
    const id = job.id ?? this.freshId();
    const created: ScheduledJob = { ...job, id };
    this.data.jobs[id] = created;
    this.schedulePersist();
    return created;
  }

  update(id: string, patch: Partial<ScheduledJob>): ScheduledJob | undefined {
    if (id in this.brain) return this.updateBrain(id, patch);
    const existing = this.data.jobs[id];
    if (!existing) return undefined;
    const next: ScheduledJob = { ...existing, ...patch, id };
    this.data.jobs[id] = next;
    this.schedulePersist();
    return next;
  }

  /**
   * Brain jobs only take run-state changes (fire times, results, pause /
   * resume); their definition — prompt, schedule, name, effort — comes from
   * the repo, and callers refuse such edits before getting here.
   */
  private updateBrain(id: string, patch: Partial<ScheduledJob>): ScheduledJob {
    const existing = this.brain[id]!;
    const state: BrainJobState = { ...this.brainState[id] };
    const next: ScheduledJob = { ...existing };
    if ('nextRunAt' in patch) {
      if (patch.nextRunAt === undefined) {
        delete next.nextRunAt;
        delete state.nextRunAt;
      } else {
        next.nextRunAt = patch.nextRunAt;
        state.nextRunAt = patch.nextRunAt;
        if (existing.schedule.kind === 'cron') state.expr = existing.schedule.expr;
      }
    }
    if (patch.lastRun) next.lastRun = state.lastRun = patch.lastRun;
    if (patch.failureStreak !== undefined) next.failureStreak = state.failureStreak = patch.failureStreak;
    if (patch.enabled !== undefined) {
      next.enabled = patch.enabled && !this.brainOff.has(id);
      if (patch.enabled) delete state.paused;
      else state.paused = true;
    }
    this.brain[id] = next;
    this.brainState[id] = state;
    this.schedulePersist();
    return next;
  }

  remove(id: string): boolean {
    if (!(id in this.data.jobs)) return false;
    delete this.data.jobs[id];
    this.schedulePersist();
    return true;
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  /**
   * Six hex chars is plenty for a per-profile list a human types back into
   * `/cron remove`, and short enough to read off a card.
   */
  private freshId(): string {
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = randomBytes(3).toString('hex');
      if (!(id in this.data.jobs) && !(id in this.brain)) return id;
    }
    return randomBytes(6).toString('hex');
  }

  private schedulePersist(): void {
    this.saving = this.saving
      .then(async () => {
        const out: JobData = Object.keys(this.brainState).length > 0
          ? { jobs: this.data.jobs, brainState: this.brainState }
          : { jobs: this.data.jobs };
        await writeFileAtomic(this.path, `${JSON.stringify(out, null, 2)}\n`, {
          mode: 0o600,
        });
      })
      .catch((err: unknown) => {
        log.fail('scheduler', err, { step: 'persist' });
      });
  }
}
