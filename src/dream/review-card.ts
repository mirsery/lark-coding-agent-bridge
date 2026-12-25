import { REFRESH_STEP_LABEL } from './refresh';
import { REVIEW_ACTION_LABEL, reviewActions } from './review-actions';
import type {
  DreamCardMergeState,
  DreamCardRefresh,
  DreamRefreshStep,
  DreamReviewAction,
  DreamReviewItem,
  DreamReviewKind,
  DreamReviewStatus,
} from './state';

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
 * A batch without marks gets a card with only this part.
 *
 * Once merged, 「合并后刷新」 lists the bridge's refresh steps with where each
 * stands; when one did not finish, 「重试刷新」 (`/dream refresh <PR number>`,
 * from the card only) runs it and the steps after it again.
 */

export const MERGE_PENDING_HINT = '先处理完上面的标记';
export const HELD_LINE = '先不合（可以用 /dream review 重新发卡）';
export const SUPERSEDED_LINE = 'PR 在卡片发出后有了新提交，已重新发卡';
export const REFRESH_TITLE = '合并后刷新';
export const REFRESH_RUNNING_LINE = '正在刷新，每做完一步卡片会更新。';
export const REFRESH_RETRY_LABEL = '重试刷新';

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
  /** 合并后刷新, once merged. */
  refresh?: ReviewCardRefresh;
}

export interface ReviewCardRefresh {
  steps: readonly DreamRefreshStep[];
  /** A round is running or about to: no retry button, pending steps read as waiting. */
  running: boolean;
  evalFailures?: DreamCardRefresh['evalFailures'];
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
  const empty = input.items.length === 0;
  const title = merged
    ? '梦境整理：已合并'
    : empty
      ? input.merge && !input.merge.state
        ? '梦境整理：等待合并'
        : '梦境整理：没有待确认的标记'
      : pending === 0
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
  if (empty && !input.summary) elements.push(markdown('没有待确认的标记。'));
  const shown = input.items.slice(0, REVIEW_CARD_MAX_ROWS);
  shown.forEach((item, index) => {
    if (index > 0 || elements.length > 0) elements.push({ tag: 'hr' });
    elements.push(...reviewRow(item, index + 1));
  });
  const more = input.items.length - shown.length;
  if (more > 0) {
    elements.push(markdown(`还有 ${more} 条没列出来；处理完上面这些，再发 \`/dream review\` 看剩下的。`, 'notation'));
  }
  if (!empty) {
    elements.push(
      markdown('每个按钮都会往对应的 PR 分支提交一次改动，合并 PR 后才生效。「保留」只是去掉这条标记。', 'notation'),
    );
  }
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
  if (merge.state === 'merged') {
    const refresh = merge.refresh;
    return refresh && !refresh.running && refresh.steps.some((step) => step.status === 'failed' || step.status === 'pending')
      ? 'orange'
      : 'green';
  }
  if (merge.state === 'held' || merge.state === 'superseded') return 'grey';
  return 'blue';
}

function mergeSection(merge: ReviewCardMerge, pending: number): object[] {
  switch (merge.state) {
    case 'merged':
      return [
        markdown(`✅ 已合并 · ${merge.mergeCommit ? `\`${merge.mergeCommit.slice(0, 7)}\`` : '合并提交未知'}`),
        ...(merge.refresh ? refreshSection(merge.refresh, String(merge.prNumber)) : []),
      ];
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

const REFRESH_DETAIL_MAX = 140;
const REFRESH_TAIL_MAX = 200;

function refreshSection(refresh: ReviewCardRefresh, arg: string): object[] {
  const lines = refresh.steps.map((step, index) => {
    const [icon, fallback] = refreshIcon(step, refresh.running);
    const detail = step.detail ?? fallback;
    return `${icon} ${index + 1}. ${REFRESH_STEP_LABEL[step.id]}${detail ? ` · ${escapeMd(clip(detail, REFRESH_DETAIL_MAX))}` : ''}`;
  });
  const out: object[] = [{ tag: 'hr' }, markdown(`**${REFRESH_TITLE}**\n${lines.join('\n')}`)];
  const failures = refresh.evalFailures ?? [];
  if (failures.length > 0) {
    out.push(
      markdown(
        [
          '**回归题没通过，请看一下：**',
          ...failures.map((item) => `- \`${item.skill.replace(/`/g, '')}\`：${escapeMd(clip(item.tail, REFRESH_TAIL_MAX))}`),
        ].join('\n'),
      ),
    );
  }
  if (refresh.running) {
    out.push(markdown(REFRESH_RUNNING_LINE, 'notation'));
    return out;
  }
  const failed = refresh.steps.filter((step) => step.status === 'failed').length;
  const unrun = refresh.steps.filter((step) => step.status === 'pending' || step.status === 'running').length;
  if (failed === 0 && unrun === 0) {
    const ok = refresh.steps.filter((step) => step.status === 'ok').length;
    const skipped = refresh.steps.length - ok;
    out.push(markdown(`刷新完成：${ok} 步成功${skipped > 0 ? `，${skipped} 步跳过` : ''}。新的记忆和技能下一轮对话生效。`, 'notation'));
    return out;
  }
  const first = refresh.steps.findIndex((step) => step.status !== 'ok' && step.status !== 'skipped') + 1;
  const what = [failed > 0 ? `${failed} 步失败` : undefined, unrun > 0 ? `${unrun} 步没有执行` : undefined].filter(Boolean).join('，');
  out.push(markdown(`刷新没有全部完成：${what}。合并不受影响；点「${REFRESH_RETRY_LABEL}」从第 ${first} 步重跑。`, 'notation'));
  out.push({
    tag: 'button',
    text: plain(REFRESH_RETRY_LABEL),
    type: 'primary',
    behaviors: [{ type: 'callback', value: { cmd: 'dream.refresh', arg } }],
  });
  return out;
}

/** Icon of a step and the words shown when it has no detail of its own. */
function refreshIcon(step: DreamRefreshStep, running: boolean): [string, string | undefined] {
  switch (step.status) {
    case 'ok':
      return ['✅', undefined];
    case 'failed':
      return ['❌', '失败'];
    case 'skipped':
      return ['⏭', '跳过'];
    case 'running':
      return ['⏳', '进行中'];
    default:
      return running ? ['⏳', '等待'] : ['⏸', '没有执行'];
  }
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
