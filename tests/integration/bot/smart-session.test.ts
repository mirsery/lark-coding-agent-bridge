import type { NormalizedMessage } from '@larksuite/channel';
import { readFileSync } from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { agentCapability } from '../../../src/agent/capability.js';
import { buildAgentPrompt } from '../../../src/agent/prompt.js';
import { evaluateRunPolicy } from '../../../src/policy/run-policy.js';
import { SessionCatalog } from '../../../src/session/catalog.js';
import { SessionStore } from '../../../src/session/store.js';
import { log } from '../../../src/core/logger.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
  createLarkChannel: vi.fn((_opts: unknown) => {
    if (!sdkMock.channel) throw new Error('fake channel not configured');
    return sdkMock.channel;
  }),
}));

vi.mock('@larksuite/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@larksuite/channel')>();
  return {
    ...actual,
    createLarkChannel: sdkMock.createLarkChannel,
  };
});

import { startChannel } from '../../../src/bot/channel.js';

interface MessageHandlerMap {
  message?: (msg: NormalizedMessage) => Promise<void> | void;
}

interface FakeLarkChannel {
  botIdentity: { openId: string; name: string };
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    application: {
      v6: {
        application: {
          get: ReturnType<typeof vi.fn>;
        };
      };
    };
    im: {
      v1: {
        message: {
          get: ReturnType<typeof vi.fn>;
        };
        messageReaction: {
          create: ReturnType<typeof vi.fn>;
          delete: ReturnType<typeof vi.fn>;
        };
      };
    };
  };
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getAppInfo(): Promise<{ ownerId: string }>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<void>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  sdkMock.channel = undefined;
  vi.unstubAllEnvs();
  sdkMock.createLarkChannel.mockClear();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});


describe('pending messages during an agent switch', () => {
  it('keeps a queued message across a connection failure and processes it once on the replacement', async () => {
    const h = await createHarness();
    const appPaths = testAppPaths(h.tmp);
    const original = await startChannel({
      cfg: h.profileConfig, agent: h.agent, sessions: h.sessions, workspaces: h.workspaces,
      controls: h.controls, appPaths,
    });
    try {
      // The tool broker lists its tools (brain tools.yaml included) on listen,
      // before the channel exists; that must not keep it from starting.
      expect((h.controls as { toolBroker?: unknown }).toolBroker).toBeDefined();
      await original.prepareAgentSwitch?.(false);
      await h.channel.handlers.message?.(message({ messageId: 'om_queued', content: '@Bridge queued-before-switch' }));
      expect(h.agent.runOptions).toHaveLength(0);
    } finally {
      await original.disconnect({ agentSwitch: true });
    }

    const replacement = createFakeLarkChannel();
    const profileConfig = {
      ...h.profileConfig,
      agentKind: 'codex' as const,
      codex: { binaryPath: 'codex' },
      agentFailover: { original: 'claude' as const, preferences: {} },
    };
    const deps = {
      cfg: profileConfig, controls: createControls(profileConfig), agent: h.agent,
      sessions: new SessionStore(join(h.tmp.profile, 'sessions.codex.json')),
      workspaces: h.workspaces, appPaths,
    };
    sdkMock.channel = replacement;
    replacement.connect = async () => { throw new Error('Feishu connect failed'); };
    await expect(startChannel(deps)).rejects.toThrow('Feishu connect failed');
    sdkMock.channel = createFakeLarkChannel();
    const connected = await startChannel(deps);
    try {
      await waitFor(() => h.agent.runOptions.length === 1);
      expect(h.agent.runOptions[0]?.prompt).toContain('queued-before-switch');
    } finally {
      await connected.disconnect();
    }
    expect(h.agent.runOptions).toHaveLength(1);
  });
});

describe('conversation handoff during an agent switch', () => {
  it('passes recent turns both ways while preserving native resume handles', async () => {
    shown.length = 0;
    const h = await createHarness();
    const appPaths = testAppPaths(h.tmp);
    const standby = new FakeAgentAdapter({ id: 'codex', events: [
      [
        { type: 'text', delta: '另一位发起人的回答' },
        { type: 'done', terminationReason: 'normal' },
      ],
      [
        { type: 'system', threadId: 'standby-thread' },
        { type: 'text', delta: '备用已补上回归测试' },
        { type: 'done', threadId: 'standby-thread', terminationReason: 'normal' },
      ],
    ] });
    h.agent.setEvents([
      [
        { type: 'system', sessionId: 'original-session' },
        { type: 'text', delta: '实现已完成，下一步补回归测试' },
        { type: 'done', sessionId: 'original-session', terminationReason: 'normal' },
      ],
      [{ type: 'done', sessionId: 'original-session', terminationReason: 'normal' }],
    ]);
    const originalDeps = {
      cfg: h.profileConfig, controls: h.controls, agent: h.agent,
      sessions: h.sessions, workspaces: h.workspaces, appPaths,
    };
    const replacementConfig = {
      ...h.profileConfig,
      agentKind: 'codex' as const,
      codex: { binaryPath: 'codex' },
      agentFailover: { original: 'claude' as const, standby: 'claude' as const, preferences: {} },
    };
    const original = await startChannel(originalDeps);
    try {
      await h.channel.handlers.message?.(message({ messageId: 'om_original', content: '@Bridge 实现配置面板' }));
      await waitFor(() => shown.some((item) => item.includes('实现已完成')));
      await original.prepareAgentSwitch?.(false);
    } finally {
      await original.disconnect({ agentSwitch: true });
    }

    const replacement = createFakeLarkChannel();
    sdkMock.channel = replacement;
    const standbyBridge = await startChannel({
      ...originalDeps, cfg: replacementConfig, controls: createControls(replacementConfig),
      agent: standby, sessions: new SessionStore(join(h.tmp.profile, 'sessions.codex.json')),
    });
    try {
      await replacement.handlers.message?.(message({
        messageId: 'om_other', senderId: 'ou_other', content: '@Bridge 刚才在做什么',
      }));
      await waitFor(() => shown.some((item) => item.includes('另一位发起人的回答')));
      expect(standby.runOptions[0]?.prompt).not.toContain('<agent_handoff>');
      await replacement.handlers.message?.(message({ messageId: 'om_standby', content: '@Bridge 继续' }));
      await waitFor(() => shown.some((item) => item.includes('备用已补上回归测试')));
      const opts = standby.runOptions[1]!;
      expect(opts.sessionId).toBeUndefined();
      expect(opts.threadId).toBeUndefined();
      expect(readSection(opts.prompt, 'agent_handoff')).toMatchObject({ turns: [expect.objectContaining({
        request: expect.stringContaining('实现配置面板'),
        answer: '实现已完成，下一步补回归测试',
        status: 'done',
      })] });
      await standbyBridge.prepareAgentSwitch?.(false);
    } finally {
      await standbyBridge.disconnect({ agentSwitch: true });
    }

    const returnedChannel = createFakeLarkChannel();
    sdkMock.channel = returnedChannel;
    const returned = await startChannel(originalDeps);
    try {
      await returnedChannel.handlers.message?.(message({ messageId: 'om_return', content: '@Bridge 测试结果呢' }));
      await waitFor(() => h.agent.runOptions.length === 2);
      const opts = h.agent.runOptions[1]!;
      expect(opts.sessionId).toBe('original-session');
      expect(opts.threadId).toBeUndefined();
      expect(readSection(opts.prompt, 'agent_handoff')).toMatchObject({ turns: [expect.objectContaining({
        answer: '备用已补上回归测试',
      })] });
    } finally {
      await returned.disconnect();
    }
  });
  it('keeps the unfinished request and ledger when the owner interrupts the run to switch', async () => {
    shown.length = 0;
    const h = await createHarness();
    const appPaths = testAppPaths(h.tmp);
    const active = new FakeAgentAdapter({ pause: { afterEvents: 2 }, events: [
      { type: 'system', sessionId: 'unfinished' },
      { type: 'text', delta: '完成了读回核对。\n📒 任务台账：~/.lark-channel/tasks/fake.md' },
      { type: 'done', sessionId: 'unfinished', terminationReason: 'normal' },
    ] });
    const original = await startChannel({
      cfg: h.profileConfig, controls: h.controls, agent: active,
      sessions: h.sessions, workspaces: h.workspaces, appPaths,
    });
    try {
      await h.channel.handlers.message?.(message({ messageId: 'om_unfinished', content: '@Bridge 处理测试任务' }));
      await waitFor(() => shown.some((item) => item.includes('完成了读回核对')));
      const ready = original.prepareAgentSwitch?.(true);
      active.runs[0]?.release();
      await ready;
    } finally {
      await original.disconnect({ agentSwitch: true });
    }

    const profileConfig = { ...h.profileConfig, agentKind: 'codex' as const, codex: { binaryPath: 'codex' } };
    const replacement = createFakeLarkChannel();
    sdkMock.channel = replacement;
    await startTestBridge({ ...h, profileConfig, controls: createControls(profileConfig) }, appPaths);
    await replacement.handlers.message?.(message({ messageId: 'om_continue', content: '@Bridge 接着处理' }));
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(readSection(h.agent.runOptions[0]!.prompt, 'agent_handoff')).toMatchObject({ turns: [expect.objectContaining({
      request: expect.stringContaining('处理测试任务'),
      answer: expect.stringContaining('完成了读回核对'),
      ledger: '~/.lark-channel/tasks/fake.md',
      status: 'interrupted',
    })] });
  });

  it('recovers the last pre-upgrade turn from the original owner DM', async () => {
    const h = await createHarness();
    const appPaths = testAppPaths(h.tmp);
    const claudeConfig = join(h.tmp.profile, 'claude-config');
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeConfig);
    const project = join(claudeConfig, 'projects', h.workspace.replace(/[^A-Za-z0-9]/g, '-'));
    await mkdir(project, { recursive: true });
    const sourceScope = { source: 'im', chatId: 'oc_chat', chatType: 'p2p', actorId: 'ou_owner' } as const;
    const ask = buildAgentPrompt({
      context: { source: 'im', chatId: 'oc_chat', chatType: 'p2p', senderId: 'ou_owner', senderIsOwner: true },
      userInput: '升级前的请求',
    });
    const lines = [
      { type: 'user', message: { content: ask } },
      { type: 'assistant', message: { content: [{ type: 'text', text: '升级前已经准备好测试数据' }] } },
    ];
    await writeFile(join(project, 'old-native.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n'));
    const oldPolicy = evaluateRunPolicy({
      scope: sourceScope, attachments: [], prompt: ask, access: { ok: true, reason: 'owner' },
      cwdRealpath: h.workspace, requestedCwd: h.workspace,
      profileConfig: h.profileConfig, capability: agentCapability(h.profileConfig), now: Date.now(),
    });
    if (!oldPolicy.ok) throw new Error('owner DM policy was denied');
    const catalog = new SessionCatalog(join(h.tmp.profile, 'sessions.json.catalog.json'));
    catalog.upsertActive({
      scopeId: 'oc_chat', agentId: 'claude', cwdRealpath: h.workspace,
      policyFingerprint: oldPolicy.policyFingerprint, sessionId: 'old-native',
    });
    await catalog.flush();

    const profileConfig = {
      ...h.profileConfig,
      agentKind: 'codex' as const,
      codex: { binaryPath: 'codex', inheritCodexHome: true },
      agentFailover: { original: 'claude' as const, standby: 'claude' as const, preferences: { claude: {} } },
    };
    await startTestBridge({ ...h, profileConfig, controls: createControls(profileConfig) }, appPaths);
    await h.channel.handlers.message?.({
      ...message({ messageId: 'om_legacy_continue', senderId: 'ou_owner', content: '继续' }), chatType: 'p2p',
    });
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(readSection(h.agent.runOptions[0]!.prompt, 'agent_handoff')).toMatchObject({ turns: [expect.objectContaining({
      request: '升级前的请求', answer: '升级前已经准备好测试数据', status: 'unknown',
    })] });
  });
});

describe('会话智能压缩 in the IM flow', () => {
  it('hides the agent close marker, then starts the next message in a fresh session with a hand-off', async () => {
    shown.length = 0;
    const h = await createHarness();
    h.agent.setEvents([
      [
        { type: 'system', sessionId: 'sess-1' },
        { type: 'text', delta: '都改好了。\n\n[[NEW_SESSION: 修好了群管理面板]]' },
        { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' },
      ],
      [
        { type: 'system', sessionId: 'sess-2' },
        { type: 'text', delta: '新话题的回答' },
        { type: 'done', sessionId: 'sess-2', terminationReason: 'normal' },
      ],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message({ messageId: 'om_1', content: '@Bridge 修一下面板' }));
    await waitFor(() => shown.some((s) => s.includes('都改好了')));
    expect(shown.join('\n')).not.toContain('NEW_SESSION');
    expect(readSection(h.agent.runOptions[0]?.prompt ?? '', 'bridge_instructions')).toEqual(
      expect.arrayContaining([expect.stringContaining('[[NEW_SESSION')]),
    );
    expect(h.agent.runOptions[0]?.compactWindowTokens).toBe(300_000);
    await waitFor(() => h.sessions.getRaw('oc_chat')?.sessionId === 'sess-1');
    await new Promise((resolve) => setTimeout(resolve, 50));

    await h.channel.handlers.message?.(message({ messageId: 'om_2', content: '@Bridge 换个话题' }));
    await waitFor(() => h.agent.runOptions.length === 2);

    expect(h.agent.runOptions[1]?.sessionId).toBeUndefined();
    const handoff = readSection(h.agent.runOptions[1]?.prompt ?? '', 'session_handoff') as {
      reason?: string;
      previousSummary?: string;
    };
    expect(handoff).toMatchObject({ reason: 'agent-done', previousSummary: '修好了群管理面板' });
  });

  it('keeps resuming when the agent did not ask to close', async () => {
    shown.length = 0;
    const h = await createHarness();
    h.agent.setEvents([
      [
        { type: 'system', sessionId: 'sess-1' },
        { type: 'text', delta: '还在处理' },
        { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' },
      ],
      [{ type: 'done', sessionId: 'sess-1', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message({ messageId: 'om_1', content: '@Bridge 第一步' }));
    await waitFor(() => h.sessions.getRaw('oc_chat')?.sessionId === 'sess-1');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await h.channel.handlers.message?.(message({ messageId: 'om_2', content: '@Bridge 第二步' }));
    await waitFor(() => h.agent.runOptions.length === 2);

    expect(h.agent.runOptions[1]?.sessionId).toBe('sess-1');
    expect(h.agent.runOptions[1]?.prompt).not.toContain('<session_handoff>');
  });
});

describe('自动切档 in the IM flow', () => {
  it.each(['observe', 'apply'] as const)('IM-06 selects the first turn in %s mode', async (mode) => {
    const h = await createHarness();
    h.profileConfig.preferences.effort = 'high';
    if (mode === 'apply') h.profileConfig.preferences.currentTurnEffort = mode;
    h.agent.setEvents([[{ type: 'done', sessionId: 'sess-1', terminationReason: 'normal' }]]);
    const effort = mode === 'apply' ? 'medium' : 'high';
    const logging = vi.spyOn(log, 'info');
    try {
      await startTestBridge(h);
      await h.channel.handlers.message?.(message({ messageId: 'om_1', content: '@Bridge 什么是消息去重？' }));
      await waitFor(() => h.agent.runOptions.length === 1);
      expect(h.agent.runOptions[0]?.effort).toBe(effort);
      expect(logging).toHaveBeenCalledWith('session', 'effort-decision', expect.objectContaining({
        mode, proposedEffort: 'medium', effort, resumed: false,
      }));
    } finally {
      logging.mockRestore();
    }
  });

  it('IM-06 keeps the previous effort for a short follow-up in the same session', async () => {
    const h = await createHarness();
    h.profileConfig.preferences.effort = 'medium';
    h.profileConfig.preferences.currentTurnEffort = 'apply';
    h.agent.setEvents([
      [{ type: 'system', sessionId: 'sess-1' }, { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' }],
      [{ type: 'done', sessionId: 'sess-1', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);
    await h.channel.handlers.message?.(message({ messageId: 'om_1', content: '@Bridge 排查这个超时问题' }));
    await waitFor(() => h.sessions.getRaw('oc_chat')?.sessionId === 'sess-1');
    await h.channel.handlers.message?.(message({ messageId: 'om_2', content: '@Bridge 继续' }));
    await waitFor(() => h.agent.runOptions.length === 2);
    expect(h.agent.runOptions.map(({ effort }) => effort)).toEqual(['high', 'high']);
    expect(h.agent.runOptions[1]?.sessionId).toBe('sess-1');
  });

  it('IM-06 does not inherit a previous effort after session rotation', async () => {
    const h = await createHarness();
    h.profileConfig.preferences.effort = 'medium';
    h.profileConfig.preferences.currentTurnEffort = 'apply';
    h.agent.setEvents([
      [
        { type: 'system', sessionId: 'sess-1' },
        { type: 'text', delta: '已完成。\n[[NEW_SESSION: 已完成]]' },
        { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' },
      ],
      [{ type: 'done', sessionId: 'sess-2', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);
    await h.channel.handlers.message?.(message({ messageId: 'om_1', content: '@Bridge 排查这个超时问题' }));
    await waitFor(() => h.sessions.getRaw('oc_chat')?.sessionId === 'sess-1');
    await h.channel.handlers.message?.(message({ messageId: 'om_2', content: '@Bridge 继续' }));
    await waitFor(() => h.agent.runOptions.length === 2);
    expect(h.agent.runOptions[1]?.sessionId).toBeUndefined();
    expect(h.agent.runOptions.map(({ effort }) => effort)).toEqual(['high', 'medium']);
  });

  it('runs the next turn at the level the answer asked for, then falls back to the default', async () => {
    shown.length = 0;
    const h = await createHarness();
    h.profileConfig.preferences.effort = 'high';
    h.agent.setEvents([
      [
        { type: 'system', sessionId: 'sess-1' },
        { type: 'text', delta: '先看了一圈，下一步要跨模块排查。\n\n[[EFFORT: xhigh]]' },
        { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' },
      ],
      [
        { type: 'system', sessionId: 'sess-1' },
        { type: 'text', delta: '查清楚了' },
        { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' },
      ],
      [{ type: 'done', sessionId: 'sess-1', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message({ messageId: 'om_1', content: '@Bridge 看下这个问题' }));
    await waitFor(() => shown.some((s) => s.includes('跨模块排查')));
    expect(shown.join('\n')).not.toContain('EFFORT');
    expect(h.agent.runOptions[0]?.effort).toBe('high');
    expect(readSection(h.agent.runOptions[0]?.prompt ?? '', 'bridge_instructions')).toEqual(
      expect.arrayContaining([expect.stringContaining('[[EFFORT:')]),
    );
    await waitFor(() => h.sessions.getRaw('oc_chat')?.sessionId === 'sess-1');
    await new Promise((resolve) => setTimeout(resolve, 50));

    await h.channel.handlers.message?.(message({ messageId: 'om_2', content: '@Bridge 继续' }));
    await waitFor(() => h.agent.runOptions.length === 2);
    expect(h.agent.runOptions[1]?.sessionId).toBe('sess-1');
    expect(h.agent.runOptions[1]?.effort).toBe('xhigh');
    await waitFor(() => shown.some((s) => s.includes('查清楚了')));
    await new Promise((resolve) => setTimeout(resolve, 50));

    await h.channel.handlers.message?.(message({ messageId: 'om_3', content: '@Bridge 好的' }));
    await waitFor(() => h.agent.runOptions.length === 3);
    expect(h.agent.runOptions[2]?.effort).toBe('high');
  });

  it('drops the asked-for level when the same answer closes the conversation', async () => {
    shown.length = 0;
    const h = await createHarness();
    h.profileConfig.preferences.effort = 'high';
    h.agent.setEvents([
      [
        { type: 'system', sessionId: 'sess-1' },
        { type: 'text', delta: '做完了。\n\n[[EFFORT: max]]\n[[NEW_SESSION: 做完了]]' },
        { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' },
      ],
      [{ type: 'done', sessionId: 'sess-2', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message({ messageId: 'om_1', content: '@Bridge 改一下' }));
    await waitFor(() => shown.some((s) => s.includes('做完了')));
    expect(shown.join('\n')).not.toMatch(/EFFORT|NEW_SESSION/);
    await waitFor(() => h.sessions.getRaw('oc_chat')?.sessionId === 'sess-1');
    await new Promise((resolve) => setTimeout(resolve, 50));

    await h.channel.handlers.message?.(message({ messageId: 'om_2', content: '@Bridge 新问题' }));
    await waitFor(() => h.agent.runOptions.length === 2);
    expect(h.agent.runOptions[1]?.sessionId).toBeUndefined();
    expect(h.agent.runOptions[1]?.effort).toBe('high');
  });

  it('leaves a conversation pinned by /effort alone, and can be turned off', async () => {
    shown.length = 0;
    const h = await createHarness();
    h.sessions.setEffort('oc_chat', 'medium');
    h.agent.setEvents([
      [
        { type: 'system', sessionId: 'sess-1' },
        { type: 'text', delta: '好\n[[EFFORT: max]]' },
        { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' },
      ],
      [{ type: 'done', sessionId: 'sess-1', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message({ messageId: 'om_1', content: '@Bridge 第一步' }));
    await waitFor(() => h.sessions.getRaw('oc_chat')?.sessionId === 'sess-1');
    const instructions = readSection(h.agent.runOptions[0]?.prompt ?? '', 'bridge_instructions') as string[];
    expect(instructions.join('\n')).not.toContain('[[EFFORT:');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await h.channel.handlers.message?.(message({ messageId: 'om_2', content: '@Bridge 第二步' }));
    await waitFor(() => h.agent.runOptions.length === 2);
    expect(h.agent.runOptions[1]?.effort).toBe('medium');

    shown.length = 0;
    const off = await createHarness();
    off.profileConfig.preferences.autoEffort = false;
    off.agent.setEvents([[{ type: 'done', sessionId: 'sess-9', terminationReason: 'normal' }]]);
    await startTestBridge(off);
    await off.channel.handlers.message?.(message({ messageId: 'om_9', content: '@Bridge 你好' }));
    await waitFor(() => off.agent.runOptions.length === 1);
    expect(off.agent.runOptions[0]?.prompt).not.toContain('[[EFFORT:');
  });
});

describe('会话智能压缩 close requests across a restart', () => {
  it('writes the request to disk with the conversation it closes', async () => {
    shown.length = 0;
    const h = await createHarness();
    h.agent.setEvents([
      [
        { type: 'system', sessionId: 'sess-1' },
        { type: 'text', delta: '做完了。\n\n[[NEW_SESSION: 查完了校准问题]]' },
        { type: 'done', sessionId: 'sess-1', terminationReason: 'normal' },
      ],
    ]);
    const appPaths = testAppPaths(h.tmp);
    await startTestBridge(h, appPaths);

    await h.channel.handlers.message?.(message({ messageId: 'om_1', content: '@Bridge 查一下' }));
    await waitFor(() => shown.some((s) => s.includes('做完了')));
    await waitFor(() => readJson(appPaths.rotationsFile)?.oc_chat !== undefined);
    expect(readJson(appPaths.rotationsFile)?.oc_chat).toMatchObject({ summary: '查完了校准问题', handle: 'sess-1' });
  });

  it('starts fresh on the first message after a restart when the request was left on disk', async () => {
    shown.length = 0;
    const h = await createHarness();
    h.sessions.set('oc_chat', 'sess-1', h.workspace);
    h.agent.setEvents([[{ type: 'done', sessionId: 'sess-2', terminationReason: 'normal' }]]);
    const appPaths = testAppPaths(h.tmp);
    await writeFile(
      appPaths.rotationsFile,
      JSON.stringify({ oc_chat: { summary: '查完了校准问题', handle: 'sess-1', requestedAt: Date.now() - 60_000 } }),
    );
    await startTestBridge(h, appPaths);

    await h.channel.handlers.message?.(message({ messageId: 'om_2', content: '@Bridge 新问题' }));
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions[0]?.sessionId).toBeUndefined();
    expect(readSection(h.agent.runOptions[0]?.prompt ?? '', 'session_handoff')).toMatchObject({
      reason: 'agent-done',
      previousSummary: '查完了校准问题',
    });
    await waitFor(() => readJson(appPaths.rotationsFile)?.oc_chat === undefined);
  });

  it('ignores a request for a conversation the scope no longer resumes', async () => {
    shown.length = 0;
    const h = await createHarness();
    h.sessions.set('oc_chat', 'sess-resumed', h.workspace);
    h.agent.setEvents([[{ type: 'done', sessionId: 'sess-resumed', terminationReason: 'normal' }]]);
    const appPaths = testAppPaths(h.tmp);
    await writeFile(
      appPaths.rotationsFile,
      JSON.stringify({ oc_chat: { handle: 'sess-closed', requestedAt: Date.now() - 60_000 } }),
    );
    await startTestBridge(h, appPaths);

    await h.channel.handlers.message?.(message({ messageId: 'om_3', content: '@Bridge 接着聊' }));
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions[0]?.sessionId).toBe('sess-resumed');
    expect(h.agent.runOptions[0]?.prompt).not.toContain('<session_handoff>');
  });
});

async function createHarness(): Promise<{
  tmp: TmpProfile;
  workspace: string;
  channel: FakeLarkChannel & { handlers: MessageHandlerMap };
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  controls: ReturnType<typeof createControls>;
}> {
  const tmp = await createTmpProfile('smart-session-im-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: {
      app: {
        id: 'cli_test',
        secret: 'secret',
        tenant: 'feishu',
      },
    },
    access: {
      allowedChats: ['oc_chat'],
      allowedUsers: ['ou_user'],
    },
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: {
      ...baseProfileConfig.workspaces,
      default: workspace,
    },
    preferences: { ...baseProfileConfig.preferences, smartSession: true },
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = new FakeAgentAdapter({
    events: [{ type: 'done', terminationReason: 'normal' }],
  });
  const channel = createFakeLarkChannel();
  sdkMock.channel = channel;
  const controls = createControls(profileConfig);
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return {
    tmp,
    workspace,
    channel,
    agent,
    sessions,
    workspaces,
    profileConfig,
    controls,
  };
}

async function startTestBridge(h: {
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  controls: ReturnType<typeof createControls>;
}, appPaths?: ReturnType<typeof testAppPaths>): Promise<void> {
  const bridge = await startChannel({
    cfg: h.profileConfig,
    agent: h.agent,
    sessions: h.sessions,
    workspaces: h.workspaces,
    controls: h.controls,
    ...(appPaths ? { appPaths } : {}),
  });
  cleanups.push(() => bridge.disconnect());
}

/** Everything the fake channel put on screen: sent messages and streamed markdown. */
const shown: string[] = [];

function createFakeLarkChannel(): FakeLarkChannel & { handlers: MessageHandlerMap } {
  const handlers: MessageHandlerMap = {};
  return {
    handlers,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      application: {
        v6: {
          application: {
            get: vi.fn(async () => ({
              data: { app: { owner: { owner_id: 'ou_owner' } } },
            })),
          },
        },
      },
      im: {
        v1: {
          message: {
            get: vi.fn(async () => ({ data: { items: [] } })),
          },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    on(nextHandlers) {
      Object.assign(handlers, nextHandlers);
    },
    async connect() {},
    async disconnect() {},
    async getAppInfo() {
      return { ownerId: 'ou_owner' };
    },
    async getChatMode() {
      return 'group';
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(_chatId, content) {
      shown.push(JSON.stringify(content));
    },
    async stream(_chatId, input) {
      if (isMarkdownStreamInput(input)) {
        await input.markdown({
          setContent: async (markdown: string) => {
            shown.push(markdown);
          },
        });
      }
    },
  };
}

function createControls(profileConfig: ReturnType<typeof createDefaultProfileConfig>) {
  return {
    profile: 'test',
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: '/tmp/config.json',
    cfg: profileConfig,
    processId: 'proc_test',
  };
}

function message(input: {
  messageId: string;
  content: string;
  senderId?: string;
  senderName?: string;
  rawSenderType?: string;
  mentions?: Array<{ key: string; openId?: string; name?: string; isBot?: boolean }>;
}): NormalizedMessage {
  return {
    messageId: input.messageId,
    chatId: 'oc_chat',
    chatType: 'group',
    senderId: input.senderId ?? 'ou_user',
    senderName: input.senderName ?? 'User',
    content: input.content,
    rawContentType: 'text',
    resources: [],
    mentions: input.mentions ?? [
      { key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true },
    ],
    mentionAll: false,
    mentionedBot: true,
    createTime: 1760000001000,
    ...(input.rawSenderType
      ? {
          raw: {
            sender: {
              sender_id: { open_id: input.senderId ?? 'ou_user' },
              sender_type: input.rawSenderType,
            },
            message: { message_id: input.messageId },
          },
        }
      : {}),
  } as unknown as NormalizedMessage;
}

function readSection(prompt: string, tag: string): unknown {
  const match = prompt.match(new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`));
  if (!match) throw new Error(`missing section ${tag}`);
  return JSON.parse(match[1] ?? 'null') as unknown;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}

interface MarkdownStreamInput {
  markdown(ctrl: { setContent(markdown: string): Promise<void> }): Promise<void> | void;
}

function isMarkdownStreamInput(input: unknown): input is MarkdownStreamInput {
  return Boolean(input && typeof input === 'object' && 'markdown' in input);
}


function testAppPaths(tmp: TmpProfile) {
  return {
    secretsFile: join(tmp.profile, 'secrets.enc'),
    keystoreSaltFile: join(tmp.profile, 'keystore.salt'),
    mediaDir: join(tmp.profile, 'media'),
    runsFile: join(tmp.profile, 'runs.json'),
    knowledgeDir: join(tmp.profile, 'knowledge'),
    jobsFile: join(tmp.profile, 'jobs.json'),
    pendingFile: join(tmp.profile, 'pending.json'),
    rotationsFile: join(tmp.profile, 'pending-rotations.json'),
    agentHandoffFile: join(tmp.profile, 'agent-handoff.json'),
    usageFile: join(tmp.profile, 'usage.json'),
    auditFile: join(tmp.profile, 'audit.jsonl'),
    profileDir: tmp.profile,
  };
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
