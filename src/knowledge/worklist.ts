/**
 * 在办清单 (IM-05): a few lines per chat saying what is in progress there —
 * who asked, where it stands, what comes next — so a run in that chat knows
 * even in a fresh session. One list per chat (keyed by chatId, so every topic
 * of a topic group shares it), at most {@link WORKLIST_MAX_ITEMS} one-line
 * items, kept small enough to inject in full on every turn.
 *
 *   <profileDir>/worklists/<chatId>.json
 *
 * Writers are the agent (through `lark-channel-bridge worklist`, or the tool
 * broker for sandboxed guest runs) and `/worklist` in the chat, possibly at
 * the same time from different processes: each change runs under a file lock
 * and lands with an atomic rename.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import * as lockfile from 'proper-lockfile';
import { writeFileAtomic } from '../platform/atomic-write';

export const WORKLIST_MAX_ITEMS = 8;
export const WORKLIST_MAX_TEXT = 100;
export const WORKLIST_MAX_OWNER = 40;

export interface WorklistItem {
  /** Short id (4 hex chars), unique within the chat's list. */
  id: string;
  /** One line: 事项 — 状态 / 下一步. */
  text: string;
  /** Who asked for it. */
  owner?: string;
  /** ISO time of the last add / update. */
  updatedAt: string;
}

/** A refused change: the message is meant for whoever made it (agent or person). */
export class WorklistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorklistError';
  }
}

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ITEM_ID = /^[0-9a-f]{4}$/;

export function worklistsDir(profileDir: string): string {
  return join(profileDir, 'worklists');
}

export function isWorklistChatId(chatId: string): boolean {
  return CHAT_ID.test(chatId);
}

export class WorklistStore {
  constructor(
    readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  static forProfile(profileDir: string): WorklistStore {
    return new WorklistStore(worklistsDir(profileDir));
  }

  file(chatId: string): string {
    if (!isWorklistChatId(chatId)) throw new WorklistError(`会话 id 不合法：${chatId}`);
    return join(this.dir, `${chatId}.json`);
  }

  /** The chat's items, oldest first. A missing file is an empty list; a damaged one throws. */
  async list(chatId: string): Promise<WorklistItem[]> {
    let raw: string;
    try {
      raw = await readFile(this.file(chatId), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    return parseItems(raw, chatId);
  }

  async add(chatId: string, input: { text: string; owner?: string }): Promise<{ item: WorklistItem; count: number }> {
    const text = cleanText(input.text);
    const owner = cleanOwner(input.owner);
    return this.change(chatId, (items) => {
      if (items.length >= WORKLIST_MAX_ITEMS) {
        throw new WorklistError(
          `在办清单已有 ${items.length} 条（上限 ${WORKLIST_MAX_ITEMS}），先用 done 移除已交付的一条，或用 update 合并到已有的一条，再加新的`,
        );
      }
      const taken = new Set(items.map((i) => i.id));
      let id = newId();
      while (taken.has(id)) id = newId();
      const item: WorklistItem = { id, text, ...(owner ? { owner } : {}), updatedAt: this.now().toISOString() };
      return { items: [...items, item], result: { item, count: items.length + 1 } };
    });
  }

  async update(chatId: string, id: string, patch: { text?: string; owner?: string }): Promise<WorklistItem> {
    const key = cleanId(id);
    const text = patch.text === undefined ? undefined : cleanText(patch.text);
    const owner = patch.owner === undefined ? undefined : cleanOwner(patch.owner);
    if (text === undefined && patch.owner === undefined) throw new WorklistError('update 需要新的内容或 --owner');
    return this.change(chatId, (items) => {
      const at = indexOf(items, key);
      const prev = items[at]!;
      const next: WorklistItem = {
        id: prev.id,
        text: text ?? prev.text,
        ...(patch.owner === undefined ? (prev.owner ? { owner: prev.owner } : {}) : owner ? { owner } : {}),
        updatedAt: this.now().toISOString(),
      };
      const out = [...items];
      out[at] = next;
      return { items: out, result: next };
    });
  }

  /** Remove one item (delivered, dropped). Returns what was removed. */
  async done(chatId: string, id: string): Promise<WorklistItem> {
    const key = cleanId(id);
    return this.change(chatId, (items) => {
      const at = indexOf(items, key);
      return { items: items.filter((_, i) => i !== at), result: items[at]! };
    });
  }

  /** Empty the list. Returns how many items it had. */
  async clear(chatId: string): Promise<number> {
    return this.change(chatId, (items) => ({ items: [], result: items.length }));
  }

  private async change<T>(chatId: string, fn: (items: WorklistItem[]) => { items: WorklistItem[]; result: T }): Promise<T> {
    const file = this.file(chatId);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const release = await lockfile.lock(file, {
      realpath: false,
      stale: 10_000,
      retries: { retries: 20, minTimeout: 25, maxTimeout: 250 },
    });
    try {
      // A damaged file is never overwritten: the throw keeps it for a person to look at.
      const { items, result } = fn(await this.list(chatId));
      if (items.length === 0) await rm(file, { force: true });
      else await writeFileAtomic(file, `${JSON.stringify({ chatId, items }, null, 2)}\n`, { mode: 0o600 });
      return result;
    } finally {
      await release();
    }
  }
}

function parseItems(raw: string, chatId: string): WorklistItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorklistError(`在办清单文件已损坏（${chatId}），没有改动它`);
  }
  const items = (parsed as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new WorklistError(`在办清单文件已损坏（${chatId}），没有改动它`);
  return items.flatMap((raw): WorklistItem[] => {
    const v = raw as Partial<WorklistItem> | null;
    if (!v || typeof v.id !== 'string' || typeof v.text !== 'string') return [];
    return [{
      id: v.id,
      text: v.text,
      ...(typeof v.owner === 'string' && v.owner ? { owner: v.owner } : {}),
      updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : '',
    }];
  });
}

function cleanText(text: string): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) throw new WorklistError('内容不能为空');
  if ([...clean].length > WORKLIST_MAX_TEXT) {
    throw new WorklistError(`一条最多 ${WORKLIST_MAX_TEXT} 字（现在 ${[...clean].length} 字），压缩成一行：事项 — 状态/下一步`);
  }
  return clean;
}

function cleanOwner(owner: string | undefined): string | undefined {
  const clean = String(owner ?? '').replace(/\s+/g, ' ').trim();
  if ([...clean].length > WORKLIST_MAX_OWNER) throw new WorklistError(`发起人最多 ${WORKLIST_MAX_OWNER} 字`);
  return clean || undefined;
}

function cleanId(id: string): string {
  const key = String(id ?? '').trim().toLowerCase();
  if (!ITEM_ID.test(key)) throw new WorklistError(`条目 id 不合法：${id}（4 位，见 show 的输出）`);
  return key;
}

function indexOf(items: WorklistItem[], id: string): number {
  const at = items.findIndex((i) => i.id === id);
  if (at === -1) throw new WorklistError(`在办清单里没有 ${id}`);
  return at;
}

function newId(): string {
  return randomBytes(2).toString('hex');
}

/** One line per item, for people and the CLI: `[a1b2] 事项 — 状态（张三，12-16 10:05）`. */
export function formatWorklistLine(item: WorklistItem): string {
  const meta = [item.owner, shortTime(item.updatedAt)].filter(Boolean).join('，');
  return `[${item.id}] ${item.text}${meta ? `（${meta}）` : ''}`;
}

function shortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * The chat's list for the `<chat_worklist>` block, or undefined when it is
 * empty or cannot be read (a damaged file must not stop the run).
 */
export async function worklistForPrompt(
  profileDir: string | undefined,
  chatId: string,
  onError: (err: unknown) => void = () => undefined,
): Promise<{ chatId: string; items: WorklistItem[] } | undefined> {
  if (!profileDir || !isWorklistChatId(chatId)) return undefined;
  try {
    const items = await WorklistStore.forProfile(profileDir).list(chatId);
    return items.length > 0 ? { chatId, items } : undefined;
  } catch (err) {
    onError(err);
    return undefined;
  }
}
