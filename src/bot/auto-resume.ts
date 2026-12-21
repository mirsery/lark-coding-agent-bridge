import { readFile } from 'node:fs/promises';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';
import type { RunLimit } from '../card/run-state';
import type { LarkChannel } from '@larksuite/channel';

/** Wait this long past the reset before resuming, so the new window is open. */
export const RESUME_GRACE_MS = 60_000;
/** When the agent never said when the quota resets, try again after this. */
export const UNKNOWN_RESET_RETRY_MS = 30 * 60_000;
/** Consecutive auto-resumes that hit the quota again before giving up. */
export const MAX_AUTO_RESUMES = 6;

/** When a run paused by `limit` should be resumed. */
export function resumeAtFor(limit: RunLimit): number {
  const reset = limit.resetsAt ?? limit.at + UNKNOWN_RESET_RETRY_MS;
  return Math.max(reset, limit.at) + RESUME_GRACE_MS;
}

/** `five_hour` → `5 小时额度`. */
export function limitLabel(limitType: string | undefined): string {
  switch (limitType) {
    case 'five_hour':
      return '5 小时额度';
    case 'seven_day':
      return '本周额度';
    case 'seven_day_opus':
      return '本周 Opus 额度';
    case 'seven_day_sonnet':
      return '本周 Sonnet 额度';
    case 'seven_day_overage_included':
      return '本周额度（含超额）';
    case 'overage':
      return '超额用量';
    default:
      return '额度';
  }
}

/** `10-02 23:40`, in the bridge host's local time. */
export function formatMoment(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export type InterruptReason = 'killed' | 'restart' | 'shutdown';

export const INTERRUPT_REASONS: Record<InterruptReason, string> = {
  killed: '进程被终止',
  restart: 'bridge 重启',
  shutdown: 'bridge 关闭',
};

/** What the resumed run is told. */
export function resumePromptFor(resume: PendingResume): string {
  if (resume.kind === 'network') {
    const ledger = resume.ledger
      ? `请先读任务台账 ${resume.ledger}，再用 git log 核对实际进度，从台账的「下一步」继续；`
      : '请先看本会话里上一轮做到了哪一步，';
    return (
      '[自动续跑] 上一轮任务因网络断开（连不上模型服务）中断，现在网络已恢复。' +
      `${ledger}从中断的地方继续完成原任务，已经完成的步骤不要重做；如果原任务其实已经完成，简短说明即可。`
    );
  }
  if (resume.kind === 'interrupted' && resume.ledger) {
    return (
      `[自动续跑] 上一轮任务意外中断（${INTERRUPT_REASONS[resume.reason ?? 'killed']}）。` +
      `请先读任务台账 ${resume.ledger}，再用 git log 核对实际进度，` +
      '从台账的「下一步」继续；已经完成并提交的部分不要重做。'
    );
  }
  return (
    `[自动续跑] 上一轮任务因${limitLabel(resume.limitType)}用完而暂停，额度已经重置。` +
    '请从中断的地方继续完成原任务，不要重复已经完成的步骤；如果原任务其实已经完成，简短说明即可。'
  );
}

/** One run waiting to be picked up again. Persisted, so it survives restarts. */
export interface PendingResume {
  scope: string;
  chatId: string;
  chatType: 'p2p' | 'group' | 'topic';
  threadId?: string;
  /** Who started the stopped task; the resume runs on their behalf. */
  senderId: string;
  senderName?: string;
  /** The message the stopped run replied to — the new card replies to it too. */
  originMessageId: string;
  /** The paused card, to note on it that the task went on. */
  cardMessageId?: string;
  card?: object;
  resumeAt: number;
  limitType?: string;
  /** When the quota resets, if the agent said so (`quota` only). */
  resetsAt?: number;
  /**
   * `quota` (default): the plan's quota ran out. `interrupted`: the run was
   * killed or the bridge went down; it resumes from its task ledger.
   * `network`: the model's API could not be reached; it resumes once a probe
   * gets through again (checked when due, pushed back while still down).
   */
  kind?: 'quota' | 'interrupted' | 'network';
  /** The task ledger to resume from (`interrupted`; `network` when the run had one). */
  ledger?: string;
  /** What interrupted it, for the resume prompt. */
  reason?: InterruptReason;
  /** 1 for the first resume of a task, +1 each time a resume is stopped again. */
  attempt: number;
  createdAt: number;
}

export async function ensureResumeAnchor(channel: Pick<LarkChannel, 'send'>, resume: PendingResume): Promise<PendingResume> {
  if (resume.originMessageId) return resume;
  const sent = await channel.send(resume.chatId, {
    text: '⏯ 定时任务将按台账自动续跑。原消息不可用，续跑结果将从此消息继续。',
  });
  if (!sent.messageId) throw new Error('auto-resume anchor message has no id');
  return { ...resume, originMessageId: sent.messageId };
}

interface ResumeFile {
  resumes: Record<string, PendingResume>;
}

export interface AutoResumerOptions {
  /** Where pending resumes are kept; in-memory only when absent. */
  file?: string;
  /** Start the resumed run. Errors are logged, never retried. */
  fire: (resume: PendingResume) => Promise<void>;
  now?: () => number;
  tickMs?: number;
}

/**
 * Resumes tasks that stopped halfway — the plan's quota ran out, or the run
 * was killed with a task ledger in hand — on their starter's behalf.
 *
 * One pending resume per scope (a newer stop replaces the older one). A timer
 * checks for due entries instead of one long `setTimeout` each: a weekly reset
 * can be days out, and a check loop also picks up what was persisted before a
 * restart.
 */
export class AutoResumer {
  private resumes = new Map<string, PendingResume>();
  /** Scopes whose due callback has started but has not handed off the run yet. */
  private readonly firing = new Map<string, PendingResume>();
  private readonly cancelledFiring = new Set<string>();
  /** Attempt number of the resume that last fired per scope, to chain retries. */
  private readonly fired = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private saving: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly opts: AutoResumerOptions) {
    this.now = opts.now ?? Date.now;
  }

  async load(): Promise<void> {
    if (!this.opts.file) return;
    let text: string;
    try {
      text = await readFile(this.opts.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    try {
      const parsed = JSON.parse(text) as Partial<ResumeFile>;
      for (const [scope, entry] of Object.entries(parsed.resumes ?? {})) {
        if (isPendingResume(entry)) this.resumes.set(scope, entry);
      }
    } catch (err) {
      log.warn('auto-resume', 'load-failed', { err: String(err) });
    }
    if (this.resumes.size > 0) log.info('auto-resume', 'loaded', { count: this.resumes.size });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 15_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  get(scope: string): PendingResume | undefined {
    return this.resumes.get(scope);
  }

  list(): PendingResume[] {
    return [...this.firing.values(), ...this.resumes.values()];
  }

  isFiringCancelled(scope: string): boolean {
    return this.cancelledFiring.has(scope);
  }

  /** Whether a resume is waiting or is currently handing off to the run queue. */
  hasScope(scope: string): boolean {
    return this.resumes.has(scope) || this.firing.has(scope);
  }

  /** Attempt number the next stop in `scope` should carry. */
  nextAttempt(scope: string, resumedRun: boolean): number {
    return resumedRun ? (this.fired.get(scope) ?? 0) + 1 : 1;
  }

  async schedule(resume: PendingResume): Promise<void> {
    this.resumes.set(resume.scope, resume);
    log.info('auto-resume', 'scheduled', {
      scope: resume.scope,
      kind: resume.kind ?? 'quota',
      resumeAt: new Date(resume.resumeAt).toISOString(),
      limitType: resume.limitType ?? null,
      attempt: resume.attempt,
    });
    await this.persist();
  }

  /** Drop the pending resume for `scope`, if any, and return it. */
  async cancel(scope: string, reason: string): Promise<PendingResume | undefined> {
    const existing = this.resumes.get(scope) ?? this.firing.get(scope);
    this.fired.delete(scope);
    if (!existing) return undefined;
    if (this.firing.has(scope)) this.cancelledFiring.add(scope);
    this.resumes.delete(scope);
    log.info('auto-resume', 'cancelled', { scope, reason });
    await this.persist();
    return existing;
  }

  /** Fire every resume due by `now`. Exposed for tests. */
  async tick(now: number = this.now()): Promise<void> {
    const due = [...this.resumes.values()].filter(
      (r) => r.resumeAt <= now && !this.firing.has(r.scope),
    );
    if (due.length === 0) return;
    for (const r of due) {
      this.firing.set(r.scope, r);
      this.resumes.delete(r.scope);
      this.fired.set(r.scope, r.attempt);
    }
    await this.persist();
    for (const r of due) {
      log.info('auto-resume', 'fire', { scope: r.scope, kind: r.kind ?? 'quota', attempt: r.attempt });
      try {
        if (!this.cancelledFiring.has(r.scope)) await this.opts.fire(r);
      } catch (err) {
        log.fail('auto-resume', err, { scope: r.scope, step: 'fire' });
      } finally {
        this.firing.delete(r.scope);
        this.cancelledFiring.delete(r.scope);
      }
    }
  }

  /** Wait for pending writes — before the process exits. */
  flush(): Promise<void> {
    return this.saving;
  }

  private persist(): Promise<void> {
    const file = this.opts.file;
    if (!file) return Promise.resolve();
    const data: ResumeFile = { resumes: Object.fromEntries(this.resumes) };
    this.saving = this.saving
      .catch(() => {})
      .then(() => writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 }))
      .catch((err) => log.warn('auto-resume', 'persist-failed', { err: String(err) }));
    return this.saving;
  }
}

function isPendingResume(value: unknown): value is PendingResume {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<PendingResume>;
  return (
    typeof r.scope === 'string' &&
    typeof r.chatId === 'string' &&
    (r.chatType === 'p2p' || r.chatType === 'group' || r.chatType === 'topic') &&
    typeof r.senderId === 'string' &&
    typeof r.originMessageId === 'string' &&
    typeof r.resumeAt === 'number' &&
    typeof r.attempt === 'number'
  );
}
