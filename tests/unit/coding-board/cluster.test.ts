import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clusterBoard, createClusterSharer, SHARE_IDLE_MS, SHARE_WATCHED_MS, shareScript, type ShareResult } from '../../../src/coding-board/cluster';
import type { MonitorSnapshot } from '../../../src/terminal/snapshot';

const totals = { total: 2, done: 1, cut: 0, doing: 1, waiting: 0, blocked: 0, todo: 0, percent: 50 };
const item = { id: 'S1', title: '切片一', state: 'doing', note: 'SECRET-note', pr: 'a/b#3', milestone: 'M1' };
const snapshot = (now = 1_000): MonitorSnapshot => ({
  now, host: 'nora.local', cores: 8, load: 1.5,
  metrics: { cpuPercent: 20, memoryTotal: 100, memoryNonFree: 90, memoryUsed: 40, uptimeSeconds: 1, disk: { total: 1, used: 1, available: 1, sampledAt: 1 } },
  bots: [{ profile: 'SECRET-profile', name: 'SECRET-bot', agent: 'claude', online: true, subscription: { sponsor: 'SECRET-sponsor' }, runs: [{ scope: 'SECRET-scope' }] }],
  codingBoard: {
    observedAt: now, merged: [{ key: 'k', title: 't', worktrees: ['/SECRET/m'] }], counts: {}, idle: 0,
    queue: [{ name: 'antelope-1', path: '/SECRET/q', state: 'running', cmd: 'SECRET-cmd', label: 'SECRET-label', startedAt: 5, worker: 'mac' }],
    workers: [{ name: 'mac', type: 'ssh', online: true, slots: 1, busy: 1, accepting: true, web: { ok: true, port: 1 }, futureField: 'SECRET-future' }],
    tasks: [{ key: 'ANTELOPE-1', title: '标题', repo: 'antelope', phase: '构建中', activityAt: 3, ledger: '/SECRET/l', nextStep: 'SECRET-next', worktrees: [{
      path: '/SECRET/w', name: 'w', repo: 'antelope', branch: 'SECRET-branch', phase: '构建中', jobs: [{ id: 'j', cmd: 'SECRET-cmd', logTail: ['SECRET-log'] }],
      sessions: [{ chatId: 'SECRET-chat', chatName: 'SECRET-name' }], pr: { number: 7, title: 'SECRET-prtitle', branch: 'SECRET-b', state: 'open', url: 'https://x/7' } }] }],
    projects: [{ id: 'p', title: '项目', mode: 'auto', plan: '/SECRET/p', ledger: '/SECRET/l', repo: '/SECRET/r', updatedAt: 1, totals, overdue: 0, current: [item], next: item,
      milestones: [{ id: 'M1', title: 'SECRET-m', items: [item] }] }],
  },
} as unknown as MonitorSnapshot);

describe('BOARD-06 what a build machine may see', () => {
  it('has the host, machines, queue, tasks and projects', () => {
    const b = clusterBoard(snapshot());
    expect(b.host).toEqual({ name: 'nora', cores: 8, load: 1.5, cpuPercent: 20, memoryUsed: 40, memoryTotal: 100 });
    expect(b.workers[0]).toMatchObject({ name: 'mac', online: true, busy: 1, accepting: true });
    expect(b.queue[0]).toMatchObject({ name: 'antelope-1', state: 'running', worker: 'mac', startedAt: 5 });
    expect(b.tasks[0]).toMatchObject({ key: 'ANTELOPE-1', phase: '构建中', prs: [{ number: 7, state: 'open' }] });
    expect(b.projects[0]).toMatchObject({ title: '项目', totals, current: [{ id: 'S1', state: 'doing', pr: 'a/b#3' }] });
  });
  it('leaves profiles, sessions, commands, logs, notes, paths and unknown fields on the host', () => {
    expect(JSON.stringify(clusterBoard(snapshot()))).not.toContain('SECRET');
  });
  it('works before the board is ready', () => {
    const { codingBoard: _, metrics: __, ...rest } = snapshot();
    expect(clusterBoard(rest as MonitorSnapshot)).toMatchObject({ workers: [], queue: [], tasks: [], projects: [] });
  });
});

describe('BOARD-06 sharing with build machines', () => {
  let dir: string;
  let now: number;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'cluster-')); now = 10_000_000; });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const setup = (results: () => ShareResult[], ready = true) => {
    const read = vi.fn(async (at: number) => snapshot(at));
    const push = vi.fn(async (_dir: string) => results());
    return { read, push, sharer: createClusterSharer({ dir: join(dir, 'out'), html: '<p>页面</p>', read, now: () => now, settleMs: 0, script: { ready: async () => ready, push } }) };
  };
  it('does nothing without a script that can share or a remote machine', async () => {
    const { sharer, read, push } = setup(() => [], false);
    expect(await sharer.tick()).toBe(SHARE_IDLE_MS);
    expect(read).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });
  it('sends page and board, and leaves the board alone for minutes while nobody looks', async () => {
    const { sharer, read, push } = setup(() => [{ name: 'mac', ok: true, viewedAt: 0 }]);
    expect(await sharer.tick()).toBe(SHARE_IDLE_MS);
    expect(await readFile(join(dir, 'out/index.html'), 'utf8')).toBe('<p>页面</p>');
    expect(JSON.parse(await readFile(join(dir, 'out/board.json'), 'utf8')).observedAt).toBe(now);
    const reads = read.mock.calls.length;
    now += SHARE_IDLE_MS;
    await sharer.tick();
    expect(read).toHaveBeenCalledTimes(reads);
    expect(push).toHaveBeenCalledTimes(2);
    now += 5 * 60_000;
    await sharer.tick();
    expect(read.mock.calls.length).toBeGreaterThan(reads);
  });
  it('reads again next round while repositories are still being scanned', async () => {
    const { sharer, read } = setup(() => [{ name: 'mac', ok: true }]);
    const full = snapshot(now);
    read.mockResolvedValue({ ...full, codingBoard: { ...full.codingBoard!, loading: true } });
    await sharer.tick();
    const reads = read.mock.calls.length;
    now += SHARE_IDLE_MS;
    await sharer.tick();
    expect(read.mock.calls.length).toBeGreaterThan(reads);
  });
  it('refreshes at once when a page is opened, then keeps up while it is watched', async () => {
    let viewedAt = 0;
    const { sharer, read } = setup(() => [{ name: 'mac', ok: true, viewedAt }]);
    await sharer.tick();
    now += SHARE_IDLE_MS;
    viewedAt = now / 1000;
    expect(await sharer.tick()).toBe(0);
    const reads = read.mock.calls.length;
    expect(await sharer.tick()).toBe(SHARE_WATCHED_MS);
    expect(read.mock.calls.length).toBeGreaterThan(reads);
    now += 3 * 60_000;
    expect(await sharer.tick()).toBe(SHARE_IDLE_MS);
  });
  it('never runs --share on a script that does not announce it', async () => {
    const bin = join(dir, 'bq');
    await writeFile(bin, `echo "$1" >> ${dir}/args; echo '{"version":1,"workers":[{"name":"mac","type":"ssh"}]}'`);
    expect(await shareScript(bin).ready()).toBe(false);
    expect(await readFile(join(dir, 'args'), 'utf8')).toBe('--status\n');
    await writeFile(bin, `echo '{"version":1,"share":true,"workers":[{"name":"mac","type":"ssh"}]}'`);
    expect(await shareScript(bin).ready()).toBe(true);
    await writeFile(bin, `echo '{"version":1,"share":true,"workers":[{"name":"local","type":"local"}]}'`);
    expect(await shareScript(bin).ready()).toBe(false);
    expect(await shareScript(join(dir, 'missing')).ready()).toBe(false);
  });
});
