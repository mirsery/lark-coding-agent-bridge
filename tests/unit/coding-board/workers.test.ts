import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCodingBoardReader } from '../../../src/coding-board/snapshot';
import { currentWorker, parseWorkers, readBuildWorkers, setWorkerAccepting, withLiveSwitch, WORKER_STALE_MS, type BuildWorker } from '../../../src/coding-board/workers';

const now = 1_800_000_000_000;
const status = {
  version: 1, configured: true, remoteDefault: 'gate',
  workers: [
    { name: 'macmini', type: 'ssh', online: true, cores: 10, memoryGb: 32, load: 1.5, checkedAt: now / 1000 - 10, lastSeenAt: now / 1000 - 10, slots: [{ id: 'macmini-1', lock: '/q.slots/macmini-1' }] },
    { name: 'laptop', type: 'ssh', online: false, reason: '连接超时（睡眠、关机或断网）', checkedAt: now / 1000 - 10, lastSeenAt: now / 1000 - 7200, downUntil: now / 1000 + 60, slots: [{ id: 'laptop-1', lock: '/q.slots/laptop-1' }] },
    { name: 'local', type: 'local', online: true, slots: [{ id: 'local-1', lock: '/q' }] },
  ],
};

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'board-workers-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
const script = async (body: string) => { const p = join(dir, 'build-queue'); await writeFile(p, `#!/bin/bash\n${body}\n`); await chmod(p, 0o755); return p; };

describe('build machines (BOARD-03)', () => {
  it('parses the status JSON and converts seconds to milliseconds', () => {
    const [mini, laptop] = parseWorkers(JSON.stringify(status))!;
    expect(mini).toMatchObject({ name: 'macmini', online: true, cores: 10, memoryGb: 32, checkedAt: now - 10_000 });
    expect(laptop).toMatchObject({ online: false, reason: expect.stringContaining('睡眠'), downUntil: now + 60_000 });
    expect(parseWorkers('空闲：[local-1]')).toBeUndefined();
    expect(parseWorkers('null')).toBeUndefined();
    expect(parseWorkers('{"version":1,"workers":[null,{"type":"ssh"}]}')).toEqual([]);
  });

  it('asks the script with a read-only probe', async () => {
    const pool = await readBuildWorkers(await script(`[ "$*" = "--status --json --probe" ] || exit 9\ncat <<'EOF'\n${JSON.stringify(status)}\nEOF`));
    expect(pool.error).toBeUndefined();
    expect(pool.workers.map(w => w.name)).toEqual(['macmini', 'laptop', 'local']);
  });

  it('shows only this host without the script or with an older one, and reports a broken config', async () => {
    const local = [expect.objectContaining({ type: 'local', online: true })];
    expect(await readBuildWorkers(join(dir, 'missing'))).toEqual({ workers: local });
    expect(await readBuildWorkers(await script('echo "空闲：[local-1]"'))).toEqual({ workers: local });
    expect(await readBuildWorkers(await script('exit 1'))).toEqual({ workers: local, error: expect.stringContaining('--workers') });
  });

  it('does not keep saying online once the probe is stale', () => {
    const w: BuildWorker = { name: 'm', type: 'ssh', online: true, load: 1, checkedAt: now, downUntil: now + 1000, slots: [] };
    expect(currentWorker(w, now + 500)).toMatchObject({ online: true, load: 1, downUntil: now + 1000 });
    const old = currentWorker(w, now + WORKER_STALE_MS + 1);
    expect(old.online).toBeNull();
    expect(old).not.toHaveProperty('load');
    expect(old).not.toHaveProperty('downUntil');
  });

  it('puts machines, their running builds and no lock paths on the board', async () => {
    const seen: unknown[] = [];
    const read = createCodingBoardReader({
      listRepos: async () => [], readJobs: async () => [],
      readWorkers: async () => ({ workers: parseWorkers(JSON.stringify(status))! }),
      readQueue: async (_now, slots) => { seen.push(slots); return { observedAt: now, state: 'available', entries: [{ path: '/w/8387', state: 'running', slot: 'macmini-1' }] }; },
    });
    const first = await read(dir, now);
    expect(first.workers).toMatchObject([{ name: 'local', online: true, slots: 1 }]);
    await read.settle(dir);
    const board = await read(dir, now);
    expect(seen.at(-1)).toEqual(status.workers.flatMap(w => w.slots));
    expect(board.queue).toMatchObject([{ name: '8387', worker: 'macmini' }]);
    expect(board.workers).toMatchObject([{ name: 'macmini', online: true, slots: 1, busy: 1 }, { name: 'laptop', online: false, busy: 0 }, { name: 'local', busy: 0 }]);
    expect(JSON.stringify(board.workers)).not.toContain('/q');
  });
});

describe('build machine switch and network (BOARD-05)', () => {
  const machine = (extra: object) => parseWorkers(JSON.stringify({ version: 1, workers: [{ name: 'mac', type: 'ssh', online: true, slots: [{ id: 'mac-1', lock: '/q.slots/mac-1' }], ...extra }] }))![0]!;

  it('parses the switch and the last speed test', () => {
    expect(machine({ accepting: false, pausedAt: now / 1000 - 60, pausedUntil: now / 1000 + 60, network: { state: 'slow', detail: '2MB 传了 12 秒还没传完', checkedAt: now / 1000 - 900, until: now / 1000 - 600 } }))
      .toMatchObject({ accepting: false, pausedAt: now - 60_000, pausedUntil: now + 60_000, network: { state: 'slow', detail: '2MB 传了 12 秒还没传完', checkedAt: now - 900_000 } });
    // An older script reports neither: no switch to show.
    expect(machine({})).not.toHaveProperty('accepting');
    expect(machine({ network: { state: 'odd', checkedAt: 1 } })).not.toHaveProperty('network');
  });

  it('follows the switch file between probes', async () => {
    const pauseFile = join(dir, 'mac');
    const on = machine({ accepting: true, pauseFile, downUntil: now / 1000 + 300 });
    expect(await withLiveSwitch(on, now)).toMatchObject({ accepting: true, downUntil: now + 300_000 });
    await writeFile(pauseFile, `0 ${now / 1000 - 5}\n`);
    const off = await withLiveSwitch(on, now);
    expect(off).toMatchObject({ accepting: false, pausedAt: now - 5000 });
    expect(off).not.toHaveProperty('pausedUntil');
    await writeFile(pauseFile, `${now / 1000 + 60} ${now / 1000 - 5}\n`);
    expect(await withLiveSwitch(on, now)).toMatchObject({ accepting: false, pausedUntil: now + 60_000 });
    expect(await withLiveSwitch(on, now + 60_000)).toMatchObject({ accepting: true });
    // Resumed after the probe: the pause and the 不派活 mark it came with are both gone.
    await rm(pauseFile);
    const resumed = await withLiveSwitch({ ...on, accepting: false, pausedAt: now, pausedUntil: now + 60_000 }, now);
    expect(resumed.accepting).toBe(true);
    for (const key of ['pausedAt', 'pausedUntil', 'downUntil']) expect(resumed).not.toHaveProperty(key);
  });

  it('puts the switch on the board without its path', async () => {
    const pauseFile = join(dir, 'mac');
    await writeFile(pauseFile, '0 1\n');
    const read = createCodingBoardReader({ listRepos: async () => [], readJobs: async () => [], readQueue: async () => ({ observedAt: now, state: 'available', entries: [] }),
      readWorkers: async () => ({ workers: [machine({ accepting: true, pauseFile, checkedAt: now / 1000 })] }) });
    await read(dir, now);
    await read.settle(dir);
    const board = await read(dir, now);
    expect(board.workers).toMatchObject([{ name: 'mac', accepting: false }]);
    expect(JSON.stringify(board.workers)).not.toContain(dir);
  });

  it('asks the script to pause and resume, and passes on why it refused', async () => {
    const log = join(dir, 'log');
    const bin = await script(`echo "$*" >> ${log}; [ "$2" = mac ] || { echo "[build-queue] 机器池里没有 $2" >&2; exit 2; }`);
    await setWorkerAccepting('mac', false, bin);
    await setWorkerAccepting('mac', true, bin);
    expect(await readFile(log, 'utf8')).toBe('--pause mac\n--resume mac\n');
    await expect(setWorkerAccepting('nope', false, bin)).rejects.toThrow(/^机器池里没有 nope$/);
    await expect(setWorkerAccepting('mac', false, join(dir, 'missing'))).rejects.toThrow('找不到 build-queue');
  });
});
