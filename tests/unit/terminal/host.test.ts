import { beforeEach, describe, it, expect, vi } from 'vitest';
import { statfs } from 'node:fs/promises';
import { freemem, totalmem } from 'node:os';
import { cpuPercent, createHostSampler } from '../../../src/terminal/host';
vi.mock('../../../src/terminal/io', () => ({ createIoSampler: () => async () => ({ disk: null, network: null, sampledAt: 0 }) }));
vi.mock('../../../src/terminal/temperature', () => ({ createTemperatureSampler: () => async () => 56.2 }));
const memorySample = vi.hoisted(() => vi.fn());
vi.mock('../../../src/terminal/memory', () => ({ createMemorySampler: () => memorySample }));
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), totalmem: vi.fn(() => 16_000), freemem: vi.fn(() => 1_000) }));
vi.mock('node:fs/promises', () => ({ statfs: vi.fn().mockResolvedValue({ blocks: 100, bfree: 30, bavail: 20, bsize: 1024 }) }));
beforeEach(() => { vi.mocked(statfs).mockClear(); memorySample.mockReset().mockResolvedValue({}); });
describe('host metrics', () => {
  it('BOARD-04 adds real usage in new fields and keeps memoryNonFree as total minus free', async () => {
    memorySample.mockResolvedValue({ usage: { used: 10_000, cached: 5_000 }, pressureLevel: 1 });
    const metrics = await createHostSampler(10_000, async () => undefined)(1000);
    expect(metrics).toMatchObject({ memoryTotal: 16_000, memoryNonFree: 15_000, memoryUsed: 10_000, memoryCached: 5_000, memoryPressureLevel: 1 });
    expect(metrics.memoryNonFree).toBe(totalmem() - freemem());
  });
  it('BOARD-04 leaves the new fields out when nothing could be sampled', async () => {
    const metrics = await createHostSampler(10_000, async () => undefined)(1000);
    expect(metrics.memoryNonFree).toBe(15_000);
    expect(Object.keys(metrics).filter(key => /^memory(Used|Cached|Pressure)/.test(key))).toEqual([]);
  });
  it('uses counter deltas rather than lifetime CPU averages', () => {
    expect(cpuPercent({ idle: 900, total: 1000 }, { idle: 920, total: 1100 })).toBe(80);
    expect(cpuPercent({ idle: 900, total: 1000 }, { idle: 900, total: 1000 })).toBeNull();
    expect(cpuPercent({ idle: 900, total: 1000 }, { idle: 10, total: 20 })).toBeNull();
  });
  it('caches disk sampling across frequent refreshes and labels the first CPU sample unavailable', async () => {
    const read = createHostSampler(10_000, async () => undefined);
    const first = await read(1000);
    expect(first.cpuPercent).toBeNull();
    expect(first.temperatureC).toBe(56.2);
    expect(first.disk).toEqual({ total: 102400, used: 71680, available: 20480, sampledAt: 1000 });
    expect(await read(3000)).toBe(first);
    await read(31000);
    expect(statfs).toHaveBeenCalledTimes(1);
    expect((await read(61000)).disk?.sampledAt).toBe(61000);
    expect(statfs).toHaveBeenCalledTimes(2);
  });
  it('shares the macOS capacity sample and falls back to current filesystem counters on failure', async () => {
    const available = vi.fn().mockResolvedValueOnce(50_000).mockRejectedValueOnce(new Error('capacity unavailable'))
      .mockResolvedValueOnce(120_000);
    const read = createHostSampler(10_000, available);
    const [first, concurrent] = await Promise.all([read(1000), read(1000)]);
    expect(first.disk).toEqual({ total: 102400, used: 71680, available: 20480, availableIncludingPurgeable: 50_000, sampledAt: 1000 });
    expect(concurrent.disk).toEqual(first.disk);
    expect(available).toHaveBeenCalledTimes(1);
    expect((await read(61000)).disk).toEqual({ total: 102400, used: 71680, available: 20480, sampledAt: 61000 });
    expect((await read(121000)).disk?.availableIncludingPurgeable).toBeUndefined();
  });
});
