import { execFile } from 'node:child_process';
import { cpus, homedir, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';
import { queueLock, type QueueSlot } from './build-queue';

/** A build machine as `build-queue --status --json --probe` reports it. */
export interface BuildWorker {
  name: string;
  type: 'local' | 'ssh';
  /** null: not probed yet, or the last probe is too old to trust. */
  online: boolean | null;
  /** Why it is offline, in words for people; never contains the host address. */
  reason?: string;
  checkedAt?: number;
  lastSeenAt?: number;
  /** Queue hands it no work before this time (set after a failed dispatch). */
  downUntil?: number;
  cores?: number;
  memoryGb?: number;
  load?: number;
  slots: QueueSlot[];
}
export interface WorkerPool { workers: BuildWorker[]; error?: string }

/** Probes run only while someone looks at the board, so an old result can outlive the machine's state. */
export const WORKER_STALE_MS = 3 * 60_000;

const PROBE_FAILED = '编译机状态读取失败，请运行 build-queue --workers 检查配置';

export function localWorker(lock = queueLock()): BuildWorker {
  return { name: 'local', type: 'local', online: true, slots: [{ id: 'local-1', lock }] };
}

const num = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const str = (v: unknown): string | undefined => typeof v === 'string' && v ? v : undefined;

/** Undefined when the output is not the status JSON (a build-queue without `--json`). */
export function parseWorkers(raw: string): BuildWorker[] | undefined {
  let data: { version?: unknown; workers?: unknown };
  try { data = JSON.parse(raw) as typeof data; } catch { return undefined; }
  if (data?.version !== 1 || !Array.isArray(data.workers)) return undefined;
  const out: BuildWorker[] = [];
  for (const item of data.workers as Array<Record<string, unknown> | null>) {
    const name = str(item?.name);
    if (!item || !name) continue;
    const slots = (Array.isArray(item.slots) ? item.slots as Array<Record<string, unknown> | null> : [])
      .flatMap(s => { const id = str(s?.id), lock = str(s?.lock); return id && lock ? [{ id, lock }] : []; });
    const w: BuildWorker = { name, type: item.type === 'local' ? 'local' : 'ssh', online: typeof item.online === 'boolean' ? item.online : null, slots };
    const reason = str(item.reason);
    if (reason) w.reason = reason;
    for (const key of ['cores', 'memoryGb', 'load'] as const) { const v = num(item[key]); if (v !== undefined) w[key] = v; }
    // The script writes epoch seconds.
    for (const key of ['checkedAt', 'lastSeenAt', 'downUntil'] as const) { const v = num(item[key]); if (v !== undefined) w[key] = v * 1000; }
    out.push(w);
  }
  return out;
}

/** The build-queue script; `BUILD_QUEUE_BIN` overrides it (tests point it at nothing). */
export const buildQueueBin = (): string => process.env.BUILD_QUEUE_BIN ?? join(homedir(), '.brain', 'bin', 'build-queue');

/**
 * Ask the queue script for its machines, connecting to each remote one. The
 * script owns the config and the SSH options; the board only displays them.
 * No script, or one without `--json`, means the host is the only machine.
 */
export async function readBuildWorkers(bin = buildQueueBin()): Promise<WorkerPool> {
  return new Promise(resolve => {
    execFile('/bin/bash', [bin, '--status', '--json', '--probe'], { timeout: 20_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      // 127: bash could not find the script.
      if (err && err.code !== 127) return resolve({ workers: [localWorker()], error: PROBE_FAILED });
      const workers = err ? undefined : parseWorkers(stdout);
      resolve({ workers: workers?.length ? workers : [localWorker()] });
    });
  });
}

/** Fill in the host's own load, and stop trusting probes that are too old. */
export function currentWorker(w: BuildWorker, now: number): BuildWorker {
  if (w.type === 'local') return { ...w, online: true, cores: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30), load: loadavg()[0] ?? 0 };
  const { downUntil, ...rest } = w;
  const base = downUntil !== undefined && downUntil > now ? w : rest;
  if (w.online === null || (w.checkedAt !== undefined && now - w.checkedAt <= WORKER_STALE_MS)) return base;
  const { reason: _reason, load: _load, ...known } = base as BuildWorker;
  return { ...known, online: null };
}
