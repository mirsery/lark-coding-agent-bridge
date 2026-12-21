import { describe, expect, it } from 'vitest';
import { buildReviewCard, clip } from '../../../src/dream/review-card.js';
import type { DreamReviewItem } from '../../../src/dream/state.js';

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
function buttons(card: object): Array<{ label: string; value?: { cmd: string; arg: string }; url?: string; confirm?: boolean }> {
  const out: Array<{ label: string; value?: { cmd: string; arg: string }; url?: string; confirm?: boolean }> = [];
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
});
