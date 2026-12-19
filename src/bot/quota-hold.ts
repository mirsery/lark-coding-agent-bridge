import type { RunLimit, Terminal } from '../card/run-state';
import { formatMoment, limitLabel, RESUME_GRACE_MS, type PendingResume } from './auto-resume';

/** The plan quota is spent until `until` (epoch ms). */
export interface QuotaHoldState {
  until: number;
  limitType?: string;
}

/**
 * Remembers that the agent account's quota ran out, and until when.
 *
 * Once a run was refused for quota with a known reset time, starting the agent
 * for the next message only earns the same refusal — or worse, a raw start-up
 * error when the refused run's process is still closing the conversation. New
 * messages wait for the reset instead, with a short notice.
 */
export class QuotaHold {
  private state: QuotaHoldState | undefined;

  /** Record how a run ended: `paused` with a future reset starts a hold, `done` ends it. */
  observe(terminal: Terminal | undefined, limit: RunLimit | undefined, now = Date.now()): void {
    if (terminal === 'done') {
      this.state = undefined;
      return;
    }
    if (terminal !== 'paused' || !limit?.resetsAt || limit.resetsAt <= now) return;
    this.state = { until: limit.resetsAt, ...(limit.limitType ? { limitType: limit.limitType } : {}) };
  }

  /**
   * Rebuild the hold after a restart from the quota resumes still pending.
   * Only a known reset counts: `resetsAt`, or — for entries saved before it
   * was recorded — a `limitType`, whose resume time is the reset plus grace.
   */
  restore(resumes: readonly PendingResume[], now = Date.now()): void {
    for (const r of resumes) {
      if ((r.kind ?? 'quota') !== 'quota') continue;
      const until = r.resetsAt ?? (r.limitType ? r.resumeAt - RESUME_GRACE_MS : undefined);
      if (until === undefined || until <= now) continue;
      if (this.state && this.state.until >= until) continue;
      this.state = { until, ...(r.limitType ? { limitType: r.limitType } : {}) };
    }
  }

  /** The hold in force at `now`, if any. */
  active(now = Date.now()): QuotaHoldState | undefined {
    if (this.state && this.state.until <= now) this.state = undefined;
    return this.state;
  }
}

/** When held messages go to the agent: just past the reset, like an auto-resume. */
export function holdReleaseAt(hold: QuotaHoldState): number {
  return hold.until + RESUME_GRACE_MS;
}

/** What the sender is told when their message waits for the quota. */
export function quotaHoldNotice(hold: QuotaHoldState): string {
  return (
    `⏸ ${limitLabel(hold.limitType)}已用完，**${formatMoment(hold.until)}** 恢复。\n` +
    '这条消息已经记下，额度恢复后自动接着处理，不用重发；期间再发的消息也会一起处理。发 `/stop` 可以取消。'
  );
}
