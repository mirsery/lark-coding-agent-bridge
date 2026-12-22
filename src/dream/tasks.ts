import { isSafeTaskList } from '../config/schema';
import { readKnowledgeFile } from './reference';
import { maskSecrets } from './secrets';

/** Per task and per scope: a pointer to what the ledger concluded, not the ledger. */
export const TASK_DIGEST_CHARS = 1_200;
export const TASKS_PER_SCOPE = 5;
/**
 * Tasks of no conversation: this many per agent turn — with up to six points
 * each they stay under the proposal cap of one turn — and per run.
 */
export const STANDALONE_TASKS_PER_TURN = 3;
export const STANDALONE_TASKS_PER_RUN = 12;

/**
 * One long task from the 梦境名单 (`dreamTuning.taskList`): registered from its
 * task ledger, with the points its owner wrote down to distill.
 */
export interface DreamTask {
  id: string;
  title: string;
  /**
   * `chatId` or `chatId:threadId` — the conversation scope the task ran in.
   * Absent: the list says `null`, the task belongs to no conversation.
   */
  scope?: string;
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
  return (await readDreamTaskList(dir, path))?.tasks ?? [];
}

/**
 * {@link loadDreamTasks}, telling an empty list from one that could not be
 * read (undefined). `ids` are all the ids it names, dropped entries included.
 */
export async function readDreamTaskList(
  dir: string,
  path: string | undefined,
): Promise<{ tasks: DreamTask[]; ids: Set<string> } | undefined> {
  if (!path || !isSafeTaskList(path)) return undefined;
  const raw = await readKnowledgeFile(dir, path);
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const list = (parsed as { tasks?: unknown } | null)?.tasks;
  if (!Array.isArray(list)) return undefined;
  const tasks: DreamTask[] = [];
  const ids = new Set<string>();
  for (const item of list) {
    const id = text((item as { id?: unknown } | null)?.id, 120);
    if (id) ids.add(id);
    const task = toTask(item);
    if (task) tasks.push(task);
  }
  return { tasks, ids };
}

/** The tasks registered for exactly this scope that still wait for distilling, newest first as listed. */
export function tasksForScope(tasks: readonly DreamTask[], scopeId: string): DreamTask[] {
  return tasks.filter((task) => task.scope === scopeId && !task.distilled).slice(0, TASKS_PER_SCOPE);
}

/**
 * Tasks of no conversation worth reading, oldest first: finished, with points
 * written down, neither marked distilled nor read by an earlier run.
 */
export function standaloneTasks(tasks: readonly DreamTask[], isRead: (id: string) => boolean): DreamTask[] {
  const seen = new Set<string>();
  return tasks
    .filter((task) => {
      if (task.scope || task.distilled || !task.digest || task.status === '进行中') return false;
      if (seen.has(task.id) || isRead(task.id)) return false;
      seen.add(task.id);
      return true;
    })
    .sort((a, b) => (a.updated ?? '').localeCompare(b.updated ?? '') || a.id.localeCompare(b.id));
}

/** What a task costs against the run's input budget. */
export function taskCost(task: DreamTask): number {
  return task.title.length + task.digest.length;
}

/** The first tasks that fit the per-run cap and `maxChars`, split into agent turns. */
export function standaloneTaskTurns(tasks: readonly DreamTask[], maxChars: number): DreamTask[][] {
  const turns: DreamTask[][] = [];
  let left = maxChars;
  for (const task of tasks.slice(0, STANDALONE_TASKS_PER_RUN)) {
    left -= taskCost(task);
    if (left < 0) break;
    const turn = turns.at(-1);
    if (turn && turn.length < STANDALONE_TASKS_PER_TURN) turn.push(task);
    else turns.push([task]);
  }
  return turns;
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
  // Only an explicit null means "no conversation"; a missing or odd scope is a broken entry.
  const scope = typeof o.scope === 'string' ? o.scope.trim() : '';
  if (!id || !title || (o.scope !== null && !/^[\w-]+(?::[\w-]+)?$/.test(scope))) return undefined;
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
    ...(scope ? { scope } : {}),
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
