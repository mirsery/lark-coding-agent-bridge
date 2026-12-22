import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemorySampler, parsePressureLevel, parseVmStat, readCommand, readMacMemory, type MemorySample } from '../../../src/terminal/memory';
import { memoryDisplay, percentTone } from '../../../src/terminal/memory-display';

/** Captured on a 16 GB Intel Mac, 2026-12-22. */
const vmStat = `Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages free:                              172467.
Pages active:                           1616321.
Pages inactive:                         1571279.
Pages speculative:                        59134.
Pages throttled:                              0.
Pages wired down:                        610158.
Pages purgeable:                           3262.
"Translation faults":               72964857864.
File-backed pages:                      1340436.
Anonymous pages:                        1906298.
Pages stored in compressor:              833516.
Pages occupied by compressor:            164589.
Decompressions:                       949160672.
`;
const usage = { used: (1906298 + 610158 + 164589) * 4096, cached: 1340436 * 4096 };

describe('BOARD-04 vm_stat', () => {
  it('adds anonymous, wired and compressor-occupied pages and keeps the file cache apart', () => {
    expect(parseVmStat(vmStat)).toEqual(usage);
  });
  it('takes the page size from the output', () => {
    expect(parseVmStat(vmStat.replace('4096', '16384'))).toEqual({ used: usage.used * 4, cached: usage.cached * 4 });
  });
  it.each(['page size of 4096 bytes', 'Anonymous pages', 'Pages wired down', 'Pages occupied by compressor', 'File-backed pages'])(
    'gives no reading when "%s" is missing', (label) => {
      expect(parseVmStat(vmStat.replace(label, 'renamed'))).toBeUndefined();
    });
  it('gives no reading for empty output', () => { expect(parseVmStat('')).toBeUndefined(); });
});

it('BOARD-04 accepts only the known pressure levels', () => {
  expect(['1\n', '2\n', '4\n', '0', '3', '', 'unknown oid'].map(parsePressureLevel)).toEqual([1, 2, 4, undefined, undefined, undefined, undefined]);
});

describe('BOARD-04 memory sampling', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps one reading when the other command fails', async () => {
    const only = (name: string, output: string) => async (file: string) => {
      if (!file.endsWith(name)) throw new Error('failed');
      return output;
    };
    expect(await readMacMemory(only('vm_stat', vmStat))).toEqual({ usage, pressureLevel: undefined });
    expect(await readMacMemory(only('sysctl', '2\n'))).toEqual({ usage: undefined, pressureLevel: 2 });
  });
  it('stops waiting for a command at the deadline', async () => {
    const started = Date.now();
    await expect(readCommand('/bin/sleep', ['30'], 50)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(4000);
  });
  it('shares a sample between concurrent and frequent readers', async () => {
    const read = vi.fn(async (): Promise<MemorySample> => ({ usage, pressureLevel: 1 }));
    const sample = createMemorySampler(read);
    expect(await Promise.all([sample(1000), sample(1000), sample(3000)])).toEqual(Array(3).fill({ usage, pressureLevel: 1 }));
    expect(read).toHaveBeenCalledTimes(1);
    await sample(6000);
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('keeps the last reading for 60 seconds of failures, then reports none', async () => {
    const read = vi.fn<() => Promise<MemorySample>>().mockRejectedValue(new Error('timeout')).mockResolvedValueOnce({ usage, pressureLevel: 1 });
    const sample = createMemorySampler(read);
    await sample(0);
    expect(await sample(60_000)).toEqual({ usage, pressureLevel: 1 });
    expect(await sample(65_000)).toEqual({ usage: undefined, pressureLevel: undefined });
  });
});

describe('BOARD-04 display rules', () => {
  const base = { memoryTotal: 16, memoryNonFree: 15 };
  it('uses real usage and the pressure level when present', () => {
    expect(memoryDisplay({ ...base, memoryUsed: 10, memoryCached: 5, memoryPressureLevel: 1 }))
      .toEqual({ used: 10, total: 16, percent: 62.5, cached: 5, tone: 'normal' });
    expect([1, 2, 4].map(memoryPressureLevel => memoryDisplay({ ...base, memoryPressureLevel }).tone)).toEqual(['normal', 'warning', 'critical']);
  });
  it('falls back to non-free memory and percentage thresholds', () => {
    expect(memoryDisplay(base)).toEqual({ used: 15, total: 16, percent: 93.75, tone: 'critical' });
    expect(memoryDisplay({ memoryTotal: 0, memoryNonFree: 0 })).toMatchObject({ percent: null, tone: 'normal' });
    expect([null, 69.9, 70, 89.9, 90].map(percentTone)).toEqual(['normal', 'normal', 'warning', 'warning', 'critical']);
  });
});
