import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git } from '../../../src/git/exec.js';
import { BRAIN_TOOL_LOCK, inspectBrainTool, upgradeBrainTool } from '../../../src/knowledge/brain-tool.js';
import { bridgeRoot } from '../../../src/policy/owner-guard.js';
import { installFakeGh } from '../dream/fake-gh.js';

/** KNOW-06: the brain tool ships with the bridge; a brain repo holds a versioned copy of it. */

const TIMEOUT = 30_000;
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
let root: string;
let shipped: string;
let gh: Awaited<ReturnType<typeof installFakeGh>>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lcb-brain-tool-'));
  shipped = join(root, 'shipped');
  await ship('2.0.0', 'new');
  gh = await installFakeGh(root);
});

afterEach(async () => {
  gh.restore();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

async function put(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function ship(version: string, body: string): Promise<void> {
  await put(join(shipped, 'bin/brain'), `#!/usr/bin/env python3\nTOOL_VERSION = '${version}'\n# ${body}\n`);
  await put(join(shipped, 'hooks/brain-sync-ask.sh'), `#!/bin/sh\n# ${body}\n`);
}

/** A brain clone at the shipped version, taken over through an upgrade PR that got merged. */
async function brainAtShipped(): Promise<{ brain: string; remote: string }> {
  const made = await brainWith({ 'bin/brain': 'old, no version\n', 'hooks/brain-sync-ask.sh': 'old\n' });
  const res = await upgradeBrainTool({ brain: made.brain, shipped });
  if ('error' in res) throw new Error(res.error);
  await git(made.remote, ['update-ref', 'refs/heads/main', `refs/heads/${res.branch}`]);
  await git(made.brain, ['pull', '-q', '--ff-only']);
  return made;
}

async function brainWith(files: Record<string, string>): Promise<{ brain: string; remote: string }> {
  const remote = join(root, 'brain.git');
  const brain = join(root, 'brain');
  await mkdir(remote);
  await git(remote, ['init', '-q', '--bare', '--initial-branch=main']);
  await put(join(brain, 'brain.toml'), 'version = "1"\n');
  for (const [path, content] of Object.entries(files)) await put(join(brain, path), content);
  await git(brain, ['init', '-q', '--initial-branch=main']);
  await git(brain, ['add', '-A']);
  await git(brain, [...ID, 'commit', '-q', '-m', 'seed']);
  await git(brain, ['remote', 'add', 'origin', remote]);
  await git(brain, ['push', '-q', '-u', 'origin', 'main']);
  return { brain, remote };
}

describe('checking a brain repo\'s copy (KNOW-06)', () => {
  it('tells a current copy from an outdated, hand-edited or newer one', async () => {
    const { brain } = await brainAtShipped();
    expect(await inspectBrainTool(brain, shipped)).toMatchObject({ state: 'current', version: '2.0.0' });

    await ship('2.1.0', 'newer');
    expect(await inspectBrainTool(brain, shipped)).toMatchObject({ state: 'outdated', version: '2.0.0', shipped: '2.1.0' });

    await ship('1.9.0', 'older bridge');
    expect((await inspectBrainTool(brain, shipped)).state).toBe('newer');

    await writeFile(join(brain, 'hooks/brain-sync-ask.sh'), '#!/bin/sh\n# edited\n');
    const edited = await inspectBrainTool(brain, shipped);
    expect(edited).toMatchObject({ state: 'modified', files: ['hooks/brain-sync-ask.sh'] });
    expect(edited.message).toContain('hooks/brain-sync-ask.sh');
  }, TIMEOUT);

  it('compares by content, so a same-version fix still counts as outdated', async () => {
    const { brain } = await brainAtShipped();
    await ship('2.0.0', 'fixed without a bump');
    expect((await inspectBrainTool(brain, shipped)).state).toBe('outdated');
  }, TIMEOUT);

  it('treats a copy from before versions as outdated, and a non-brain directory as missing', async () => {
    const { brain } = await brainWith({ 'bin/brain': 'old\n' });
    expect(await inspectBrainTool(brain, shipped)).toMatchObject({ state: 'outdated', version: undefined });
    expect((await inspectBrainTool(join(root, 'nowhere'), shipped)).state).toBe('missing');
  });
});

describe('upgrading it (KNOW-06)', () => {
  it('opens a draft PR with the new copy and leaves the live clone alone', async () => {
    const { brain, remote } = await brainWith({ 'bin/brain': 'old\n', 'notes/a.md': 'pending' });
    await writeFile(join(brain, 'notes/a.md'), 'uncommitted memory');
    const before = (await git(brain, ['rev-parse', 'HEAD'])).stdout;

    const res = await upgradeBrainTool({ brain, shipped });
    if ('error' in res) throw new Error(res.error);
    expect(res.url).toBe('https://github.com/acme/repo/pull/7');

    expect((await git(brain, ['rev-parse', 'HEAD'])).stdout).toBe(before);
    expect((await git(brain, ['status', '--porcelain'])).stdout.trim()).toBe('M notes/a.md');
    expect(await readFile(join(brain, 'bin/brain'), 'utf8')).toBe('old\n');

    const changed = await git(remote, ['diff', '--name-only', 'main', res.branch!]);
    expect(changed.stdout.trim().split('\n').sort()).toEqual(['bin/brain', BRAIN_TOOL_LOCK, 'hooks/brain-sync-ask.sh'].sort());
    const tree = await git(remote, ['ls-tree', res.branch!, 'bin/brain', 'hooks/brain-sync-ask.sh']);
    expect(tree.stdout.match(/^100755/gm)).toHaveLength(2);
    const calls = await gh.calls();
    const create = calls.find((c) => c.args?.[1] === 'create')!.args!;
    expect(create).toContain('--draft');
    const log = await git(remote, ['log', '-1', '--format=%B', res.branch!]);
    expect(log.stdout + JSON.stringify(calls)).not.toMatch(/co-authored-by|generated with/i);
  }, TIMEOUT);

  it('does nothing when the remote copy is already current', async () => {
    const { brain } = await brainAtShipped();
    const res = await upgradeBrainTool({ brain, shipped });
    expect(res).toMatchObject({ state: 'current' });
    expect('branch' in res).toBe(false);
  }, TIMEOUT);

  it('reuses its branch when run again', async () => {
    const { brain } = await brainWith({ 'bin/brain': 'old\n' });
    process.env.FAKE_GH_CREATE_FAIL = '1';
    expect(await upgradeBrainTool({ brain, shipped })).toHaveProperty('error');
    delete process.env.FAKE_GH_CREATE_FAIL;
    expect(await upgradeBrainTool({ brain, shipped })).toHaveProperty('url');
  }, TIMEOUT);

  it('refuses to overwrite hand edits unless forced, and never downgrades', async () => {
    const { brain } = await brainAtShipped();
    await writeFile(join(brain, 'bin/brain'), `TOOL_VERSION = '2.0.0'\n# mine\n`);
    await git(brain, [...ID, 'commit', '-qam', 'edit']);
    await git(brain, ['push', '-q']);
    const refused = await upgradeBrainTool({ brain, shipped });
    expect(refused).toMatchObject({ error: expect.stringContaining('--force') });
    expect(await upgradeBrainTool({ brain, shipped, force: true })).toHaveProperty('url');

    await git(brain, [...ID, 'revert', '--no-edit', 'HEAD']);
    await git(brain, ['push', '-q']);
    await ship('1.0.0', 'older bridge');
    expect(await upgradeBrainTool({ brain, shipped, force: true })).toMatchObject({ error: expect.stringContaining('升级 bridge') });
  }, TIMEOUT);

  it('only reports in a dry run', async () => {
    const { brain, remote } = await brainWith({ 'bin/brain': 'old\n' });
    expect(await upgradeBrainTool({ brain, shipped, dryRun: true })).toMatchObject({ state: 'outdated' });
    expect((await git(remote, ['branch', '--list'])).stdout.trim().split('\n')).toHaveLength(1);
    expect(await gh.calls()).toEqual([]);
  }, TIMEOUT);
});

it('ships a versioned, executable tool with the package', async () => {
  const dir = join(bridgeRoot(), 'brain');
  const pkg = JSON.parse(await readFile(join(bridgeRoot(), 'package.json'), 'utf8')) as { files: string[] };
  expect(pkg.files).toEqual(expect.arrayContaining(['brain/bin', 'brain/hooks']));
  for (const file of ['bin/brain', 'hooks/brain-sync-ask.sh']) {
    expect((await stat(join(dir, file))).mode & 0o111).not.toBe(0);
  }
  const copy = join(root, 'copy');
  await cp(dir, copy, { recursive: true });
  await writeFile(join(copy, 'brain.toml'), '');
  await chmod(join(copy, 'bin/brain'), 0o755);
  const info = await inspectBrainTool(copy, dir);
  expect(info.state).toBe('current');
  expect(info.shipped).toMatch(/^\d+\.\d+\.\d+$/);
});
