import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codingRoots, listRepos, parseRootsInput, profileCodingRoots, readConfiguredRoots } from '../../../src/coding-board/sources';
import { createCodingBoardReader } from '../../../src/coding-board/snapshot';

const dirs: string[] = [];
const temp = async () => { const d = await mkdtemp(join(tmpdir(), 'coding-roots-')); dirs.push(d); return d; };
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))); });

it('lets LARK_CODING_ROOTS override the configured roots', () => {
  expect(codingRoots({ LARK_CODING_ROOTS: '/a:~/b' }, ['/saved'])).toEqual(['/a', join(homedir(), 'b')]);
  expect(codingRoots({}, ['~/workspace/antelope', '/x'])).toEqual([join(homedir(), 'workspace', 'antelope'), '/x']);
  expect(codingRoots({ LARK_CODING_ROOTS: '  ' }, ['/x'])).toEqual(['/x']);
  expect(codingRoots({}, [])).toEqual([]);
});

it('parses the settings input into absolute paths', () => {
  expect(parseRootsInput(' ~/workspace/antelope/ ， /srv/repos;relative\n/srv/repos ')).toEqual([join(homedir(), 'workspace', 'antelope'), '/srv/repos']);
  expect(parseRootsInput('')).toEqual([]);
});

it('defaults a profile to its working directory', () => {
  expect(profileCodingRoots({ workspaces: { default: '/w/claude' } })).toEqual(['/w/claude']);
  expect(profileCodingRoots({ preferences: { codingBoardRoots: [] }, workspaces: { default: '/w/claude' } })).toEqual(['/w/claude']);
  expect(profileCodingRoots({ preferences: { codingBoardRoots: ['/w/antelope'] }, workspaces: { default: '/w/claude' } })).toEqual(['/w/antelope']);
  expect(profileCodingRoots({})).toEqual([]);
});

it('accepts a root that is itself a repository, or a directory of repositories', async () => {
  const base = await temp();
  await mkdir(join(base, 'antelope', '.git'), { recursive: true });
  await mkdir(join(base, 'other', '.git'), { recursive: true });
  await mkdir(join(base, 'plain'), { recursive: true });
  await mkdir(join(base, 'linked'), { recursive: true });
  await writeFile(join(base, 'linked', '.git'), 'gitdir: elsewhere');
  expect(await listRepos([join(base, 'antelope')])).toEqual([join(base, 'antelope')]);
  expect(await listRepos([base])).toEqual([join(base, 'antelope'), join(base, 'other')]);
  expect(await listRepos([base, join(base, 'antelope')])).toEqual([join(base, 'antelope'), join(base, 'other')]);
});

const profile = (preferences: object, workspace: string) => ({
  agentKind: 'claude', accounts: { app: { id: 'cli_x', secret: 's', tenant: 'feishu' } }, preferences, workspaces: { default: workspace },
});

it('unions every profile\'s roots from the bridge config', async () => {
  const root = await temp();
  expect(await readConfiguredRoots(root)).toEqual([]);
  await writeFile(join(root, 'config.json'), JSON.stringify({ schemaVersion: 2, profiles: {
    claude: profile({ codingBoardRoots: ['/x/antelope'] }, '/w/claude'),
    codex: profile({}, '/w/codex'),
  } }));
  expect(await readConfiguredRoots(root)).toEqual(['/x/antelope', '/w/codex']);
});

it('scans the configured roots of the bridge root it reads', async () => {
  const root = await temp();
  await writeFile(join(root, 'config.json'), JSON.stringify({ schemaVersion: 2, profiles: { claude: profile({ codingBoardRoots: ['/x/antelope'] }, '/w/claude') } }));
  const seen: string[][] = [];
  const saved = process.env.LARK_CODING_ROOTS;
  delete process.env.LARK_CODING_ROOTS;
  try {
    const read = createCodingBoardReader({ listRepos: async roots => { seen.push(roots); return []; }, readJobs: async () => [], readQueue: async () => ({ observedAt: 1, state: 'available', entries: [] }) });
    await read.settle(root);
  } finally { process.env.LARK_CODING_ROOTS = saved; }
  expect(seen[0]).toEqual(['/x/antelope']);
});

describe('readWorktreeState stale index', () => {
  it('does not count files left behind when the branch ref was moved from another checkout', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { execFileSync } = await import('node:child_process');
    const { join } = await import('node:path');
    const { readWorktreeState } = await import('../../../src/coding-board/sources');
    const dir = mkdtempSync(join(tmpdir(), 'cb-stale-'));
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir });
    g('init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'a.txt'), '1'); g('add', '.'); g('commit', '-qm', 'one');
    writeFileSync(join(dir, 'a.txt'), '2'); g('commit', '-qam', 'two');
    const two = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim();
    g('update-ref', 'refs/heads/main', `${two}~1`);
    expect((await readWorktreeState(dir))?.dirty).toBe(0);
    writeFileSync(join(dir, 'a.txt'), '3'); g('add', '.');
    expect((await readWorktreeState(dir))?.dirty).toBe(1);
  });

  it('reports when the newest uncommitted change was last touched', async () => {
    const { mkdtempSync, writeFileSync, utimesSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { execFileSync } = await import('node:child_process');
    const { join } = await import('node:path');
    const { readWorktreeState } = await import('../../../src/coding-board/sources');
    const dir = mkdtempSync(join(tmpdir(), 'cb-dirty-at-'));
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir });
    g('init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'a.txt'), '1'); writeFileSync(join(dir, 'b c.txt'), '1'); g('add', '.'); g('commit', '-qm', 'one');
    expect((await readWorktreeState(dir))?.dirtyAt).toBeUndefined();
    writeFileSync(join(dir, 'a.txt'), '2'); utimesSync(join(dir, 'a.txt'), 1_000, 1_000);
    writeFileSync(join(dir, 'b c.txt'), '2'); utimesSync(join(dir, 'b c.txt'), 2_000, 2_000);
    writeFileSync(join(dir, 'new.txt'), 'x'); utimesSync(join(dir, 'new.txt'), 1_500, 1_500);
    expect(await readWorktreeState(dir)).toMatchObject({ dirty: 3, dirtyAt: 2_000_000 });
  });
});
