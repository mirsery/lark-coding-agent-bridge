import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isSafeTaskList, resolveDreamSettings } from '../../../src/config/schema.js';
import { buildDreamScopePrompt } from '../../../src/dream/prompt.js';
import type { DreamScopeInput } from '../../../src/dream/select.js';
import { TASK_DIGEST_CHARS, TASKS_PER_SCOPE, loadDreamTasks, openLedgersForScope, tasksForScope } from '../../../src/dream/tasks.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dream-tasks-'));
  await mkdir(join(dir, 'notes'), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const entry = (patch: Record<string, unknown> = {}) => ({
  id: 'vitapower-bridge',
  title: 'VitaPower AI 模式收益桥图',
  ledger: '~/.lark-channel/tasks/vitapower-bridge.md',
  scope: 'oc_team:omt_topic1',
  initiator: '周小华',
  milestones: { done: 7, total: 8 },
  status: '进行中',
  distill: '待提炼',
  digest: '- 线上没有 Hold：不动作时按电表自发自用',
  updated: '2026-12-12',
  ...patch,
});

async function list(tasks: unknown[]): Promise<void> {
  await writeFile(join(dir, 'notes', 'dream-list.json'), JSON.stringify({ version: 1, tasks }));
}

describe('dreamTuning.taskList', () => {
  it('accepts only a relative .json path inside the knowledge repository', () => {
    expect(isSafeTaskList('notes/dream-list.json')).toBe(true);
    expect(isSafeTaskList('../dream-list.json')).toBe(false);
    expect(isSafeTaskList('/etc/dream-list.json')).toBe(false);
    expect(isSafeTaskList('notes/.hidden.json')).toBe(false);
    expect(isSafeTaskList('notes/dream-list.md')).toBe(false);
    expect(resolveDreamSettings({ taskList: ' notes/dream-list.json ' }).taskList).toBe('notes/dream-list.json');
    expect(resolveDreamSettings({ taskList: '../x.json' }).taskList).toBeUndefined();
    expect(resolveDreamSettings({}).taskList).toBeUndefined();
  });
});

describe('loadDreamTasks', () => {
  it('reads well-formed entries, drops malformed ones, masks secrets and caps the digest', async () => {
    await list([
      entry(),
      entry({ id: 'long', scope: 'oc_team', digest: `token ghp_${'z'.repeat(36)} ${'长'.repeat(TASK_DIGEST_CHARS + 50)}` }),
      { id: 'no-scope', title: 'x' },
      'not an object',
      entry({ id: 'bad-scope', scope: 42 }),
    ]);
    const tasks = await loadDreamTasks(dir, 'notes/dream-list.json');
    expect(tasks.map((task) => task.id)).toEqual(['vitapower-bridge', 'long']);
    expect(tasks[0]).toMatchObject({ title: 'VitaPower AI 模式收益桥图', scope: 'oc_team:omt_topic1', milestones: '7/8', distilled: false });
    expect(tasks[1]!.digest).not.toContain('ghp_');
    expect(tasks[1]!.digest.length).toBeLessThanOrEqual(TASK_DIGEST_CHARS + 1);
  });

  it('returns nothing for a missing file, bad JSON, an unsafe path or a symlink', async () => {
    expect(await loadDreamTasks(dir, 'notes/dream-list.json')).toEqual([]);
    await writeFile(join(dir, 'notes', 'dream-list.json'), '{not json');
    expect(await loadDreamTasks(dir, 'notes/dream-list.json')).toEqual([]);
    expect(await loadDreamTasks(dir, '../dream-list.json')).toEqual([]);
    const outside = await mkdtemp(join(tmpdir(), 'dream-tasks-out-'));
    await writeFile(join(outside, 'x.json'), JSON.stringify({ tasks: [entry()] }));
    await symlink(join(outside, 'x.json'), join(dir, 'notes', 'linked.json'));
    expect(await loadDreamTasks(dir, 'notes/linked.json')).toEqual([]);
    await rm(outside, { recursive: true, force: true });
  });

  it('gives a scope only its own tasks that still wait for distilling', async () => {
    await list([
      entry(),
      entry({ id: 'other-topic', scope: 'oc_team:omt_topic2' }),
      entry({ id: 'chat-level', scope: 'oc_team' }),
      entry({ id: 'done', distill: '已提炼 2026-12-12，memory/x' }),
      ...Array.from({ length: TASKS_PER_SCOPE + 2 }, (_, i) => entry({ id: `many-${i}`, scope: 'oc_busy' })),
    ]);
    const tasks = await loadDreamTasks(dir, 'notes/dream-list.json');
    expect(tasksForScope(tasks, 'oc_team:omt_topic1').map((task) => task.id)).toEqual(['vitapower-bridge']);
    expect(tasksForScope(tasks, 'oc_team').map((task) => task.id)).toEqual(['chat-level']);
    expect(tasksForScope(tasks, 'oc_nobody')).toEqual([]);
    expect(tasksForScope(tasks, 'oc_busy')).toHaveLength(TASKS_PER_SCOPE);
  });
});

describe('long_tasks prompt section', () => {
  const scope: DreamScopeInput = {
    scopeId: 'oc_team:omt_topic1',
    sessions: [
      {
        record: { key: 'claude:s1', agentId: 'claude', handle: 's1', scopeId: 'oc_team:omt_topic1', cwd: '/tmp', firstSeenAt: 0, lastSeenAt: 0, consumed: 0 },
        ref: 'S1',
        nextConsumed: 1,
        nextHash: 'h',
        restarted: false,
        exchanges: [{ index: 1, senderId: 'ou_a', senderType: 'user', mixedSenders: false, user: '继续', assistant: '好的' }],
      },
    ],
  };
  const base = { scope, profileMemory: [], chatMemory: [], skills: [], isAdmin: () => false };

  it('adds the section and its rule only when the scope has tasks', async () => {
    expect(buildDreamScopePrompt(base).prompt).not.toContain('long_tasks');
    await list([entry()]);
    const longTasks = tasksForScope(await loadDreamTasks(dir, 'notes/dream-list.json'), scope.scopeId);
    const { prompt } = buildDreamScopePrompt({ ...base, longTasks });
    expect(prompt).toContain('<long_tasks>');
    expect(prompt).toContain('线上没有 Hold');
    expect(prompt).toMatch(/\n9\. long_tasks/);
    const both = buildDreamScopePrompt({ ...base, longTasks, referenceNotes: [{ path: 'notes/INDEX.md', text: '索引' }] }).prompt;
    expect(both).toMatch(/\n9\. reference_notes/);
    expect(both).toMatch(/\n10\. long_tasks/);
    expect(prompt).not.toContain('~/.lark-channel/tasks');
  });
});

describe('openLedgersForScope', () => {
  it("lists this scope's unfinished ledgers, newest first", () => {
    const base = { title: 't', distilled: false, digest: '' };
    const tasks = [
      { ...base, id: 'a', scope: 'oc_x:omt_1', ledger: '~/t/a.md', status: '进行中', updated: '2026-12-10' },
      { ...base, id: 'b', scope: 'oc_x:omt_1', ledger: '~/t/b.md', status: '进行中', updated: '2026-12-15' },
      { ...base, id: 'c', scope: 'oc_x:omt_1', ledger: '~/t/c.md', status: '已完成', updated: '2026-12-15' },
      { ...base, id: 'd', scope: 'oc_x:omt_2', ledger: '~/t/d.md', status: '进行中', updated: '2026-12-15' },
      { ...base, id: 'e', scope: 'oc_x:omt_1', status: '进行中', updated: '2026-12-15' },
    ];
    expect(openLedgersForScope(tasks, 'oc_x:omt_1')).toEqual(['~/t/b.md', '~/t/a.md']);
  });

  it('keeps only a ~/ or absolute ledger path from the list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dream-ledger-'));
    try {
      await writeFile(join(dir, 'list.json'), JSON.stringify({ tasks: [
        { id: 'a', title: 'A', scope: 'oc_x', ledger: '~/.lark-channel/tasks/a.md' },
        { id: 'b', title: 'B', scope: 'oc_x', ledger: 'tasks/b.md' },
      ] }));
      const tasks = await loadDreamTasks(dir, 'list.json');
      expect(tasks.map((t) => t.ledger)).toEqual(['~/.lark-channel/tasks/a.md', undefined]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
