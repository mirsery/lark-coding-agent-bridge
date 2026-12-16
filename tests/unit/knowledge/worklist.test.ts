import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WORKLIST_MAX_ITEMS,
  WorklistError,
  WorklistStore,
  formatWorklistLine,
  worklistForPrompt,
  worklistsDir,
} from '../../../src/knowledge/worklist';
import { parseWorklistArgs, worklistTarget } from '../../../src/knowledge/worklist-command';

let profileDir: string;
let store: WorklistStore;
const NOW = new Date('2026-12-16T02:05:00.000Z');

beforeEach(async () => {
  profileDir = await mkdtemp(join(tmpdir(), 'worklist-'));
  store = new WorklistStore(worklistsDir(profileDir), () => NOW);
});
afterEach(async () => {
  await rm(profileDir, { recursive: true, force: true });
});

const fileOf = (chatId: string) => join(profileDir, 'worklists', `${chatId}.json`);

describe('WorklistStore (IM-05)', () => {
  it('adds, updates and removes one-line items per chat, in a private file', async () => {
    const { item, count } = await store.add('oc_a', { text: '  迁移 EU 日报\n — 等确认  ', owner: '张三' });
    expect(count).toBe(1);
    expect(item).toMatchObject({ text: '迁移 EU 日报 — 等确认', owner: '张三', updatedAt: NOW.toISOString() });
    expect(item.id).toMatch(/^[0-9a-f]{4}$/);
    expect((await stat(fileOf('oc_a'))).mode & 0o777).toBe(0o600);
    expect(await store.list('oc_b')).toEqual([]);

    const updated = await store.update('oc_a', item.id.toUpperCase(), { text: '迁移 EU 日报 — 已切换，观察一天' });
    expect(updated).toMatchObject({ id: item.id, text: '迁移 EU 日报 — 已切换，观察一天', owner: '张三' });
    expect(await store.update('oc_a', item.id, { owner: '' })).not.toHaveProperty('owner');

    expect((await store.done('oc_a', item.id)).id).toBe(item.id);
    await expect(stat(fileOf('oc_a'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await store.list('oc_a')).toEqual([]);
  });

  it(`caps a chat at ${WORKLIST_MAX_ITEMS} items and tells the writer how to make room`, async () => {
    for (let i = 0; i < WORKLIST_MAX_ITEMS; i++) await store.add('oc_a', { text: `事项 ${i}` });
    await expect(store.add('oc_a', { text: '第九条' })).rejects.toThrow(/上限 8.*done.*update/);
    expect(await store.list('oc_a')).toHaveLength(WORKLIST_MAX_ITEMS);
    expect(await store.clear('oc_a')).toBe(WORKLIST_MAX_ITEMS);
    expect(await store.clear('oc_a')).toBe(0);
  });

  it('refuses empty, over-long and malformed input', async () => {
    await expect(store.add('oc_a', { text: '   ' })).rejects.toBeInstanceOf(WorklistError);
    await expect(store.add('oc_a', { text: '字'.repeat(101) })).rejects.toThrow(/最多 100 字/);
    await expect(store.add('oc_a', { text: '字'.repeat(100) })).resolves.toBeDefined();
    await expect(store.add('oc_a', { text: 'x', owner: 'o'.repeat(41) })).rejects.toThrow(/发起人/);
    await expect(store.update('oc_a', 'zz', { text: 'x' })).rejects.toThrow(/id 不合法/);
    await expect(store.update('oc_a', 'beef', { text: 'x' })).rejects.toThrow(/没有 beef/);
    await expect(store.update('oc_a', 'beef', {})).rejects.toThrow(/需要新的内容/);
    await expect(store.done('oc_a', 'beef')).rejects.toThrow(/没有 beef/);
    await expect(store.add('../etc', { text: 'x' })).rejects.toThrow(/会话 id 不合法/);
    await expect(store.list('oc_a/../b')).rejects.toBeInstanceOf(WorklistError);
  });

  it('never overwrites a damaged file', async () => {
    await mkdir(join(profileDir, 'worklists'), { recursive: true });
    await writeFile(fileOf('oc_a'), '{oops');
    await expect(store.list('oc_a')).rejects.toThrow(/已损坏/);
    await expect(store.add('oc_a', { text: 'x' })).rejects.toThrow(/已损坏/);
    await expect(store.clear('oc_a')).rejects.toThrow(/已损坏/);
    expect(await readFile(fileOf('oc_a'), 'utf8')).toBe('{oops');
  });

  it('keeps every concurrent add', async () => {
    const other = new WorklistStore(worklistsDir(profileDir));
    await Promise.all(
      Array.from({ length: 6 }, (_, i) => (i % 2 ? store : other).add('oc_a', { text: `并发 ${i}` })),
    );
    const items = await store.list('oc_a');
    expect(items.map((i) => i.text).sort()).toEqual([0, 1, 2, 3, 4, 5].map((i) => `并发 ${i}`));
    expect(new Set(items.map((i) => i.id)).size).toBe(6);
  });

  it('formats one line per item', () => {
    expect(formatWorklistLine({ id: 'a1b2', text: '事项 — 状态', owner: '张三', updatedAt: 'bad' })).toBe(
      '[a1b2] 事项 — 状态（张三）',
    );
    expect(formatWorklistLine({ id: 'a1b2', text: '事项', updatedAt: '' })).toBe('[a1b2] 事项');
    expect(formatWorklistLine({ id: 'a1b2', text: '事项', updatedAt: NOW.toISOString() })).toMatch(
      /^\[a1b2\] 事项（\d\d-\d\d \d\d:\d\d）$/,
    );
  });
});

describe('worklistForPrompt', () => {
  it('returns the list only when it has items, and swallows a damaged file', async () => {
    expect(await worklistForPrompt(profileDir, 'oc_a')).toBeUndefined();
    expect(await worklistForPrompt(undefined, 'oc_a')).toBeUndefined();
    expect(await worklistForPrompt(profileDir, 'bad/id')).toBeUndefined();
    await store.add('oc_a', { text: '事项' });
    expect(await worklistForPrompt(profileDir, 'oc_a')).toMatchObject({ chatId: 'oc_a', items: [{ text: '事项' }] });

    await writeFile(fileOf('oc_b'), 'nope');
    const errors: unknown[] = [];
    expect(await worklistForPrompt(profileDir, 'oc_b', (e) => errors.push(e))).toBeUndefined();
    expect(errors).toHaveLength(1);
  });
});

describe('parseWorklistArgs', () => {
  it('reads subcommand, positionals and options in both spellings', () => {
    expect(parseWorklistArgs(['add', '迁移', '日报', '--owner', '张三'])).toEqual({
      sub: 'add',
      positional: ['迁移', '日报'],
      owner: '张三',
    });
    expect(parseWorklistArgs(['show', '--json', '--chat=oc_b', '--profile', 'p'])).toEqual({
      sub: 'show',
      positional: [],
      json: true,
      chat: 'oc_b',
      profile: 'p',
    });
    expect(parseWorklistArgs(['add', '--', '--不是选项']).positional).toEqual(['--不是选项']);
  });

  it('refuses unknown subcommands and options', () => {
    expect(() => parseWorklistArgs(['rm', 'x'])).toThrow(/用法/);
    expect(() => parseWorklistArgs([])).toThrow(/用法/);
    expect(() => parseWorklistArgs(['show', '--all'])).toThrow(/未知选项/);
    expect(() => parseWorklistArgs(['add', 'x', '--owner'])).toThrow(/需要一个值/);
  });
});

describe('worklistTarget', () => {
  const run = { LARK_REQUESTER_CHAT: 'oc_a', LARK_CHANNEL_PROFILE: 'claude' };

  it('defaults to the run\'s chat and profile', () => {
    expect(worklistTarget({}, { ...run, LARK_REQUESTER_ROLE: 'guest' })).toEqual({ chatId: 'oc_a', profile: 'claude' });
    expect(worklistTarget({ chat: 'oc_a' }, { ...run, LARK_REQUESTER_ROLE: 'admin' })).toEqual({ chatId: 'oc_a', profile: 'claude' });
  });

  it('keeps runs the owner did not start to their own chat and bot', () => {
    for (const role of ['guest', 'admin']) {
      expect(() => worklistTarget({ chat: 'oc_b' }, { ...run, LARK_REQUESTER_ROLE: role })).toThrow(/--chat/);
      expect(() => worklistTarget({ profile: 'codex' }, { ...run, LARK_REQUESTER_ROLE: role })).toThrow(/--profile/);
      expect(() => worklistTarget({}, { LARK_REQUESTER_ROLE: role })).toThrow(/没有所属会话/);
    }
  });

  it('lets the owner, and the host shell, name any chat', () => {
    expect(worklistTarget({ chat: 'oc_b', profile: 'codex' }, { ...run, LARK_REQUESTER_ROLE: 'owner' })).toEqual({
      chatId: 'oc_b',
      profile: 'codex',
    });
    expect(worklistTarget({ chat: 'oc_b' }, {})).toEqual({ chatId: 'oc_b' });
    expect(() => worklistTarget({}, {})).toThrow(/--chat/);
  });
});
