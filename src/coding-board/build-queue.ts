import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isAlive } from '../runtime/registry';

export interface QueueEntry { path: string; state: 'running' | 'waiting'; position?: number; slot?: string }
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
      const match = /^(\d+)\s+\S+\s+\S+\s+(.+?)\s*$/.exec(await readOrEmpty(join(slot.lock, 'owner')));
      if (match && isAlive(Number(match[1]))) entries.push({ path: match[2]!, state: 'running', ...(slot.id ? { slot: slot.id } : {}) });
    }
    const dir = `${lock}.queue`;
    const names = await readdir(dir).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return [] as string[]; throw err; });
    for (const name of names.filter(n => /^\d+-\d+$/.test(n)).sort()) {
      const ticket = /^(\d+)\s+\S+\s+(.+?)\s*$/.exec(await readOrEmpty(join(dir, name)));
      if (ticket && isAlive(Number(ticket[1]))) entries.push({ path: ticket[2]!, state: 'waiting', position: entries.filter(e => e.state === 'waiting').length + 1 });
    }
    // A missing owner is ambiguous: the queue may be absent or starting.
    return { observedAt: now, state: 'available', entries };
  } catch { return { observedAt: now, state: 'unavailable', entries: [] }; }
}
