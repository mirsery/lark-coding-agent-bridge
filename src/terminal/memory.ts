import { execFile } from 'node:child_process';
import { platform } from 'node:os';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const SAMPLE_TIMEOUT_MS = 1500;
const SAMPLE_INTERVAL_MS = 5000;
/** A missed sample keeps the previous reading this long before the dashboards fall back. */
const KEEP_LAST_MS = 60_000;

/** `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
export type MemoryPressureLevel = 1 | 2 | 4;
export interface MemoryUsage { used: number; cached: number }
export interface MemorySample { usage?: MemoryUsage; pressureLevel?: MemoryPressureLevel }

/** Memory held by processes, the kernel and the compressor; the file cache is reported apart. */
export function parseVmStat(output: string): MemoryUsage | undefined {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  const pages = (label: string) => Number(new RegExp(`^${label}:\\s+(\\d+)\\.?\\s*$`, 'm').exec(output)?.[1]);
  const used = (pages('Anonymous pages') + pages('Pages wired down') + pages('Pages occupied by compressor')) * pageSize;
  const cached = pages('File-backed pages') * pageSize;
  return used > 0 && Number.isSafeInteger(used) && Number.isSafeInteger(cached) ? { used, cached } : undefined;
}

export function parsePressureLevel(output: string): MemoryPressureLevel | undefined {
  const level = output.trim();
  return level === '1' ? 1 : level === '2' ? 2 : level === '4' ? 4 : undefined;
}

/** Rejects at the deadline even when the child has not exited yet. */
export async function readCommand(file: string, args: string[], timeoutMs = SAMPLE_TIMEOUT_MS): Promise<string> {
  const { stdout } = await exec(file, args, {
    signal: AbortSignal.timeout(timeoutMs), killSignal: 'SIGKILL', maxBuffer: 64 * 1024, encoding: 'utf8',
  });
  return stdout;
}

/** The two readings are independent: losing one does not lose the other. */
export async function readMacMemory(run: (file: string, args: string[]) => Promise<string> = readCommand): Promise<MemorySample> {
  const [usage, pressureLevel] = await Promise.all([
    run('/usr/bin/vm_stat', []).then(parseVmStat).catch(() => undefined),
    run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']).then(parsePressureLevel).catch(() => undefined),
  ]);
  return { usage, pressureLevel };
}

/** Empty off macOS. Concurrent callers share one sample. */
export function createMemorySampler(read: () => Promise<MemorySample> = platform() === 'darwin' ? readMacMemory : async () => ({})) {
  let at = -Infinity;
  let pending: Promise<MemorySample> = Promise.resolve({});
  let usage: { value: MemoryUsage; at: number } | undefined;
  let pressure: { value: MemoryPressureLevel; at: number } | undefined;
  async function sample(now: number): Promise<MemorySample> {
    const next = await read().catch((): MemorySample => ({}));
    if (next.usage) usage = { value: next.usage, at: now };
    if (next.pressureLevel) pressure = { value: next.pressureLevel, at: now };
    return {
      usage: usage && now - usage.at <= KEEP_LAST_MS ? usage.value : undefined,
      pressureLevel: pressure && now - pressure.at <= KEEP_LAST_MS ? pressure.value : undefined,
    };
  }
  return (now = Date.now()): Promise<MemorySample> => {
    if (now < at || now - at >= SAMPLE_INTERVAL_MS) {
      at = now;
      pending = sample(now);
    }
    return pending;
  };
}
