/**
 * The `worklist` subcommands (IM-05), shared by the host CLI
 * (`lark-channel-bridge worklist …`) and the tool broker, which runs them for
 * sandboxed guest runs. Each returns the text to print; a refused change
 * throws {@link WorklistError}.
 */

import {
  WORKLIST_MAX_ITEMS,
  WorklistError,
  formatWorklistLine,
  type WorklistStore,
} from './worklist';

export const WORKLIST_SUBCOMMANDS = ['show', 'add', 'update', 'done', 'clear'] as const;
export type WorklistSubcommand = (typeof WORKLIST_SUBCOMMANDS)[number];

export async function worklistShow(store: WorklistStore, chatId: string, opts: { json?: boolean } = {}): Promise<string> {
  const items = await store.list(chatId);
  if (opts.json) return JSON.stringify({ chatId, items }, null, 2);
  if (items.length === 0) return `在办清单是空的（${chatId}）`;
  return [`在办清单 ${chatId}（${items.length}/${WORKLIST_MAX_ITEMS}）`, ...items.map(formatWorklistLine)].join('\n');
}

export async function worklistAdd(store: WorklistStore, chatId: string, text: string, owner?: string): Promise<string> {
  const { item, count } = await store.add(chatId, { text, ...(owner !== undefined ? { owner } : {}) });
  return `已添加 ${formatWorklistLine(item)}（${count}/${WORKLIST_MAX_ITEMS}）`;
}

export async function worklistUpdate(
  store: WorklistStore,
  chatId: string,
  id: string,
  text: string | undefined,
  owner?: string,
): Promise<string> {
  const item = await store.update(chatId, id, {
    ...(text ? { text } : {}),
    ...(owner !== undefined ? { owner } : {}),
  });
  return `已更新 ${formatWorklistLine(item)}`;
}

export async function worklistDone(store: WorklistStore, chatId: string, id: string): Promise<string> {
  const item = await store.done(chatId, id);
  return `已移除 ${formatWorklistLine(item)}`;
}

export async function worklistClear(store: WorklistStore, chatId: string): Promise<string> {
  const n = await store.clear(chatId);
  return n > 0 ? `已清空在办清单（移除 ${n} 条）` : '在办清单本来就是空的';
}

export interface ParsedWorklistArgs {
  sub: WorklistSubcommand;
  positional: string[];
  owner?: string;
  json?: boolean;
  chat?: string;
  profile?: string;
}

/** `worklist <sub> [args…] [--owner x] [--json] [--chat x] [--profile x]`, for callers without commander. */
export function parseWorklistArgs(argv: readonly string[]): ParsedWorklistArgs {
  const [sub, ...rest] = argv;
  if (!WORKLIST_SUBCOMMANDS.includes(sub as WorklistSubcommand)) {
    throw new WorklistError(`用法：lark-channel-bridge worklist ${WORKLIST_SUBCOMMANDS.join('|')} …`);
  }
  const out: ParsedWorklistArgs = { sub: sub as WorklistSubcommand, positional: [] };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const m = /^--(owner|chat|profile)(?:=(.*))?$/.exec(arg);
    if (m) {
      const value = m[2] ?? rest[++i];
      if (value === undefined) throw new WorklistError(`--${m[1]} 需要一个值`);
      out[m[1] as 'owner' | 'chat' | 'profile'] = value;
    } else if (arg === '--json') {
      out.json = true;
    } else if (arg === '--') {
      out.positional.push(...rest.slice(i + 1));
      break;
    } else if (arg.startsWith('--')) {
      throw new WorklistError(`未知选项 ${arg}`);
    } else {
      out.positional.push(arg);
    }
  }
  return out;
}

/** Run parsed arguments against one chat's list. */
export async function runWorklistArgs(store: WorklistStore, chatId: string, args: ParsedWorklistArgs): Promise<string> {
  const [first, ...more] = args.positional;
  switch (args.sub) {
    case 'show':
      return worklistShow(store, chatId, { json: args.json });
    case 'add':
      return worklistAdd(store, chatId, args.positional.join(' '), args.owner);
    case 'update':
      if (!first) throw new WorklistError('用法：worklist update <id> [新内容] [--owner 名字]');
      return worklistUpdate(store, chatId, first, more.join(' ') || undefined, args.owner);
    case 'done':
      if (!first) throw new WorklistError('用法：worklist done <id>');
      return worklistDone(store, chatId, first);
    case 'clear':
      return worklistClear(store, chatId);
  }
}

/**
 * Which chat a `worklist` command may act on. Inside a bridge run the chat
 * and profile default to the run's own (`LARK_REQUESTER_CHAT`,
 * `LARK_CHANNEL_PROFILE`); a run the owner did not start
 * (`LARK_REQUESTER_ROLE` other than `owner`) may not name another one.
 */
export function worklistTarget(
  opts: { chat?: string; profile?: string },
  env: NodeJS.ProcessEnv,
): { chatId: string; profile?: string } {
  const role = env.LARK_REQUESTER_ROLE;
  const restricted = typeof role === 'string' && role !== '' && role !== 'owner';
  const runChat = env.LARK_REQUESTER_CHAT || undefined;
  const runProfile = env.LARK_CHANNEL_PROFILE || undefined;
  if (restricted) {
    if (!runChat) throw new WorklistError('这一轮没有所属会话，不能读写在办清单');
    if (opts.chat !== undefined && opts.chat !== runChat) {
      throw new WorklistError('非主人发起的任务只能读写本会话的在办清单，不要加 --chat');
    }
    if (opts.profile !== undefined && opts.profile !== runProfile) {
      throw new WorklistError('非主人发起的任务只能读写本 bot 的在办清单，不要加 --profile');
    }
  }
  const chatId = opts.chat ?? runChat;
  if (!chatId) throw new WorklistError('需要 --chat <chatId>（在 bridge 会话里默认取本轮会话）');
  const profile = opts.profile ?? runProfile;
  return { chatId, ...(profile ? { profile } : {}) };
}
