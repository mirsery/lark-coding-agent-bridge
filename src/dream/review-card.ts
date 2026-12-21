import { REVIEW_ACTION_LABEL, reviewActions } from './review-actions';
import type { DreamCardMergeState, DreamReviewAction, DreamReviewItem, DreamReviewKind, DreamReviewStatus } from './state';

/**
 * The confirmation card of 梦境整理: one row per review mark, with the
 * buttons the owner settles it with. A pure builder — the service decides
 * which items go on it and who gets it. Every click runs `/dream review
 * <hash> <action>` (the dispatcher turns `cmd: 'dream.review'` + `arg` into
 * that), and the card is redrawn with the outcome.
 *
 * At the bottom, for the PR the card's decisions go into: 「合并」 (disabled
 * while a row is still pending) and 「先不合」, which arrive as
 * `/dream merge <PR number>` / `/dream hold <PR number>` from the card only.
 */

export const MERGE_PENDING_HINT = '先处理完上面的标记';
export const HELD_LINE = '先不合（可以用 /dream review 重新发卡）';
export const SUPERSEDED_LINE = 'PR 在卡片发出后有了新提交，已重新发卡';

export const REVIEW_CARD_MAX_ROWS = 10;
const MAX_TEXT = 160;
const MAX_OLD_TEXT = 80;
const MAX_REASON = 120;

const KIND_LABEL: Record<DreamReviewKind, string> = { stale: '过时', conflict: '冲突', merge: '合并' };

const STATUS_LINE: Record<Exclude<DreamReviewStatus, 'pending'>, string> = {
  dropped: '✅ 已删掉',
  kept: '✅ 已保留',
  rewritten: '✅ 已按新说法改',
};

/** The merge step at the bottom of the card. */
export interface ReviewCardMerge {
  prNumber: number;
  state?: DreamCardMergeState;
  mergeCommit?: string;
  /** Why the last 「合并」 click did not merge; shown once, above the buttons. */
  error?: string;
}

export interface ReviewCardInput {
  batchId?: string;
  prUrl?: string;
  summary?: string;
  items: readonly DreamReviewItem[];
  merge?: ReviewCardMerge;
}

export function buildReviewCard(input: ReviewCardInput): object {
  const pending = input.items.filter((item) => item.status === 'pending').length;
  const merged = input.merge?.state === 'merged';
  const title = merged
    ? '梦境整理：已合并'
    : input.items.length === 0 || pending === 0
      ? '梦境整理：已全部处理'
      : `梦境整理：${pending} 条待确认`;
  const elements: object[] = [];
  if (input.summary) elements.push(markdown(escapeMd(input.summary)));
  if (input.prUrl) {
    elements.push({
      tag: 'button',
      text: plain(input.batchId ? `查看批次 ${input.batchId} 的 PR` : '查看 PR'),
      type: 'default',
      behaviors: [{ type: 'open_url', default_url: input.prUrl }],
    });
  }
  if (input.items.length === 0) elements.push(markdown('没有待确认的标记。'));
  const shown = input.items.slice(0, REVIEW_CARD_MAX_ROWS);
  shown.forEach((item, index) => {
    if (index > 0 || elements.length > 0) elements.push({ tag: 'hr' });
    elements.push(...reviewRow(item, index + 1));
  });
  const more = input.items.length - shown.length;
  if (more > 0) {
    elements.push(markdown(`还有 ${more} 条没列出来；处理完上面这些，再发 \`/dream review\` 看剩下的。`, 'notation'));
  }
  elements.push(
    markdown('每个按钮都会往对应的 PR 分支提交一次改动，合并 PR 后才生效。「保留」只是去掉这条标记。', 'notation'),
  );
  if (input.merge) elements.push({ tag: 'hr' }, ...mergeSection(input.merge, pending));
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: { title: plain(title), template: headerTemplate(input.merge, pending) },
    body: { direction: 'vertical', padding: '12px 12px 16px 12px', vertical_spacing: '8px', elements },
  };
}

function reviewRow(item: DreamReviewItem, ordinal: number): object[] {
  const lines = [`**${ordinal}. ${KIND_LABEL[item.kind]}**${item.batchId ? `　批次 ${escapeMd(item.batchId)}` : ''}`];
  const targets = [
    ...(item.ids ?? []).map(
      (entry) => `\`${entry.id}\`（${entry.where === 'profile' ? '全局' : '本会话'}）「${escapeMd(clip(entry.text, MAX_OLD_TEXT))}」`,
    ),
    ...(item.files ?? []).map((file) => `\`${file.replace(/`/g, '')}\``),
  ];
  if (targets.length > 0) lines.push(`涉及：${targets.join('、')}`);
  if (item.text) lines.push(`新说法：${escapeMd(clip(item.text, MAX_TEXT))}`);
  if (item.reason) lines.push(`理由：${escapeMd(clip(item.reason, MAX_REASON))}`);
  const out: object[] = [markdown(lines.join('\n'))];
  if (item.status !== 'pending') {
    out.push(markdown(STATUS_LINE[item.status], 'notation'));
    return out;
  }
  out.push({
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: '8px',
    columns: reviewActions(item).map((action) => ({
      tag: 'column',
      width: 'auto',
      elements: [reviewButton(item, action)],
    })),
  });
  return out;
}

/** Green only once the work is done: merged, or (without a merge step) every row settled. */
function headerTemplate(merge: ReviewCardMerge | undefined, pending: number): string {
  if (!merge) return pending > 0 ? 'blue' : 'green';
  if (merge.state === 'merged') return 'green';
  if (merge.state === 'held' || merge.state === 'superseded') return 'grey';
  return 'blue';
}

function mergeSection(merge: ReviewCardMerge, pending: number): object[] {
  switch (merge.state) {
    case 'merged':
      return [markdown(`✅ 已合并 · ${merge.mergeCommit ? `\`${merge.mergeCommit.slice(0, 7)}\`` : '合并提交未知'}`)];
    case 'held':
      return [markdown(HELD_LINE)];
    case 'superseded':
      return [markdown(SUPERSEDED_LINE)];
    default:
      break;
  }
  const out: object[] = [];
  if (merge.error) out.push(markdown(`❌ ${escapeMd(merge.error)}`));
  if (pending > 0) out.push(markdown(MERGE_PENDING_HINT, 'notation'));
  const arg = String(merge.prNumber);
  const mergeButton = {
    tag: 'button',
    text: plain('合并'),
    type: 'primary',
    behaviors: [{ type: 'callback', value: { cmd: 'dream.merge', arg } }],
    ...(pending > 0
      ? { disabled: true, disabled_tips: plain(MERGE_PENDING_HINT) }
      : { confirm: { title: plain(`合并 PR #${arg}？`), text: plain('squash 合并这个 PR，合并后改动生效。') } }),
  };
  const holdButton = {
    tag: 'button',
    text: plain('先不合'),
    type: 'default',
    behaviors: [{ type: 'callback', value: { cmd: 'dream.hold', arg } }],
  };
  out.push({
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: '8px',
    columns: [mergeButton, holdButton].map((button) => ({ tag: 'column', width: 'auto', elements: [button] })),
  });
  return out;
}

export function reviewButtonLabel(kind: DreamReviewKind, action: DreamReviewAction): string {
  return kind === 'conflict' && action === 'keep' ? '保留旧说法' : REVIEW_ACTION_LABEL[action];
}

function reviewButton(item: DreamReviewItem, action: DreamReviewAction): object {
  return {
    tag: 'button',
    text: plain(reviewButtonLabel(item.kind, action)),
    type: action === 'drop' ? 'danger' : action === 'rewrite' ? 'primary' : 'default',
    behaviors: [{ type: 'callback', value: { cmd: 'dream.review', arg: `${item.hash} ${action}` } }],
    ...(action === 'drop'
      ? { confirm: { title: plain('删掉这条记忆？'), text: plain('会在 PR 分支里删除对应的条目或文件，合并 PR 后生效。') } }
      : {}),
  };
}

function plain(content: string): object {
  return { tag: 'plain_text', content };
}

function markdown(content: string, size?: 'notation'): object {
  return { tag: 'markdown', content, ...(size ? { text_size: size } : {}) };
}

/** Long text cut at a character boundary, with an ellipsis. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
}

function escapeMd(text: string): string {
  return text.replace(/([*_`~[\]<>])/g, '\\$1');
}
