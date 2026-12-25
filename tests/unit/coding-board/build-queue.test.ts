import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readBuildQueue } from '../../../src/coding-board/build-queue';

it('reads live holder and waiting tickets without deleting stale ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-queue-'));
  const lock = join(dir, 'lock');
  try {
    await mkdir(lock); await mkdir(`${lock}.queue`);
    await writeFile(join(lock, 'owner'), `${process.pid} abc 10:00:00 /work/tree one\n`);
    await writeFile(join(`${lock}.queue`, '1-0000001'), `99999999 old /old\n`);
    await writeFile(join(`${lock}.queue`, '2-0000002'), `${process.pid} next /work/tree two\n`);
    const queue = await readBuildQueue(123, lock);
    expect(queue.entries).toEqual([{ pid: process.pid, path: '/work/tree one', state: 'running', startedAt: expect.any(Number) }, { pid: process.pid, path: '/work/tree two', state: 'waiting', position: 1 }]);
    expect(await readFile(join(`${lock}.queue`, '1-0000001'), 'utf8')).toContain('/old');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('reads the holder of every slot, remote ones included', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-queue-'));
  const lock = join(dir, 'lock');
  const slots = [{ id: 'macmini-1', lock: join(`${lock}.slots`, 'macmini-1') }, { id: 'macmini-2', lock: join(`${lock}.slots`, 'macmini-2') }, { id: 'local-1', lock }];
  try {
    await mkdir(lock); await mkdir(slots[0]!.lock, { recursive: true }); await mkdir(slots[1]!.lock);
    await writeFile(join(lock, 'owner'), `${process.pid} a 10:00:00 /w/a\n`);
    await writeFile(join(slots[0]!.lock, 'owner'), `${process.pid} b 10:00:00 /w/b\n`);
    await writeFile(join(slots[1]!.lock, 'owner'), `99999999 c 10:00:00 /w/c\n`);
    expect((await readBuildQueue(1, lock, slots)).entries).toEqual([
      { pid: process.pid, path: '/w/b', state: 'running', startedAt: expect.any(Number), slot: 'macmini-1' }, { pid: process.pid, path: '/w/a', state: 'running', startedAt: expect.any(Number), slot: 'local-1' }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('marks tickets held back by their own task and leaves them out of the line for machines', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-queue-'));
  const lock = join(dir, 'lock');
  try {
    await mkdir(`${lock}.queue`); await mkdir(`${lock}.elig`);
    await writeFile(join(`${lock}.queue`, '1-0000001'), `${process.pid} second /w/a\n`);
    await writeFile(join(`${lock}.elig`, '1-0000001'), 'task=0a1b2c3d\n');
    await writeFile(join(`${lock}.queue`, '2-0000002'), `${process.pid} other /w/b\n`);
    await writeFile(join(`${lock}.elig`, '2-0000002'), 'mac-1 local-1\n');
    expect((await readBuildQueue(1, lock)).entries).toEqual([
      { pid: process.pid, path: '/w/a', state: 'waiting', sameTask: true }, { pid: process.pid, path: '/w/b', state: 'waiting', position: 1 }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
