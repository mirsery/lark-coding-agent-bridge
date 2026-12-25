import { readFile } from 'node:fs/promises';
import { isAgentKind, type AgentKind } from '../agent/registry';
import { log } from '../core/logger';
import { writeFileAtomic } from '../platform/atomic-write';
import type { DreamAutoCheck, DreamAutoLedger } from './schedule';

/**
 * Local bookkeeping of 梦境整理 — never knowledge itself. What was proposed
 * lives in the target repositories' Draft PRs; this file only remembers which
 * conversations were already read, which runs happened and where their PRs
 * are, so a run is incremental and a half-finished publish can be resumed.
 * No transcript text is ever stored here.
 */

export type DreamRunStatus = 'queued' | 'running' | 'deferred' | 'succeeded' | 'failed' | 'cancelled';

/**
 * How far one target repository of a run got. `committed`: the draft exists as
 * a local commit only; `pushed`: the branch is on the remote but no PR yet;
 * `pr-created`: done. A retry picks up from the phase it stopped at.
 */
export type DreamTargetPhase = 'skipped' | 'failed' | 'committed' | 'pushed' | 'pr-created';

export interface DreamSessionRecord {
  /** `<agentId>:<handle>`. */
  key: string;
  agentId: AgentKind;
  /** Claude session id / Codex thread id. */
  handle: string;
  scopeId: string;
  cwd: string;
  firstSeenAt: number;
  /** Last time the bridge ran a turn in it (from the session catalog). */
  lastSeenAt: number;
  /** Exchanges already turned into a draft. */
  consumed: number;
  /** Hash of the last consumed exchange, to notice a rewritten transcript. */
  consumedHash?: string;
  /** When {@link consumed} last moved (or the conversation was found to hold nothing new). */
  consumedAt?: number;
}

export interface DreamTarget {
  /** `knowledge` or `skills:<library>`. */
  repo: string;
  label: string;
  branch: string;
  base?: string;
  commit?: string;
  phase: DreamTargetPhase;
  /** Proposals written into this repository. */
  items: number;
  prUrl?: string;
  prNumber?: number;
  error?: string;
  /** Local checkout, kept for retries and `/dream diff`. */
  checkoutDir?: string;
  /** PR title / body, kept so a retry opens exactly the PR the first try meant to. */
  title?: string;
  body?: string;
  /** Draft PR that reverts this target's merged batch (`/dream revert`). */
  revertPrUrl?: string;
}

export interface DreamRun {
  /** Batch id; also the `dream/<id>` branch name of every target. */
  id: string;
  status: DreamRunStatus;
  /** Who started it: an admin (`/dream run`, Web) or 自动整理. Absent in runs from before P2: manual. */
  trigger?: 'manual' | 'auto';
  actorId: string;
  startedAt: number;
  endedAt?: number;
  /** One line for status: the outcome, or why it was deferred / failed / cancelled. */
  note?: string;
  sessions: number;
  scopes: number;
  exchanges: number;
  memoryItems: number;
  skillItems: number;
  rejected: number;
  /** Conversations left for a later run, and why. */
  deferred: Array<{ key: string; reason: string }>;
  targets: DreamTarget[];
  /**
   * Every draft of the batch was committed and the cursors moved past its
   * input, in one write. Before this point an interrupted batch is dropped
   * whole (its input is read again); after it, its drafts are only ever
   * pushed / opened, never redone.
   */
  checkpointAt?: number;
  /**
   * Task ledgers (梦境名单 entries) whose digest this batch handed to the agent,
   * as `dream-list done` takes them (the ledger path, else its id). When the
   * batch's PR is merged from the card they are marked 已提炼.
   */
  ledgers?: string[];
}

export type DreamReviewKind = 'stale' | 'conflict' | 'merge';
export type DreamReviewAction = 'drop' | 'keep' | 'rewrite';
export type DreamReviewStatus = 'pending' | 'dropped' | 'kept' | 'rewritten';

/**
 * One review mark (`- [<hash>] …` in `notes/dream-review.md`) the owner
 * settles on the confirmation card. Only what the card and the decision need:
 * which entries / files it is about, the new statement, the reason.
 */
export interface DreamReviewItem {
  /** The 6-hex id of the mark's line in the review file. */
  hash: string;
  batchId: string;
  kind: DreamReviewKind;
  /** Chat scope of the `chat` entries in {@link ids}; '' when unknown (an imported line). */
  scopeId: string;
  ids?: Array<{ id: string; where: 'profile' | 'chat'; text: string }>;
  files?: string[];
  text?: string;
  reason: string;
  status: DreamReviewStatus;
  createdAt: number;
  decidedAt?: number;
  decidedBy?: string;
}

/** The PR a confirmation card's 「合并」 button merges. */
export interface DreamCardPr {
  url: string;
  number: number;
  /** `gh -R` form: `owner/repo`, or `host/owner/repo` off github.com. */
  repo: string;
  branch?: string;
}

/**
 * Where a card's merge step stands: `held` 先不合; `merged` done;
 * `superseded` someone else pushed after it was sent and a fresh card replaced it.
 */
export type DreamCardMergeState = 'held' | 'merged' | 'superseded';

/** The steps the bridge runs after a merge from the card, in order. */
export type DreamRefreshStepId = 'knowledge' | 'skills' | 'plugins' | 'evals' | 'ledgers';
export const DREAM_REFRESH_STEPS: readonly DreamRefreshStepId[] = ['knowledge', 'skills', 'plugins', 'evals', 'ledgers'];
export type DreamRefreshStepStatus = 'pending' | 'running' | 'ok' | 'failed' | 'skipped';

export interface DreamRefreshStep {
  id: DreamRefreshStepId;
  status: DreamRefreshStepStatus;
  /** One short line for the card: what happened, or why it failed / was skipped. */
  detail?: string;
}

/**
 * 合并后刷新 of a merged card: where each step stands. Kept with the card so a
 * 「重试刷新」 after a restart knows what is left; a step cut off by a restart
 * reads as failed.
 */
export interface DreamCardRefresh {
  /** One per {@link DREAM_REFRESH_STEPS}, in that order. */
  steps: DreamRefreshStep[];
  startedAt: number;
  endedAt?: number;
  /** Rounds started so far (1 = the one right after the merge). */
  attempts: number;
  /** Skills the merged PR touched, as step 2 found them; step 4 runs their regression cases. */
  skills?: Array<{ name: string; library?: string }>;
  /** Skills whose regression cases did not pass, with the last lines of the output. */
  evalFailures?: Array<{ skill: string; tail: string }>;
}

/** A confirmation card that was sent, so a click can redraw the same rows. */
export interface DreamReviewCard {
  messageId: string;
  hashes: string[];
  batchId?: string;
  prUrl?: string;
  sentAt: number;
  /** The PR this card's decisions commit into, which 「合并」 merges. */
  pr?: DreamCardPr;
  /** That PR's head commit when the card was sent (or took the PR on). */
  headAtSend?: string;
  /** Commits the bridge itself pushed onto that PR from clicks on this card, oldest first. */
  ownCommits?: string[];
  merge?: DreamCardMergeState;
  mergeCommit?: string;
  mergedAt?: number;
  mergedBy?: string;
  /** 合并后刷新, once the card's PR was merged. */
  refresh?: DreamCardRefresh;
}

interface DreamStateData {
  version: 1;
  sessions: Record<string, DreamSessionRecord>;
  runs: DreamRun[];
  /** Hashes of proposals already put into a PR: a rejected one is not proposed again. */
  published: string[];
  /** Listed tasks of no conversation a batch already read, by id: when. Absent until there is one. */
  readTasks?: Record<string, number>;
  /** 自动整理 bookkeeping. */
  auto?: DreamAutoLedger;
  /** Review marks for the confirmation card, by line id. */
  reviews: Record<string, DreamReviewItem>;
  reviewCards: DreamReviewCard[];
}

const MAX_SESSIONS = 1000;
const MAX_RUNS = 30;
const MAX_PUBLISHED = 5000;
const MAX_REVIEWS = 500;
const MAX_REVIEW_CARDS = 20;
/** How long a read task stays remembered after it left the task list, in case it is listed again. */
const READ_TASK_GRACE_MS = 180 * 86_400_000;

export class DreamStateStore {
  private data: DreamStateData = { version: 1, sessions: {}, runs: [], published: [], reviews: {}, reviewCards: [] };
  private saving: Promise<void> = Promise.resolve();
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /**
   * Load the file. A run still marked queued / running was cut off by a
   * restart: it is closed as failed — its sessions' cursors never moved, so
   * the next run reads the same input again, and any target that reached
   * `committed` / `pushed` is resumed rather than redone.
   *
   * `readOnly` is for a viewer in another process (the web console looking at
   * a profile run by its own daemon): runs are taken as they are and nothing
   * is written back.
   */
  async load(now = Date.now(), options: { readOnly?: boolean } = {}): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    let parsed: Partial<DreamStateData>;
    try {
      parsed = JSON.parse(text) as Partial<DreamStateData>;
    } catch (err) {
      log.warn('dream', 'state-parse-failed', { err: String(err) });
      return;
    }
    const sessions: Record<string, DreamSessionRecord> = {};
    for (const [key, raw] of Object.entries(parsed.sessions ?? {})) {
      const record = normalizeSession(key, raw);
      if (record) sessions[key] = record;
    }
    let interrupted = false;
    let cutAfterCheckpoint = 0;
    const runs = (Array.isArray(parsed.runs) ? parsed.runs : []).filter(isRun).map(normalizeRunLedgers).map((run) => {
      if (options.readOnly || (run.status !== 'queued' && run.status !== 'running')) return run;
      interrupted = true;
      if (run.checkpointAt !== undefined) {
        cutAfterCheckpoint = Math.max(cutAfterCheckpoint, run.checkpointAt);
        // Drafts committed and input consumed: only pushing / opening PRs was
        // left, and the next run picks that up.
        return { ...run, status: 'succeeded' as const, endedAt: now, note: '进程重启时中断；草稿已保存，下一轮补推、补开 PR' };
      }
      // Cut off before the checkpoint: whatever was committed locally is
      // dropped — the input is read again and would otherwise be proposed twice.
      return {
        ...run,
        status: 'failed' as const,
        endedAt: now,
        note: '进程重启时中断，下次整理会重新读取这些会话',
        targets: run.targets.map((target) =>
          target.phase === 'committed' || target.phase === 'pushed'
            ? { ...target, phase: 'failed' as const, error: '进程重启时中断，草稿作废' }
            : target,
        ),
      };
    });
    const published = (Array.isArray(parsed.published) ? parsed.published : []).filter(
      (hash): hash is string => typeof hash === 'string',
    );
    let auto = normalizeAuto(parsed.auto);
    // A batch cut off after its checkpoint did read its input: it counts as
    // the last completed run for 间隔够.
    if (cutAfterCheckpoint > (auto?.lastCompletedAt ?? 0)) {
      auto = { ...(auto ?? { consecutiveFailures: 0 }), lastCompletedAt: cutAfterCheckpoint };
    }
    const reviews: Record<string, DreamReviewItem> = {};
    for (const raw of Object.values(parsed.reviews ?? {})) {
      const item = normalizeReview(raw);
      if (item) reviews[item.hash] = item;
    }
    let refreshCut = false;
    const reviewCards = (Array.isArray(parsed.reviewCards) ? parsed.reviewCards : []).filter(isReviewCard).map((raw) => {
      const card = normalizeReviewCard(raw, !options.readOnly);
      const steps: unknown = (raw.refresh as { steps?: unknown } | undefined)?.steps;
      if (card.refresh && Array.isArray(steps) && steps.some((step) => (step as { status?: unknown } | null)?.status === 'running')) {
        refreshCut = true;
      }
      return card;
    });
    const readTasks = Object.fromEntries(
      Object.entries(parsed.readTasks ?? {}).filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
    );
    this.data = { version: 1, sessions, runs, published, ...(Object.keys(readTasks).length > 0 ? { readTasks } : {}), ...(auto ? { auto } : {}), reviews, reviewCards };
    if ((interrupted || refreshCut) && !options.readOnly) this.schedulePersist();
  }

  autoLedger(): DreamAutoLedger {
    const auto = this.data.auto ?? { consecutiveFailures: 0 };
    return { ...auto, ...(auto.lastCheck ? { lastCheck: cloneCheck(auto.lastCheck) } : {}) };
  }

  updateAuto(patch: Partial<DreamAutoLedger>): void {
    const next: DreamAutoLedger = { ...(this.data.auto ?? { consecutiveFailures: 0 }), ...patch };
    for (const key of Object.keys(next) as Array<keyof DreamAutoLedger>) if (next[key] === undefined) delete next[key];
    this.data.auto = next;
    this.schedulePersist();
  }

  /**
   * The batch's commit point, in one write: its drafts are committed, these
   * cursors move, these proposal hashes count as proposed and these listed
   * tasks as read.
   */
  checkpoint(
    id: string,
    at: number,
    advances: ReadonlyArray<{ key: string; consumed: number; hash: string }>,
    published: readonly string[],
    readTasks: readonly string[] = [],
  ): void {
    const run = this.data.runs.find((item) => item.id === id);
    if (!run) return;
    run.checkpointAt = at;
    for (const item of advances) {
      const record = this.data.sessions[item.key];
      if (!record) continue;
      const { consumedHash: _previous, ...rest } = record;
      this.data.sessions[item.key] = { ...rest, consumed: item.consumed, consumedHash: item.hash, consumedAt: at };
    }
    if (readTasks.length > 0) {
      this.data.readTasks = { ...this.data.readTasks, ...Object.fromEntries(readTasks.map((task) => [task, at])) };
    }
    const fresh = published.filter((hash) => !this.data.published.includes(hash));
    this.data.published.push(...fresh);
    if (this.data.published.length > MAX_PUBLISHED) {
      this.data.published.splice(0, this.data.published.length - MAX_PUBLISHED);
    }
    this.schedulePersist();
  }

  sessions(): DreamSessionRecord[] {
    return Object.values(this.data.sessions).map((record) => ({ ...record }));
  }

  session(key: string): DreamSessionRecord | undefined {
    const record = this.data.sessions[key];
    return record ? { ...record } : undefined;
  }

  /** Record that the bridge ran a turn in this conversation. */
  noteSession(input: { agentId: AgentKind; handle: string; scopeId: string; cwd: string; at: number }): void {
    const key = sessionKey(input.agentId, input.handle);
    const existing = this.data.sessions[key];
    if (existing) {
      if (existing.lastSeenAt >= input.at && existing.cwd === input.cwd) return;
      this.data.sessions[key] = { ...existing, lastSeenAt: Math.max(existing.lastSeenAt, input.at), cwd: input.cwd };
    } else {
      this.data.sessions[key] = {
        key,
        agentId: input.agentId,
        handle: input.handle,
        scopeId: input.scopeId,
        cwd: input.cwd,
        firstSeenAt: input.at,
        lastSeenAt: input.at,
        consumed: 0,
      };
      this.prune();
    }
    this.schedulePersist();
  }

  /** Move a conversation's cursor: everything up to `consumed` is in a draft. */
  advance(key: string, consumed: number, hash: string | undefined, at: number): void {
    const record = this.data.sessions[key];
    if (!record) return;
    const { consumedHash: _previous, ...rest } = record;
    this.data.sessions[key] = { ...rest, consumed, ...(hash ? { consumedHash: hash } : {}), consumedAt: at };
    this.schedulePersist();
  }

  runs(): DreamRun[] {
    return this.data.runs.map(cloneRun);
  }

  run(id: string): DreamRun | undefined {
    const run = this.data.runs.find((item) => item.id === id);
    return run ? cloneRun(run) : undefined;
  }

  latestRun(): DreamRun | undefined {
    const run = this.data.runs.at(-1);
    return run ? cloneRun(run) : undefined;
  }

  addRun(run: DreamRun): void {
    this.data.runs.push(cloneRun(run));
    if (this.data.runs.length > MAX_RUNS) this.data.runs.splice(0, this.data.runs.length - MAX_RUNS);
    this.schedulePersist();
  }

  updateRun(id: string, patch: Partial<Omit<DreamRun, 'id'>>): DreamRun | undefined {
    const index = this.data.runs.findIndex((item) => item.id === id);
    if (index < 0) return undefined;
    const next = { ...this.data.runs[index]!, ...patch, id };
    this.data.runs[index] = cloneRun(next);
    this.schedulePersist();
    return cloneRun(next);
  }

  /** Replace one target of a run (matched by `repo`), or append it. */
  saveTarget(id: string, target: DreamTarget): void {
    const run = this.data.runs.find((item) => item.id === id);
    if (!run) return;
    const index = run.targets.findIndex((item) => item.repo === target.repo);
    if (index < 0) run.targets.push({ ...target });
    else run.targets[index] = { ...target };
    this.schedulePersist();
  }

  isTaskRead(id: string): boolean {
    return this.data.readTasks !== undefined && Object.hasOwn(this.data.readTasks, id);
  }

  /**
   * Forget read tasks the list no longer names, long after they were read. A
   * listed id is never dropped, however old. Only call with a list that was
   * actually read: an unreadable one names nothing.
   */
  pruneReadTasks(listed: ReadonlySet<string>, now: number): void {
    const all = Object.entries(this.data.readTasks ?? {});
    const kept = all.filter(([id, at]) => listed.has(id) || now - at < READ_TASK_GRACE_MS);
    if (kept.length === all.length) return;
    if (kept.length > 0) this.data.readTasks = Object.fromEntries(kept);
    else delete this.data.readTasks;
    this.schedulePersist();
  }

  isPublished(hash: string): boolean {
    return this.data.published.includes(hash);
  }

  markPublished(hashes: readonly string[]): void {
    const fresh = hashes.filter((hash) => !this.data.published.includes(hash));
    if (fresh.length === 0) return;
    this.data.published.push(...fresh);
    if (this.data.published.length > MAX_PUBLISHED) {
      this.data.published.splice(0, this.data.published.length - MAX_PUBLISHED);
    }
    this.schedulePersist();
  }

  reviews(): DreamReviewItem[] {
    return Object.values(this.data.reviews).map(cloneReview);
  }

  review(hash: string): DreamReviewItem | undefined {
    const item = this.data.reviews[hash];
    return item ? cloneReview(item) : undefined;
  }

  /** Record new review marks as pending; a mark already known (decided or not) is left as it is. */
  addReviews(items: readonly DreamReviewItem[]): void {
    const fresh = items.filter((item) => !this.data.reviews[item.hash]);
    if (fresh.length === 0) return;
    for (const item of fresh) this.data.reviews[item.hash] = cloneReview(item);
    this.pruneReviews();
    this.schedulePersist();
  }

  decideReview(hash: string, status: Exclude<DreamReviewStatus, 'pending'>, by: string, at: number): DreamReviewItem | undefined {
    const item = this.data.reviews[hash];
    if (!item) return undefined;
    this.data.reviews[hash] = { ...item, status, decidedAt: at, decidedBy: by };
    this.schedulePersist();
    return cloneReview(this.data.reviews[hash]!);
  }

  reviewCard(messageId: string): DreamReviewCard | undefined {
    const card = this.data.reviewCards.find((item) => item.messageId === messageId);
    return card ? cloneReviewCard(card) : undefined;
  }

  /** Every remembered card, oldest first. */
  reviewCards(): DreamReviewCard[] {
    return this.data.reviewCards.map(cloneReviewCard);
  }

  addReviewCard(card: DreamReviewCard): void {
    this.data.reviewCards = this.data.reviewCards.filter((item) => item.messageId !== card.messageId);
    this.data.reviewCards.push(cloneReviewCard(card));
    if (this.data.reviewCards.length > MAX_REVIEW_CARDS) {
      this.data.reviewCards.splice(0, this.data.reviewCards.length - MAX_REVIEW_CARDS);
    }
    this.schedulePersist();
  }

  /** Change a remembered card; fields set to undefined in `patch` are removed. */
  updateReviewCard(messageId: string, patch: Partial<Omit<DreamReviewCard, 'messageId'>>): DreamReviewCard | undefined {
    const index = this.data.reviewCards.findIndex((item) => item.messageId === messageId);
    if (index < 0) return undefined;
    const next: DreamReviewCard = { ...this.data.reviewCards[index]!, ...patch, messageId };
    for (const key of Object.keys(next) as Array<keyof DreamReviewCard>) if (next[key] === undefined) delete next[key];
    this.data.reviewCards[index] = cloneReviewCard(next);
    this.schedulePersist();
    return cloneReviewCard(next);
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  /** Over the cap, drop the conversations read longest ago. */
  private prune(): void {
    const keys = Object.keys(this.data.sessions);
    if (keys.length <= MAX_SESSIONS) return;
    const oldest = Object.values(this.data.sessions)
      .sort((a, b) => a.lastSeenAt - b.lastSeenAt)
      .slice(0, keys.length - MAX_SESSIONS);
    for (const record of oldest) delete this.data.sessions[record.key];
  }

  /** Over the cap, forget decided marks first (oldest decision first), then the oldest pending ones. */
  private pruneReviews(): void {
    const all = Object.values(this.data.reviews);
    if (all.length <= MAX_REVIEWS) return;
    const order = [...all].sort((a, b) => {
      const pa = a.status === 'pending' ? 1 : 0;
      const pb = b.status === 'pending' ? 1 : 0;
      if (pa !== pb) return pa - pb;
      return (a.decidedAt ?? a.createdAt) - (b.decidedAt ?? b.createdAt);
    });
    for (const item of order.slice(0, all.length - MAX_REVIEWS)) delete this.data.reviews[item.hash];
  }

  private schedulePersist(): void {
    this.saving = this.saving
      .then(async () => {
        await writeFileAtomic(this.path, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
      })
      .catch((err: unknown) => {
        log.fail('dream', err, { step: 'persist' });
      });
  }
}

export function sessionKey(agentId: AgentKind, handle: string): string {
  return `${agentId}:${handle}`;
}

function cloneCheck(check: DreamAutoCheck): DreamAutoCheck {
  return {
    ...check,
    ...(check.material ? { material: { ...check.material } } : {}),
    ...(check.quota ? { quota: { ...check.quota } } : {}),
  };
}

function normalizeAuto(raw: unknown): DreamAutoLedger | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Partial<DreamAutoLedger>;
  const failures = typeof item.consecutiveFailures === 'number' && item.consecutiveFailures >= 0 ? Math.floor(item.consecutiveFailures) : 0;
  return {
    consecutiveFailures: failures,
    ...(typeof item.lastWindowKey === 'string' ? { lastWindowKey: item.lastWindowKey } : {}),
    ...(typeof item.lastCompletedAt === 'number' ? { lastCompletedAt: item.lastCompletedAt } : {}),
    ...(typeof item.lastFailedAt === 'number' ? { lastFailedAt: item.lastFailedAt } : {}),
    ...(item.lastCheck && typeof item.lastCheck === 'object' && typeof item.lastCheck.at === 'number'
      ? { lastCheck: cloneCheck(item.lastCheck) }
      : {}),
    ...(item.stall && typeof item.stall === 'object' && typeof item.stall.lastKey === 'string' && typeof item.stall.windows === 'number'
      ? {
          stall: {
            lastKey: item.stall.lastKey,
            windows: item.stall.windows,
            reason: String(item.stall.reason ?? ''),
            ...(item.stall.notified === true ? { notified: true } : {}),
          },
        }
      : {}),
  };
}

function cloneReview(item: DreamReviewItem): DreamReviewItem {
  return {
    ...item,
    ...(item.ids ? { ids: item.ids.map((entry) => ({ ...entry })) } : {}),
    ...(item.files ? { files: [...item.files] } : {}),
  };
}

const REVIEW_HASH_RE = /^[0-9a-f]{6}$/;
const REVIEW_KINDS: readonly string[] = ['stale', 'conflict', 'merge'];
const REVIEW_STATUSES: readonly string[] = ['pending', 'dropped', 'kept', 'rewritten'];

function normalizeReview(raw: unknown): DreamReviewItem | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Partial<DreamReviewItem>;
  if (typeof item.hash !== 'string' || !REVIEW_HASH_RE.test(item.hash)) return undefined;
  if (typeof item.kind !== 'string' || !REVIEW_KINDS.includes(item.kind)) return undefined;
  if (typeof item.status !== 'string' || !REVIEW_STATUSES.includes(item.status)) return undefined;
  const ids = Array.isArray(item.ids)
    ? item.ids.filter(
        (entry): entry is { id: string; where: 'profile' | 'chat'; text: string } =>
          Boolean(entry) &&
          typeof entry.id === 'string' &&
          (entry.where === 'profile' || entry.where === 'chat') &&
          typeof entry.text === 'string',
      )
    : undefined;
  const files = Array.isArray(item.files) ? item.files.filter((file): file is string => typeof file === 'string') : undefined;
  return {
    hash: item.hash,
    batchId: typeof item.batchId === 'string' ? item.batchId : '',
    kind: item.kind,
    scopeId: typeof item.scopeId === 'string' ? item.scopeId : '',
    ...(ids && ids.length > 0 ? { ids } : {}),
    ...(files && files.length > 0 ? { files } : {}),
    ...(typeof item.text === 'string' && item.text ? { text: item.text } : {}),
    reason: typeof item.reason === 'string' ? item.reason : '',
    status: item.status,
    createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
    ...(typeof item.decidedAt === 'number' ? { decidedAt: item.decidedAt } : {}),
    ...(typeof item.decidedBy === 'string' ? { decidedBy: item.decidedBy } : {}),
  };
}

function isReviewCard(raw: unknown): raw is DreamReviewCard {
  if (!raw || typeof raw !== 'object') return false;
  const card = raw as Partial<DreamReviewCard>;
  return (
    typeof card.messageId === 'string' &&
    Array.isArray(card.hashes) &&
    card.hashes.every((hash) => typeof hash === 'string') &&
    typeof card.sentAt === 'number'
  );
}

const OID_RE = /^[0-9a-f]{7,64}$/i;
const CARD_MERGE_STATES: readonly string[] = ['held', 'merged', 'superseded'];

/**
 * Keep what a card was sent with; drop merge fields that do not read right.
 * `interrupt`: a refresh step still marked running was cut off by a restart.
 */
function normalizeReviewCard(card: DreamReviewCard, interrupt: boolean): DreamReviewCard {
  const pr = card.pr as Partial<DreamCardPr> | undefined;
  const validPr =
    pr &&
    typeof pr.url === 'string' &&
    typeof pr.repo === 'string' &&
    typeof pr.number === 'number' &&
    Number.isSafeInteger(pr.number) &&
    pr.number > 0
      ? { url: pr.url, number: pr.number, repo: pr.repo, ...(typeof pr.branch === 'string' ? { branch: pr.branch } : {}) }
      : undefined;
  const ownCommits = Array.isArray(card.ownCommits)
    ? card.ownCommits.filter((oid): oid is string => typeof oid === 'string' && OID_RE.test(oid))
    : [];
  return {
    messageId: card.messageId,
    hashes: [...card.hashes],
    ...(typeof card.batchId === 'string' ? { batchId: card.batchId } : {}),
    ...(typeof card.prUrl === 'string' ? { prUrl: card.prUrl } : {}),
    sentAt: card.sentAt,
    ...(validPr ? { pr: validPr } : {}),
    ...(validPr && typeof card.headAtSend === 'string' && OID_RE.test(card.headAtSend) ? { headAtSend: card.headAtSend } : {}),
    ...(validPr && ownCommits.length > 0 ? { ownCommits } : {}),
    ...(typeof card.merge === 'string' && CARD_MERGE_STATES.includes(card.merge) ? { merge: card.merge } : {}),
    ...(typeof card.mergeCommit === 'string' && OID_RE.test(card.mergeCommit) ? { mergeCommit: card.mergeCommit } : {}),
    ...(typeof card.mergedAt === 'number' ? { mergedAt: card.mergedAt } : {}),
    ...(typeof card.mergedBy === 'string' ? { mergedBy: card.mergedBy } : {}),
    ...(() => {
      const refresh = normalizeRefresh(card.refresh, interrupt);
      return refresh ? { refresh } : {};
    })(),
  };
}

const REFRESH_STATUSES: readonly string[] = ['pending', 'running', 'ok', 'failed', 'skipped'];
const REFRESH_DETAIL_MAX = 300;
const REFRESH_SKILL_RE = /^\w[\w.-]{0,63}$/;
export const REFRESH_INTERRUPTED = 'bridge 重启时中断';

/** A stored refresh, every step in its place; undefined when it does not read as one. */
function normalizeRefresh(raw: unknown, interrupt: boolean): DreamCardRefresh | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Partial<DreamCardRefresh>;
  if (!Array.isArray(item.steps) || typeof item.startedAt !== 'number') return undefined;
  const steps: DreamRefreshStep[] = [];
  for (const id of DREAM_REFRESH_STEPS) {
    const found = (item.steps as unknown[]).find(
      (step): step is DreamRefreshStep =>
        Boolean(step) &&
        typeof step === 'object' &&
        (step as DreamRefreshStep).id === id &&
        typeof (step as DreamRefreshStep).status === 'string' &&
        REFRESH_STATUSES.includes((step as DreamRefreshStep).status),
    );
    if (!found) {
      steps.push({ id, status: 'pending' });
      continue;
    }
    if (interrupt && found.status === 'running') {
      steps.push({ id, status: 'failed', detail: REFRESH_INTERRUPTED });
      continue;
    }
    const detail = typeof found.detail === 'string' ? found.detail.slice(0, REFRESH_DETAIL_MAX) : '';
    steps.push({ id, status: found.status, ...(detail ? { detail } : {}) });
  }
  const skills = Array.isArray(item.skills)
    ? item.skills
        .filter(
          (skill): skill is { name: string; library?: string } =>
            Boolean(skill) &&
            typeof skill.name === 'string' &&
            REFRESH_SKILL_RE.test(skill.name) &&
            (skill.library === undefined || typeof skill.library === 'string'),
        )
        .map((skill) => ({ name: skill.name, ...(skill.library ? { library: skill.library } : {}) }))
    : undefined;
  const evalFailures = Array.isArray(item.evalFailures)
    ? item.evalFailures
        .filter(
          (entry): entry is { skill: string; tail: string } =>
            Boolean(entry) && typeof entry.skill === 'string' && typeof entry.tail === 'string',
        )
        .map((entry) => ({ skill: entry.skill.slice(0, 64), tail: entry.tail.slice(0, REFRESH_DETAIL_MAX) }))
    : undefined;
  const attempts = typeof item.attempts === 'number' && Number.isSafeInteger(item.attempts) && item.attempts > 0 ? item.attempts : 1;
  return {
    steps,
    startedAt: item.startedAt,
    ...(typeof item.endedAt === 'number' ? { endedAt: item.endedAt } : {}),
    attempts,
    ...(skills ? { skills } : {}),
    ...(evalFailures && evalFailures.length > 0 ? { evalFailures } : {}),
  };
}

export function cloneRefresh(refresh: DreamCardRefresh): DreamCardRefresh {
  return {
    ...refresh,
    steps: refresh.steps.map((step) => ({ ...step })),
    ...(refresh.skills ? { skills: refresh.skills.map((skill) => ({ ...skill })) } : {}),
    ...(refresh.evalFailures ? { evalFailures: refresh.evalFailures.map((entry) => ({ ...entry })) } : {}),
  };
}

/** Drop a run's ledger list when it does not read as one. */
function normalizeRunLedgers(run: DreamRun): DreamRun {
  if (run.ledgers === undefined) return run;
  const ledgers = Array.isArray(run.ledgers) ? run.ledgers.filter((entry): entry is string => typeof entry === 'string') : [];
  const { ledgers: _raw, ...rest } = run;
  return ledgers.length > 0 ? { ...rest, ledgers } : rest;
}

function cloneReviewCard(card: DreamReviewCard): DreamReviewCard {
  return {
    ...card,
    hashes: [...card.hashes],
    ...(card.pr ? { pr: { ...card.pr } } : {}),
    ...(card.ownCommits ? { ownCommits: [...card.ownCommits] } : {}),
    ...(card.refresh ? { refresh: cloneRefresh(card.refresh) } : {}),
  };
}

function cloneRun(run: DreamRun): DreamRun {
  return {
    ...run,
    deferred: run.deferred.map((item) => ({ ...item })),
    targets: run.targets.map((target) => ({ ...target })),
    ...(run.ledgers ? { ledgers: [...run.ledgers] } : {}),
  };
}

function normalizeSession(key: string, raw: unknown): DreamSessionRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const item = raw as Partial<DreamSessionRecord>;
  if (!isAgentKind(item.agentId) || typeof item.handle !== 'string' || typeof item.scopeId !== 'string') return undefined;
  if (key !== sessionKey(item.agentId, item.handle)) return undefined;
  const num = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
  return {
    key,
    agentId: item.agentId,
    handle: item.handle,
    scopeId: item.scopeId,
    cwd: typeof item.cwd === 'string' ? item.cwd : '',
    firstSeenAt: num(item.firstSeenAt, 0),
    lastSeenAt: num(item.lastSeenAt, 0),
    consumed: Math.floor(num(item.consumed, 0)),
    ...(typeof item.consumedHash === 'string' ? { consumedHash: item.consumedHash } : {}),
    ...(typeof item.consumedAt === 'number' ? { consumedAt: item.consumedAt } : {}),
  };
}

function isRun(raw: unknown): raw is DreamRun {
  if (!raw || typeof raw !== 'object') return false;
  const run = raw as Partial<DreamRun>;
  return (
    typeof run.id === 'string' &&
    typeof run.status === 'string' &&
    typeof run.startedAt === 'number' &&
    Array.isArray(run.targets) &&
    Array.isArray(run.deferred)
  );
}
