import { describe, expect, it } from 'vitest';
import {
  buildReviewCard,
  clip,
  HELD_LINE,
  MERGE_PENDING_HINT,
  REFRESH_RUNNING_LINE,
  REFRESH_TITLE,
  SUPERSEDED_LINE,
} from '../../../src/dream/review-card.js';
import type { DreamRefreshStep, DreamReviewItem } from '../../../src/dream/state.js';

function item(patch: Partial<DreamReviewItem>): DreamReviewItem {
  return {
    hash: 'a1b2c3',
    batchId: '20261220-174150-71ea',
    kind: 'stale',
    scopeId: 'oc_team',
    reason: '已经换了做法',
    status: 'pending',
    createdAt: 1,
    ...patch,
  };
}

/** Every button on the card, as label + value / url. */
type Button = { label: string; value?: { cmd: string; arg: string }; url?: string; confirm?: boolean; disabled?: boolean };
function buttons(card: object): Button[] {
  const out: Button[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (record.tag === 'button') {
      const behavior = (record.behaviors as Array<Record<string, unknown>>)[0]!;
      out.push({
        label: (record.text as { content: string }).content,
        ...(behavior.type === 'callback' ? { value: behavior.value as { cmd: string; arg: string } } : {}),
        ...(behavior.type === 'open_url' ? { url: behavior.default_url as string } : {}),
        ...(record.confirm ? { confirm: true } : {}),
        ...(record.disabled ? { disabled: true } : {}),
      });
      return;
    }
    Object.values(record).forEach(walk);
  };
  walk(card);
  return out;
}

function markdownOf(card: object): string {
  const parts: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (record.tag === 'markdown') parts.push(String(record.content));
    Object.values(record).forEach(walk);
  };
  walk(card);
  return parts.join('\n');
}

describe('buildReviewCard', () => {
  it('is a CardKit 2.0 card with a PR link and a title that counts pending rows', () => {
    const card = buildReviewCard({
      batchId: '20261220-174150-71ea',
      prUrl: 'https://github.com/acme/k/pull/7',
      summary: '批次有 1 条需要确认',
      items: [item({ files: ['notes/memory/old-rule.md'] })],
    }) as { schema: string; header: { title: { content: string }; template: string } };
    expect(card.schema).toBe('2.0');
    expect(card.header.title.content).toBe('梦境整理：1 条待确认');
    expect(card.header.template).toBe('blue');
    expect(buttons(card)[0]).toEqual({ label: '查看批次 20261220-174150-71ea 的 PR', url: 'https://github.com/acme/k/pull/7' });
  });

  it('gives each kind its own buttons, each carrying cmd dream.review and `<hash> <action>`', () => {
    const card = buildReviewCard({
      items: [
        item({ hash: 'aaaaaa', kind: 'stale', files: ['notes/memory/old-rule.md'], text: '改成新做法' }),
        item({ hash: 'bbbbbb', kind: 'conflict', files: ['notes/memory/a.md', 'notes/memory/MEMORY.md'], text: '新说法' }),
        item({ hash: 'cccccc', kind: 'merge', ids: [{ id: '4ff9b3', where: 'profile', text: '甲' }, { id: '5aa9b3', where: 'profile', text: '乙' }], text: '甲乙' }),
      ],
    });
    const list = buttons(card);
    expect(list.map((b) => [b.label, b.value?.arg])).toEqual([
      ['删掉', 'aaaaaa drop'],
      ['保留', 'aaaaaa keep'],
      ['按新说法改', 'aaaaaa rewrite'],
      ['保留旧说法', 'bbbbbb keep'],
      ['按新说法改', 'bbbbbb rewrite'],
      ['保留', 'cccccc keep'],
      ['按新说法改', 'cccccc rewrite'],
    ]);
    expect(list.every((b) => b.value?.cmd === 'dream.review')).toBe(true);
    expect(list.find((b) => b.label === '删掉')?.confirm).toBe(true);
    const text = markdownOf(card);
    expect(text).toContain('**1. 过时**');
    expect(text).toContain('**2. 冲突**');
    expect(text).toContain('**3. 合并**');
    expect(text).toContain('`notes/memory/a.md`');
    expect(text).toContain('`4ff9b3`（全局）「甲」');
  });

  it('offers only what can be done: no rewrite without a new statement, no delete without a target', () => {
    const card = buildReviewCard({
      items: [
        item({ hash: 'aaaaaa', kind: 'stale', ids: [{ id: '4ff9b3', where: 'chat', text: '旧' }] }),
        item({ hash: 'bbbbbb', kind: 'stale', scopeId: '', ids: [{ id: '4ff9b3', where: 'chat', text: '旧' }], text: '新' }),
        item({ hash: 'cccccc', kind: 'stale', files: ['notes/memory/MEMORY.md'] }),
      ],
    });
    expect(buttons(card).map((b) => b.value?.arg)).toEqual(['aaaaaa drop', 'aaaaaa keep', 'bbbbbb keep', 'cccccc keep']);
  });

  it('shows decided rows with their outcome and no buttons', () => {
    const card = buildReviewCard({
      items: [
        item({ hash: 'aaaaaa', status: 'dropped', files: ['notes/memory/old-rule.md'] }),
        item({ hash: 'bbbbbb', status: 'kept', kind: 'conflict', text: 'x', files: ['notes/memory/a.md'] }),
        item({ hash: 'cccccc', status: 'rewritten', kind: 'merge', text: 'x', ids: [{ id: '4ff9b3', where: 'profile', text: 'y' }] }),
      ],
    }) as { header: { title: { content: string }; template: string } };
    expect(buttons(card)).toEqual([]);
    const text = markdownOf(card);
    expect(text).toContain('已删掉');
    expect(text).toContain('已保留');
    expect(text).toContain('已按新说法改');
    expect(card.header.title.content).toBe('梦境整理：已全部处理');
    expect(card.header.template).toBe('green');
  });

  it('truncates long text, escapes Markdown and lists at most 10 rows', () => {
    const long = '很长的说法'.repeat(100);
    const items = Array.from({ length: 13 }, (_, index) =>
      item({ hash: index.toString(16).padStart(6, '0'), kind: 'conflict', text: long, reason: `理由 *${index}*`, files: ['notes/memory/a.md'] }),
    );
    const card = buildReviewCard({ items });
    const text = markdownOf(card);
    expect(text).not.toContain(long);
    expect(text).toContain('…');
    expect(text).toContain('理由 \\*0\\*');
    expect(text).toContain('还有 3 条没列出来');
    expect(buttons(card)).toHaveLength(20);
    expect(clip('一二三四五', 3)).toBe('一二…');
    expect(clip('a  b', 10)).toBe('a b');
  });

  describe('merge step', () => {
    const decided = [item({ hash: 'aaaaaa', status: 'dropped', files: ['notes/memory/old-rule.md'] })];
    const pending = [...decided, item({ hash: 'bbbbbb', kind: 'conflict', text: '新', files: ['notes/memory/a.md'] })];
    const mergeButtons = (card: object) => buttons(card).filter((b) => b.value?.cmd === 'dream.merge' || b.value?.cmd === 'dream.hold');

    it('shows 合并 disabled with a hint while a row is pending, and 先不合 next to it', () => {
      const card = buildReviewCard({ items: pending, merge: { prNumber: 7 } }) as { header: { template: string } };
      expect(mergeButtons(card)).toEqual([
        { label: '合并', value: { cmd: 'dream.merge', arg: '7' }, disabled: true },
        { label: '先不合', value: { cmd: 'dream.hold', arg: '7' } },
      ]);
      expect(markdownOf(card)).toContain(MERGE_PENDING_HINT);
      expect(card.header.template).toBe('blue');
    });

    it('enables 合并 (behind a confirmation) once every row is decided, but the header is not green before the merge', () => {
      const card = buildReviewCard({ items: decided, merge: { prNumber: 7 } }) as { header: { template: string; title: { content: string } } };
      expect(mergeButtons(card)).toEqual([
        { label: '合并', value: { cmd: 'dream.merge', arg: '7' }, confirm: true },
        { label: '先不合', value: { cmd: 'dream.hold', arg: '7' } },
      ]);
      expect(markdownOf(card)).not.toContain(MERGE_PENDING_HINT);
      expect(card.header.template).toBe('blue');
      expect(card.header.title.content).toBe('梦境整理：已全部处理');
    });

    it('without any row still offers the merge, and does not claim something was settled', () => {
      const card = buildReviewCard({ summary: '新增 109 条', items: [], merge: { prNumber: 60 } }) as {
        header: { template: string; title: { content: string } };
      };
      expect(mergeButtons(card).map((b) => [b.label, b.disabled])).toEqual([
        ['合并', undefined],
        ['先不合', undefined],
      ]);
      expect(card.header.title.content).toBe('梦境整理：等待合并');
      expect(card.header.template).toBe('blue');
      expect(markdownOf(card)).toContain('新增 109 条');
      expect(markdownOf(card)).not.toContain('每个按钮都会');
      const held = buildReviewCard({ items: [], merge: { prNumber: 60, state: 'held' } }) as typeof card;
      expect(held.header.title.content).toBe('梦境整理：没有待确认的标记');
    });

    it('turns green with the merge commit and no buttons once merged', () => {
      const card = buildReviewCard({
        prUrl: 'https://github.com/acme/k/pull/7',
        items: decided,
        merge: { prNumber: 7, state: 'merged', mergeCommit: '0123456789abcdef0123456789abcdef01234567' },
      }) as { header: { template: string; title: { content: string } } };
      expect(card.header.template).toBe('green');
      expect(card.header.title.content).toBe('梦境整理：已合并');
      expect(markdownOf(card)).toContain('已合并 · `0123456`');
      expect(buttons(card).filter((b) => b.value)).toEqual([]);
    });

    it('says 先不合 or 已重新发卡 instead of buttons, and shows a refusal above them', () => {
      const held = buildReviewCard({ items: decided, merge: { prNumber: 7, state: 'held' } });
      expect(markdownOf(held)).toContain(HELD_LINE);
      expect(mergeButtons(held)).toEqual([]);
      const superseded = buildReviewCard({ items: decided, merge: { prNumber: 7, state: 'superseded' } });
      expect(markdownOf(superseded)).toContain(SUPERSEDED_LINE);
      expect(mergeButtons(superseded)).toEqual([]);
      const refused = buildReviewCard({ items: decided, merge: { prNumber: 7, error: 'PR 有冲突，先解决冲突再合并。' } });
      expect(markdownOf(refused)).toContain('❌ PR 有冲突');
      expect(mergeButtons(refused)).toHaveLength(2);
    });

    it('has no merge step without a PR', () => {
      expect(mergeButtons(buildReviewCard({ items: decided }))).toEqual([]);
    });
  });

  describe('合并后刷新', () => {
    const decided = [item({ hash: 'aaaaaa', status: 'dropped', files: ['notes/memory/old-rule.md'] })];
    const merged = (steps: DreamRefreshStep[], running: boolean, evalFailures?: Array<{ skill: string; tail: string }>) =>
      buildReviewCard({
        items: decided,
        merge: {
          prNumber: 7,
          state: 'merged',
          mergeCommit: '0123456789abcdef0123456789abcdef01234567',
          refresh: { steps, running, ...(evalFailures ? { evalFailures } : {}) },
        },
      }) as { header: { template: string } };
    const refreshButtons = (card: object) => buttons(card).filter((b) => b.value?.cmd === 'dream.refresh');
    const steps = (...statuses: Array<[DreamRefreshStep['status'], string?]>): DreamRefreshStep[] =>
      (['knowledge', 'skills', 'plugins', 'evals', 'ledgers'] as const).map((id, index) => {
        const [status, detail] = statuses[index] ?? ['pending'];
        return { id, status, ...(detail ? { detail } : {}) };
      });

    it('shows every step waiting, then each one as it runs, with no retry button while running', () => {
      const waiting = merged(steps(), true);
      const text = markdownOf(waiting);
      expect(text).toContain(REFRESH_TITLE);
      expect(text).toContain('⏳ 1. 拉取知识库 · 等待');
      expect(text).toContain('⏳ 5. 标记梦境名单台账 · 等待');
      expect(text).toContain(REFRESH_RUNNING_LINE);
      expect(refreshButtons(waiting)).toEqual([]);
      expect(waiting.header.template).toBe('green');

      const midway = markdownOf(merged(steps(['ok', '已拉取，下一轮对话生效'], ['running']), true));
      expect(midway).toContain('✅ 1. 拉取知识库 · 已拉取，下一轮对话生效');
      expect(midway).toContain('⏳ 2. 同步技能库 · 进行中');
      expect(midway).toContain('⏳ 3. 刷新终端插件 · 等待');
    });

    it('sums up a finished refresh, skipped steps included, without buttons', () => {
      const card = merged(
        steps(['ok'], ['skipped', '跳过（没有技能改动）'], ['ok', '技能库、插件和部门知识库已刷新'], ['skipped', '跳过（没有技能改动）'], ['ok', '已标记 1 份台账为已提炼']),
        false,
      );
      const text = markdownOf(card);
      expect(text).toContain('⏭ 2. 同步技能库 · 跳过（没有技能改动）');
      expect(text).toContain('刷新完成：3 步成功，2 步跳过');
      expect(text).not.toContain(REFRESH_RUNNING_LINE);
      expect(refreshButtons(card)).toEqual([]);
      expect(card.header.template).toBe('green');
    });

    it('marks failed steps, lists failing regression cases and offers 重试刷新 from the first failed step', () => {
      const card = merged(
        steps(['ok'], ['ok'], ['failed', 'brain refresh 失败（退出码 1）：a / b / c'], ['failed', '1 个没通过：deploy'], ['ok']),
        false,
        [{ skill: 'deploy', tail: 'case-1 0.2 / 不及格' }],
      );
      const text = markdownOf(card);
      expect(text).toContain('❌ 3. 刷新终端插件 · brain refresh 失败（退出码 1）：a / b / c');
      expect(text).toContain('回归题没通过');
      expect(text).toContain('`deploy`：case-1 0.2 / 不及格');
      expect(text).toContain('2 步失败');
      expect(text).toContain('从第 3 步重跑');
      expect(refreshButtons(card)).toEqual([{ label: '重试刷新', value: { cmd: 'dream.refresh', arg: '7' } }]);
      expect(card.header.template).toBe('orange');
    });

    it('shows steps a restart never reached as not run, with the retry button', () => {
      const card = merged(steps(['ok'], ['failed', 'bridge 重启时中断']), false);
      const text = markdownOf(card);
      expect(text).toContain('❌ 2. 同步技能库 · bridge 重启时中断');
      expect(text).toContain('⏸ 3. 刷新终端插件 · 没有执行');
      expect(text).toContain('3 步没有执行');
      expect(refreshButtons(card)).toHaveLength(1);
    });

    it('has no refresh section before the merge', () => {
      const card = buildReviewCard({ items: decided, merge: { prNumber: 7, refresh: { steps: steps(), running: true } } });
      expect(markdownOf(card)).not.toContain(REFRESH_TITLE);
    });
  });
});
