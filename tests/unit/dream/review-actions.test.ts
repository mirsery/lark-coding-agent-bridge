import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyReviewDecision,
  insertCorrection,
  locateChatScopes,
  parseReviewLines,
  reviewActions,
} from '../../../src/dream/review-actions.js';
import type { DreamReviewItem } from '../../../src/dream/state.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dream-review-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function put(rel: string, text: string): Promise<void> {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), text);
}

async function get(rel: string): Promise<string | undefined> {
  return readFile(join(dir, rel), 'utf8').catch(() => undefined);
}

async function exists(rel: string): Promise<boolean> {
  return stat(join(dir, rel)).then(() => true, () => false);
}

const REVIEW = [
  '# 梦境整理待确认',
  '',
  '- [aaaaaa] 疑似过时 `notes/memory/old-rule.md`（理由：换了做法；来源：S1#2；批次 b1）',
  '- [bbbbbb] 冲突 `notes/memory/a.md` ↔ 新说法「周报周四发」（理由：说法不同；来源：S1#2；批次 b1）',
  '',
].join('\n');

function item(patch: Partial<DreamReviewItem>): DreamReviewItem {
  return { hash: 'aaaaaa', batchId: 'b1', kind: 'stale', scopeId: 'oc_team', reason: 'r', status: 'pending', createdAt: 1, ...patch };
}

describe('applyReviewDecision', () => {
  it('keep only removes the mark from the review file', async () => {
    await put('notes/dream-review.md', REVIEW);
    await put('notes/memory/old-rule.md', '---\nname: old-rule\n---\n\n旧做法\n');
    const result = await applyReviewDecision(dir, item({ files: ['notes/memory/old-rule.md'] }), 'keep', { date: '2026-12-21' });
    expect(result).toEqual({ files: ['notes/dream-review.md'] });
    const review = await get('notes/dream-review.md');
    expect(review).not.toContain('[aaaaaa]');
    expect(review).toContain('[bbbbbb]');
    expect(await get('notes/memory/old-rule.md')).toContain('旧做法');
  });

  it('keep with the mark already gone changes nothing', async () => {
    const result = await applyReviewDecision(dir, item({ files: ['notes/memory/old-rule.md'] }), 'keep', { date: '2026-12-21' });
    expect(result).toEqual({ files: [] });
  });

  it('drop on ids removes the entries from the chat memory file, if they still read as the mark saw them', async () => {
    await put('notes/dream-review.md', REVIEW);
    await put('chats/oc_team.md', '# 记忆（本会话）\n\n- [111111] 周五发周报\n- [222222] 周报发群里\n');
    const stale = item({ ids: [{ id: '111111', where: 'chat', text: '周五发周报' }] });
    expect(await applyReviewDecision(dir, stale, 'drop', { date: '2026-12-21' })).toEqual({
      files: ['notes/dream-review.md', 'chats/oc_team.md'],
    });
    const chat = await get('chats/oc_team.md');
    expect(chat).not.toContain('111111');
    expect(chat).toContain('- [222222] 周报发群里');

    await put('MEMORY.md', '# 记忆（全局）\n\n- [333333] 后来被人改过的说法\n');
    const changed = item({ hash: 'bbbbbb', ids: [{ id: '333333', where: 'profile', text: '原来的说法' }] });
    expect(await applyReviewDecision(dir, changed, 'drop', { date: '2026-12-21' })).toEqual({
      error: '最新基线里 333333 已被改动或删除',
    });
    // nothing was written: the review mark is still there
    expect(await get('notes/dream-review.md')).toContain('[bbbbbb]');
  });

  it('drop on files deletes memory files and their index lines, never index pages', async () => {
    await put('notes/dream-review.md', REVIEW);
    await put('notes/memory/old-rule.md', '---\nname: old-rule\n---\n\n旧做法\n');
    await put('notes/memory/MEMORY.md', '# 索引\n- [旧做法](old-rule.md) — P1\n- [别的](other.md) — P2\n');
    await put('notes/memory/playbook-ops.md', '## 做法\n- [旧做法](./old-rule.md#why) — x\n- [留着](keep.md)\n');
    await put('notes/memory/other.md', '链到 [旧做法](old-rule.md) 的普通页面不动\n');
    const stale = item({ files: ['notes/memory/old-rule.md', 'notes/memory/MEMORY.md'] });
    const result = await applyReviewDecision(dir, stale, 'drop', { date: '2026-12-21' });
    expect(result).toEqual({
      files: ['notes/dream-review.md', 'notes/memory/old-rule.md', 'notes/memory/MEMORY.md', 'notes/memory/playbook-ops.md'],
    });
    expect(await exists('notes/memory/old-rule.md')).toBe(false);
    expect(await get('notes/memory/MEMORY.md')).toBe('# 索引\n- [别的](other.md) — P2\n');
    expect(await get('notes/memory/playbook-ops.md')).toBe('## 做法\n- [留着](keep.md)\n');
    expect(await get('notes/memory/other.md')).toContain('old-rule.md');
  });

  it('drop works inside a business line and matches links by path, not by file name', async () => {
    await put('notes/memory/ems-sim/deploy.md', '部署\n');
    await put('notes/memory/deploy.md', '别的部署\n');
    await put('notes/memory/MEMORY.md', '# 索引\n- [ems-sim](ems-sim/README.md)\n- [外层部署](deploy.md)\n- [线内部署](ems-sim/deploy.md)\n');
    await put('notes/memory/ems-sim/README.md', '# ems-sim\n- [部署](deploy.md)\n- [外层](../deploy.md)\n');
    const stale = item({ files: ['notes/memory/ems-sim/deploy.md', 'notes/memory/ems-sim/README.md'] });
    const result = await applyReviewDecision(dir, stale, 'drop', { date: '2026-12-22' });
    expect(result).toEqual({
      files: ['notes/memory/ems-sim/deploy.md', 'notes/memory/MEMORY.md', 'notes/memory/ems-sim/README.md'],
    });
    expect(await exists('notes/memory/ems-sim/deploy.md')).toBe(false);
    expect(await exists('notes/memory/deploy.md')).toBe(true);
    expect(await get('notes/memory/MEMORY.md')).toBe('# 索引\n- [ems-sim](ems-sim/README.md)\n- [外层部署](deploy.md)\n');
    expect(await get('notes/memory/ems-sim/README.md')).toBe('# ems-sim\n- [外层](../deploy.md)\n');
    expect(reviewActions(item({ files: ['notes/memory/ems-sim/README.md'] }))).toEqual(['keep']);
  });

  it('refuses to delete when only index pages are named', async () => {
    await put('notes/memory/MEMORY.md', '# 索引\n');
    const onlyIndex = item({ files: ['notes/memory/MEMORY.md', 'notes/memory/playbook-ops.md'] });
    expect(reviewActions(onlyIndex)).toEqual(['keep']);
    expect(await applyReviewDecision(dir, onlyIndex, 'drop', { date: '2026-12-21' })).toEqual({ error: '这条标记不能「删掉」' });
    expect(await exists('notes/memory/MEMORY.md')).toBe(true);
    // a conflict is never deleted
    expect(await applyReviewDecision(dir, item({ kind: 'conflict', text: 'x', files: ['notes/memory/a.md'] }), 'drop', { date: 'd' })).toHaveProperty('error');
  });

  it('refuses a path that leaves the checkout through a symlink', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'dream-review-out-'));
    try {
      await writeFile(join(outside, 'x.md'), 'outside');
      await mkdir(join(dir, 'notes'), { recursive: true });
      await symlink(outside, join(dir, 'notes', 'memory'));
      const result = await applyReviewDecision(dir, item({ files: ['notes/memory/x.md'] }), 'drop', { date: 'd' });
      expect(result).toEqual({ error: '路径越界：notes/memory/x.md' });
      expect(await readFile(join(outside, 'x.md'), 'utf8')).toBe('outside');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rewrite on ids keeps the first id with the new text and drops the rest', async () => {
    await put('MEMORY.md', '# 记忆（全局）\n\n- [111111] 甲\n- [222222] 乙\n- [333333] 丙\n');
    const merge = item({
      kind: 'merge',
      text: '甲和乙合起来',
      ids: [
        { id: '222222', where: 'profile', text: '乙' },
        { id: '111111', where: 'profile', text: '甲' },
      ],
    });
    expect(await applyReviewDecision(dir, merge, 'rewrite', { date: 'd' })).toEqual({ files: ['MEMORY.md'] });
    expect(await get('MEMORY.md')).toBe('# 记忆（全局）\n\n- [222222] 甲和乙合起来\n- [333333] 丙\n');
  });

  it('rewrite on files puts a correction line under the frontmatter, not into index pages', async () => {
    await put('notes/dream-review.md', REVIEW);
    await put('notes/memory/a.md', '---\nname: a\ndescription: d\n---\n\n周五发周报\n');
    await put('notes/memory/MEMORY.md', '# 索引\n- [a](a.md)\n');
    await put('notes/lessons/2026-12-01-case.md', '# 一个案例\n\n- 日期：2026-12-01\n');
    const conflict = item({
      hash: 'bbbbbb',
      kind: 'conflict',
      text: '周报周四发',
      files: ['notes/memory/a.md', 'notes/memory/MEMORY.md', 'notes/lessons/2026-12-01-case.md'],
    });
    const result = await applyReviewDecision(dir, conflict, 'rewrite', { date: '2026-12-21' });
    expect(result).toEqual({ files: ['notes/dream-review.md', 'notes/memory/a.md', 'notes/lessons/2026-12-01-case.md'] });
    const line = '> **更正（2026-12-21，梦境整理 b1，主人在确认卡片上确认）**：周报周四发';
    expect(await get('notes/memory/a.md')).toBe(`---\nname: a\ndescription: d\n---\n\n${line}\n\n周五发周报\n`);
    expect(await get('notes/lessons/2026-12-01-case.md')).toBe(`# 一个案例\n\n${line}\n\n- 日期：2026-12-01\n`);
    expect(await get('notes/memory/MEMORY.md')).toBe('# 索引\n- [a](a.md)\n');
    expect(await get('notes/dream-review.md')).not.toContain('[bbbbbb]');
  });

  it('refuses a rewrite without a new statement', async () => {
    await put('notes/memory/a.md', 'x\n');
    expect(await applyReviewDecision(dir, item({ files: ['notes/memory/a.md'] }), 'rewrite', { date: 'd' })).toHaveProperty('error');
    expect(insertCorrection('正文\n', '> 更正')).toBe('> 更正\n\n正文\n');
  });
});

describe('parseReviewLines', () => {
  const text = [
    '# 梦境整理待确认',
    '',
    '- [931a09] 冲突 `notes/memory/a.md`、`notes/memory/MEMORY.md` ↔ 新说法「周报改周四发」（理由：说法不同；来源：S1#2；批次 20261220-174150-71ea；未自动改：记忆文件由管理员在确认卡片上处理）',
    '- [6bd027] 疑似过时 `4ff9b3`（本会话）「周五发周报」（理由：已改；来源：S2#1；批次 20261219-010203-aaaa）',
    '- [77aa00] 建议合并 `111111`（全局）「甲」、`222222`（全局）「乙」 → 「甲乙」（理由：重复；来源：S1#1；批次 b2）',
    '- [123456] 随便写的一行',
    '- 没有 id 的行不算',
  ].join('\n');

  it('reads the marks flagLine writes and counts what it cannot read', () => {
    const { items, skipped } = parseReviewLines(text, 5);
    expect(skipped).toBe(1);
    expect(items).toEqual([
      {
        hash: '931a09',
        batchId: '20261220-174150-71ea',
        kind: 'conflict',
        scopeId: '',
        files: ['notes/memory/a.md', 'notes/memory/MEMORY.md'],
        text: '周报改周四发',
        reason: '说法不同',
        status: 'pending',
        createdAt: 5,
      },
      {
        hash: '6bd027',
        batchId: '20261219-010203-aaaa',
        kind: 'stale',
        scopeId: '',
        ids: [{ id: '4ff9b3', where: 'chat', text: '周五发周报' }],
        reason: '已改',
        status: 'pending',
        createdAt: 5,
      },
      {
        hash: '77aa00',
        batchId: 'b2',
        kind: 'merge',
        scopeId: '',
        ids: [
          { id: '111111', where: 'profile', text: '甲' },
          { id: '222222', where: 'profile', text: '乙' },
        ],
        text: '甲乙',
        reason: '重复',
        status: 'pending',
        createdAt: 5,
      },
    ]);
    // a chat entry without its scope offers only 保留 until the scope is found
    expect(reviewActions(items[1]!)).toEqual(['keep']);
  });

  it('finds the chat an imported 本会话 entry lives in', async () => {
    await put('chats/oc_team.md', '- [4ff9b3] 周五发周报\n');
    await put('chats/oc_other.md', '- [4ff9b3] 别的内容\n');
    const { items } = parseReviewLines(text, 5);
    const located = await locateChatScopes(dir, items);
    expect(located[1]!.scopeId).toBe('oc_team');
    expect(reviewActions(located[1]!)).toEqual(['drop', 'keep']);
    expect(located[0]).toBe(items[0]);
  });
});
