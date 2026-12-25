import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isAlive } from '../runtime/registry';

export interface QueueEntry {
  path: string; state: 'running' | 'waiting'; position?: number; slot?: string;
  /** The build's own process, the same number as in its job directory: one directory can have several builds. */
  pid?: number;
  /** When it got the machine, so time spent queueing is not counted as building. */
  startedAt?: number;
  /** Held back until an earlier build of the same directory ends; not in line for a machine yet, so no position. */
  sameTask?: boolean;
}
export interface QueueSnapshot { observedAt: number; state: 'available' | 'unavailable'; entries: QueueEntry[] }
/** One build slot: at most one build holds its lock directory. */
export interface QueueSlot { id: string; lock: string }

export const queueLock = (): string => process.env.BUILD_QUEUE_LOCK ?? join(homedir(), '.cache', 'build-queue.lock');

const readOrEmpty = (file: string) => readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return ''; throw err; });

/**
 * Observe the queue without removing stale tickets or invoking its script.
 * `slots` lists every machine's slots; without it only the host's first slot
 * (the lock path itself) is read. Remote builds are held by a local process
 * too, so pid liveness works for every slot.
 */
export async function readBuildQueue(now = Date.now(), lock = queueLock(), slots?: QueueSlot[]): Promise<QueueSnapshot> {
  const entries: QueueEntry[] = [];
  try {
    for (const slot of slots?.length ? slots : [{ id: undefined, lock }]) {
      const owner = join(slot.lock, 'owner');
      const match = /^(\d+)\s+\S+\s+\S+\s+(.+?)\s*$/.exec(await readOrEmpty(owner));
      if (!match || !isAlive(Number(match[1]))) continue;
      const startedAt = await stat(owner).then(s => s.mtimeMs, () => undefined);
      entries.push({ pid: Number(match[1]), path: match[2]!, state: 'running', ...(startedAt ? { startedAt } : {}), ...(slot.id ? { slot: slot.id } : {}) });
    }
    const dir = `${lock}.queue`;
    const names = await readdir(dir).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return [] as string[]; throw err; });
    for (const name of names.filter(n => /^\d+-\d+$/.test(n)).sort()) {
      const ticket = /^(\d+)\s+\S+\s+(.+?)\s*$/.exec(await readOrEmpty(join(dir, name)));
      if (!ticket || !isAlive(Number(ticket[1]))) continue;
      const sameTask = (await readOrEmpty(join(`${lock}.elig`, name))).startsWith('task=');
      entries.push({ pid: Number(ticket[1]), path: ticket[2]!, state: 'waiting', ...(sameTask ? { sameTask } : { position: entries.filter(e => e.position).length + 1 }) });
    }
    // A missing owner is ambiguous: the queue may be absent or starting.
    return { observedAt: now, state: 'available', entries };
  } catch { return { observedAt: now, state: 'unavailable', entries: [] }; }
}
