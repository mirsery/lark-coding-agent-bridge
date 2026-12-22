import type { NormalizedMessage } from '@larksuite/channel';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SpawnFailed } from '../../../src/runtime/errors.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import type { AgentEvent } from '../../../src/agent/types.js';
import type { QuotaReading } from '../../../src/agent/quota.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
  createLarkChannel: vi.fn(() => {
    if (!sdkMock.channel) throw new Error('fake channel not configured');
    return sdkMock.channel;
  }),
}));

// 过载保护 reads the account quota; tests decide what it says (default: unknown).
const quotaMock = vi.hoisted(() => ({ reading: undefined as QuotaReading | undefined }));

vi.mock('../../../src/agent/quota.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/agent/quota.js')>();
  return { ...actual, readAgentQuota: vi.fn(async () => quotaMock.reading) };
});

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
  sent: Array<{ chatId: string; content: unknown; options: unknown }>;
  streams: Array<{ chatId: string; options: unknown }>;
  botIdentity: { openId: string; name: string };
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    im: {
      v1: {
        message: {
          list: ReturnType<typeof vi.fn>;
        };
        messageReaction: {
          create: ReturnType<typeof vi.fn>;
          delete: ReturnType<typeof vi.fn>;
        };
      };
    };
  };
  getAppInfo: ReturnType<typeof vi.fn>;
  listChats: ReturnType<typeof vi.fn>;
  fetchRawMessage: ReturnType<typeof vi.fn>;
  recallMessage: ReturnType<typeof vi.fn>;
  editMessage: ReturnType<typeof vi.fn>;
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<{ messageId: string }>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  quotaMock.reading = undefined;
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('IM-09: startup failure in a new thread', () => {
  it.each(['timeout', 'prepare', 'spawn'])('replies once without exposing local errors (%s)', async (stage) => {
    const h = await createHarness({ chatMode: 'group', rawThreadIds: { om_sent_1: 'omt_new' } });
    h.profileConfig.preferences.forceReplyInThread = true;
    const secret = '/private/local-path';
    const run = vi.spyOn(h.agent, 'run');
    if (stage === 'spawn') {
      run.mockImplementationOnce(() => { throw new Error(secret); });
    } else {
      Object.assign(h.agent, { prepareRun: async () => {
        if (stage === 'timeout') throw new SpawnFailed(secret, undefined, 'agent-version-check-timeout');
        throw new Error(secret);
      } });
    }
    await startTestBridge(h);
    await h.channel.handlers.message?.({
      ...message({ messageId: 'om_new', rootId: 'om_new', parentId: 'om_new', content: '@Bridge 你好' }),
      chatType: 'p2p',
    });
    await waitFor(() => h.channel.sent.length >= 2);
    expect(h.channel.sent).toHaveLength(2);
    expect(h.channel.sent[1]?.options).toMatchObject({ replyTo: 'om_new', replyInThread: true });
    const notice = JSON.stringify(h.channel.sent[1]?.content);
    expect(notice).toContain(stage === 'timeout' ? '超时' : '启动失败');
    if (stage === 'timeout') expect(notice).toContain('重试');
    expect(notice).not.toContain(secret);
    expect(run).toHaveBeenCalledTimes(stage === 'spawn' ? 1 : 0);
  });
});

describe('topic message quote handling', () => {
  it.each(['group', 'p2p'] as const)('starts a thread for a flat %s message when enabled', async (chatType) => {
    const h = await createHarness({ chatMode: 'group', rawThreadIds: { om_sent_1: 'omt_new' }, agentEvents: [
      { type: 'text', delta: '好的' },
      { type: 'done', terminationReason: 'normal' },
    ] });
    h.profileConfig.preferences.forceReplyInThread = true;
    await startTestBridge(h);
    await h.channel.handlers.message?.({
      ...message({ messageId: 'om_new', rootId: 'om_new', parentId: 'om_new', content: '@Bridge 你好' }),
      chatType,
    });
    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.sent[0]?.content).toEqual({ text: '已收到，请在此话题中继续。' });
    expect(h.channel.streams[0]?.options).toMatchObject({ replyTo: 'om_new', replyInThread: true });
  });

  it.each(['group', 'p2p'] as const)('puts a burst of flat %s messages from one sender in one topic', async (chatType) => {
    const h = await createHarness({ chatMode: 'group', rawThreadIds: { om_sent_1: 'omt_a', om_sent_2: 'omt_b' }, agentEvents: [
      { type: 'text', delta: '好的' },
      { type: 'done', terminationReason: 'normal' },
    ] });
    h.profileConfig.preferences.forceReplyInThread = true;
    await startTestBridge(h);
    const flat = (messageId: string, content: string, createTime: number) => ({
      ...message({ messageId, rootId: messageId, parentId: messageId, content, createTime }),
      chatType,
    });
    // Delivered back to back, the second before the first has its topic.
    await Promise.all([
      h.channel.handlers.message?.(flat('om_link', '@Bridge https://example.com/doc', 1_000)),
      h.channel.handlers.message?.(flat('om_ask', '@Bridge 看下这个文档怎么接入', 1_500)),
    ]);
    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.sent).toHaveLength(1);
    expect(h.channel.sent[0]?.content).toEqual({ text: '已收到，请在此话题中继续。' });
    expect(h.agent.runOptions).toHaveLength(1);
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('https://example.com/doc');
    expect(prompt).toContain('看下这个文档怎么接入');
    expect(prompt.indexOf('https://example.com/doc')).toBeLessThan(prompt.indexOf('看下这个文档怎么接入'));
    // The second message is not in the topic: replying to it in-thread would open another.
    expect(h.channel.streams[0]?.options).toMatchObject({ replyTo: 'om_link', replyInThread: true });
  });

  it('opens separate topics for different senders sending at the same time', async () => {
    const h = await createHarness({ chatMode: 'group', rawThreadIds: { om_sent_1: 'omt_a', om_sent_2: 'omt_b' }, agentEvents: [
      { type: 'text', delta: '好的' },
      { type: 'done', terminationReason: 'normal' },
    ] });
    h.profileConfig.preferences.forceReplyInThread = true;
    await startTestBridge(h);
    await Promise.all([
      h.channel.handlers.message?.(message({ messageId: 'om_a', rootId: 'om_a', parentId: 'om_a', content: '@Bridge 甲' })),
      h.channel.handlers.message?.(message({ messageId: 'om_b', rootId: 'om_b', parentId: 'om_b', content: '@Bridge 乙', senderId: 'ou_other' })),
    ]);
    await waitFor(() => h.agent.runOptions.length === 2);
    expect(h.channel.sent).toHaveLength(2);
  });

  it('stops safely when the new thread cannot be identified', async () => {
    const h = await createHarness({ chatMode: 'group' });
    h.profileConfig.preferences.forceReplyInThread = true;
    await startTestBridge(h);
    await h.channel.handlers.message?.(message({ messageId: 'om_fail', rootId: 'om_fail', parentId: 'om_fail', content: '@Bridge 你好' }));
    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.channel.editMessage).toHaveBeenCalledWith('om_sent_1', expect.stringContaining('暂未执行'));
  });

  it('reuses an existing private thread without creating another', async () => {
    const h = await createHarness({ chatMode: 'group', agentEvents: [
      { type: 'text', delta: '好的' }, { type: 'done', terminationReason: 'normal' },
    ] });
    h.profileConfig.preferences.forceReplyInThread = true;
    await startTestBridge(h);
    await h.channel.handlers.message?.({ ...message({ messageId: 'om_existing', rootId: 'om_root', parentId: 'om_root', threadId: 'omt_existing', content: '继续' }), chatType: 'p2p' });
    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.sent).toHaveLength(0);
    expect(h.channel.streams[0]?.options).toMatchObject({ replyInThread: true });
  });

  it.each(['group', 'p2p'] as const)('resumes the initial %s run inside the new thread', async (chatType) => {
    const h = await createHarness({ chatMode: 'group', rawThreadIds: { om_sent_1: 'omt_new' } });
    h.profileConfig.preferences.forceReplyInThread = true;
    h.agent.setEvents([
      [{ type: 'system', sessionId: 'sess_new' }, { type: 'text', delta: '好' }, { type: 'done', sessionId: 'sess_new', terminationReason: 'normal' }],
      [{ type: 'text', delta: '继续' }, { type: 'done', sessionId: 'sess_new', terminationReason: 'normal' }],
    ]);
    await startTestBridge(h);
    await h.channel.handlers.message?.({ ...message({ messageId: 'om_start', rootId: 'om_start', parentId: 'om_start', content: '@Bridge 开始' }), chatType });
    await waitFor(() => h.sessions.getRaw('oc_topic_chat:omt_new')?.sessionId === 'sess_new');
    await h.channel.handlers.message?.({ ...message({ messageId: 'om_next', rootId: 'om_start', parentId: 'om_start', threadId: 'omt_new', content: '@Bridge 继续' }), chatType });
    await waitFor(() => h.agent.runOptions.length === 2);
    expect(h.agent.runOptions[1]?.sessionId).toBe('sess_new');
    expect(h.channel.sent).toHaveLength(1);
  });

  it('runs separate private threads concurrently while retaining private chat mode', async () => {
    const h = await createHarness({ chatMode: 'group', pause: true, agentEvents: [
      { type: 'text', delta: '进行中' },
      { type: 'done', terminationReason: 'normal' },
    ] });
    await startTestBridge(h);
    const privateMessage = (messageId: string, threadId: string) => ({
      ...message({ messageId, rootId: messageId, parentId: messageId, threadId, content: messageId }),
      chatType: 'p2p' as const,
    });
    try {
      await h.channel.handlers.message?.(privateMessage('om_first', 'omt_first'));
      await waitFor(() => h.agent.runs.length === 1);
      await h.channel.handlers.message?.(privateMessage('om_second', 'omt_second'));
      await waitFor(() => h.agent.runs.length === 2);
      expect(h.agent.runOptions[0]?.prompt).toContain('"chatType":"p2p"');
      expect(h.agent.runOptions[1]?.prompt).toContain('"threadId":"omt_second"');
    } finally {
      h.agent.runs[0]?.release();
    }
  });

  it('keeps a private message with a thread id in private chat mode', async () => {
    const h = await createHarness({ chatMode: 'group', agentEvents: [
      { type: 'text', delta: '好的' },
      { type: 'done', terminationReason: 'normal' },
    ] });
    await startTestBridge(h);
    await h.channel.handlers.message?.({
      ...message({ messageId: 'om_dm', rootId: 'om_root', parentId: 'om_root', threadId: 'omt_dm', content: '你好' }),
      chatType: 'p2p',
    });
    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.streams[0]?.options).not.toHaveProperty('replyInThread');
    expect(h.agent.runOptions[0]?.prompt).toContain('"chatType":"p2p"');
    expect(h.agent.runOptions[0]?.prompt).not.toContain('<chat_context>');
  });

  it('does not quote the topic root when a user directly mentions the bot inside the topic', async () => {
    const h = await createHarness();

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_direct_at',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_topic',
        content: '@Bridge 继续说一下',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions).toHaveLength(1);
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('"threadId":"omt_topic"');
    expect(prompt).not.toContain('<quoted_messages>');
    expect(prompt).not.toContain('topic root content');
    expect(h.channel.fetchRawMessage).not.toHaveBeenCalled();
  });

  it('treats messages with threadId as topic messages even when chat mode cache says group', async () => {
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_converted_topic',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_converted_topic',
        content: '@Bridge 继续说一下',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('"threadId":"omt_converted_topic"');
    expect(prompt).not.toContain('<quoted_messages>');
    expect(h.channel.fetchRawMessage).not.toHaveBeenCalled();
    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.streams[0]?.options).toMatchObject({
      replyTo: 'om_converted_topic',
      replyInThread: true,
    });
  });

  it('backfills a missing threadId in topic groups so the reply threads into the topic', async () => {
    // Feishu drops thread_id on a chunk of topic-group events (notably the
    // message that opens a topic). getChatMode still reports 'topic', so we
    // recover the thread_id from the raw message instead of letting the reply
    // escape into a brand-new topic.
    const h = await createHarness({
      chatMode: 'topic',
      rawThreadIds: { om_topic_start: 'omt_backfilled' },
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_topic_start',
        rootId: 'om_topic_start',
        parentId: 'om_topic_start',
        // no threadId on the event
        content: '@Bridge 开个新话题',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith('om_topic_start');
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('"threadId":"omt_backfilled"');

    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.streams[0]?.options).toMatchObject({
      replyTo: 'om_topic_start',
      replyInThread: true,
    });
  });

  it('does not thread the reply when a topic-group event has no recoverable threadId', async () => {
    // Backfill lookup returns nothing → degrade gracefully to chat-level
    // routing rather than crashing or blocking the run.
    const h = await createHarness({
      chatMode: 'topic',
      agentEvents: [
        { type: 'text', delta: '好的' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_no_thread',
        rootId: 'om_no_thread',
        parentId: 'om_no_thread',
        content: '@Bridge 无线程',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith('om_no_thread');
    await waitFor(() => h.channel.streams.length === 1);
    expect(h.channel.streams[0]?.options).not.toMatchObject({ replyInThread: true });
  });

  it('pulls in the topic upstream messages when first engaged in a topic', async () => {
    // The topic root holds the real question and never @-mentioned the bot; the
    // bot only gets pulled in by a later "@Bridge 看下这个" reply. On a fresh
    // topic session we fetch the thread so the agent isn't blind to the root.
    const h = await createHarness({
      chatMode: 'topic',
      threadMessages: [
        {
          message_id: 'om_topic_root',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: 'the real upstream question' }) },
          sender: { id: 'ou_asker', sender_type: 'user' },
          create_time: '1760000000000',
          thread_id: 'omt_topic',
        },
        {
          // the triggering message itself — must be excluded, not echoed back
          message_id: 'om_at_in_topic',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '@Bridge 看下这个' }) },
          sender: { id: 'ou_user', sender_type: 'user' },
          create_time: '1760000001000',
          thread_id: 'omt_topic',
        },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_at_in_topic',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_topic',
        content: '@Bridge 看下这个',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.rawClient.im.v1.message.list).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          container_id_type: 'thread',
          container_id: 'omt_topic',
          // Without this, Feishu returns the v1-canonical fallback body for
          // CardKit 2.0 cards instead of the real schema-2.0 DSL (issue #213).
          card_msg_content_type: 'user_card_content',
        }),
      }),
    );
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('<chat_context>');
    expect(prompt).toContain('"window":"topic_history"');
    expect(prompt).toContain('the real upstream question');
    // The triggering message is in the thread list too — it must be excluded so
    // it isn't duplicated inside chat_context.
    const topicBlock = prompt.slice(prompt.indexOf('<chat_context>'), prompt.indexOf('</chat_context>'));
    expect(topicBlock).not.toContain('om_at_in_topic');
  });

  it('reads the main timeline before a topic that the mention itself opened', async () => {
    // A card lands on the main timeline, then "@Bridge @OtherBot 怎么说" is posted
    // as its own message. The other bot replies in thread first, so the bridge
    // sees a topic whose root is the mention — the topic itself holds nothing
    // to go on; the question is the card just above it.
    const h = await createHarness({
      chatMode: 'group',
      threadMessages: [
        textItem('om_at_root', 'ou_user', 1760000014000, '@Bridge @OtherBot 怎么说'),
      ],
      chatMessages: [
        textItem('om_old', 'ou_asker', 1760000014000 - 2 * 60 * 60_000, 'yesterday small talk'),
        textItem('om_card', 'ou_user', 1760000000000, 'Problems with telemetry: 充放电能量不累计'),
        textItem('om_at_root', 'ou_user', 1760000014000, '@Bridge @OtherBot 怎么说'),
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_at_root',
        rootId: 'om_at_root',
        parentId: 'om_at_root',
        threadId: 'omt_opened',
        content: '@Bridge @OtherBot 怎么说',
        createTime: 1760000014000,
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.rawClient.im.v1.message.list).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ container_id_type: 'thread', container_id: 'omt_opened' }),
      }),
    );
    expect(h.channel.rawClient.im.v1.message.list).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ container_id_type: 'chat', container_id: 'oc_topic_chat' }),
      }),
    );
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    const block = prompt.slice(prompt.indexOf('<chat_context>'), prompt.indexOf('</chat_context>'));
    expect(block).toContain('"scope":"topic"');
    expect(block).toContain('"leadIn"');
    expect(block).toContain('充放电能量不累计');
    expect(block).not.toContain('yesterday small talk');
    expect(block).not.toContain('om_at_root');
  });

  it('keeps the quote when a quote-reply to a main-timeline message becomes a topic', async () => {
    // The real 2026-12-03 shape: a card on the main timeline, then a quote-reply
    // "@Bridge @OtherBot 怎么说" to it. Another bot answers in thread, so the
    // quote-reply becomes a thread root whose root_id / parent_id still point
    // at the card — outside the thread. That pointer is a quote, not topic
    // structure, and the card must reach the agent.
    const h = await createHarness({
      chatMode: 'group',
      quotedMessages: { om_card: 'Problems with telemetry: 充放电能量不累计' },
      threadMessages: [textItem('om_quote_at', 'ou_user', 1760000014000, '@Bridge @OtherBot 怎么说')],
      chatMessages: [
        textItem('om_card', 'ou_user', 1760000000000, 'Problems with telemetry: 充放电能量不累计'),
        textItem('om_quote_at', 'ou_user', 1760000014000, '@Bridge @OtherBot 怎么说'),
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_quote_at',
        rootId: 'om_card',
        parentId: 'om_card',
        threadId: 'omt_opened',
        content: '@Bridge @OtherBot 怎么说',
        createTime: 1760000014000,
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith('om_card', expect.anything());
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    const quoteBlock = prompt.slice(prompt.indexOf('<quoted_messages>'), prompt.indexOf('</quoted_messages>'));
    expect(quoteBlock).toContain('充放电能量不累计');
    // Quoted already — not repeated in the lead-in.
    const block = prompt.slice(prompt.indexOf('<chat_context>'), prompt.indexOf('</chat_context>'));
    expect(block).not.toContain('om_card');
  });

  it('does not read the main timeline when the topic already has its own history', async () => {
    const h = await createHarness({
      chatMode: 'topic',
      threadMessages: [
        textItem('om_topic_root', 'ou_asker', 1760000000000, 'the real upstream question'),
        textItem('om_at_in_topic', 'ou_user', 1760000001000, '@Bridge 看下这个'),
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_at_in_topic',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_topic',
        content: '@Bridge 看下这个',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.rawClient.im.v1.message.list).not.toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ container_id_type: 'chat' }) }),
    );
    expect(h.agent.runOptions[0]?.prompt ?? '').not.toContain('"leadIn"');
  });

  it('catches up on what the topic said since the last run, leaving out its own replies', async () => {
    // Between two @-mentions the bot receives nothing, so a colleague's
    // follow-up in the topic would be invisible. The second run reads back
    // only what came after the first one — the bot's own reply is already in
    // the session, and so is everything before the cursor.
    const threadMessages: Array<Record<string, unknown>> = [
      textItem('om_topic_root', 'ou_asker', 1760000000000, 'the real upstream question'),
    ];
    const h = await createHarness({ chatMode: 'topic', threadMessages });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_first_at',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_topic',
        content: '@Bridge 看下这个',
        createTime: 1760000001000,
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 80));

    threadMessages.push(
      textItem('om_first_at', 'ou_user', 1760000001000, '@Bridge 看下这个'),
      { ...textItem('om_bot_reply', 'cli_test', 1760000002000, 'bot answer'), sender: { id: 'cli_test', sender_type: 'app' } },
      textItem('om_colleague', 'ou_colleague', 1760000003000, 'colleague follow-up without at'),
      textItem('om_second_at', 'ou_user', 1760000004000, '@Bridge 他说的对吗'),
    );
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_second_at',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_topic',
        content: '@Bridge 他说的对吗',
        createTime: 1760000004000,
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 2);

    const prompt = h.agent.runOptions[1]?.prompt ?? '';
    const block = prompt.slice(prompt.indexOf('<chat_context>'), prompt.indexOf('</chat_context>'));
    expect(block).toContain('"window":"catch_up"');
    expect(block).toContain('colleague follow-up without at');
    expect(block).not.toContain('the real upstream question');
    expect(block).not.toContain('bot answer');
    expect(block).not.toContain('om_second_at');
  });

  it('reads the group timeline back on the first mention in a regular group', async () => {
    const h = await createHarness({
      chatMode: 'group',
      threadMessages: [
        textItem('om_earlier', 'ou_asker', 1760000000000, 'prod is throwing 500s since noon'),
        textItem('om_group_at', 'ou_user', 1760000001000, '@Bridge 看下上面这个'),
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_group_at',
        rootId: 'om_group_at',
        parentId: 'om_group_at',
        content: '@Bridge 看下上面这个',
        createTime: 1760000001000,
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.rawClient.im.v1.message.list).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          container_id_type: 'chat',
          container_id: 'oc_topic_chat',
          start_time: expect.any(String),
          end_time: '1760000001',
        }),
      }),
    );
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    const block = prompt.slice(prompt.indexOf('<chat_context>'), prompt.indexOf('</chat_context>'));
    expect(block).toContain('"scope":"group"');
    expect(block).toContain('"window":"recent"');
    expect(block).toContain('prod is throwing 500s since noon');
    expect(block).not.toContain('om_group_at');
  });

  it('does not fetch topic context when the topic session already exists', async () => {
    // A prior session for this topic scope means the history is already in the
    // resumed conversation — no need to re-fetch and re-inject it every turn.
    const h = await createHarness({
      chatMode: 'topic',
      threadMessages: [
        {
          message_id: 'om_topic_root',
          msg_type: 'text',
          body: { content: JSON.stringify({ text: 'the real upstream question' }) },
          sender: { id: 'ou_asker', sender_type: 'user' },
          create_time: '1760000000000',
          thread_id: 'omt_existing',
        },
      ],
    });
    // Seed a session for the topic scope so it looks already-engaged.
    h.sessions.set('oc_topic_chat:omt_existing', 'sess_existing', await realpath(h.tmp.workspace));

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_followup',
        rootId: 'om_topic_root',
        parentId: 'om_topic_root',
        threadId: 'omt_existing',
        content: '@Bridge 接着说',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.channel.rawClient.im.v1.message.list).not.toHaveBeenCalled();
    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).not.toContain('<chat_context>');
  });

  it('opens the progress card at once and recalls it when a Claude run produces no content', async () => {
    // Claude's progress card opens as soon as the run starts, so a run busy
    // with (hidden) tool calls still shows its card and stop button. A run
    // that ends with nothing to show — e.g. a skill already posted its own
    // result and the answer is [[NO_REPLY]] — has that card recalled.
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [{ type: 'done', terminationReason: 'normal' }],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_empty', rootId: 'om_empty', parentId: 'om_empty', content: '@Bridge ping' }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);
    await waitFor(() => h.channel.recallMessage.mock.calls.length === 1);

    expect(h.channel.streams).toHaveLength(1);
    expect(h.channel.sent).toHaveLength(0);
  });

  it('does not recall when the agent produced real content', async () => {
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '这是真正的回答' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_real', rootId: 'om_real', parentId: 'om_real', content: '@Bridge 问题' }),
    );
    await waitFor(() => h.channel.streams.length === 1);
    // give any (erroneous) recall a chance to fire before asserting it didn't
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(h.channel.recallMessage).not.toHaveBeenCalled();
  });

  it('skips a group message that does not mention the bot (requireMention default)', async () => {
    const h = await createHarness({ chatMode: 'group' });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_no_at',
        rootId: 'om_no_at',
        parentId: 'om_no_at',
        content: '@同事 这里的帖子哪些是我们做的',
        mentionedBot: false,
      }),
    );
    // no run should start; give the pipeline a moment to (not) act
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.channel.streams).toHaveLength(0);
    expect(h.channel.recallMessage).not.toHaveBeenCalled();
  });

  it('keeps regular group reply quotes as quoted context', async () => {
    const h = await createHarness({
      chatMode: 'group',
      quotedMessages: {
        om_quote_target: 'regular quoted content',
      },
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_group_reply',
        rootId: 'om_quote_target',
        parentId: 'om_quote_target',
        content: '@Bridge 看这条',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('<quoted_messages>');
    expect(prompt).toContain('regular quoted content');
    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith(
      'om_quote_target',
      expect.objectContaining({ cardContentType: 'user_card_content' }),
    );
  });

  it('keeps non-root reply quotes in topic chats', async () => {
    const h = await createHarness({
      quotedMessages: {
        om_topic_parent: 'topic parent content',
      },
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_topic_reply',
        rootId: 'om_topic_root',
        parentId: 'om_topic_parent',
        threadId: 'omt_topic',
        content: '@Bridge 看父消息',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    const prompt = h.agent.runOptions[0]?.prompt ?? '';
    expect(prompt).toContain('<quoted_messages>');
    expect(prompt).toContain('topic parent content');
    expect(h.channel.fetchRawMessage).toHaveBeenCalledWith(
      'om_topic_parent',
      expect.objectContaining({ cardContentType: 'user_card_content' }),
    );
  });
});

describe('long-run notice', () => {
  it('@-mentions the requester when a group run finishes after the threshold', async () => {
    // The reply card was created when the run started and is edited in place,
    // which Feishu doesn't push. Opening that card is where the clock jumps
    // past the threshold, so the run ends "long" and owes a pushing notice.
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs);
    cleanups.push(async () => clock.mockRestore());
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '查完了' },
        { type: 'done', terminationReason: 'normal' },
      ],
      onStream: () => {
        offsetMs = 6 * 60_000;
      },
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_long',
        rootId: 'om_long',
        parentId: 'om_long',
        content: '@Bridge 查一下',
        senderType: 'user',
      }),
    );
    // Not waitFor: its deadline is read from the clock this test moves.
    for (let i = 0; i < 100 && h.channel.sent.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    clock.mockRestore();

    expect(h.channel.sent).toHaveLength(1);
    const notice = h.channel.sent[0];
    expect((notice?.content as { text?: string }).text).toContain('任务完成');
    expect((notice?.content as { text?: string }).text).toContain('6 分钟');
    expect(notice?.options).toMatchObject({
      replyTo: 'om_long',
      mentions: [{ openId: 'ou_user', name: 'User' }],
    });
  });

  it('stays quiet when the run is short', async () => {
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '好' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_short', rootId: 'om_short', parentId: 'om_short', content: '@Bridge ping', senderType: 'user' }),
    );
    await waitFor(() => h.channel.streams.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.channel.sent).toHaveLength(0);
  });
});

describe('bot overload (过载保护)', () => {
  const tight: QuotaReading = { windows: [{ label: '本周', usedPercent: 95 }] };

  async function overloadHarness() {
    const h = await createHarness({
      chatMode: 'group',
      agentEvents: [
        { type: 'text', delta: '好' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });
    h.profileConfig.preferences.botOverload = {
      chats: ['oc_topic_chat'],
      botOwners: [{ name: 'Other', ids: ['ou_other_bot'], owner: 'ou_other_owner' }],
    };
    await startTestBridge(h);
    return h;
  }

  const fromBot = (messageId: string) =>
    message({ messageId, rootId: messageId, parentId: messageId, content: '@Bridge 帮我查一下', senderType: 'app', senderId: 'ou_other_bot' });

  it("answers another bot's question with an overload card and no run while the quota is tight", async () => {
    quotaMock.reading = tight;
    const h = await overloadHarness();

    await h.channel.handlers.message?.(fromBot('om_bot_1'));
    await waitFor(() => h.channel.sent.length === 1);

    const sent = h.channel.sent[0]!;
    const card = JSON.stringify((sent.content as { card?: unknown }).card);
    expect(card).toContain('算力过载');
    expect(card).toContain('<at id=ou_other_owner></at> @ALL');
    expect(card).not.toContain('<at id=all>');
    expect(card).not.toContain('<at id=ou_other_bot>');
    expect(sent.options).toMatchObject({ replyTo: 'om_bot_1' });
    expect(h.agent.runOptions).toHaveLength(0);

    // Inside the cooldown the next bot question is dropped without another card.
    await h.channel.handlers.message?.(fromBot('om_bot_2'));
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(h.channel.sent).toHaveLength(1);
    expect(h.agent.runOptions).toHaveLength(0);
  });

  it('still answers people while the quota is tight', async () => {
    quotaMock.reading = tight;
    const h = await overloadHarness();

    await h.channel.handlers.message?.(
      message({ messageId: 'om_human', rootId: 'om_human', parentId: 'om_human', content: '@Bridge ping', senderType: 'user' }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(h.channel.sent.some((m) => JSON.stringify(m.content).includes('算力过载'))).toBe(false);
  });

  it('answers bots when the quota cannot be read', async () => {
    const h = await overloadHarness();

    await h.channel.handlers.message?.(fromBot('om_bot_unknown'));
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(h.channel.sent.some((m) => JSON.stringify(m.content).includes('算力过载'))).toBe(false);
  });
});

describe('merge_forward fetch failure', () => {
  it('skips the run and hints the user when the SDK could not fetch a merge_forward', async () => {
    // @larksuite/channel >= 0.4.1 normalizes an un-fetchable merge_forward to
    // the fetch_failed sentinel. Feeding it to the agent would look like an
    // empty forward, so intake must reply a recoverable hint and start no run.
    const h = await createHarness({ chatMode: 'group' });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_forward_failed',
        rootId: 'om_forward_failed',
        parentId: 'om_forward_failed',
        content: '<forwarded_messages status="fetch_failed"/>',
        rawContentType: 'merge_forward',
      }),
    );
    await waitFor(() => h.channel.sent.length === 1);

    expect(h.agent.runOptions).toHaveLength(0);
    expect(h.channel.streams).toHaveLength(0);
    const hint = h.channel.sent.at(-1);
    expect(hint?.options).toMatchObject({ replyTo: 'om_forward_failed' });
    expect((hint?.content as { text?: string }).text).toContain('重新转发');
  });

  it('still runs when a merge_forward was genuinely empty (not a fetch failure)', async () => {
    const h = await createHarness({ chatMode: 'group' });

    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_forward_empty',
        rootId: 'om_forward_empty',
        parentId: 'om_forward_empty',
        content: '<forwarded_messages/>',
        rawContentType: 'merge_forward',
      }),
    );
    await waitFor(() => h.agent.runOptions.length === 1);

    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.channel.sent).toHaveLength(0);
  });
});

async function createHarness(options: {
  chatMode?: 'group' | 'topic';
  pause?: boolean;
  quotedMessages?: Record<string, string>;
  rawThreadIds?: Record<string, string>;
  threadMessages?: Array<Record<string, unknown>>;
  chatMessages?: Array<Record<string, unknown>>;
  agentEvents?: AgentEvent[];
  onStream?: () => void;
} = {}):Promise<{
  tmp: TmpProfile;
  channel: FakeLarkChannel & { handlers: MessageHandlerMap };
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  controls: ReturnType<typeof createControls>;
}> {
  const tmp = await createTmpProfile('topic-quote-');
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
      allowedChats: ['oc_topic_chat'],
      allowedUsers: ['ou_user'],
    },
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
    events: options.agentEvents ?? [{ type: 'done', terminationReason: 'normal' }],
    ...(options.pause ? { pause: { afterEvents: 1 } } : {}),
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
}): Promise<void> {
  const bridge = await startChannel({
    cfg: h.profileConfig,
    agent: h.agent,
    sessions: h.sessions,
    workspaces: h.workspaces,
    controls: h.controls,
  });
  cleanups.push(() => bridge.disconnect());
}

function createFakeLarkChannel(options: {
  chatMode?: 'group' | 'topic';
  quotedMessages?: Record<string, string>;
  rawThreadIds?: Record<string, string>;
  threadMessages?: Array<Record<string, unknown>>;
  /** Main-timeline items for chat-container reads; defaults to `threadMessages`. */
  chatMessages?: Array<Record<string, unknown>>;
  onStream?: () => void;
} = {}):FakeLarkChannel & { handlers: MessageHandlerMap } {
  const handlers: MessageHandlerMap = {};
  const sent: Array<{ chatId: string; content: unknown; options: unknown }> = [];
  const streams: Array<{ chatId: string; options: unknown }> = [];
  const chatMode = options.chatMode ?? 'topic';
  const quotedMessages = options.quotedMessages ?? {
    om_topic_root: 'topic root content',
  };
  const rawThreadIds = options.rawThreadIds ?? {};
  const threadMessages = options.threadMessages ?? [];
  const chatMessages = options.chatMessages ?? threadMessages;
  const onStream = options.onStream;
  return {
    handlers,
    sent,
    streams,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      im: {
        v1: {
          message: {
            list: vi.fn(async (req?: { params?: { container_id_type?: string } }) => ({
              data: {
                items: req?.params?.container_id_type === 'chat' ? chatMessages : threadMessages,
                has_more: false,
              },
            })),
          },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'reaction_1' } })),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    getAppInfo: vi.fn(async () => ({ ownerId: 'ou_owner' })),
    listChats: vi.fn(async () => []),
    fetchRawMessage: vi.fn(async (messageId: string) => [
      {
        message_id: messageId,
        msg_type: 'text',
        body: {
          content: JSON.stringify({
            text: quotedMessages[messageId] ?? 'quoted content',
          }),
        },
        create_time: '1760000000000',
        sender: { id: 'ou_quote_sender' },
        ...(rawThreadIds[messageId] ? { thread_id: rawThreadIds[messageId] } : {}),
      },
    ]),
    on(nextHandlers) {
      Object.assign(handlers, nextHandlers);
    },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return chatMode;
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(chatId, content, options) {
      sent.push({ chatId, content, options });
      return { messageId: `om_sent_${sent.length}` };
    },
    async stream(chatId, input, options) {
      streams.push({ chatId, options });
      onStream?.();
      if (isMarkdownStreamInput(input)) {
        await input.markdown({ setContent: async () => {} });
      }
      return { messageId: `om_stream_${streams.length}` };
    },
    recallMessage: vi.fn(async () => {}),
    editMessage: vi.fn(async () => {}),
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
  rootId: string;
  parentId: string;
  threadId?: string;
  content: string;
  rawContentType?: string;
  mentionedBot?: boolean;
  mentions?: Array<{ key: string; openId: string; name: string; isBot: boolean }>;
  createTime?: number;
  senderType?: 'user' | 'app';
  senderId?: string;
}): NormalizedMessage {
  const mentionedBot = input.mentionedBot ?? true;
  return {
    messageId: input.messageId,
    chatId: 'oc_topic_chat',
    chatType: 'group',
    senderId: input.senderId ?? 'ou_user',
    senderName: 'User',
    content: input.content,
    rawContentType: input.rawContentType ?? 'text',
    resources: [],
    mentions:
      input.mentions ??
      (mentionedBot
        ? [{ key: '@_user_1', openId: 'ou_bot', name: 'Bridge', isBot: true }]
        : [{ key: '@_user_1', openId: 'ou_human', name: '同事', isBot: false }]),
    mentionAll: false,
    mentionedBot,
    rootId: input.rootId,
    parentId: input.parentId,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    replyToMessageId: input.parentId,
    createTime: input.createTime ?? 1760000001000,
    ...(input.senderType
      ? { raw: { sender: { sender_type: input.senderType, sender_id: { open_id: input.senderId ?? 'ou_user' } } } }
      : {}),
  } as unknown as NormalizedMessage;
}

function textItem(messageId: string, senderId: string, createTime: number, text: string): Record<string, unknown> {
  return {
    message_id: messageId,
    msg_type: 'text',
    body: { content: JSON.stringify({ text }) },
    sender: { id: senderId, sender_type: 'user' },
    create_time: String(createTime),
  };
}

interface MarkdownStreamInput {
  markdown(ctrl: { setContent(markdown: string): Promise<void> }): Promise<void> | void;
}

function isMarkdownStreamInput(input: unknown): input is MarkdownStreamInput {
  return Boolean(input && typeof input === 'object' && 'markdown' in input);
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
