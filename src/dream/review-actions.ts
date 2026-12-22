import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseMemoryEntries, sanitizeScopeId } from '../knowledge/store';
import { BRAIN_FILE_RE, BRAIN_MEMORY_DIR, BRAIN_REVIEW_FILE, lineIndexPath, lineOfIndex, markdownLinks, resolveLink } from './brain-layout';
import { normalizeText } from './proposal';
import { checkedFile } from './publish';
import type { DreamReviewAction, DreamReviewItem, DreamReviewKind, DreamReviewStatus } from './state';

/**
 * What a click on the confirmation card does to a checkout of the knowledge
 * repo: pure file edits in a directory, no git, no network — the service
 * clones, commits and pushes around it. Every path goes through the same
 * guard the publisher uses; anything the latest baseline no longer holds as
 * the mark saw it is refused, never guessed.
 */

export const REVIEW_STATUS_OF: Record<DreamReviewAction, Exclude<DreamReviewStatus, 'pending'>> = {
  drop: 'dropped',
  keep: 'kept',
  rewrite: 'rewritten',
};

export const REVIEW_ACTION_LABEL: Record<DreamReviewAction, string> = {
  drop: '删掉',
  keep: '保留',
  rewrite: '按新说法改',
};

export function isReviewAction(value: string): value is DreamReviewAction {
  return value === 'drop' || value === 'keep' || value === 'rewrite';
}

/**
 * Index pages: they link to memory files rather than hold a rule, so a mark
 * that names one never deletes or annotates it.
 */
export function isIndexPage(path: string): boolean {
  return (
    /^notes\/memory\/(?:MEMORY|TOPICS|README|playbook-[^/]+)\.md$/.test(path) ||
    lineOfIndex(path) !== undefined ||
    path === 'notes/lessons/README.md'
  );
}

/** Memory files a stale mark may delete: one-file memories, never index pages or lessons (cases are kept as records). */
function removableFiles(item: DreamReviewItem): string[] {
  return (item.files ?? []).filter((file) => file.startsWith(`${BRAIN_MEMORY_DIR}/`) && BRAIN_FILE_RE.test(file) && !isIndexPage(file));
}

/** Files a correction line may go into: memory and lesson files, not index pages. */
function correctableFiles(item: DreamReviewItem): string[] {
  return (item.files ?? []).filter((file) => BRAIN_FILE_RE.test(file) && !isIndexPage(file));
}

/** Every entry id can be found: profile ones in `MEMORY.md`, chat ones need their scope. */
function idsLocatable(item: DreamReviewItem): boolean {
  const ids = item.ids ?? [];
  return ids.length > 0 && ids.every((entry) => entry.where === 'profile' || Boolean(item.scopeId));
}

/**
 * The buttons a mark gets. 保留 always (it only clears the mark); 删掉 only
 * for a stale mark with something deletable; 按新说法改 only when there is a
 * new statement and somewhere to put it.
 */
export function reviewActions(item: DreamReviewItem): DreamReviewAction[] {
  const ids = idsLocatable(item);
  const actions: DreamReviewAction[] = [];
  if (item.kind === 'stale' && (ids || removableFiles(item).length > 0)) actions.push('drop');
  actions.push('keep');
  if (item.text && (ids || correctableFiles(item).length > 0)) actions.push('rewrite');
  return actions;
}

export function correctionLine(item: Pick<DreamReviewItem, 'batchId' | 'text'>, date: string): string {
  const batch = item.batchId ? `梦境整理 ${item.batchId}` : '梦境整理';
  return `> **更正（${date}，${batch}，主人在确认卡片上确认）**：${item.text ?? ''}`;
}

/**
 * Put `line` right below the YAML frontmatter (or, without one, below a
 * leading `# ` title), followed by a blank line.
 */
export function insertCorrection(text: string, line: string): string {
  const lines = text.split('\n');
  let at = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((row, index) => index > 0 && row.trim() === '---');
    if (end > 0) at = end + 1;
  } else if (/^#\s/.test(lines[0] ?? '')) {
    at = 1;
  }
  const head = lines.slice(0, at);
  const rest = lines.slice(at);
  while (rest.length > 0 && rest[0]!.trim() === '') rest.shift();
  return [...head, ...(at > 0 ? [''] : []), line, '', ...rest].join('\n');
}

/** One `- [id] text` bullet. */
const ENTRY_LINE_RE = /^-\s*\[([0-9a-f]{6})\]\s*(.*)$/;

/**
 * Apply one decision in the checkout `dir`. Returns the repo-relative paths
 * it changed or deleted (for `git add`), or why it could not. Nothing is
 * written unless every check passed.
 */
export async function applyReviewDecision(
  dir: string,
  item: DreamReviewItem,
  action: DreamReviewAction,
  opts: { date: string },
): Promise<{ files: string[] } | { error: string }> {
  if (!reviewActions(item).includes(action)) return { error: `这条标记不能「${REVIEW_ACTION_LABEL[action]}」` };
  // Planned edits: new text, or null for a deletion.
  const edits = new Map<string, string | null>();
  const read = async (rel: string): Promise<{ text?: string } | { error: string }> => {
    if (edits.has(rel)) return { text: edits.get(rel) ?? undefined };
    const file = await checkedFile(dir, rel);
    if (!file) return { error: `路径越界：${rel}` };
    return { text: await readFile(file, 'utf8').catch(() => undefined) };
  };

  const review = await read(BRAIN_REVIEW_FILE);
  if ('error' in review) return review;
  if (review.text !== undefined) {
    const kept = review.text.split('\n').filter((line) => ENTRY_LINE_RE.exec(line.trim())?.[1] !== item.hash);
    const next = kept.join('\n');
    if (next !== review.text) edits.set(BRAIN_REVIEW_FILE, next);
  }

  if (action !== 'keep' && item.ids && item.ids.length > 0) {
    const result = await planIdEdits(item, action, read);
    if ('error' in result) return result;
    for (const [rel, text] of result) edits.set(rel, text);
  }

  if (action === 'drop' && removableFiles(item).length > 0) {
    const removed: string[] = [];
    for (const rel of removableFiles(item)) {
      const current = await read(rel);
      if ('error' in current) return current;
      if (current.text === undefined) continue;
      edits.set(rel, null);
      removed.push(rel);
    }
    if (removed.length === 0 && !(item.ids && item.ids.length > 0)) return { error: '最新基线里已经没有这些记忆文件' };
    const unlinked = await planIndexUnlinks(dir, removed, read);
    if ('error' in unlinked) return unlinked;
    for (const [rel, text] of unlinked) edits.set(rel, text);
  }

  if (action === 'rewrite' && correctableFiles(item).length > 0) {
    const line = correctionLine(item, opts.date);
    let touched = 0;
    for (const rel of correctableFiles(item)) {
      const current = await read(rel);
      if ('error' in current) return current;
      if (current.text === undefined) continue;
      edits.set(rel, insertCorrection(current.text, line));
      touched++;
    }
    if (touched === 0 && !(item.ids && item.ids.length > 0)) return { error: '最新基线里已经没有这些记忆文件' };
  }

  for (const [rel, text] of edits) {
    const file = await checkedFile(dir, rel);
    if (!file) return { error: `路径越界：${rel}` };
    if (text === null) await rm(file, { force: true });
    else await writeFile(file, text, 'utf8');
  }
  return { files: [...edits.keys()] };
}

/**
 * Drop / rewrite the entries a mark names, as 精炼 would: each must still be
 * there with the text the mark saw. A rewrite keeps the first id with the
 * new text and drops the others.
 */
async function planIdEdits(
  item: DreamReviewItem,
  action: 'drop' | 'rewrite',
  read: (rel: string) => Promise<{ text?: string } | { error: string }>,
): Promise<Map<string, string> | { error: string }> {
  const ids = item.ids ?? [];
  const byFile = new Map<string, typeof ids>();
  for (const entry of ids) {
    const rel = entry.where === 'profile' ? 'MEMORY.md' : `chats/${sanitizeScopeId(item.scopeId)}.md`;
    byFile.set(rel, [...(byFile.get(rel) ?? []), entry]);
  }
  const out = new Map<string, string>();
  const first = ids[0]!.id;
  for (const [rel, entries] of byFile) {
    const current = await read(rel);
    if ('error' in current) return current;
    if (current.text === undefined) return { error: `最新基线里没有 ${rel}` };
    const lines = current.text.split('\n');
    const at = new Map<string, number>();
    lines.forEach((line, index) => {
      const match = ENTRY_LINE_RE.exec(line.trim());
      if (match?.[1] && !at.has(match[1])) at.set(match[1], index);
    });
    const drop = new Set<number>();
    for (const entry of entries) {
      const index = at.get(entry.id);
      const match = index === undefined ? null : ENTRY_LINE_RE.exec(lines[index]!.trim());
      if (!match || normalizeText(match[2] ?? '') !== normalizeText(entry.text)) {
        return { error: `最新基线里 ${entry.id} 已被改动或删除` };
      }
      if (action === 'rewrite' && entry.id === first) lines[index!] = `- [${first}] ${item.text ?? ''}`;
      else drop.add(index!);
    }
    out.set(rel, `${lines.filter((_, index) => !drop.has(index)).join('\n').replace(/\s*$/, '')}\n`);
  }
  return out;
}

/** Index pages under `notes/memory/`, business lines' entry pages included, lose the lines that link to a deleted file. */
async function planIndexUnlinks(
  dir: string,
  removed: readonly string[],
  read: (rel: string) => Promise<{ text?: string } | { error: string }>,
): Promise<Map<string, string> | { error: string }> {
  const out = new Map<string, string>();
  if (removed.length === 0) return out;
  // Each page is read through the path guard; the listing itself only names candidates.
  const entries = await readdir(join(dir, ...BRAIN_MEMORY_DIR.split('/'))).catch(() => [] as string[]);
  const pages = entries
    .sort()
    .map((name) => (name.endsWith('.md') ? `${BRAIN_MEMORY_DIR}/${name}` : lineIndexPath(name)))
    .filter(isIndexPage);
  for (const rel of pages) {
    const current = await read(rel);
    if ('error' in current) return current;
    if (current.text === undefined) continue;
    const next = current.text
      .split('\n')
      .filter((line) => !markdownLinks(line).some((href) => removed.includes(resolveLink(rel, href))))
      .join('\n');
    if (next !== current.text) out.set(rel, next);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Marks written before the card existed: read back from the review file.

const KIND_PREFIXES: Array<[string, DreamReviewKind]> = [
  ['疑似过时', 'stale'],
  ['冲突', 'conflict'],
  ['建议合并', 'merge'],
  ['合并', 'merge'],
];

/**
 * Parse the `- [<hash>] …` lines of `notes/dream-review.md` (as `flagLine`
 * writes them) into pending review items. A chat entry's scope is not in the
 * line: it is left '' for {@link locateChatScopes}. Bullets that do not read
 * as a mark are skipped and counted.
 */
export function parseReviewLines(text: string, now: number): { items: DreamReviewItem[]; skipped: number } {
  const items: DreamReviewItem[] = [];
  let skipped = 0;
  for (const raw of text.split('\n')) {
    const line = /^-\s*\[([0-9a-f]{6})\]\s*(.*)$/.exec(raw.trim());
    if (!line) continue;
    const item = parseReviewLine(line[1]!, line[2]!.trim(), now);
    if (item) items.push(item);
    else skipped++;
  }
  return { items, skipped };
}

function parseReviewLine(hash: string, body: string, now: number): DreamReviewItem | undefined {
  const prefix = KIND_PREFIXES.find(([word]) => body.startsWith(word));
  if (!prefix) return undefined;
  const kind = prefix[1];
  let rest = body.slice(prefix[0].length).trim();
  let tail = '';
  const why = rest.lastIndexOf('（理由：');
  if (why >= 0) {
    tail = rest.slice(why + '（理由：'.length);
    rest = rest.slice(0, why).trim();
  }
  let left = rest;
  let text: string | undefined;
  const separator = kind === 'conflict' ? ' ↔ 新说法「' : kind === 'merge' ? ' → 「' : undefined;
  if (separator) {
    const at = rest.lastIndexOf(separator);
    if (at >= 0) {
      left = rest.slice(0, at);
      const right = rest.slice(at + separator.length);
      const close = right.lastIndexOf('」');
      text = (close >= 0 ? right.slice(0, close) : right).trim() || undefined;
    }
  }
  const ids: NonNullable<DreamReviewItem['ids']> = [];
  const files: string[] = [];
  const tokens = /`([^`]+)`(?:（(全局|本会话)）)?(?:「(.*?)」(?=、`|$))?/g;
  for (const match of left.matchAll(tokens)) {
    const token = match[1]!.trim();
    if (/^[0-9a-f]{6}$/.test(token)) {
      ids.push({ id: token, where: match[2] === '全局' ? 'profile' : 'chat', text: match[3] ?? '' });
    } else if (BRAIN_FILE_RE.test(token)) {
      if (!files.includes(token)) files.push(token);
    }
  }
  if (ids.length === 0 && files.length === 0 && !text) return undefined;
  const sourceAt = tail.indexOf('；来源：');
  const reason = (sourceAt >= 0 ? tail.slice(0, sourceAt) : tail.replace(/）\s*$/, '')).trim();
  const batch = /批次\s*([\w-]+)/.exec(tail)?.[1] ?? '';
  return {
    hash,
    batchId: batch,
    kind,
    scopeId: '',
    // An entry without its text cannot be checked against the baseline: drop it from what the decision touches.
    ...(ids.length > 0 && ids.every((entry) => entry.text) ? { ids } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(text ? { text } : {}),
    reason,
    status: 'pending',
    createdAt: now,
  };
}

/**
 * An imported mark's chat entries say 本会话 but not which chat. Find the one
 * `chats/<scope>.md` in the checkout that holds every one of them with the
 * same text; none or several: the scope stays unknown (only 保留 offered).
 */
export async function locateChatScopes(dir: string, items: readonly DreamReviewItem[]): Promise<DreamReviewItem[]> {
  const pending = items.filter((item) => !item.scopeId && item.ids?.some((entry) => entry.where === 'chat'));
  if (pending.length === 0) return [...items];
  const chats = new Map<string, Map<string, string>>();
  const names = await readdir(join(dir, 'chats')).catch(() => [] as string[]);
  for (const name of names.sort()) {
    if (!/^[\w.-]+\.md$/.test(name)) continue;
    const file = await checkedFile(dir, `chats/${name}`);
    const text = file ? await readFile(file, 'utf8').catch(() => undefined) : undefined;
    if (text === undefined) continue;
    chats.set(name.slice(0, -3), new Map(parseMemoryEntries(text).map((entry) => [entry.id, normalizeText(entry.text)])));
  }
  return items.map((item) => {
    if (!pending.includes(item)) return item;
    const wanted = item.ids!.filter((entry) => entry.where === 'chat');
    const found = [...chats].filter(([, entries]) => wanted.every((entry) => entries.get(entry.id) === normalizeText(entry.text)));
    return found.length === 1 ? { ...item, scopeId: found[0]![0] } : item;
  });
}
