import { execFile } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from '../core/logger';
import type { MonitorSnapshot } from '../terminal/snapshot';
import type { BoardProject, BoardProjectItem } from './projects';
import type { BoardWorker, Phase } from './snapshot';
import { buildQueueBin } from './workers';

/** One plan item as a build machine sees it: no note, which is written for the owner. */
export type ClusterItem = Pick<BoardProjectItem, 'id' | 'title' | 'state' | 'due' | 'pr'>;

/** What a build machine's own page shows (BOARD-06). Every field here leaves the host. */
export interface ClusterBoard {
  version: 1;
  observedAt: number;
  host: { name: string; cores: number; load: number; cpuPercent?: number; memoryUsed?: number; memoryTotal?: number };
  workers: Array<Omit<BoardWorker, 'web'>>;
  workersError?: string;
  queue: Array<{ name: string; state: 'running' | 'waiting'; position?: number; sameTask?: boolean; startedAt?: number; worker?: string }>;
  tasks: Array<{
    key: string; title: string; repo: string; phase: Phase; activityAt?: number;
    prs: Array<{ number: number; state: 'open' | 'closed' | 'merged'; url?: string; review?: string; checks?: { passed: number; failed: number; pending: number; skipped: number } }>;
  }>;
  projects: Array<Pick<BoardProject, 'id' | 'title' | 'due' | 'totals' | 'overdue'> & { current: ClusterItem[]; next?: ClusterItem }>;
}

const item = (i: BoardProjectItem): ClusterItem => ({
  id: i.id, title: i.title, state: i.state, ...(i.due ? { due: i.due } : {}), ...(i.pr ? { pr: i.pr } : {}),
});

/**
 * The part of the snapshot build machines may see. Fields are picked one by
 * one, never spread: bots, accounts, quota, sessions, commands, logs, ledgers
 * and host paths stay here, and a field added to the snapshot later stays here
 * too until it is listed.
 */
export function clusterBoard(snap: MonitorSnapshot): ClusterBoard {
  const board = snap.codingBoard;
  const metrics = snap.metrics;
  const used = metrics?.memoryUsed ?? metrics?.memoryNonFree;
  return {
    version: 1,
    observedAt: snap.now,
    host: {
      name: snap.host.replace(/\.local$/, ''), cores: snap.cores, load: snap.load,
      ...(typeof metrics?.cpuPercent === 'number' ? { cpuPercent: metrics.cpuPercent } : {}),
      ...(used !== undefined ? { memoryUsed: used } : {}), ...(metrics ? { memoryTotal: metrics.memoryTotal } : {}),
    },
    workers: (board?.workers ?? []).map(w => ({
      name: w.name, type: w.type, online: w.online, slots: w.slots, busy: w.busy, reason: w.reason, checkedAt: w.checkedAt, lastSeenAt: w.lastSeenAt,
      downUntil: w.downUntil, cores: w.cores, memoryGb: w.memoryGb, load: w.load, accepting: w.accepting, pausedAt: w.pausedAt, pausedUntil: w.pausedUntil,
      network: w.network && { state: w.network.state, detail: w.network.detail, checkedAt: w.network.checkedAt },
    })),
    ...(board?.workersError ? { workersError: board.workersError } : {}),
    queue: (board?.queue ?? []).map(q => ({ name: q.name, state: q.state, position: q.position, sameTask: q.sameTask, startedAt: q.startedAt, worker: q.worker })),
    tasks: (board?.tasks ?? []).map(t => ({
      key: t.key, title: t.title, repo: t.repo, phase: t.phase, activityAt: t.activityAt,
      prs: t.worktrees.flatMap(({ pr }) => pr ? [{ number: pr.number, state: pr.state, url: pr.url, review: pr.review,
        checks: pr.checks && { passed: pr.checks.passed, failed: pr.checks.failed, pending: pr.checks.pending, skipped: pr.checks.skipped } }] : []),
    })),
    projects: (board?.projects ?? []).filter(p => !p.error).map(p => ({
      id: p.id, title: p.title, ...(p.due ? { due: p.due } : {}), totals: p.totals, overdue: p.overdue,
      current: p.current.map(item), ...(p.next ? { next: item(p.next) } : {}),
    })),
  };
}

/** Result of one `build-queue --share` for one machine. */
export interface ShareResult { name: string; ok: boolean; reason?: string; viewedAt?: number }

/** The parts that touch the queue script; injectable so tests run without one. */
export interface ShareScript {
  /** Whether the script has `--share` and a remote machine to send to. */
  ready(): Promise<boolean>;
  push(dir: string): Promise<ShareResult[]>;
}

const run = (args: string[], timeout: number, bin: string) => new Promise<string>((resolve, reject) => {
  execFile('/bin/bash', [bin, ...args], { timeout, maxBuffer: 1024 * 1024 }, (err, stdout) => err ? reject(err) : resolve(stdout));
});

export function shareScript(bin = buildQueueBin()): ShareScript {
  return {
    async ready() {
      // An older script would take `--share` for a build label, so ask first.
      // No script or a broken config is not news here: the board already shows it.
      try {
        const data = JSON.parse(await run(['--status', '--json'], 10_000, bin)) as { share?: unknown; workers?: Array<{ type?: unknown }> };
        return data.share === true && Boolean(data.workers?.some(w => w.type === 'ssh'));
      } catch { return false; }
    },
    async push(dir) {
      const data = JSON.parse(await run(['--share', dir], 240_000, bin)) as { workers?: ShareResult[] };
      return data.workers ?? [];
    },
  };
}

/** Contact the machines this often while someone has a machine's page open, and otherwise. */
export const SHARE_WATCHED_MS = 15_000;
export const SHARE_IDLE_MS = 60_000;
/** The page counts as open this long after its last request. */
const WATCHED_FOR_MS = 2 * 60_000;
/** Unwatched pages get a new board this often: reading it scans repositories and asks GitHub. */
const IDLE_BOARD_MS = 5 * 60_000;

export interface ClusterSharerDeps {
  /** Page and board are written here for the script to pick up. */
  dir: string;
  html: string;
  read(now: number): Promise<MonitorSnapshot>;
  script?: ShareScript;
  now?(): number;
  /** The board's probes answer in the background; wait this long before reading their result. */
  settleMs?: number;
}

/**
 * Keeps every build machine's own page up to date and carries out the 接单
 * switch flipped there. The host connects out over the queue's SSH; a build
 * machine never connects in and holds no credentials for the host.
 */
export function createClusterSharer(deps: ClusterSharerDeps) {
  const script = deps.script ?? shareScript();
  const clock = deps.now ?? Date.now;
  let boardAt = 0, watchedAt = 0, htmlWritten = false, last = '';
  const put = async (name: string, text: string) => {
    const tmp = join(deps.dir, `.${name}.tmp`);
    await writeFile(tmp, text, { mode: 0o600 });
    await rename(tmp, join(deps.dir, name));
  };
  const watched = () => clock() - watchedAt < WATCHED_FOR_MS;
  const pushAll = async () => {
    const results = await script.push(deps.dir);
    // viewedAt comes from the machine's clock; only trust it to say "just now".
    for (const r of results) if (r.viewedAt && Math.abs(clock() - r.viewedAt * 1000) < WATCHED_FOR_MS) watchedAt = Math.max(watchedAt, Math.min(clock(), r.viewedAt * 1000));
    const state = results.map(r => `${r.name}:${r.ok ? 'ok' : r.reason ?? 'failed'}`).join(' ');
    if (state !== last) { last = state; log.info('cluster', 'shared', { state }); }
  };
  const refresh = async () => {
    // Everything on the board is stale-while-revalidate: after a long pause the first read only starts the probes.
    if (clock() - boardAt > SHARE_IDLE_MS) { await deps.read(clock()); await new Promise(r => setTimeout(r, deps.settleMs ?? 8_000)); }
    const snap = await deps.read(clock());
    await put('board.json', JSON.stringify(clusterBoard(snap)));
    // Right after a restart repositories are still being scanned: send what there is, read again next round.
    boardAt = snap.codingBoard?.loading ? 0 : clock();
  };
  /** One contact; resolves to the wait before the next one. */
  const tick = async (): Promise<number> => {
    if (!await script.ready()) return SHARE_IDLE_MS;
    await mkdir(deps.dir, { recursive: true, mode: 0o700 });
    if (!htmlWritten) { await put('index.html', deps.html); htmlWritten = true; }
    const wasWatched = watched();
    if (wasWatched || clock() - boardAt >= IDLE_BOARD_MS) await refresh();
    await pushAll();
    // Someone just opened a page: do not make them look at an old board until the next round.
    if (!wasWatched && watched()) return 0;
    return watched() ? SHARE_WATCHED_MS : SHARE_IDLE_MS;
  };
  const loop = async () => {
    const wait = await tick().catch(err => { log.warn('cluster', 'share-failed', { err: String(err).slice(0, 300) }); return SHARE_IDLE_MS; });
    setTimeout(() => void loop(), wait).unref();
  };
  return { tick, start: () => void loop() };
}
