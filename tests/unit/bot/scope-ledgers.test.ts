import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inheritLedger,
  LEDGER_INHERIT_MAX_AGE_MS,
  ledgerIsOpen,
  ledgerLooksFinished,
  ScopeLedgers,
} from '../../../src/bot/scope-ledgers.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'scope-ledgers-'));
  dirs.push(dir);
  return dir;
}

describe('scope ledgers', () => {
  it('reads a ledger as finished once 提炼要点 is written or every box is ticked', () => {
    expect(ledgerLooksFinished('- [x] M1\n- [ ] M2')).toBe(false);
    expect(ledgerLooksFinished('- [x] M1\n- [X] M2')).toBe(true);
    expect(ledgerLooksFinished('- [x] M1\n- [ ] M2\n\n## 提炼要点\n- a')).toBe(true);
    // No checkboxes at all: nothing says it is over.
    expect(ledgerLooksFinished('# 任务台账\n下一步：改控制台')).toBe(false);
  });

  it('only counts a recent, unfinished ledger file as open', async () => {
    const dir = await tmp();
    const open = join(dir, 'open.md');
    const done = join(dir, 'done.md');
    const stale = join(dir, 'stale.md');
    await writeFile(open, '- [ ] M1\n');
    await writeFile(done, '- [x] M1\n');
    await writeFile(stale, '- [ ] M1\n');
    const now = Date.now();
    const old = (now - LEDGER_INHERIT_MAX_AGE_MS - 60_000) / 1000;
    await utimes(stale, old, old);

    expect(await ledgerIsOpen(open, now)).toBe(true);
    expect(await ledgerIsOpen(done, now)).toBe(false);
    expect(await ledgerIsOpen(stale, now)).toBe(false);
    expect(await ledgerIsOpen(join(dir, 'missing.md'), now)).toBe(false);
    expect(await ledgerIsOpen('relative/x.md', now)).toBe(false);
    // `~/…` resolves against the home directory.
    expect(await ledgerIsOpen('~/open.md', now, dir)).toBe(true);
  });

  it('prefers the rotated, then the remembered, then the listed ledger', async () => {
    const open = new Set(['/r.md', '/m.md', '/l2.md']);
    const isOpen = async (l: string) => open.has(l);
    expect(await inheritLedger({ rotated: '/r.md', remembered: '/m.md' }, isOpen)).toEqual({ ledger: '/r.md', source: 'rotated' });
    expect(await inheritLedger({ rotated: '/gone.md', remembered: '/m.md' }, isOpen)).toEqual({ ledger: '/m.md', source: 'remembered' });
    let listed = 0;
    const taskList = async () => {
      listed += 1;
      return ['/l1.md', '/l2.md'];
    };
    expect(await inheritLedger({ remembered: '/m.md', taskList }, isOpen)).toMatchObject({ source: 'remembered' });
    expect(listed).toBe(0);
    expect(await inheritLedger({ remembered: '/gone.md', taskList }, isOpen)).toEqual({ ledger: '/l2.md', source: 'task-list' });
    expect(await inheritLedger({ taskList: async () => { throw new Error('bad list'); } }, isOpen)).toBeUndefined();
  });

  it('keeps what each scope announced across restarts', async () => {
    const file = join(await tmp(), 'scope-ledgers.json');
    const before = new ScopeLedgers(file);
    await before.remember('oc_a:omt_1', '~/.lark-channel/tasks/a.md');
    await before.remember('oc_b', '/tmp/b.md');
    const after = new ScopeLedgers(file);
    await after.load();
    expect(after.get('oc_a:omt_1')).toBe('~/.lark-channel/tasks/a.md');
    expect(after.get('oc_b')).toBe('/tmp/b.md');
    expect(after.get('oc_c')).toBeUndefined();
  });
});
