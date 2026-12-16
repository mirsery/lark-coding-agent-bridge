import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerWorklist } from '../../../src/cli/commands/worklist';

const RUN_ENV = ['LARK_CHANNEL_HOME', 'LARK_CHANNEL_PROFILE', 'LARK_REQUESTER_ROLE', 'LARK_REQUESTER_CHAT', 'LARK_REQUESTER_ID'];
let saved: Record<string, string | undefined>;
let rootDir: string;
let out: string[];

beforeEach(async () => {
  saved = Object.fromEntries(RUN_ENV.map((k) => [k, process.env[k]]));
  for (const k of RUN_ENV) delete process.env[k];
  rootDir = await mkdtemp(join(tmpdir(), 'worklist-cli-'));
  process.env.LARK_CHANNEL_HOME = rootDir;
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const k of RUN_ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await rm(rootDir, { recursive: true, force: true });
});

async function cli(...args: string[]): Promise<string> {
  const program = new Command().exitOverride();
  program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
  registerWorklist(program);
  out = [];
  await program.parseAsync(['node', 'bridge', 'worklist', ...args]);
  return out.join('\n');
}

const listFile = (profile: string, chatId: string) => join(rootDir, 'profiles', profile, 'worklists', `${chatId}.json`);

function asRun(role: string, chatId = 'oc_a', profile = 'claude'): void {
  process.env.LARK_REQUESTER_ROLE = role;
  process.env.LARK_REQUESTER_CHAT = chatId;
  process.env.LARK_CHANNEL_PROFILE = profile;
}

describe('lark-channel-bridge worklist (IM-05)', () => {
  it('works on the current run\'s chat without --chat', async () => {
    asRun('guest');
    const added = await cli('add', '迁移', 'EU', '日报', '—', '等王五确认', '--owner', '张三');
    expect(added).toMatch(/^已添加 \[[0-9a-f]{4}\] 迁移 EU 日报 — 等王五确认（张三，.*）（1\/8）$/);
    const id = /\[([0-9a-f]{4})\]/.exec(added)![1]!;

    const stored = JSON.parse(await readFile(listFile('claude', 'oc_a'), 'utf8'));
    expect(stored).toMatchObject({ chatId: 'oc_a', items: [{ id, text: '迁移 EU 日报 — 等王五确认', owner: '张三' }] });

    expect(await cli('update', id, '迁移 EU 日报 — 已切换')).toContain('已更新');
    expect(await cli('show')).toMatch(/^在办清单 oc_a（1\/8）\n\[.{4}\] 迁移 EU 日报 — 已切换/);
    expect(JSON.parse(await cli('show', '--json')).items[0].text).toBe('迁移 EU 日报 — 已切换');
    expect(await cli('done', id)).toContain('已移除');
    expect(await cli('show')).toBe('在办清单是空的（oc_a）');
  });

  it('keeps a run the owner did not start to its own chat and bot', async () => {
    asRun('admin');
    await expect(cli('add', 'x', '--chat', 'oc_b')).rejects.toThrow(/--chat/);
    await expect(cli('show', '--profile', 'codex')).rejects.toThrow(/--profile/);
    await expect(cli('clear', '--chat=oc_b')).rejects.toThrow(/--chat/);
    expect(await cli('add', 'x', '--chat', 'oc_a')).toContain('已添加');
  });

  it('lets the owner and the host shell name the chat and profile', async () => {
    asRun('owner');
    expect(await cli('add', '别的会话', '--chat', 'oc_b', '--profile', 'codex')).toContain('已添加');
    expect(JSON.parse(await readFile(listFile('codex', 'oc_b'), 'utf8')).items).toHaveLength(1);

    for (const k of RUN_ENV.slice(1)) delete process.env[k];
    await expect(cli('show')).rejects.toThrow(/需要 --chat/);
    expect(await cli('show', '--chat', 'oc_b', '--profile', 'codex')).toContain('别的会话');
    expect(await cli('clear', '--chat', 'oc_b', '--profile', 'codex')).toBe('已清空在办清单（移除 1 条）');
  });

  it('reports a refused change as an error', async () => {
    asRun('guest');
    await expect(cli('add', '字'.repeat(101))).rejects.toThrow(/最多 100 字/);
    await expect(cli('done', 'beef')).rejects.toThrow(/没有 beef/);
  });
});
