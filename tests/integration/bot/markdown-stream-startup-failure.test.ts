import { LarkChannelError, type NormalizedMessage } from '@larksuite/channel';
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types.js';
import type { AutoResumer } from '../../../src/bot/auto-resume.js';
import type { FakeAgentEvents, FakeBackgroundTurn, FakePause } from '../../helpers/fake-agent.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { createRootConfig, saveRootConfig } from '../../../src/config/profile-store.js';
import { log } from '../../../src/core/logger.js';
import { WorklistStore } from '../../../src/knowledge/worklist.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
  createLarkChannel: vi.fn(() => {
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
  handlers: MessageHandlerMap;
  sent: Array<{ chatId: string; content: unknown; options?: unknown }>;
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
  /** `onRawEvent` subscribers by event type, for pushing raw events in tests. */
  rawHandlers: Map<string, Array<(payload: unknown) => void | Promise<void>>>;
  onRawEvent(eventType: string, handler: (payload: unknown) => void | Promise<void>): () => void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  updated: Array<{ messageId: string; card: unknown }>;
  updateCard(messageId: string, card: object): Promise<void>;
  recalled: string[];
  recallMessage(messageId: string): Promise<void>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
}

type StreamFn = FakeLarkChannel['stream'];
type SendFn = FakeLarkChannel['send'];
type UpdateCardFn = FakeLarkChannel['updateCard'];

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('markdown stream startup failures', () => {
  it('does not leave the IM queue blocked when the agent exits before stream producer starts', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2);

    expect(h.channel.rawClient.im.v1.messageReaction.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { message_id: 'om_first', reaction_id: 'reaction_1' },
      }),
    );
    expect(lastMarkdown(h.channel)).toContain('agent 失败');
    expect(lastMarkdown(h.channel)).toContain('codex exited with code 1');
  });

  it('does not wait for the working reaction before draining a failed agent run', async () => {
    const reaction = deferred<{ data: { reaction_id: string } }>();
    const h = await createHarness({
      reactionCreate: () => reaction.promise,
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2, 1000);

    expect(lastMarkdown(h.channel)).toContain('agent 失败');

    reaction.resolve({ data: { reaction_id: 'reaction_1' } });
    await waitFor(() => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0);
  });

  it('logs stream failures that arrive after terminal grace expires', async () => {
    const streamFailure = deferred<void>();
    let streamProducerStarted = false;
    const h = await createHarness({
      // The first run has to stream something, or no progress stream is opened
      // at all and there is no late failure to log.
      events: [
        [
          { type: 'text', delta: '进度更新' },
          {
            type: 'error',
            message: 'codex exited with code 1: Error loading config.toml',
            terminationReason: 'failed',
          },
        ],
        [{ type: 'done', terminationReason: 'normal' }],
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        if (producer) {
          streamProducerStarted = true;
          void producer({ setContent: vi.fn(async () => {}) });
        }
        await streamFailure.promise;
      },
    });
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => streamProducerStarted);
    await waitFor(
      () => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0,
      4500,
    );

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2);

    streamFailure.reject(new Error('late stream failed'));

    await waitFor(() =>
      fail.mock.calls.some((call) =>
        call[0] === 'stream' &&
        call[1] instanceof Error &&
        call[1].message === 'late stream failed' &&
        (call[2] as { step?: string } | undefined)?.step === 'stream-terminal-late',
      ),
    );
  }, 10_000);

  it.each([
    ['看下日志', false],
    ['Please check the logs today', true],
  ] as const)('shows English progress notes for %j: %s', async (prompt, shown) => {
    const visible: string[] = [];
    const h = await createHarness({
      agentKind: 'claude',
      events: [
        { type: 'text', delta: 'Now checking the logs first.' },
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'tail log' } },
        { type: 'tool_result', id: 'toolu_1', output: 'ok', isError: false },
        { type: 'text', delta: '日志正常。' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void>; messageId: string }) => Promise<void>;
        }).markdown;
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visible.push(markdown);
          }),
          messageId: 'om_stream',
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_lang', prompt));
    await waitFor(() => visible.some((markdown) => markdown.includes('日志正常')));
    expect(visible.some((markdown) => markdown.includes('Now checking the logs'))).toBe(shown);
  });

  it('sends one dedicated non-streaming final reply after progress completes', async () => {
    const visibleProgress: string[] = [];
    const h = await createHarness({
      events: [
        { type: 'text', delta: '进度更新' },
        { type: 'final_text', content: 'FINAL_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visibleProgress.push(markdown);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_final', 'run'));
    await waitFor(() => h.channel.sent.length === 1);

    expect(visibleProgress.some((markdown) => markdown.includes('进度更新'))).toBe(true);
    expect(h.channel.sent).toHaveLength(1);
    expect(lastMarkdown(h.channel)).toContain('FINAL_SENTINEL');
    expect(h.channel.sent[0]?.options).toMatchObject({ replyTo: 'om_final' });

    // A successful run marks the triggering question itself as answered,
    // alongside (not instead of) the Typing reaction's own add/remove cycle.
    await waitFor(() => reactionTypesAdded(h.channel).includes('DONE'));
  });

  it('posts a background turn as a follow-up reply to the same message', async () => {
    const streamed: string[] = [];
    const h = await createHarness({
      agentKind: 'claude',
      events: [
        { type: 'system', sessionId: 'sess-bg' },
        { type: 'background', count: 1 },
        { type: 'text', delta: 'BUILD_STARTED' },
        { type: 'done', sessionId: 'sess-bg', terminationReason: 'normal' },
      ],
      background: {
        afterMs: 50,
        events: [
          { type: 'background', count: 0 },
          { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/out' } },
          { type: 'tool_result', id: 't1', output: 'ok', isError: false },
          { type: 'text', delta: 'BUILD_OK' },
          { type: 'done', sessionId: 'sess-bg', terminationReason: 'normal' },
        ],
      },
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            streamed.push(markdown);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_bg', 'build it'));
    await waitFor(() => h.channel.sent.length === 1);

    // Claude streams its answer; the background turn arrives later as its own reply.
    expect(streamed.some((markdown) => markdown.includes('BUILD_STARTED'))).toBe(true);
    const followUp = lastMarkdown(h.channel);
    expect(followUp).toContain('BUILD_OK');
    expect(followUp).toContain('后台任务');
    expect(followUp).not.toContain('BUILD_STARTED');
    expect(h.channel.sent[0]?.options).toMatchObject({ replyTo: 'om_bg' });
    // The background turn ran to completion; nothing was killed.
    expect(h.agent.runs[0]?.stopped).toBe(false);
  });

  it('processes messages a previous process left queued, and reports ones too old to act on', async () => {
    const streamed: string[] = [];
    const h = await createHarness({
      agentKind: 'claude',
      events: [{ type: 'text', delta: 'LEFTOVER_ANSWERED' }, { type: 'done', terminationReason: 'normal' }],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({ setContent: vi.fn(async (markdown: string) => void streamed.push(markdown)) });
      },
    });
    const appPaths = testAppPaths(h.tmp);
    const stale = { ...message('om_old', 'stale question'), chatId: 'oc_other' };
    await writeFile(
      appPaths.pendingFile,
      JSON.stringify({
        oc_dm: { scope: 'oc_dm', queuedAt: Date.now() - 60_000, messages: [message('om_left', 'leftover question')] },
        oc_other: { scope: 'oc_other', queuedAt: Date.now() - 60 * 60_000, messages: [stale] },
      }),
    );
    await startTestBridge(h, appPaths);

    await waitFor(() => h.agent.runOptions.length === 1 && streamed.some((m) => m.includes('LEFTOVER_ANSWERED')));
    expect(h.agent.runOptions[0]?.prompt).toContain('leftover question');
    await waitFor(() => h.channel.sent.some((m) => m.chatId === 'oc_other'));
    const notice = h.channel.sent.find((m) => m.chatId === 'oc_other');
    expect(JSON.stringify(notice?.content)).toContain('没来得及处理');
    expect(notice?.options).toMatchObject({ replyTo: 'om_old' });
    expect(h.agent.runOptions.some((o) => o.prompt.includes('stale question'))).toBe(false);
  });

  it('with approvals on, gates runs a non-admin drives, and only those', async () => {
    const h = await createHarness({
      agentKind: 'claude',
      events: [
        [{ type: 'done', terminationReason: 'normal' }],
        [{ type: 'done', terminationReason: 'normal' }],
        [{ type: 'done', terminationReason: 'normal' }],
      ],
      // Claude opens its progress stream at once; let it finish with the run.
      stream: async () => {},
    });
    h.profileConfig.approvals.enabled = true;
    await startTestBridge(h, testAppPaths(h.tmp));

    await h.channel.handlers.message?.(message('om_user', 'please deploy'));
    await waitFor(() => h.agent.runOptions.length === 1);
    // A non-admin: the run carries an approval channel, with the Claude hook.
    expect(h.agent.runOptions[0]?.approvals?.hookCommand).toContain('approval-hook.mjs');

    h.profileConfig.access.admins = ['ou_user'];
    await new Promise((resolve) => setTimeout(resolve, 50));
    await h.channel.handlers.message?.(message('om_admin', 'now as admin'));
    await waitFor(() => h.agent.runOptions.length === 2);
    expect(h.agent.runOptions[1]?.approvals).toBeUndefined();
  });

  it('runs non-admins ungated by default, with approvals off', async () => {
    const h = await createHarness({
      agentKind: 'claude',
      events: [[{ type: 'done', terminationReason: 'normal' }]],
    });
    await startTestBridge(h, testAppPaths(h.tmp));

    await h.channel.handlers.message?.(message('om_user', 'please deploy'));
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(h.agent.runOptions[0]?.approvals).toBeUndefined();
  });

  it("puts the chat's 在办清单 in the prompt, and nothing when it is empty (IM-05)", async () => {
    const h = await createHarness({
      events: [[{ type: 'done', terminationReason: 'normal' }], [{ type: 'done', terminationReason: 'normal' }]],
    });
    await startTestBridge(h, testAppPaths(h.tmp));
    await h.channel.handlers.message?.(message('om_wl_empty', '在吗'));
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(h.agent.runOptions[0]!.prompt).not.toContain('<chat_worklist>');

    await WorklistStore.forProfile(h.tmp.profile).add('oc_dm', { text: '迁移 EU 日报 — 等王五确认', owner: '张三' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await h.channel.handlers.message?.(message('om_wl_item', '进展如何'));
    await waitFor(() => h.agent.runOptions.length === 2);
    const prompt = h.agent.runOptions[1]!.prompt;
    expect(prompt).toContain('<chat_worklist>');
    expect(prompt).toContain('迁移 EU 日报 — 等王五确认');
    expect(prompt.indexOf('</chat_worklist>')).toBeLessThan(prompt.indexOf('<user_input>'));
  });

  it('marks an administrator without removing the owner guard', async () => {
    const h = await createHarness({ events: [[{ type: 'done', terminationReason: 'normal' }]] });
    h.profileConfig.access.admins = ['ou_user'];
    Object.assign(h.controls, { botOwnerId: 'ou_owner', ownerRefreshState: 'ok' });
    await startTestBridge(h, testAppPaths(h.tmp));
    await h.channel.handlers.message?.(message('om_admin_identity', '使用管理员技能'));
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(h.agent.runOptions[0]!.prompt).toContain('"senderIsAdmin":true');
    expect(h.agent.runOptions[0]!.prompt).toContain('"senderIsOwner":false');
    expect(h.agent.runOptions[0]!.guard).toBeDefined();
  });

  it("fences runs the owner didn't start and leaves the owner's own runs alone", async () => {
    const h = await createHarness({
      agentKind: 'claude',
      events: [[{ type: 'done', terminationReason: 'normal' }], [{ type: 'done', terminationReason: 'normal' }]],
      stream: async () => {},
    });
    h.profileConfig.access.guestRoots = ['/srv/shared-project'];
    Object.assign(h.controls, { botOwnerId: 'ou_owner', ownerRefreshState: 'ok' });
    await startTestBridge(h, testAppPaths(h.tmp));

    await h.channel.handlers.message?.(message('om_guest', '改一下 bridge 配置'));
    await waitFor(() => h.agent.runOptions.length === 1);
    const guest = h.agent.runOptions[0]!;
    expect(guest.guard?.allowedRoots).toContain('/srv/shared-project');
    expect(guest.prompt).toContain('"senderIsOwner":false');
    expect(guest.prompt).toContain('"senderIsAdmin":false');

    Object.assign(h.controls, { botOwnerId: 'ou_user' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await h.channel.handlers.message?.(message('om_owner', '那我自己来改'));
    await waitFor(() => h.agent.runOptions.length === 2);
    expect(h.agent.runOptions[1]!.guard).toBeUndefined();
    expect(h.agent.runOptions[1]!.prompt).toContain('"senderIsOwner":true');
    expect(h.agent.runOptions[1]!.prompt).toContain('"senderIsAdmin":true');
  });

  it('opens no progress stream for a final-only round', async () => {
    // The regression this guards: Codex answering without any commentary. The
    // SDK sends its streaming card as soon as `stream()` is called and finishes
    // an empty one with "(no content)", so the user saw that placeholder for a
    // few seconds, watched it get recalled, and only then got the answer.
    const streamCalls: unknown[] = [];
    const h = await createHarness({
      events: [
        { type: 'final_text', content: 'FINAL_ONLY_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        streamCalls.push(input);
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_final_only', 'run'));
    await waitFor(() => h.channel.sent.length === 1);
    // give a stray stream / recall a chance to fire before asserting
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(streamCalls).toHaveLength(0);
    expect(h.channel.sent).toHaveLength(1);
    expect(lastMarkdown(h.channel)).toContain('FINAL_ONLY_SENTINEL');
  });

  it('opens the Claude progress stream before any visible output', async () => {
    // Claude runs often start with tool calls, hidden when showToolCalls is
    // off. The progress message (with its stop button) must appear right away
    // instead of after the first sentence.
    const streamCalls: unknown[] = [];
    const h = await createHarness({
      agentKind: 'claude',
      events: [
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 1' } },
        { type: 'tool_result', id: 'toolu_1', output: '', isError: false },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        streamCalls.push(input);
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void>; messageId: string }) => Promise<void>;
        }).markdown;
        await producer?.({ setContent: vi.fn(async () => {}), messageId: 'om_stream' });
      },
    });
    h.profileConfig.preferences.showToolCalls = false;
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_eager', 'run'));
    await waitFor(() => streamCalls.length === 1);
  });

  describe('mid-run supplements', () => {
    const paused = (): Parameters<typeof createHarness>[0] => ({
      agentKind: 'claude',
      pause: { afterEvents: 1 },
      events: [
        [
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 60' } },
          { type: 'text', delta: 'answer' },
          { type: 'done', terminationReason: 'normal' },
        ],
        [{ type: 'done', terminationReason: 'normal' }],
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void>; messageId: string }) => Promise<void>;
        }).markdown;
        await producer?.({ setContent: vi.fn(async () => {}), messageId: 'om_stream' });
      },
    });

    it('folds a 补充 message from the initiator into the running task', async () => {
      const h = await createHarness(paused());
      await startTestBridge(h);
      await h.channel.handlers.message?.(message('om_task', '查一下 EUR 的日志'));
      await waitFor(() => h.agent.runs.length === 1);

      await h.channel.handlers.message?.(message('om_more', '补充：只看最近一小时'));
      const run = h.agent.runs[0]!;
      await waitFor(() => run.injected.length === 1);
      expect(run.injected[0]).toContain('只看最近一小时');
      expect(run.injected[0]).toContain('不是新任务');
      await waitFor(() => reactionTypesAdded(h.channel).includes('Get'));
      await waitFor(() => reactionTypesAdded(h.channel).includes('DONE'));
      // Folded in, not queued: no second run follows.
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(h.agent.runs).toHaveLength(1);
    });

    it('treats a quote-reply to the run reply as a supplement', async () => {
      const h = await createHarness(paused());
      await startTestBridge(h);
      await h.channel.handlers.message?.(message('om_task', '查一下 EUR 的日志'));
      await waitFor(() => h.agent.runs.length === 1);

      await h.channel.handlers.message?.({
        ...message('om_quote', '换成 AUS'),
        replyToMessageId: 'om_stream',
      } as NormalizedMessage);
      await waitFor(() => h.agent.runs[0]!.injected.length === 1);
    });

    it('queues the same message from someone other than the initiator', async () => {
      const h = await createHarness(paused());
      h.profileConfig.access.allowedUsers.push('ou_other');
      await startTestBridge(h);
      await h.channel.handlers.message?.(message('om_task', '查一下 EUR 的日志'));
      await waitFor(() => h.agent.runs.length === 1);

      await h.channel.handlers.message?.(message('om_other', '补充：顺便看下 AUS', 'ou_other'));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const run = h.agent.runs[0]!;
      expect(run.injected).toHaveLength(0);
      run.release();
      // It runs on its own once the first task is over.
      await waitFor(() => h.agent.runs.length === 2);
      expect(h.agent.runOptions[1]?.prompt).toContain('顺便看下 AUS');
    });

    it('folds a plain follow-up in the same topic into that topic\'s running task', async () => {
      const h = await createHarness({ ...paused(), chatMode: 'topic' });
      h.profileConfig.access.allowedChats.push('oc_topic');
      await startTestBridge(h);
      await h.channel.handlers.message?.(topicMessage('om_task', '查一下 EUR 的日志'));
      await waitFor(() => h.agent.runs.length === 1);

      await h.channel.handlers.message?.(topicMessage('om_more', '只看最近一小时'));
      const run = h.agent.runs[0]!;
      await waitFor(() => run.injected.length === 1);
      expect(run.injected[0]).toContain('只看最近一小时');
      expect(run.injected[0]).not.toContain('不是当前任务的发起人');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(h.agent.runs).toHaveLength(1);
    });

    it('folds in anyone who @s the bot in the topic, marked as not the initiator', async () => {
      const h = await createHarness({ ...paused(), chatMode: 'topic' });
      h.profileConfig.access.allowedChats.push('oc_topic');
      await startTestBridge(h);
      await h.channel.handlers.message?.(topicMessage('om_task', '查一下 EUR 的日志'));
      await waitFor(() => h.agent.runs.length === 1);
      const run = h.agent.runs[0]!;

      await h.channel.handlers.message?.({ ...topicMessage('om_other', '固件从这个接口下载'), senderId: 'ou_other' });
      await waitFor(() => run.injected.length === 1);
      expect(run.injected[0]).toContain('固件从这个接口下载');
      expect(run.injected[0]).toContain('ou_other');
      expect(run.injected[0]).toContain('不是当前任务的发起人');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(h.agent.runs).toHaveLength(1);
    });

    it('does not fold in someone else\'s topic message without an @, file or not', async () => {
      const h = await createHarness({ ...paused(), chatMode: 'topic' });
      h.profileConfig.access.allowedChats.push('oc_topic');
      await startTestBridge(h);
      await h.channel.handlers.message?.(topicMessage('om_task', '查一下 EUR 的日志'));
      await waitFor(() => h.agent.runs.length === 1);

      const other = { senderId: 'ou_other', mentionedBot: false };
      await h.channel.handlers.message?.({ ...topicMessage('om_chat', '我们先聊聊'), ...other });
      await h.channel.handlers.message?.({
        ...topicMessage('om_file', ''),
        ...other,
        resources: [{ type: 'file', fileKey: 'file_1', fileName: 'a.xlsx' }],
      } as NormalizedMessage);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(h.agent.runs[0]!.injected).toHaveLength(0);
      expect(h.agent.runs).toHaveLength(1);
    });

    it('still queues a plain message in another topic of the same group', async () => {
      const h = await createHarness({ ...paused(), chatMode: 'topic' });
      h.profileConfig.access.allowedChats.push('oc_topic');
      await startTestBridge(h);
      await h.channel.handlers.message?.(topicMessage('om_task', '查一下 EUR 的日志'));
      await waitFor(() => h.agent.runs.length === 1);

      await h.channel.handlers.message?.(topicMessage('om_other_topic', '另一个问题', 'omt_2'));
      // A different topic is its own scope: it starts its own run.
      await waitFor(() => h.agent.runs.length === 2);
      expect(h.agent.runs[0]!.injected).toHaveLength(0);
    });

    it('queues a message without a supplement signal', async () => {
      const h = await createHarness(paused());
      await startTestBridge(h);
      await h.channel.handlers.message?.(message('om_task', '查一下 EUR 的日志'));
      await waitFor(() => h.agent.runs.length === 1);

      await h.channel.handlers.message?.(message('om_new', '另一个问题'));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const run = h.agent.runs[0]!;
      expect(run.injected).toHaveLength(0);
      run.release();
      await waitFor(() => h.agent.runs.length === 2);
    });
  });

  it('fences every run in a restricted chat: its guard, its own directory and the rules in the prompt', async () => {
    const h = await createHarness({
      agentKind: 'claude',
      events: [{ type: 'done', terminationReason: 'normal' }],
      stream: async () => {},
    });
    const pinned = join(h.tmp.root, 'restricted');
    await mkdir(pinned, { recursive: true });
    h.profileConfig.access.restrictedChats = {
      oc_dm: { deniedCommands: ['(^|\\s)kubectl(\\s|$)'], deniedPaths: ['~/.kube'], workspace: pinned },
    };
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_restricted', '整理一下这个表格'));
    await waitFor(() => h.agent.runOptions.length === 1);
    const opts = h.agent.runOptions[0]!;
    expect(opts.cwd).toBe(await realpath(pinned));
    expect(opts.guard?.refusal).toBe('这是一个危险操作，暂时不支持');
    expect(opts.guard?.deniedCommands).toContain('(^|\\s)kubectl(\\s|$)');
    expect(opts.prompt).toContain('本会话是受限会话');
  });

  it('starts a task left in the kickoff inbox as if its sender wrote it, once, and only for someone allowed', async () => {
    const h = await createHarness({
      agentKind: 'claude',
      events: [{ type: 'done', terminationReason: 'normal' }],
      stream: async () => {},
    });
    const kickoffDir = join(h.tmp.profile, 'kickoffs');
    await mkdir(kickoffDir, { recursive: true });
    const kickoff = (senderId: string, prompt: string) =>
      JSON.stringify({ chatId: 'oc_dm', chatType: 'p2p', senderId, originMessageId: 'om_brief', prompt });
    await writeFile(join(kickoffDir, '1-stranger.json'), kickoff('ou_stranger', '陌生人的任务'));
    await writeFile(join(kickoffDir, '2-user.json'), kickoff('ou_user', '开场任务：整理本周周报'));
    await startTestBridge(h, { ...testAppPaths(h.tmp), kickoffDir });

    await waitFor(() => h.agent.runOptions.length === 1, 6000);
    expect(h.agent.runOptions[0]?.prompt).toContain('开场任务：整理本周周报');
    expect(await readdir(kickoffDir)).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.agent.runOptions.some((o) => o.prompt.includes('陌生人的任务'))).toBe(false);
  }, 10_000);

  describe('recalled messages', () => {
    const recall = async (h: { channel: FakeLarkChannel }, messageId: string): Promise<void> => {
      for (const handler of h.channel.rawHandlers.get('im.message.recalled_v1') ?? []) {
        await handler({ message_id: messageId, chat_id: 'oc_dm', recall_type: 'message_owner' });
      }
    };
    const paused = (visible: string[] = []): Parameters<typeof createHarness>[0] => ({
      agentKind: 'claude',
      pause: { afterEvents: 1 },
      events: [
        [
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 60' } },
          { type: 'text', delta: 'answer' },
          { type: 'done', terminationReason: 'normal' },
        ],
        [{ type: 'done', terminationReason: 'normal' }],
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void>; messageId: string }) => Promise<void>;
        }).markdown;
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visible.push(markdown);
          }),
          messageId: 'om_stream',
        });
      },
    });

    it('cancels the running task when the message that started it is recalled', async () => {
      const visible: string[] = [];
      const h = await createHarness(paused(visible));
      await startTestBridge(h);
      await h.channel.handlers.message?.(message('om_task', '查一下 EUR 的日志'));
      await waitFor(() => h.agent.runs.length === 1);

      await recall(h, 'om_task');
      const run = h.agent.runs[0]!;
      expect(run.stopped).toBe(true);
      run.release();
      await waitFor(() => visible.some((markdown) => markdown.includes('消息已撤回，任务已取消')));
      expect(visible.some((markdown) => markdown.includes('已被中断'))).toBe(false);
    });

    it('tells the agent to disregard one recalled message of a batch and keeps going', async () => {
      const h = await createHarness(paused());
      await startTestBridge(h);
      await h.channel.handlers.message?.(message('om_a', '查一下 EUR 的日志'));
      await h.channel.handlers.message?.(message('om_b', '顺便看下 AUS'));
      await waitFor(() => h.agent.runs.length === 1);

      await recall(h, 'om_a');
      const run = h.agent.runs[0]!;
      await waitFor(() => run.injected.length === 1);
      expect(run.injected[0]).toContain('用户撤回了消息 om_a');
      expect(run.stopped).toBe(false);
    });

    it('drops a queued message that is recalled before it runs', async () => {
      const h = await createHarness(paused());
      await startTestBridge(h);
      await h.channel.handlers.message?.(message('om_task', '查一下 EUR 的日志'));
      await waitFor(() => h.agent.runs.length === 1);

      await h.channel.handlers.message?.(message('om_new', '另一个问题'));
      await recall(h, 'om_new');
      h.agent.runs[0]!.release();
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(h.agent.runs).toHaveLength(1);
    });

    it('ignores a message whose recall arrived before it did', async () => {
      const h = await createHarness(paused());
      await startTestBridge(h);
      await recall(h, 'om_late');
      await h.channel.handlers.message?.(message('om_late', '查一下 EUR 的日志'));
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(h.agent.runs).toHaveLength(0);
    });
  });

  it('does not repeat streamed text as the final reply when Codex held nothing back', async () => {
    // Codex only reserves its *last* message as `final_text`; an abnormal turn
    // end (turn.failed, or the process dying before turn.completed) flushes it
    // as a text block instead. Those blocks are already on screen, so the
    // dedicated final reply must not post the same words a second time.
    const visibleProgress: string[] = [];
    const h = await createHarness({
      events: [
        { type: 'text', delta: '这是答案' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visibleProgress.push(markdown);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_no_final', 'run'));
    await waitFor(() => visibleProgress.some((markdown) => markdown.includes('这是答案')));
    // give a (duplicate) final reply a chance to fire before asserting
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.channel.sent).toHaveLength(0);
  });

  it('waits for a slow-opening progress stream instead of replying alongside it', async () => {
    // Opening a streaming card costs two API round trips. When the run finishes
    // first, replying right away duplicates the answer verbatim — once as text,
    // once as the card that lands a moment later.
    const visibleProgress: string[] = [];
    const h = await createHarness({
      agentKind: 'claude',
      events: [
        { type: 'text', delta: 'ANSWER_ONCE' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await new Promise((resolve) => setTimeout(resolve, 200));
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visibleProgress.push(markdown);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_slow_stream', 'run'));
    await waitFor(() => visibleProgress.some((markdown) => markdown.includes('ANSWER_ONCE')));
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.channel.sent).toHaveLength(0);
  });

  it('renders nothing in a progress stream it already gave up on', async () => {
    // If the stream is still not producing after the grace window we do reply
    // without it — but the stream must then stay empty, or the answer shows up
    // twice as soon as it catches up.
    const gate = deferred<void>();
    const setContent = vi.fn(async () => {});
    const h = await createHarness({
      agentKind: 'claude',
      events: [
        { type: 'text', delta: 'ANSWER_ONCE' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await gate.promise;
        await producer?.({ setContent });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_stuck_stream', 'run'));
    await waitFor(() => h.channel.sent.length === 1, 6000);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(lastMarkdown(h.channel)).toContain('ANSWER_ONCE');
    expect(h.channel.sent).toHaveLength(1);
    expect(setContent).not.toHaveBeenCalled();
  }, 15_000);

  it('still sends the final reply when the progress stream fails at completion', async () => {
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    const h = await createHarness({
      events: [
        { type: 'text', delta: '进度更新' },
        { type: 'final_text', content: 'FINAL_AFTER_STREAM_FAILURE' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({ setContent: vi.fn(async () => {}) });
        throw new Error('progress stream failed');
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_stream_fail', 'run'));
    await waitFor(() => h.channel.sent.length === 1);

    expect(lastMarkdown(h.channel)).toContain('FINAL_AFTER_STREAM_FAILURE');
    expect(
      fail.mock.calls.some(
        (call) =>
          call[0] === 'stream' &&
          call[1] instanceof Error &&
          call[1].message === 'progress stream failed' &&
          (call[2] as { step?: string } | undefined)?.step === 'progress-stream',
      ),
    ).toBe(true);
  });

  it('does not record delivery when the final send has no message receipt', async () => {
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    const h = await createHarness({
      events: [
        { type: 'final_text', content: 'FINAL_WITHOUT_RECEIPT' },
        { type: 'done', terminationReason: 'normal' },
      ],
      send: async () => ({ messageId: '' }),
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({ setContent: vi.fn(async () => {}) });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_no_receipt', 'run'));
    await waitFor(() =>
      fail.mock.calls.some(
        (call) => call[1] instanceof Error && call[1].message.includes('missing message receipt'),
      ),
    );

    expect(
      info.mock.calls.some((call) => call[0] === 'outbound' && call[1] === 'sent'),
    ).toBe(false);
  });

  it('tells the user when Feishu keeps rejecting the card, and rescues the answer', async () => {
    vi.spyOn(log, 'fail').mockImplementation(() => {});
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [
        { type: 'text', delta: 'ANSWER_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: sdkLikeCardStream(async () => {
        throw Object.assign(new Error('Request failed with status code 400'), {
          response: { data: { code: 230099 } },
        });
      }),
    });
    h.controls.configPath = join(h.tmp.root, 'config.json');
    const saved = { ...h.profileConfig, preferences: { ...h.profileConfig.preferences, cardTheme: 'turquoise' as const } };
    await saveRootConfig(createRootConfig(h.controls.profile, saved), h.controls.configPath);
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_card_broken', 'run'));
    await waitFor(() => h.channel.updated.length === 1);

    const sent = h.channel.sent.map((m) => JSON.stringify(m.content));
    // The user is told the card is stuck while the run goes on…
    expect(sent.some((m) => m.includes('进度卡片更新不了了') && m.includes('230099'))).toBe(true);
    // …and the frozen card is replaced with the answer.
    expect(h.channel.updated[0]?.messageId).toBe('om_card_msg');
    expect(JSON.stringify(h.channel.updated[0]?.card)).toContain('ANSWER_SENTINEL');
    expect(h.channel.updated[0]?.card).toMatchObject({ header: { template: 'turquoise' } });
  });

  it('takes the stuck-card notice back once the card updates again', async () => {
    vi.spyOn(log, 'fail').mockImplementation(() => {});
    let patches = 0;
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [
        { type: 'text', delta: 'A' },
        { type: 'text', delta: 'B' },
        { type: 'text', delta: 'C' },
        { type: 'text', delta: 'ANSWER_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: sdkLikeCardStream(async () => {
        if (patches++ < 3) {
          throw Object.assign(new Error('Request failed with status code 400'), {
            response: { data: { code: 230099 } },
          });
        }
      }),
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_card_recovers', 'run'));
    await waitFor(() => h.channel.recalled.length === 1);

    const noticeIndex = h.channel.sent.findIndex((m) =>
      JSON.stringify(m.content).includes('进度卡片更新不了了'),
    );
    expect(noticeIndex).toBeGreaterThanOrEqual(0);
    expect(h.channel.recalled).toEqual([`sent_${noticeIndex + 1}`]);
    // The card holds the answer, so nothing is rescued.
    expect(h.channel.updated).toHaveLength(0);
  });

  it('sends the full answer separately when it outgrows the card', async () => {
    const cards: unknown[] = [];
    const long = `${'很长的分析内容。'.repeat(2500)}END_SENTINEL`;
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [
        { type: 'text', delta: long },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: sdkLikeCardStream(async (card) => {
        cards.push(card);
      }),
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_card_long', 'run'));
    await waitFor(() => h.channel.sent.length > 0);

    const finalCard = cards.at(-1) as object;
    expect(Buffer.byteLength(JSON.stringify(finalCard))).toBeLessThanOrEqual(24_000);
    expect(JSON.stringify(finalCard)).toContain('完整内容见下一条消息');
    expect(lastMarkdown(h.channel)).toBe(long);
    expect(h.channel.updated).toHaveLength(0);
  });

  it('pauses on the plan quota and resumes in a new card once it resets', async () => {
    const resetsAt = Date.now() + 3_600_000;
    const streams: Array<{ cards: unknown[]; messageId: string }> = [];
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [
        [
          { type: 'text', delta: 'STEP_ONE_DONE' },
          { type: 'rate_limit', blocked: false, limitType: 'five_hour', resetsAt, at: Date.now() },
          { type: 'rate_limit', blocked: true, message: "You've hit your limit", at: Date.now() },
          { type: 'done', terminationReason: 'normal' },
        ],
        [
          { type: 'text', delta: 'FINISHED_THE_REST' },
          { type: 'done', terminationReason: 'normal' },
        ],
      ],
      stream: async (_chatId, input) => {
        const record = { cards: [] as unknown[], messageId: `om_card_${streams.length + 1}` };
        streams.push(record);
        await sdkLikeCardStream(async (card) => {
          record.cards.push(card);
        }, record.messageId)(_chatId, input);
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_task', 'do the long task'));
    await waitFor(() => h.controls.autoResumer?.get('oc_dm') !== undefined);

    // The original card says why it stopped and when it goes on.
    const pausedCard = JSON.stringify(streams[0]?.cards.at(-1));
    expect(pausedCard).toContain('STEP_ONE_DONE');
    expect(pausedCard).toContain('任务暂停');
    expect(pausedCard).toContain('5 小时额度已用完');
    expect(pausedCard).toContain('自动继续');
    const resume = h.controls.autoResumer!.get('oc_dm')!;
    expect(resume.resumeAt).toBe(resetsAt + 60_000);
    expect(resume).toMatchObject({ originMessageId: 'om_task', cardMessageId: 'om_card_1' });

    // Nothing happens before the reset…
    await h.controls.autoResumer!.tick(resetsAt);
    expect(h.agent.runs).toHaveLength(1);

    // …and once it is due, the task goes on in a new card under the same question.
    await h.controls.autoResumer!.tick(resetsAt + 60_000);
    await waitFor(() => JSON.stringify(streams[1]?.cards ?? []).includes('FINISHED_THE_REST'));
    expect(h.agent.runs).toHaveLength(2);
    expect(h.agent.runs[1]?.opts.prompt).toContain('[自动续跑]');
    expect(streams[1]?.messageId).toBe('om_card_2');
    // The paused card is updated to point at the new one.
    const note = h.channel.updated.at(-1);
    expect(note?.messageId).toBe('om_card_1');
    expect(JSON.stringify(note?.card)).toContain('自动继续');
    // A run that got through clears any resume left for this chat.
    await waitFor(() => h.controls.autoResumer?.get('oc_dm') === undefined);
  });

  it('resumes a task whose background turn hit the plan quota', async () => {
    // The user turn ends normally while a subagent runs on; the quota runs out
    // in the turn the agent takes when that subagent reports back.
    const resetsAt = Date.now() + 3_600_000;
    const streams: Array<{ cards: unknown[]; messageId: string }> = [];
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [
        [
          { type: 'system', sessionId: 'sess-bg' },
          { type: 'background', count: 1 },
          { type: 'text', delta: 'WAITING_FOR_SUBAGENT' },
          { type: 'done', sessionId: 'sess-bg', terminationReason: 'normal' },
        ],
        [
          { type: 'text', delta: 'FINISHED_THE_REST' },
          { type: 'done', terminationReason: 'normal' },
        ],
      ],
      background: {
        afterMs: 50,
        events: [
          { type: 'background', count: 0 },
          { type: 'rate_limit', blocked: false, limitType: 'five_hour', resetsAt, at: Date.now() },
          { type: 'rate_limit', blocked: true, message: "You've hit your session limit", at: Date.now() },
          { type: 'done', sessionId: 'sess-bg', terminationReason: 'normal' },
        ],
      },
      stream: async (_chatId, input) => {
        const record = { cards: [] as unknown[], messageId: `om_card_${streams.length + 1}` };
        streams.push(record);
        await sdkLikeCardStream(async (card) => {
          record.cards.push(card);
        }, record.messageId)(_chatId, input);
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_bg_task', 'do the long task'));
    await waitFor(() => h.controls.autoResumer?.get('oc_dm') !== undefined);

    // The follow-up card promises the resume, and the resume is really there.
    await waitFor(() => h.channel.sent.length > 0);
    const pausedCard = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(pausedCard).toContain('任务暂停');
    expect(pausedCard).toContain('自动继续');
    const resume = h.controls.autoResumer!.get('oc_dm')!;
    expect(resume.resumeAt).toBe(resetsAt + 60_000);
    expect(resume).toMatchObject({ kind: 'quota', originMessageId: 'om_bg_task', limitType: 'five_hour' });

    await h.controls.autoResumer!.tick(resetsAt + 60_000);
    await waitFor(() => JSON.stringify(streams[1]?.cards ?? []).includes('FINISHED_THE_REST'));
    expect(h.agent.runs).toHaveLength(2);
    expect(h.agent.runs[1]?.opts.prompt).toContain('[自动续跑]');
    // The paused follow-up card is updated to point at the new one.
    const note = h.channel.updated.at(-1);
    expect(note?.messageId).toBe(resume.cardMessageId);
    expect(JSON.stringify(note?.card)).toContain('自动继续');
  });

  it("resumes the owner's task from its ledger after the run is killed", async () => {
    const streams: Array<{ cards: unknown[] }> = [];
    const killed: AgentEvent[] = [
      { type: 'text', delta: '开始升级。\n📒 任务台账：/tmp/thinghub-ledger.md\n先跑构建' },
      { type: 'error', message: 'claude exited with code 143', terminationReason: 'failed' },
    ];
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [killed, [{ type: 'text', delta: 'RESUMED_SENTINEL' }, { type: 'done', terminationReason: 'normal' }]],
      stream: async (_chatId, input) => {
        const record = { cards: [] as unknown[] };
        streams.push(record);
        await sdkLikeCardStream(async (card) => {
          record.cards.push(card);
        })(_chatId, input);
      },
    });
    Object.assign(h.controls, { botOwnerId: 'ou_user', ownerRefreshState: 'ok' });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_long_task', '升级依赖'));
    await waitFor(() => h.controls.autoResumer?.get('oc_dm') !== undefined);

    const resume = h.controls.autoResumer!.get('oc_dm')!;
    expect(resume).toMatchObject({ kind: 'interrupted', ledger: '/tmp/thinghub-ledger.md', reason: 'killed' });
    await waitFor(() => JSON.stringify(h.channel.sent).includes('按任务台账自动继续'));

    await h.controls.autoResumer!.tick(resume.resumeAt);
    await waitFor(() => JSON.stringify(streams[1]?.cards ?? []).includes('RESUMED_SENTINEL'));
    expect(h.agent.runs[1]?.opts.prompt).toContain('/tmp/thinghub-ledger.md');
    expect(h.agent.runs[1]?.opts.prompt).toContain('进程被终止');
  });

  it('notes where a task stopped on a dropped connection and resumes it once the network is back', async () => {
    const streams: Array<{ cards: unknown[] }> = [];
    const dropped: AgentEvent[] = [
      { type: 'text', delta: '先查配置。' },
      { type: 'error', message: 'API Error: Connection dropped (ECONNRESET).', terminationReason: 'failed', cause: 'network' },
    ];
    let reachable = false;
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [dropped, [{ type: 'text', delta: 'RESUMED_SENTINEL' }, { type: 'done', terminationReason: 'normal' }]],
      stream: async (_chatId, input) => {
        const record = { cards: [] as unknown[] };
        streams.push(record);
        await sdkLikeCardStream(async (card) => {
          record.cards.push(card);
        })(_chatId, input);
      },
    });
    const probes: string[] = [];
    await startTestBridge({
      ...h,
      apiReachable: async (provider) => {
        probes.push(provider);
        return reachable;
      },
    });

    // Not only the owner's tasks: nobody is set as owner here.
    await h.channel.handlers.message?.(message('om_net_task', '把汤欢加进管理员'));
    await waitFor(() => h.controls.autoResumer?.get('oc_dm') !== undefined);
    const resume = h.controls.autoResumer!.get('oc_dm')!;
    expect(resume).toMatchObject({ kind: 'network', originMessageId: 'om_net_task', attempt: 1 });
    await waitFor(() => JSON.stringify(h.channel.sent).includes('断点已记下'));

    // Still down: pushed back, no new run.
    await h.controls.autoResumer!.tick(resume.resumeAt);
    expect(probes).toEqual(['anthropic']);
    await waitFor(() => (h.controls.autoResumer?.get('oc_dm')?.resumeAt ?? 0) > resume.resumeAt);
    expect(h.agent.runs).toHaveLength(1);

    // Back: the task goes on in a new card, told why it stopped.
    reachable = true;
    const later = h.controls.autoResumer!.get('oc_dm')!;
    await h.controls.autoResumer!.tick(later.resumeAt);
    await waitFor(() => JSON.stringify(streams[1]?.cards ?? []).includes('RESUMED_SENTINEL'));
    expect(h.agent.runs[1]?.opts.prompt).toContain('网络断开');
    await waitFor(() => h.controls.autoResumer?.get('oc_dm') === undefined);
  });

  it('treats a CLI that could not reach the API before its session as a network stop too', async () => {
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      stream: sdkLikeCardStream(async () => {}),
      events: [[
        { type: 'error', message: "claude exited with code 1: Claude Code couldn't reach Anthropic to load your organization's settings (could not connect).", terminationReason: 'failed' },
      ]],
    });
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_net_start', '帮我看下配置'));
    await waitFor(() => h.controls.autoResumer?.get('oc_dm') !== undefined);
    expect(h.controls.autoResumer!.get('oc_dm')).toMatchObject({ kind: 'network' });
  });

  it('does not resume a plain failure', async () => {
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      stream: sdkLikeCardStream(async () => {}),
      events: [[{ type: 'error', message: 'claude exited with code 1: bad config', terminationReason: 'failed' }]],
    });
    await startTestBridge(h);
    await h.channel.handlers.message?.(message('om_plain_fail', '帮我看下配置'));
    await waitFor(() => JSON.stringify(h.channel.sent).includes('bad config') || h.agent.runs.length > 0);
    await new Promise((r) => setTimeout(r, 200));
    expect(h.controls.autoResumer?.get('oc_dm')).toBeUndefined();
  });

  // scope-ledgers.ts: a later run of the same task does not repeat the ledger line.
  it('resumes from the ledger an earlier run of the scope announced', async () => {
    const ledger = join(await mkdtemp(join(tmpdir(), 'ledger-')), 'big-task.md');
    await writeFile(ledger, '# 任务台账\n- [x] M1\n- [ ] M2\n');
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [
        [{ type: 'text', delta: `开工。\n📒 任务台账：${ledger}` }, { type: 'done', terminationReason: 'normal' }],
        [
          { type: 'text', delta: '接着改控制台' },
          { type: 'error', message: 'claude exited with code 143', terminationReason: 'failed' },
        ],
      ],
      stream: sdkLikeCardStream(async () => {}),
    });
    Object.assign(h.controls, { botOwnerId: 'ou_user', ownerRefreshState: 'ok' });
    await startTestBridge(h, testAppPaths(h.tmp));

    await h.channel.handlers.message?.(message('om_turn_1', '开始这个大任务'));
    await waitFor(() => h.agent.runs.length === 1 && reactionTypesAdded(h.channel).includes('DONE'));
    await h.channel.handlers.message?.(message('om_turn_2', '确认，继续'));
    await waitFor(() => h.controls.autoResumer?.get('oc_dm') !== undefined);

    expect(h.controls.autoResumer!.get('oc_dm')).toMatchObject({
      kind: 'interrupted',
      ledger,
      reason: 'killed',
      originMessageId: 'om_turn_2',
    });
    const saved = JSON.parse(await readFile(join(h.tmp.profile, 'scope-ledgers.json'), 'utf8'));
    expect(saved.ledgers.oc_dm.ledger).toBe(ledger);
  });

  it('does not inherit a ledger whose task is finished', async () => {
    const ledger = join(await mkdtemp(join(tmpdir(), 'ledger-')), 'done-task.md');
    await writeFile(ledger, '# 任务台账\n- [x] M1\n- [x] M2\n\n## 提炼要点\n- 已交付\n');
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [
        [{ type: 'text', delta: `📒 任务台账：${ledger}` }, { type: 'done', terminationReason: 'normal' }],
        [
          { type: 'text', delta: '顺手问个小问题' },
          { type: 'error', message: 'claude exited with code 143', terminationReason: 'failed' },
        ],
      ],
      stream: sdkLikeCardStream(async () => {}),
    });
    Object.assign(h.controls, { botOwnerId: 'ou_user', ownerRefreshState: 'ok' });
    await startTestBridge(h, testAppPaths(h.tmp));

    await h.channel.handlers.message?.(message('om_turn_1', '任务'));
    await waitFor(() => h.agent.runs.length === 1 && reactionTypesAdded(h.channel).includes('DONE'));
    await h.channel.handlers.message?.(message('om_turn_2', '小问题'));
    await waitFor(() => h.agent.runs.length === 2);
    await new Promise((r) => setTimeout(r, 200));
    expect(h.controls.autoResumer?.get('oc_dm')).toBeUndefined();
  });

  it('finds the ledger in the 梦境名单 when the scope never announced one', async () => {
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [
        [
          { type: 'text', delta: '在跑整套门禁' },
          { type: 'error', message: 'claude exited with code 143', terminationReason: 'failed' },
        ],
      ],
      stream: sdkLikeCardStream(async () => {}),
    });
    const ledger = join(h.tmp.profile, 'listed-task.md');
    await writeFile(ledger, '# 任务台账\n- [ ] M1\n');
    const appPaths = testAppPaths(h.tmp);
    await mkdir(join(appPaths.knowledgeDir, 'notes'), { recursive: true });
    await writeFile(
      join(appPaths.knowledgeDir, 'notes', 'dream-list.json'),
      JSON.stringify({
        version: 1,
        tasks: [
          { id: 'other', title: '别的话题', scope: 'oc_other', ledger: '/tmp/other.md', status: '进行中', updated: '2026-12-15' },
          { id: 'listed', title: '长任务', scope: 'oc_dm', ledger, status: '进行中', updated: '2026-12-15' },
        ],
      }),
    );
    h.controls.cfg.preferences = { ...h.controls.cfg.preferences, dreamTuning: { taskList: 'notes/dream-list.json' } };
    Object.assign(h.controls, { botOwnerId: 'ou_user', ownerRefreshState: 'ok' });
    await startTestBridge(h, appPaths);

    await h.channel.handlers.message?.(message('om_listed', '继续'));
    await waitFor(() => h.controls.autoResumer?.get('oc_dm') !== undefined);
    expect(h.controls.autoResumer!.get('oc_dm')).toMatchObject({ kind: 'interrupted', ledger });
  });

  it('resumes a cron task without an origin message using a new anchor', async () => {
    const streams: Array<{ cards: unknown[] }> = [];
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [[{ type: 'text', delta: 'RESUMED_WITHOUT_ANCHOR' }, { type: 'done', terminationReason: 'normal' }]],
      stream: async (_chatId, input) => {
        const record = { cards: [] as unknown[] };
        streams.push(record);
        await sdkLikeCardStream(async (card) => { record.cards.push(card); })(_chatId, input);
      },
    });
    Object.assign(h.controls, { botOwnerId: 'ou_user', ownerRefreshState: 'ok' });
    await startTestBridge(h);
    const resumes = h.controls.autoResumer!;
    await resumes.schedule({
      scope: 'cron:old', chatId: 'oc_dm', chatType: 'p2p', senderId: 'ou_user',
      originMessageId: '', resumeAt: 1, kind: 'interrupted', ledger: '/tmp/old-ledger.md',
      reason: 'restart', attempt: 1, createdAt: 1,
    });
    await resumes.tick(1);
    await waitFor(() => JSON.stringify(streams[0]?.cards ?? []).includes('RESUMED_WITHOUT_ANCHOR'));
    expect(h.agent.runs[0]?.opts.prompt).toContain('/tmp/old-ledger.md');
    expect(JSON.stringify(h.channel.sent)).toContain('原消息不可用');
  });

  it('registers every startup orphan before the topic-retention sweep', async () => {
    const h = await createHarness();
    const appPaths = testAppPaths(h.tmp);
    const scopes = ['oc_chat:omt_first', 'oc_chat:omt_second'];
    const records = Object.fromEntries(
      scopes.map((scope, index) => [
        `run-${index}`,
        {
          runId: `run-${index}`,
          scope,
          chatId: 'oc_chat',
          threadId: scope.split(':')[1],
          originMessageId: `om-${index}`,
          promptPreview: `orphan ${index}`,
          startedAt: Date.now(),
          ownerPid: 2_147_483_647,
          resumeAs: { senderId: 'ou_user', chatType: 'topic' },
          ledger: `/tmp/ledger-${index}.md`,
        },
      ]),
    );
    await writeFile(appPaths.runsFile, `${JSON.stringify(records)}\n`);
    for (const [index, scope] of scopes.entries()) {
      h.sessions.set(scope, `session-${index}`, h.tmp.workspace, Date.UTC(2020, 0, 1));
    }

    await startTestBridge(h, appPaths);

    for (const scope of scopes) {
      expect(h.controls.autoResumer?.hasScope(scope)).toBe(true);
      expect(h.sessions.getRaw(scope)).toBeDefined();
    }
  });

  it('recovers an old owner cron record without an anchor or resumeAs', async () => {
    const h = await createHarness();
    Object.assign(h.controls, { botOwnerId: 'ou_user', ownerRefreshState: 'ok' });
    const appPaths = testAppPaths(h.tmp);
    await writeFile(appPaths.runsFile, JSON.stringify({
      old: {
        runId: 'old', scope: 'cron:old', chatId: 'oc_dm', chatType: 'p2p', actorId: 'ou_user',
        originMessageId: '', promptPreview: '旧任务', startedAt: Date.now(),
        ownerPid: 2_147_483_647, ledger: '/tmp/old-ledger.md',
      },
      other: {
        runId: 'other', scope: 'cron:other', chatId: 'oc_dm', chatType: 'p2p', actorId: 'ou_other',
        originMessageId: '', promptPreview: '其他任务', startedAt: Date.now(),
        ownerPid: 2_147_483_647, ledger: '/tmp/other-ledger.md',
      },
    }));
    await startTestBridge(h, appPaths);
    expect(h.controls.autoResumer?.get('cron:old')).toMatchObject({
      senderId: 'ou_user', originMessageId: '', ledger: '/tmp/old-ledger.md', reason: 'restart',
    });
    expect(h.controls.autoResumer?.get('cron:other')).toBeUndefined();
  });

  it("does not resume someone else's killed task on its own", async () => {
    const h = await createHarness({
      agentKind: 'claude',
      messageReply: 'card',
      events: [
        [
          { type: 'text', delta: '📒 任务台账：/tmp/other-ledger.md' },
          { type: 'error', message: 'claude exited with code 143', terminationReason: 'failed' },
        ],
      ],
      stream: sdkLikeCardStream(async () => {}),
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_guest_task', '帮我跑个长任务'));
    await waitFor(() => h.agent.runs.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    expect(h.controls.autoResumer?.get('oc_dm')).toBeUndefined();
  });

  it('sends one dedicated final reply card after progress completes in card mode', async () => {
    const progressCards: unknown[] = [];
    const h = await createHarness({
      messageReply: 'card',
      events: [
        { type: 'text', delta: '[[CARD_T' },
        { type: 'text', delta: 'ITLE: 飞书回复卡标题]]\n进度更新' },
        { type: 'final_text', content: '[[CARD_TITLE: 飞书回复卡标题改造]]\nFINAL_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          card?: { producer?: (ctrl: { update(next: unknown): Promise<void> }) => Promise<void> };
        }).card?.producer;
        await producer?.({
          update: vi.fn(async (next: unknown) => {
            progressCards.push(next);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_card_final', 'run'));
    await waitFor(() => h.channel.sent.length === 1);

    // Intermediate agent messages stream as progress; the final answer never
    // leaks into the progress card (it is held back for the dedicated reply).
    const progressJson = JSON.stringify(progressCards);
    expect(progressJson).toContain('进度更新');
    expect(progressCards).toContainEqual(expect.objectContaining({
      header: expect.objectContaining({ title: { tag: 'plain_text', content: '飞书回复卡标题' } }),
    }));
    expect(progressJson).not.toContain('[[CARD_T');
    expect(progressJson).not.toContain('FINAL_SENTINEL');

    // The terminal answer arrives as exactly one non-streaming card send.
    expect(h.channel.sent).toHaveLength(1);
    const finalJson = JSON.stringify(h.channel.sent[0]?.content);
    expect(finalJson).toContain('FINAL_SENTINEL');
    expect(h.channel.sent[0]?.content).toMatchObject({
      card: { header: { title: { content: '飞书回复卡标题改造' } } },
    });
    expect(finalJson).not.toContain('[[CARD_TITLE');
    expect(h.agent.runOptions[0]?.prompt).toContain('[[CARD_TITLE:');
    expect(finalJson).not.toContain('进度更新');
    expect(h.channel.sent[0]?.options).toMatchObject({ replyTo: 'om_card_final' });

    // Card mode gets both reactions now: Typing as an instant ack (the card's
    // own footer only shows *inside* the card, not in the bare message list),
    // and DONE once the run succeeds.
    await waitFor(() => reactionTypesAdded(h.channel).includes('Typing'));
    await waitFor(() => reactionTypesAdded(h.channel).includes('DONE'));
    await waitFor(() => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0);
  });
  describe('when a streamed card cannot take its final update', () => {
    // Feishu rejected the finished card of long Claude runs (230099: too many
    // tables / card content). The stream had already shown part of the run, so
    // nothing re-sent the answer and the card stayed stuck mid-run.
    const cardLimit = () => new Error('Failed to create card content, ext=ErrCode: 11310; ErrMsg: card table number over limit');
    const runEvents = (): AgentEvent[] => [
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat report.md' } },
      { type: 'tool_result', id: 't1', output: 'TOOL_OUTPUT_SENTINEL', isError: false },
      { type: 'text', delta: 'ANSWER_SENTINEL' },
      { type: 'done', terminationReason: 'normal' },
    ];
    const failingFinalStream: StreamFn = async (_chatId, input) => {
      const producer = (input as {
        card?: { producer?: (ctrl: { update(next: unknown): Promise<void>; messageId: string }) => Promise<void> };
      }).card?.producer;
      await producer?.({ update: vi.fn(async () => {}), messageId: 'om_stream_card' });
      throw cardLimit();
    };

    it('replaces the stuck card with the answer alone', async () => {
      vi.spyOn(log, 'fail').mockImplementation(() => {});
      const h = await createHarness({
        agentKind: 'claude',
        messageReply: 'card',
        events: runEvents(),
        stream: failingFinalStream,
      });
      await startTestBridge(h);

      await h.channel.handlers.message?.(message('om_card_limit', 'run'));
      await waitFor(() => h.channel.updated.length === 1);

      expect(h.channel.updated[0]?.messageId).toBe('om_stream_card');
      const card = JSON.stringify(h.channel.updated[0]?.card);
      expect(card).toContain('ANSWER_SENTINEL');
      expect(card).not.toContain('TOOL_OUTPUT_SENTINEL');
      expect(card).toContain('"streaming_mode":false');
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(h.channel.sent).toHaveLength(0);
    });

    it('sends the answer as a new card when the stuck card cannot be updated', async () => {
      vi.spyOn(log, 'fail').mockImplementation(() => {});
      const h = await createHarness({
        agentKind: 'claude',
        messageReply: 'card',
        events: runEvents(),
        stream: failingFinalStream,
        updateCard: async () => {
          throw cardLimit();
        },
      });
      await startTestBridge(h);

      await h.channel.handlers.message?.(message('om_card_limit_new', 'run'));
      await waitFor(() => h.channel.sent.length === 1);

      const content = h.channel.sent[0]?.content as { card?: unknown };
      expect(JSON.stringify(content.card)).toContain('ANSWER_SENTINEL');
      expect(JSON.stringify(content.card)).not.toContain('TOOL_OUTPUT_SENTINEL');
      expect(h.channel.sent[0]?.options).toMatchObject({ replyTo: 'om_card_limit_new' });
    });

    it('falls back to a plain post when no card is accepted', async () => {
      vi.spyOn(log, 'fail').mockImplementation(() => {});
      const h = await createHarness({
        agentKind: 'claude',
        messageReply: 'card',
        events: runEvents(),
        stream: failingFinalStream,
        updateCard: async () => {
          throw cardLimit();
        },
        send: async (_chatId, content) => {
          if ((content as { card?: unknown }).card) throw cardLimit();
          return { messageId: 'om_post' };
        },
      });
      await startTestBridge(h);

      await h.channel.handlers.message?.(message('om_card_limit_post', 'run'));
      await waitFor(() => h.channel.sent.length === 2);

      expect(lastMarkdown(h.channel)).toContain('ANSWER_SENTINEL');
      expect(lastMarkdown(h.channel)).not.toContain('TOOL_OUTPUT_SENTINEL');
    });

    it('re-sends the answer as a post when a markdown stream fails its final update', async () => {
      vi.spyOn(log, 'fail').mockImplementation(() => {});
      const h = await createHarness({
        agentKind: 'claude',
        events: runEvents(),
        stream: async (_chatId, input) => {
          const producer = (input as {
            markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
          }).markdown;
          await producer?.({ setContent: vi.fn(async () => {}) });
          throw cardLimit();
        },
      });
      await startTestBridge(h);

      await h.channel.handlers.message?.(message('om_md_limit', 'run'));
      await waitFor(() => h.channel.sent.length === 1);

      expect(lastMarkdown(h.channel)).toContain('ANSWER_SENTINEL');
      expect(lastMarkdown(h.channel)).not.toContain('TOOL_OUTPUT_SENTINEL');
    });

    it('does not re-send anything when the message it answers was recalled', async () => {
      vi.spyOn(log, 'fail').mockImplementation(() => {});
      const h = await createHarness({
        agentKind: 'claude',
        messageReply: 'card',
        events: runEvents(),
        stream: async (_chatId, input) => {
          const producer = (input as {
            card?: { producer?: (ctrl: { update(next: unknown): Promise<void>; messageId: string }) => Promise<void> };
          }).card?.producer;
          await producer?.({ update: vi.fn(async () => {}), messageId: 'om_recalled_card' });
          throw new LarkChannelError('target_revoked', 'The message was withdrawn.');
        },
      });
      await startTestBridge(h);

      await h.channel.handlers.message?.(message('om_recalled', 'run'));
      await waitFor(() => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(h.channel.updated).toHaveLength(0);
      expect(h.channel.sent).toHaveLength(0);
    });

    it('also rescues a final update that fails after the terminal grace window', async () => {
      vi.spyOn(log, 'fail').mockImplementation(() => {});
      vi.spyOn(log, 'warn').mockImplementation(() => {});
      const streamFailure = deferred<void>();
      const h = await createHarness({
        agentKind: 'claude',
        messageReply: 'card',
        events: runEvents(),
        stream: async (_chatId, input) => {
          const producer = (input as {
            card?: { producer?: (ctrl: { update(next: unknown): Promise<void>; messageId: string }) => Promise<void> };
          }).card?.producer;
          void producer?.({ update: vi.fn(async () => {}), messageId: 'om_slow_card' });
          await streamFailure.promise;
        },
      });
      await startTestBridge(h);

      await h.channel.handlers.message?.(message('om_card_limit_late', 'run'));
      await new Promise((resolve) => setTimeout(resolve, 3_300));
      streamFailure.reject(cardLimit());
      await waitFor(() => h.channel.updated.length === 1);

      expect(h.channel.updated[0]?.messageId).toBe('om_slow_card');
      expect(JSON.stringify(h.channel.updated[0]?.card)).toContain('ANSWER_SENTINEL');
    }, 10_000);
  });
});

describe('quota hold', () => {
  it.each(['claude', 'codex'] as const)(
    '%s: after the quota refuses a run, the next message waits for the reset with a plain notice',
    async (agentKind) => {
      const resetsAt = Date.now() + 3_600_000;
      const h = await createHarness({
        agentKind,
        events: [
          [
            {
              type: 'rate_limit',
              blocked: true,
              limitType: 'five_hour',
              resetsAt,
              message: "You've hit your usage limit",
              at: Date.now(),
            },
            { type: 'done', terminationReason: 'normal' },
          ],
          [{ type: 'done', terminationReason: 'normal' }],
        ],
        messageReply: 'card',
        stream: async (chatId, input) => {
          await sdkLikeCardStream(async () => {}, 'om_card')(chatId, input);
        },
      });
      await startTestBridge(h);
      await h.channel.handlers.message?.(message('om_first', '查一下日志'));
      await waitFor(() => h.agent.runs.length === 1);
      // The refused run has ended and is set to resume after the reset.
      await waitFor(() => h.controls.autoResumer?.get('oc_dm') !== undefined);

      await h.channel.handlers.message?.(message('om_second', '还在吗'));
      const notice = (): string | undefined =>
        h.channel.sent
          .map((s) => (s.content as { markdown?: string }).markdown)
          .find((text) => text?.includes('不用重发'));
      await waitFor(() => notice() !== undefined);
      expect(notice()).toContain('5 小时额度已用完');
      expect(h.channel.sent.find((s) => (s.content as { markdown?: string }).markdown === notice())?.options)
        .toMatchObject({ replyTo: 'om_second' });
      // The agent is not started for it: it would only be refused again.
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(h.agent.runs).toHaveLength(1);
    },
  );
});

async function createHarness(options: {
  reactionCreate?: () => Promise<{ data: { reaction_id: string } }>;
  stream?: StreamFn;
  send?: SendFn;
  updateCard?: UpdateCardFn;
  /** One run's events, or one array per run. */
  events?: FakeAgentEvents;
  messageReply?: 'card' | 'markdown' | 'text';
  /** Codex holds its answer back for a dedicated final reply; Claude streams it. */
  agentKind?: 'claude' | 'codex';
  /** A turn the first run emits on its own after its user turn. */
  background?: FakeBackgroundTurn;
  /** The first run pauses mid-turn and takes supplements. */
  pause?: FakePause;
  /** What the fake channel reports for every group chat. */
  chatMode?: 'group' | 'topic';
} = {}): Promise<{
  tmp: TmpProfile;
  channel: FakeLarkChannel;
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  controls: ReturnType<typeof createControls>;
}> {
  const tmp = await createTmpProfile('markdown-stream-startup-failure-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: options.agentKind ?? 'codex',
    accounts: {
      app: {
        id: 'cli_test',
        secret: 'secret',
        tenant: 'feishu',
      },
    },
    access: {
      allowedUsers: ['ou_user'],
    },
    codex: {
      binaryPath: '/usr/local/bin/codex',
    },
    ...(options.messageReply ? { preferences: { messageReply: options.messageReply } } : {}),
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: {
      ...baseProfileConfig.workspaces,
      default: workspace,
    },
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = new FakeAgentAdapter({
    id: 'codex',
    displayName: 'Codex',
    ...(options.background ? { background: options.background } : {}),
    ...(options.pause ? { pause: options.pause } : {}),
    events: options.events ?? [
      [
        {
          type: 'error',
          message: 'codex exited with code 1: Error loading config.toml',
          terminationReason: 'failed',
        },
      ],
      [{ type: 'done', terminationReason: 'normal' }],
    ],
  });
  const channel = createFakeLarkChannel(options);
  sdkMock.channel = channel;
  const controls = createControls(profileConfig);
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return {
    tmp,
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
  apiReachable?: (provider: string) => Promise<boolean>;
}, appPaths?: Parameters<typeof startChannel>[0]['appPaths']): Promise<void> {
  const bridge = await startChannel({
    cfg: h.profileConfig,
    agent: h.agent,
    sessions: h.sessions,
    workspaces: h.workspaces,
    controls: h.controls,
    ...(appPaths ? { appPaths } : {}),
    // Never probe the real network from a test.
    apiReachable: h.apiReachable ?? (async () => true),
  });
  cleanups.push(() => bridge.disconnect());
}

function createFakeLarkChannel(harnessOptions: {
  reactionCreate?: () => Promise<{ data: { reaction_id: string } }>;
  stream?: StreamFn;
  send?: SendFn;
  updateCard?: UpdateCardFn;
  chatMode?: 'group' | 'topic';
} = {}): FakeLarkChannel {
  const handlers: MessageHandlerMap = {};
  const sent: FakeLarkChannel['sent'] = [];
  const updated: FakeLarkChannel['updated'] = [];
  const recalled: FakeLarkChannel['recalled'] = [];
  const channel: FakeLarkChannel = {
    handlers,
    sent,
    updated,
    recalled,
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
            create: vi.fn(harnessOptions.reactionCreate ?? (async () => ({ data: { reaction_id: 'reaction_1' } }))),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    on(nextHandlers) {
      Object.assign(handlers, nextHandlers);
    },
    rawHandlers: new Map(),
    onRawEvent(eventType, handler) {
      const list = channel.rawHandlers.get(eventType) ?? [];
      list.push(handler);
      channel.rawHandlers.set(eventType, list);
      return () => {
        channel.rawHandlers.set(eventType, (channel.rawHandlers.get(eventType) ?? []).filter((h) => h !== handler));
      };
    },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return harnessOptions.chatMode ?? 'group';
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(chatId, content, options) {
      sent.push({ chatId, content, options });
      if (harnessOptions.send) return harnessOptions.send(chatId, content, options);
      return { messageId: `sent_${sent.length}` };
    },
    async updateCard(messageId, card) {
      updated.push({ messageId, card });
      if (harnessOptions.updateCard) await harnessOptions.updateCard(messageId, card);
    },
    async recallMessage(messageId) {
      recalled.push(messageId);
    },
    stream: harnessOptions.stream ?? (async () => {
      await new Promise<void>(() => {});
    }),
    async addReaction(messageId, emojiType) {
      const r = await channel.rawClient.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      return (r as { data?: { reaction_id?: string } })?.data?.reaction_id ?? '';
    },
    async removeReaction(messageId, reactionId) {
      await channel.rawClient.im.v1.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
    },
  };
  return channel;
}

/**
 * A card stream shaped like the SDK's: the producer gets the controller itself,
 * every update goes out through `this.patch()`, and the stream ends with one
 * final patch. `patch` decides what Feishu does with each card.
 */
function sdkLikeCardStream(
  patch: (card: unknown) => Promise<void>,
  messageId = 'om_card_msg',
): StreamFn {
  return async (_chatId, input) => {
    const producer = (input as {
      card?: { initial: unknown; producer?: (ctrl: object) => Promise<void> };
    }).card;
    const ctrl = {
      messageId,
      current: producer?.initial,
      async update(next: unknown): Promise<void> {
        this.current = next;
        await this.patch();
      },
      async patch(): Promise<void> {
        await patch(this.current);
      },
    };
    await producer?.producer?.(ctrl);
    await ctrl.patch();
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createControls(profileConfig: ReturnType<typeof createDefaultProfileConfig>) {
  return {
    profile: 'codex',
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: '/tmp/config.json',
    cfg: profileConfig,
    processId: 'proc_test',
    /** Late-bound by startChannel. */
    autoResumer: undefined as AutoResumer | undefined,
  };
}

function message(messageId: string, content: string, senderId = 'ou_user'): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_dm',
    chatType: 'p2p',
    senderId,
    senderName: 'User',
    content,
    rawContentType: 'text',
    resources: [],
    mentionedBot: false,
    createTime: 1760000001000,
  } as unknown as NormalizedMessage;
}

function topicMessage(messageId: string, content: string, threadId = 'omt_1'): NormalizedMessage {
  return {
    ...message(messageId, content),
    chatId: 'oc_topic',
    chatType: 'group',
    threadId,
    mentionedBot: true,
  } as unknown as NormalizedMessage;
}

function reactionTypesAdded(channel: FakeLarkChannel): string[] {
  return channel.rawClient.im.v1.messageReaction.create.mock.calls.map(
    (call) =>
      (call[0] as { data?: { reaction_type?: { emoji_type?: string } } })?.data?.reaction_type
        ?.emoji_type ?? '',
  );
}

function lastMarkdown(channel: FakeLarkChannel): string {
  const content = channel.sent.at(-1)?.content as { markdown?: string } | undefined;
  expect(content?.markdown).toBeTypeOf('string');
  return content?.markdown ?? '';
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}

function testAppPaths(tmp: TmpProfile) {
  return {
    secretsFile: join(tmp.profile, 'secrets.enc'),
    keystoreSaltFile: join(tmp.profile, 'keystore.salt'),
    mediaDir: join(tmp.profile, 'media'),
    runsFile: join(tmp.profile, 'runs.json'),
    knowledgeDir: join(tmp.profile, 'knowledge'),
    scopeLedgersFile: join(tmp.profile, 'scope-ledgers.json'),
    jobsFile: join(tmp.profile, 'jobs.json'),
    pendingFile: join(tmp.profile, 'pending.json'),
    usageFile: join(tmp.profile, 'usage.json'),
    auditFile: join(tmp.profile, 'audit.jsonl'),
    profileDir: tmp.profile,
  };
}
