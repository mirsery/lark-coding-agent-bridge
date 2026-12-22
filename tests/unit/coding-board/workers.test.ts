import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCodingBoardReader } from '../../../src/coding-board/snapshot';
import { currentWorker, parseWorkers, readBuildWorkers, WORKER_STALE_MS, type BuildWorker } from '../../../src/coding-board/workers';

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
