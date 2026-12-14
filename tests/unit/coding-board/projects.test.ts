import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  listProjects, projectsDir, readBoardProjects, readProject, registerProject, setProjectArchived, setProjectMode,
  summarizeProject, updateProjectItem, type ProjectDefinition,
} from '../../../src/coding-board/projects';
import { createCodingBoardReader } from '../../../src/coding-board/snapshot';

const roots: string[] = [];
async function root() { const dir = await mkdtemp(join(tmpdir(), 'board-projects-')); roots.push(dir); return dir; }
afterEach(async () => { await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

const definition = (over: Partial<ProjectDefinition> = {}): ProjectDefinition => ({
  id: 'ems-sim-p1', title: 'ems-sim 一期', repo: '~/workspace/ems-sim', plan: '/plans/p1.md', ledger: '~/ledgers/p1.md', due: '2026-12-31',
  milestones: [
    { id: 'M0', title: '骨架', due: '2026-12-01', items: [
      { id: 'T0.1', title: '仓库初始化', state: 'done' },
      { id: 'T0.2', title: 'CI', track: 'infra' },
    ] },
    { id: 'M1', title: '核心', items: [
      { id: 'T1.1', title: '帧解析', due: '2026-12-05' },
      { id: 'T1.2', title: '影子', state: 'cut' },
    ] },
  ],
  ...over,
});

describe('project store (BOARD-02)', () => {
  it('registers a new project with auto gear, todo items and an expanded repo path', async () => {
    const dir = projectsDir(await root());
    const p = await registerProject(dir, definition(), 1000);
    expect(p).toMatchObject({ version: 1, id: 'ems-sim-p1', mode: 'auto', repo: join(homedir(), 'workspace/ems-sim'), ledger: '~/ledgers/p1.md', archived: false, createdAt: 1000, updatedAt: 1000 });
    expect(p.milestones[0]!.items.map(i => i.state)).toEqual(['done', 'todo']);
    expect(p.milestones[1]!.items.map(i => i.state)).toEqual(['todo', 'cut']);
    const file = join(dir, 'ems-sim-p1.json');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(p);
    expect((await registerProject(dir, definition({ id: 'manual-one', mode: 'manual' }))).mode).toBe('manual');
  });

  it('re-register keeps the gear and item progress, takes the new structure and drops removed items', async () => {
    const dir = projectsDir(await root());
    await registerProject(dir, definition(), 1000);
    await setProjectMode(dir, 'ems-sim-p1', 'manual', 'web', 2000);
    await updateProjectItem(dir, 'ems-sim-p1', 'T0.2', { state: 'waiting', note: '等 boss 看 CI', pr: 'org/ems-sim#3' }, 3000);
    await setProjectArchived(dir, 'ems-sim-p1', true);
    const next = definition({ mode: 'auto', title: '一期（改）', milestones: [
      { id: 'M0', title: '骨架 v2', items: [{ id: 'T0.2', title: 'CI 流水线', track: 'ops', state: 'todo' }, { id: 'T0.3', title: '新切片', state: 'doing' }] },
    ] });
    const p = await registerProject(dir, next, 4000);
    expect(p).toMatchObject({ title: '一期（改）', mode: 'manual', modeChangedBy: 'web', modeChangedAt: 2000, archived: false, createdAt: 1000, updatedAt: 4000 });
    expect(p.milestones).toHaveLength(1);
    expect(p.milestones[0]!.title).toBe('骨架 v2');
    expect(p.milestones[0]!.items).toEqual([
      { id: 'T0.2', title: 'CI 流水线', track: 'ops', state: 'waiting', note: '等 boss 看 CI', pr: 'org/ems-sim#3', updatedAt: 3000 },
      { id: 'T0.3', title: '新切片', state: 'doing' },
    ]);
  });

  it('rejects bad definitions: id pattern, duplicate items, bad state, due and PR formats', async () => {
    const dir = projectsDir(await root());
    await expect(registerProject(dir, definition({ id: 'Bad_ID' }))).rejects.toThrow(/id/i);
    await expect(registerProject(dir, definition({ due: '2026/12/31' }))).rejects.toThrow(/due/i);
    await expect(registerProject(dir, { ...definition(), milestones: [{ id: 'M0', title: 'x', items: [{ id: 'A', title: 'a' }, { id: 'A', title: 'b' }] }] })).rejects.toThrow(/duplicate/i);
    await expect(registerProject(dir, { ...definition(), milestones: [{ id: 'M0', title: 'x', items: [{ id: 'A', title: 'a', state: 'finished' as never }] }] })).rejects.toThrow(/state/i);
    await expect(registerProject(dir, { ...definition(), milestones: [{ id: 'M0', title: 'x', items: [{ id: 'A', title: 'a', pr: 'nope' }] }] })).rejects.toThrow(/PR/);
    await expect(registerProject(dir, definition({ mode: 'fast' as never }))).rejects.toThrow(/mode/i);
    expect(await listProjects(dir)).toEqual([]);
  });

  it('updates items with validation and stamps updatedAt', async () => {
    const dir = projectsDir(await root());
    await registerProject(dir, definition(), 1000);
    const p = await updateProjectItem(dir, 'ems-sim-p1', 'T1.1', { state: 'doing', pr: 'org/ems-sim#12' }, 5000);
    expect(p.milestones[1]!.items[0]).toMatchObject({ state: 'doing', pr: 'org/ems-sim#12', updatedAt: 5000 });
    expect(p.updatedAt).toBe(5000);
    await expect(updateProjectItem(dir, 'ems-sim-p1', 'T1.1', {})).rejects.toThrow(/at least one/i);
    await expect(updateProjectItem(dir, 'ems-sim-p1', 'T1.1', { state: 'finished' as never })).rejects.toThrow(/state/i);
    await expect(updateProjectItem(dir, 'ems-sim-p1', 'T1.1', { pr: 'ems-sim#12' })).rejects.toThrow(/PR/);
    await expect(updateProjectItem(dir, 'ems-sim-p1', 'T9.9', { state: 'done' })).rejects.toThrow(/not found/i);
    await expect(updateProjectItem(dir, 'nope', 'T1.1', { state: 'done' })).rejects.toThrow(/not found/i);
    // An empty note clears it.
    await updateProjectItem(dir, 'ems-sim-p1', 'T1.1', { note: '卡在协议' });
    expect((await updateProjectItem(dir, 'ems-sim-p1', 'T1.1', { note: '' })).milestones[1]!.items[0]!.note).toBeUndefined();
  });

  it('sets the gear with its source and rejects unknown values', async () => {
    const dir = projectsDir(await root());
    await registerProject(dir, definition(), 1000);
    expect(await setProjectMode(dir, 'ems-sim-p1', 'manual', 'tui', 7000)).toMatchObject({ mode: 'manual', modeChangedBy: 'tui', modeChangedAt: 7000 });
    await expect(setProjectMode(dir, 'ems-sim-p1', 'turbo' as never, 'cli')).rejects.toThrow(/mode/i);
    await expect(setProjectMode(dir, 'missing', 'auto', 'cli')).rejects.toThrow(/not found/i);
    expect((await readProject(dir, 'ems-sim-p1')).mode).toBe('manual');
  });

  it('never overwrites a malformed project file', async () => {
    const dir = projectsDir(await root());
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ems-sim-p1.json'), '{broken');
    await expect(registerProject(dir, definition())).rejects.toThrow();
    await expect(setProjectMode(dir, 'ems-sim-p1', 'manual', 'cli')).rejects.toThrow();
    expect(await readFile(join(dir, 'ems-sim-p1.json'), 'utf8')).toBe('{broken');
    expect(await listProjects(dir)).toEqual([{ id: 'ems-sim-p1', error: expect.any(String) }]);
  });
});

describe('project summary (BOARD-02)', () => {
  it('computes totals, percent without cut items, current, next and overdue by local date', async () => {
    const dir = projectsDir(await root());
    await registerProject(dir, definition(), 1000);
    await updateProjectItem(dir, 'ems-sim-p1', 'T0.2', { state: 'blocked' });
    const p = await updateProjectItem(dir, 'ems-sim-p1', 'T1.1', { state: 'waiting' });
    const now = new Date(2026, 11, 9, 10).getTime();
    const s = summarizeProject(p, now);
    expect(s.totals).toEqual({ total: 4, done: 1, cut: 1, doing: 0, waiting: 1, blocked: 1, todo: 0, percent: 33 });
    expect(s.milestones.map(m => [m.id, m.total, m.done, m.cut, m.percent])).toEqual([['M0', 2, 1, 0, 50], ['M1', 2, 0, 1, 0]]);
    expect(s.current.map(i => [i.id, i.state, i.milestone])).toEqual([['T1.1', 'waiting', 'M1'], ['T0.2', 'blocked', 'M0']]);
    expect(s.next).toBeUndefined();
    // T1.1 is due 12-05 and not done; T0.2 has no due.
    expect(s.overdue).toBe(1);
    expect(summarizeProject(p, new Date(2026, 11, 5, 23).getTime()).overdue).toBe(0);
  });

  it('points at the first todo item and reports 0% for an all-cut project', async () => {
    const dir = projectsDir(await root());
    const p = await registerProject(dir, definition(), 1000);
    expect(summarizeProject(p, 0).next).toMatchObject({ id: 'T0.2', milestone: 'M0' });
    const cut = await registerProject(dir, { id: 'all-cut', title: 'x', repo: '/r', milestones: [{ id: 'M0', title: 'm', items: [{ id: 'a', title: 'a', state: 'cut' }] }] });
    expect(summarizeProject(cut, 0).totals.percent).toBe(0);
    expect(summarizeProject({ ...cut, milestones: [] }, 0).totals.percent).toBe(0);
  });

  it('lists non-archived projects newest first, keeps broken files as error entries', async () => {
    const rootDir = await root();
    const dir = projectsDir(rootDir);
    await registerProject(dir, definition({ id: 'old' }), 1000);
    await registerProject(dir, definition({ id: 'new' }), 2000);
    await registerProject(dir, definition({ id: 'gone' }), 3000);
    await setProjectArchived(dir, 'gone', true);
    await writeFile(join(dir, 'broken.json'), '[]');
    const list = await readBoardProjects(rootDir, 5000);
    expect(list.map(p => [p.id, Boolean(p.error)])).toEqual([['new', false], ['old', false], ['broken', true]]);
    expect(await readBoardProjects(join(rootDir, 'missing'), 0)).toEqual([]);
  });

  it('stamps completedAt once every uncut item is done, from the last item change', async () => {
    const dir = projectsDir(await root());
    await registerProject(dir, definition(), 1000);
    await updateProjectItem(dir, 'ems-sim-p1', 'T0.2', { state: 'done' }, 2000);
    const p = await updateProjectItem(dir, 'ems-sim-p1', 'T1.1', { state: 'done' }, 3000);
    expect(summarizeProject(p, 0).completedAt).toBe(3000);
    // A later gear switch bumps the project, not the completion time.
    expect(summarizeProject(await setProjectMode(dir, 'ems-sim-p1', 'manual', 'cli', 9000), 0).completedAt).toBe(3000);
    expect(summarizeProject(await updateProjectItem(dir, 'ems-sim-p1', 'T1.1', { state: 'doing' }, 4000), 0).completedAt).toBeUndefined();
    // Registered already done, no item stamps: falls back to the project time; nothing to do or all cut is not complete.
    const done = await registerProject(dir, { id: 'pre-done', title: 'x', repo: '/r', milestones: [{ id: 'M0', title: 'm', items: [{ id: 'a', title: 'a', state: 'done' }] }] }, 5000);
    expect(summarizeProject(done, 0).completedAt).toBe(5000);
    const cut = await registerProject(dir, { id: 'all-cut', title: 'x', repo: '/r', milestones: [{ id: 'M0', title: 'm', items: [{ id: 'a', title: 'a', state: 'cut' }] }] });
    expect(summarizeProject(cut, 0).completedAt).toBeUndefined();
  });

  it('hides a completed project from the board one day after completion', async () => {
    const rootDir = await root();
    const dir = projectsDir(rootDir);
    const day = 24 * 60 * 60 * 1000;
    await registerProject(dir, definition({ id: 'open' }), 1000);
    await registerProject(dir, { id: 'finished', title: 'x', repo: '/r', milestones: [{ id: 'M0', title: 'm', items: [{ id: 'a', title: 'a' }, { id: 'b', title: 'b', state: 'cut' }] }] }, 1000);
    await updateProjectItem(dir, 'finished', 'a', { state: 'done' }, 2000);
    expect((await readBoardProjects(rootDir, 2000 + day - 1)).map(p => p.id)).toEqual(['finished', 'open']);
    expect((await readBoardProjects(rootDir, 2000 + day)).map(p => p.id)).toEqual(['open']);
    // Hidden, not archived: reopening an item brings it back.
    expect((await readProject(dir, 'finished')).archived).toBe(false);
    await updateProjectItem(dir, 'finished', 'a', { state: 'doing' }, 2000 + 2 * day);
    expect((await readBoardProjects(rootDir, 2000 + 3 * day)).map(p => p.id)).toEqual(['finished', 'open']);
  });

  it('adds projects to the board snapshot without touching the task fields', async () => {
    const rootDir = await root();
    await registerProject(projectsDir(rootDir), definition(), 1000);
    const read = createCodingBoardReader({ listRepos: async () => [], readJobs: async () => [], readQueue: async () => ({ observedAt: 1, state: 'available', entries: [] }) });
    await read.settle(rootDir);
    const board = await read(rootDir, 5000);
    expect(board).toMatchObject({ tasks: [], merged: [], queue: [], idle: 0 });
    expect(board.projects.map(p => [p.id, p.mode, p.totals.done, p.totals.total])).toEqual([['ems-sim-p1', 'auto', 1, 4]]);
  });
});
