import { isSafeTaskList } from '../config/schema';
import { readKnowledgeFile } from './reference';
import { maskSecrets } from './secrets';

/** Per task and per scope: a pointer to what the ledger concluded, not the ledger. */
export const TASK_DIGEST_CHARS = 1_200;
export const TASKS_PER_SCOPE = 5;

/**
 * One long task from the 梦境名单 (`dreamTuning.taskList`): registered from its
 * task ledger, with the points its owner wrote down to distill.
 */
export interface DreamTask {
  id: string;
  title: string;
  /** `chatId` or `chatId:threadId` — the conversation scope the task ran in. */
  scope: string;
  initiator?: string;
  status?: string;
  /** `done/total` milestones, when the ledger lists any. */
  milestones?: string;
  updated?: string;
  /** The ledger file (`~/…` or absolute), when the list names it. */
  ledger?: string;
  distilled: boolean;
  digest: string;
}

/**
 * The task list from the local knowledge directory. An unsafe path, a missing
 * or unreadable file, bad JSON or a symlink yields nothing; entries without an
 * id, title or scope are dropped; text is masked and the digest capped.
 */
export async function loadDreamTasks(dir: string, path: string | undefined): Promise<DreamTask[]> {
  if (!path || !isSafeTaskList(path)) return [];
  const raw = await readKnowledgeFile(dir, path);
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = (parsed as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(list)) return [];
  const out: DreamTask[] = [];
  for (const item of list) {
    const task = toTask(item);
    if (task) out.push(task);
  }
  return out;
}

/** The tasks registered for exactly this scope that still wait for distilling, newest first as listed. */
export function tasksForScope(tasks: readonly DreamTask[], scopeId: string): DreamTask[] {
  return tasks.filter((task) => task.scope === scopeId && !task.distilled).slice(0, TASKS_PER_SCOPE);
}

/**
 * Ledgers of this scope's tasks not marked done, most recently updated first —
 * where a run that never announced its ledger can still find it (scope-ledgers.ts).
 */
export function openLedgersForScope(tasks: readonly DreamTask[], scopeId: string): string[] {
  return tasks
    .filter((task) => task.scope === scopeId && task.ledger && task.status !== '已完成')
    .sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? ''))
    .map((task) => task.ledger!);
}

function toTask(item: unknown): DreamTask | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const o = item as Record<string, unknown>;
  const id = text(o.id, 120);
  const title = text(o.title, 200);
  const scope = typeof o.scope === 'string' ? o.scope.trim() : '';
  if (!id || !title || !/^[\w-]+(?::[\w-]+)?$/.test(scope)) return undefined;
  const ms = o.milestones as { done?: unknown; total?: unknown } | undefined;
  const milestones =
    ms && typeof ms.done === 'number' && typeof ms.total === 'number' && ms.total > 0 ? `${ms.done}/${ms.total}` : undefined;
  const distill = text(o.distill, 200) ?? '';
  const initiator = text(o.initiator, 60);
  const status = text(o.status, 20);
  const updated = text(o.updated, 20);
  const ledger = typeof o.ledger === 'string' && /^(?:~\/|\/)[^\s]+$/.test(o.ledger.trim()) ? o.ledger.trim() : undefined;
  return {
    id,
    title,
    scope,
    ...(initiator ? { initiator } : {}),
    ...(status ? { status } : {}),
    ...(milestones ? { milestones } : {}),
    ...(updated ? { updated } : {}),
    ...(ledger ? { ledger } : {}),
    distilled: distill.startsWith('已提炼'),
    digest: text(o.digest, TASK_DIGEST_CHARS) ?? '',
  };
}

function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const masked = maskSecrets(value).trim();
  if (!masked) return undefined;
  return masked.length > limit ? `${masked.slice(0, limit)}…` : masked;
}
