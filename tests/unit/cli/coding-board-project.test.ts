import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerCodingBoard } from '../../../src/cli/commands/coding-board';

let rootDir: string;
let out: string[];

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'board-project-cli-'));
  process.env.LARK_CHANNEL_HOME = rootDir;
  out = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
});
afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.LARK_CHANNEL_HOME;
  await rm(rootDir, { recursive: true, force: true });
});

async function cli(...args: string[]): Promise<string> {
  const program = new Command().exitOverride();
  program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
  registerCodingBoard(program);
  out = [];
  await program.parseAsync(['node', 'bridge', 'coding-board', 'project', ...args]);
  return out.join('\n');
}

async function register(): Promise<void> {
  const file = join(rootDir, 'def.json');
  await writeFile(file, JSON.stringify({
    id: 'ems-sim-p1', title: 'ems-sim 一期', repo: '/w/ems-sim', due: '2026-12-31',
    milestones: [
      { id: 'M0', title: '骨架', items: [{ id: 'T0.1', title: '初始化', state: 'done' }, { id: 'T0.2', title: 'CI' }] },
      { id: 'M1', title: '核心', items: [{ id: 'T1.1', title: '帧解析' }] },
    ],
  }));
  await cli('register', file);
}

describe('coding-board project CLI (BOARD-02)', () => {
  it('registers from a definition file and prints the stored project', async () => {
    await register();
    const stored = JSON.parse(out.join('\n'));
    expect(stored).toMatchObject({ id: 'ems-sim-p1', mode: 'auto', version: 1 });
    expect(JSON.parse(await readFile(join(rootDir, 'coding-board', 'projects', 'ems-sim-p1.json'), 'utf8')).id).toBe('ems-sim-p1');
  });

  it('prints exactly the gear for scripts and sets it from the CLI', async () => {
    await register();
    expect(await cli('mode', 'ems-sim-p1')).toBe('auto');
    expect(await cli('mode', 'ems-sim-p1', 'manual')).toBe('manual');
    expect(await cli('mode', 'ems-sim-p1')).toBe('manual');
    expect(JSON.parse(await readFile(join(rootDir, 'coding-board', 'projects', 'ems-sim-p1.json'), 'utf8')).modeChangedBy).toBe('cli');
    await expect(cli('mode', 'ems-sim-p1', 'fast')).rejects.toThrow(/mode/i);
  });

  it('updates an item and requires at least one option', async () => {
    await register();
    await cli('item', 'ems-sim-p1', 'T0.2', '--state', 'waiting', '--note', '等确认', '--pr', 'org/ems-sim#4');
    const show = await cli('show', 'ems-sim-p1');
    expect(show).toContain('自动挡');
    expect(show).toContain('1/3');
    expect(show).toContain('等确认');
    expect(show).toContain('T1.1');
    await expect(cli('item', 'ems-sim-p1', 'T0.2')).rejects.toThrow(/at least one/i);
    await expect(cli('item', 'ems-sim-p1', 'T0.2', '--state', 'nope')).rejects.toThrow(/state/i);
    expect(JSON.parse(await cli('show', 'ems-sim-p1', '--json')).milestones[0].items[1]).toMatchObject({ state: 'waiting', pr: 'org/ems-sim#4' });
  });

  it('lists projects and hides archived ones unless --all', async () => {
    await register();
    expect(await cli('list')).toContain('ems-sim-p1');
    await cli('archive', 'ems-sim-p1');
    expect(JSON.parse(await cli('list', '--json'))).toEqual([]);
    expect(JSON.parse(await cli('list', '--json', '--all')).map((p: { id: string }) => p.id)).toEqual(['ems-sim-p1']);
    await cli('unarchive', 'ems-sim-p1');
    expect(JSON.parse(await cli('list', '--json')).map((p: { id: string }) => p.id)).toEqual(['ems-sim-p1']);
  });
});
