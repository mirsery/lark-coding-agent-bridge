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
    expect(queue.entries).toEqual([{ path: '/work/tree one', state: 'running' }, { path: '/work/tree two', state: 'waiting', position: 1 }]);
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
      { path: '/w/b', state: 'running', slot: 'macmini-1' }, { path: '/w/a', state: 'running', slot: 'local-1' }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
