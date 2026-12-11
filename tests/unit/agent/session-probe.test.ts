import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeSessionHasKnowledge, probeClaudeSession } from '../../../src/agent/claude/session-probe';
import { probeCodexSession } from '../../../src/agent/codex/session-probe';
import { agentSessionGone, isResumeNotFound } from '../../../src/agent/session-probe';
import { buildAgentPrompt, extractUserInputText } from '../../../src/agent/prompt';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const bridgePrompt = (text: string) =>
  buildAgentPrompt({ context: { chatId: 'oc_x', chatType: 'p2p', senderId: 'ou_x', source: 'im' }, userInput: text });

describe('extractUserInputText', () => {
  it('returns the user words of a bridge prompt, without speaker labels', () => {
    expect(extractUserInputText(bridgePrompt('[李爽 (user)]: 看下这个问题'))).toBe('看下这个问题');
    expect(extractUserInputText('no sections')).toBeUndefined();
  });
});

describe('probeClaudeSession', () => {
  it('reads the last model call and the last request from the transcript tail', async () => {
    const config = await tmp('claude-config-');
    const project = join(config, 'projects', '-ws');
    await mkdir(project, { recursive: true });
    const lines = [
      { type: 'user', message: { content: bridgePrompt('第一个问题') }, timestamp: '2026-10-12T01:00:00.000Z' },
      {
        type: 'assistant',
        timestamp: '2026-10-12T01:00:05.000Z',
        message: { content: [], usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } },
      },
      { type: 'user', message: { content: [{ type: 'text', text: bridgePrompt('第二个问题') }] }, timestamp: '2026-10-12T02:00:00.000Z' },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      {
        type: 'assistant',
        isSidechain: true,
        timestamp: '2026-10-12T02:00:09.000Z',
        message: { content: [], usage: { input_tokens: 1, cache_read_input_tokens: 5 } },
      },
      {
        type: 'assistant',
        timestamp: '2026-10-12T02:00:08.000Z',
        message: { content: [], usage: { input_tokens: 3, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 2_000 } },
      },
      { type: 'last-prompt', lastPrompt: 'x' },
    ];
    await writeFile(join(project, 'sess-1.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

    const probe = await probeClaudeSession('sess-1', '/ws', { CLAUDE_CONFIG_DIR: config });

    expect(probe).toEqual({
      contextTokens: 402_003,
      lastActivityAt: Date.parse('2026-10-12T02:00:08.000Z'),
      lastUserText: '第二个问题',
    });
  });

  it('is undefined for a session without a transcript', async () => {
    const config = await tmp('claude-config-');
    expect(await probeClaudeSession('missing', '/ws', { CLAUDE_CONFIG_DIR: config })).toBeUndefined();
  });

  it('reads the last answer and the latest ledger announcement, skipping marker-only answers', async () => {
    const config = await tmp('claude-config-');
    const project = join(config, 'projects', '-ws');
    await mkdir(project, { recursive: true });
    const text = (t: string) => [{ type: 'text', text: t }];
    const lines = [
      { type: 'user', message: { content: bridgePrompt('做个大任务') } },
      { type: 'assistant', message: { content: text('开始了。\n📒 任务台账：~/.lark-channel/tasks/big.md') } },
      { type: 'assistant', message: { content: text('顺手更新了任务台账') } },
      { type: 'user', message: { content: bridgePrompt('做完了吗') } },
      {
        type: 'assistant',
        timestamp: '2026-10-12T02:00:08.000Z',
        message: { content: text('做完了，已推送。'), usage: { input_tokens: 5, cache_read_input_tokens: 100 } },
      },
      { type: 'assistant', message: { content: text('[[NO_REPLY]]') } },
    ];
    await writeFile(join(project, 'sess-2.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

    const probe = await probeClaudeSession('sess-2', '/ws', { CLAUDE_CONFIG_DIR: config });
    expect(probe).toMatchObject({
      contextTokens: 105,
      lastUserText: '做完了吗',
      lastAnswerText: '做完了，已推送。',
    });
    expect(probe?.ledgerText).toContain('~/.lark-channel/tasks/big.md');
  });
});

describe('claudeSessionHasKnowledge', () => {
  const knowledgePrompt = (version: string) =>
    buildAgentPrompt({
      context: { chatId: 'oc_x', chatType: 'p2p', senderId: 'ou_x', source: 'im' },
      userInput: '问题',
      knowledge: { version, profileMemory: ['记忆'] } as never,
    });

  async function transcript(lines: unknown[]): Promise<string> {
    const config = await tmp('claude-config-');
    const project = join(config, 'projects', '-ws');
    await mkdir(project, { recursive: true });
    await writeFile(join(project, 'sess-k.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    return config;
  }

  it('finds the version in a main-thread prompt since the last compaction', async () => {
    const config = await transcript([
      { type: 'user', message: { content: knowledgePrompt('abc123') } },
      { type: 'assistant', message: { content: [{ type: 'text', text: '好' }] } },
    ]);
    const env = { CLAUDE_CONFIG_DIR: config };
    expect(claudeSessionHasKnowledge('sess-k', '/ws', 'abc123', env)).toBe(true);
    expect(claudeSessionHasKnowledge('sess-k', '/ws', 'def456', env)).toBe(false);
    expect(claudeSessionHasKnowledge('sess-k', '/ws', 'not-hex', env)).toBe(false);
    expect(claudeSessionHasKnowledge('missing', '/ws', 'abc123', env)).toBe(false);
  });

  it('forgets the block once the conversation was compacted after it', async () => {
    const config = await transcript([
      { type: 'user', message: { content: knowledgePrompt('abc123') } },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'user', message: { content: bridgePrompt('后来的问题') } },
    ]);
    expect(claudeSessionHasKnowledge('sess-k', '/ws', 'abc123', { CLAUDE_CONFIG_DIR: config })).toBe(false);
  });

  it('ignores a subagent prompt that carries the version', async () => {
    const config = await transcript([{ type: 'user', isSidechain: true, message: { content: knowledgePrompt('abc123') } }]);
    expect(claudeSessionHasKnowledge('sess-k', '/ws', 'abc123', { CLAUDE_CONFIG_DIR: config })).toBe(false);
  });
});

describe('probeCodexSession', () => {
  it('reads the last token_count and binds the latest reply to the owner DM in the rollout', async () => {
    const home = await tmp('codex-home-');
    const day = join(home, 'sessions', '2026', '10', '12');
    await mkdir(day, { recursive: true });
    const prompt = buildAgentPrompt({
      context: { chatId: 'oc_x', chatType: 'p2p', senderId: 'ou_x', senderIsOwner: true, source: 'im' },
      userInput: 'Codex 的问题',
    });
    const lines = [
      { timestamp: '2026-10-12T01:59:59.000Z', type: 'event_msg', payload: { type: 'task_started' } },
      {
        timestamp: '2026-10-12T02:00:00.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
      },
      {
        timestamp: '2026-10-12T02:00:30.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 9_999_999 }, last_token_usage: { input_tokens: 220_553 } },
        },
      },
      {
        timestamp: '2026-10-12T02:00:31.000Z', type: 'event_msg',
        payload: { type: 'task_complete', last_agent_message: 'Codex 的回答' },
      },
    ];
    await writeFile(
      join(day, 'rollout-2026-10-12T02-00-00-thread-9.jsonl'),
      `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`,
    );

    expect(await probeCodexSession(home, 'thread-9')).toEqual({
      contextTokens: 220_553,
      lastActivityAt: Date.parse('2026-10-12T02:00:30.000Z'),
      lastUserText: 'Codex 的问题',
      ownerDm: { chatId: 'oc_x', senderId: 'ou_x', answer: 'Codex 的回答' },
    });
  });
});

describe('agentSessionGone', () => {
  it('is true only for a Claude conversation whose transcript is missing', async () => {
    const config = await tmp('claude-config-');
    const project = join(config, 'projects', '-ws');
    await mkdir(project, { recursive: true });
    await writeFile(join(project, 'sess-live.jsonl'), '{}\n');
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
    try {
      const claude = { agentKind: 'claude' as const, codex: undefined };
      expect(agentSessionGone(claude, 'sess-live', '/ws')).toBe(false);
      expect(agentSessionGone(claude, 'sess-gone', '/ws')).toBe(true);
      // No project dir under the cwd's name: cannot tell, keep resuming.
      expect(agentSessionGone(claude, 'sess-gone', '/elsewhere')).toBe(false);
      // Agents that cannot tell keep resuming.
      expect(agentSessionGone({ agentKind: 'codex' as const, codex: undefined }, 'sess-gone', '/ws')).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });

  it('recognizes the resume-not-found error', () => {
    expect(isResumeNotFound('claude exited with code 1: No conversation found with session ID: abc')).toBe(true);
    expect(isResumeNotFound('claude exited with code 1')).toBe(false);
    expect(isResumeNotFound(undefined)).toBe(false);
  });
});
