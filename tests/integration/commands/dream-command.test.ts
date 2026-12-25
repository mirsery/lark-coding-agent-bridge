import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { tryHandleCommand, type CommandContext, type Controls } from '../../../src/commands/index.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { DREAM_DEFAULTS } from '../../../src/config/schema.js';
import type { DreamRun } from '../../../src/dream/state.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createFakeAgent } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const RUN: DreamRun = {
  id: '20261013-120000-abcd',
  status: 'succeeded',
  actorId: 'ou-admin',
  startedAt: 1,
  endedAt: 2,
  note: '1 个范围、1 个会话',
  sessions: 1,
  scopes: 1,
  exchanges: 2,
  memoryItems: 2,
  skillItems: 0,
  rejected: 0,
  deferred: [],
  targets: [{ repo: 'knowledge', label: '知识库', branch: 'dream/x', phase: 'pr-created', items: 2, prUrl: 'https://github.com/acme/k/pull/7', prNumber: 7 }],
};

async function createHarness(opts: { autoOn?: boolean } = {}) {
  const autoOn = opts.autoOn ?? false;
  const tmp = await createTmpProfile('dream-command-');
  const channel = createFakeChannel();
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'app-id', secret: 'secret', tenant: 'feishu' } },
    access: { admins: ['ou-admin'], allowedUsers: ['ou-member'] },
  });
  profileConfig.workspaces.default = tmp.workspace;
  let finish: ((run: DreamRun) => void) | undefined;
  const startRefresh = vi.fn(async () => {});
  const dream = {
    status: vi.fn(async () => ({
      enabled: true,
      settings: DREAM_DEFAULTS,
      agent: 'Claude Code',
      targets: { knowledge: { url: 'git@github.com:acme/k.git' }, skills: { problem: '没有配置 skill 库（/skills lib add）' } },
      runs: [RUN],
      openedPrs: 1,
      pendingDrafts: 0,
      trackedSessions: 3,
      auto: {
        enabled: autoOn,
        settings: DREAM_DEFAULTS.auto,
        ledger: {
          consecutiveFailures: 0,
          lastCheck: { at: 3, block: 'backlog', reason: '待审积压：还有 1 个梦境 Draft PR 没合并或关闭（上限 1），暂停自动整理' },
        },
      },
    })),
    start: vi.fn(async (_actor: unknown, onFinish?: (run: DreamRun) => void) => {
      finish = onFinish;
      return { run: { ...RUN, status: 'queued' as const } };
    }),
    cancel: vi.fn(() => true),
    pullRequests: vi.fn(async () => [{ run: RUN, target: RUN.targets[0]!, state: '待审核（草稿）' }]),
    diff: vi.fn(async () => ({ id: RUN.id, parts: [{ label: '知识库', diff: '+ - [abc123] 一条\n```' }] })),
    revert: vi.fn(async (id: string) =>
      id === RUN.id
        ? { id, results: [{ label: '知识库', prUrl: 'https://github.com/acme/k/pull/9', note: '撤销 Draft PR 已开' }] }
        : { error: `没有批次 \`${id}\`。` },
    ),
    sendReviewCard: vi.fn(async (send: (card: object) => Promise<unknown>) => {
      await send({ schema: '2.0', review: true });
      return 1;
    }),
    importReviews: vi.fn(async () => ({ added: 2, known: 1, skipped: 1 })),
    decideReview: vi.fn(async (hash: string) =>
      hash === 'a1b2c3'
        ? { item: {}, card: { schema: '2.0', decided: hash }, note: '已提交到 https://github.com/acme/k/pull/7' }
        : { error: '没有找到标记' },
    ),
    sendMergeCards: vi.fn(async (): Promise<{ sent: number; error?: string }> => ({ sent: 0 })),
    refreshCalls: startRefresh,
    mergeReviewCard: vi.fn(async (req: { prNumber: number; send: (card: object) => Promise<unknown> }) => {
      if (req.prNumber === 8) {
        await req.send({ schema: '2.0', fresh: true });
        return { error: 'PR 在卡片发出后有了新提交，已重新发卡', card: { schema: '2.0', superseded: true }, resent: true };
      }
      return {
        merged: true,
        card: { schema: '2.0', merged: req.prNumber },
        prUrl: 'https://github.com/acme/k/pull/7',
        mergeCommit: 'c0ffee0123',
        startRefresh,
      };
    }),
    holdReviewCard: vi.fn((_messageId: string, prNumber: number) => ({ card: { schema: '2.0', held: prNumber } })),
    retryRefresh: vi.fn((_messageId: string, prNumber: number) =>
      prNumber === 9
        ? { error: '正在刷新，卡片会随进度更新。', running: true }
        : prNumber === 8
          ? { error: '刷新的每一步都已完成，没有要重试的。' }
          : { card: { schema: '2.0', retrying: prNumber }, startRefresh },
    ),
  };
  const updateCard = vi.fn(async (_messageId: string, _card: object) => {});
  (channel as unknown as { updateCard: typeof updateCard }).updateCard = updateCard;
  const controls = {
    profile: 'claude',
    profileConfig,
    botOwnerId: 'ou-owner',
    ownerRefreshState: 'ok',
    async refreshOwner() {},
    restart: vi.fn(async () => {}),
    exit: vi.fn(async () => {}),
    configPath: join(tmp.root, 'config.json'),
    cfg: profileConfig,
    processId: 'proc-1',
    dream,
  } as unknown as Controls;

  const run = (
    content: string,
    opts: { senderId?: string; chatType?: 'p2p' | 'group'; fromCardAction?: boolean; messageId?: string } = {},
  ): Promise<boolean> => {
    const chatType = opts.chatType ?? 'p2p';
    return tryHandleCommand({
      channel: channel as unknown as CommandContext['channel'],
      msg: {
        messageId: opts.messageId ?? `om-${Math.random().toString(16).slice(2)}`,
        chatId: 'chat-1',
        chatType,
        senderId: opts.senderId ?? 'ou-admin',
        senderName: 'User',
        content,
        resources: [],
        mentions: [],
        mentionedBot: false,
      } as unknown as NormalizedMessage,
      scope: 'chat-1',
      chatMode: chatType,
      sessions,
      workspaces,
      agent: createFakeAgent(),
      activeRuns: new ActiveRuns(),
      controls,
      ...(opts.fromCardAction ? { fromCardAction: true } : {}),
    });
  };
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return { channel, dream, run, updateCard, finish: (r: DreamRun) => finish?.(r) };
}

function texts(channel: FakeChannel): string {
  return JSON.stringify(channel.sent.map((m) => m.content));
}

describe('/dream', () => {
  it('is for admins only', async () => {
    const h = await createHarness();
    await h.run('/dream run', { senderId: 'ou-member' });
    expect(h.dream.start).not.toHaveBeenCalled();
    expect(h.channel.sent).toHaveLength(1);
  });

  it('only works in a private chat', async () => {
    const h = await createHarness();
    await h.run('/dream', { chatType: 'group' });
    expect(h.dream.status).not.toHaveBeenCalled();
    expect(texts(h.channel)).toContain('私聊');
  });

  it('shows status with targets, counts and links, never draft text', async () => {
    const h = await createHarness();
    await h.run('/dream');
    const out = texts(h.channel);
    expect(out).toContain('梦境整理');
    expect(out).toContain('git@github.com:acme/k.git');
    expect(out).toContain('没有配置 skill 库');
    expect(out).toContain('pull/7');
  });

  it('says whether 自动整理 is on and why it did not run', async () => {
    const off = await createHarness();
    await off.run('/dream');
    expect(texts(off.channel)).toContain('自动整理：未开启');
    const on = await createHarness({ autoOn: true });
    await on.run('/dream');
    const out = texts(on.channel);
    expect(out).toContain('01:00-07:00');
    expect(out).toContain('没跑——待审积压');
  });

  it('reverts a batch through a Draft PR', async () => {
    const h = await createHarness();
    await h.run('/dream revert');
    expect(h.dream.revert).not.toHaveBeenCalled();
    expect(texts(h.channel)).toContain('用法');
    await h.run(`/dream revert ${RUN.id}`);
    expect(h.dream.revert).toHaveBeenCalledWith(RUN.id);
    expect(texts(h.channel)).toContain('pull/9');
    await h.run('/dream revert nope');
    expect(texts(h.channel)).toContain('没有批次');
    await h.run(`/dream revert ${RUN.id}`, { senderId: 'ou-member' });
    expect(h.dream.revert).toHaveBeenCalledTimes(2);
  });

  it('starts a run, reports its outcome once, and cancels', async () => {
    const h = await createHarness();
    await h.run('/dream run');
    expect(h.dream.start).toHaveBeenCalledWith({ id: 'ou-admin', name: 'User' }, expect.any(Function));
    expect(texts(h.channel)).toContain('已开始整理');
    h.finish(RUN);
    await vi.waitFor(() => expect(texts(h.channel)).toContain('Draft PR 已开'));
    await h.run('/dream cancel');
    expect(h.dream.cancel).toHaveBeenCalled();
  });

  it('lists PRs and shows a fenced diff', async () => {
    const h = await createHarness();
    await h.run('/dream prs');
    expect(texts(h.channel)).toContain('待审核（草稿）');
    await h.run(`/dream diff ${RUN.id}`);
    expect(h.dream.diff).toHaveBeenCalledWith(RUN.id);
    const last = texts(h.channel);
    expect(last).toContain('```diff');
    expect(last).toContain("'''");
  });
  it('keeps the confirmation card to the bot owner, not every admin', async () => {
    const h = await createHarness();
    await h.run('/dream review');
    await h.run('/dream review a1b2c3 drop', { fromCardAction: true, messageId: 'om_card' });
    expect(h.dream.sendReviewCard).not.toHaveBeenCalled();
    expect(h.dream.decideReview).not.toHaveBeenCalled();
    expect(texts(h.channel)).toContain('只有 bot 主人');
  });

  it('sends the card, imports old marks and redraws the card a click came from', async () => {
    const h = await createHarness();
    await h.run('/dream review', { senderId: 'ou-owner' });
    expect(h.channel.sent.at(-1)?.content).toEqual({ card: { schema: '2.0', review: true } });
    await h.run('/dream review import', { senderId: 'ou-owner' });
    expect(texts(h.channel)).toContain('导入 2 条，1 条已经在卡片里，1 行看不懂');

    const before = h.channel.sent.length;
    await h.run('/dream review a1b2c3 drop', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(h.dream.decideReview).toHaveBeenCalledWith('a1b2c3', 'drop', { id: 'ou-owner', name: 'User' }, 'om_card');
    expect(h.updateCard).toHaveBeenCalledWith('om_card', { schema: '2.0', decided: 'a1b2c3' });
    expect(h.channel.sent.length).toBe(before);

    await h.run('/dream review ffffff keep', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(texts(h.channel)).toContain('没有找到标记');
    await h.run('/dream review a1b2c3 burn', { senderId: 'ou-owner' });
    expect(h.dream.decideReview).toHaveBeenCalledTimes(2);
    expect(texts(h.channel)).toContain('用法');
  });

  it('merges only on the owner\'s click on the card, never from typed text', async () => {
    const h = await createHarness();
    await h.run('/dream merge 7', { senderId: 'ou-owner' });
    expect(texts(h.channel)).toContain('合并只能在确认卡片上点');
    await h.run('/dream hold 7', { senderId: 'ou-owner' });
    expect(texts(h.channel)).toContain('只能在确认卡片上点');
    await h.run('/dream merge 7', { senderId: 'ou-admin', fromCardAction: true, messageId: 'om_card' });
    expect(texts(h.channel)).toContain('只有 bot 主人能合并');
    await h.run('/dream merge 7', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card', chatType: 'group' });
    await h.run('/dream merge 7; rm -rf', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(texts(h.channel)).toContain('按钮不完整');
    expect(h.dream.mergeReviewCard).not.toHaveBeenCalled();
    expect(h.dream.holdReviewCard).not.toHaveBeenCalled();
    expect(h.updateCard).not.toHaveBeenCalled();
  });

  it('redraws the card the 合并 / 先不合 click came from', async () => {
    const h = await createHarness();
    await h.run('/dream merge 7', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(h.dream.mergeReviewCard).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'om_card', prNumber: 7, actor: { id: 'ou-owner', name: 'User' }, chatId: 'chat-1' }),
    );
    expect(h.updateCard).toHaveBeenLastCalledWith('om_card', { schema: '2.0', merged: 7 });

    // the PR moved on: the old card shows why, a fresh one goes to the same chat
    const before = h.channel.sent.length;
    await h.run('/dream merge 8', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(h.updateCard).toHaveBeenLastCalledWith('om_card', { schema: '2.0', superseded: true });
    expect(h.channel.sent.slice(before).map((item) => item.content)).toContainEqual({ card: { schema: '2.0', fresh: true } });
    expect(texts(h.channel)).toContain('已重新发卡');

    await h.run('/dream hold 7', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(h.dream.holdReviewCard).toHaveBeenCalledWith('om_card', 7);
    expect(h.updateCard).toHaveBeenLastCalledWith('om_card', { schema: '2.0', held: 7 });
  });

  it('retries 合并后刷新 only on the owner\'s click on the card in the private chat', async () => {
    const h = await createHarness();
    await h.run('/dream refresh 7', { senderId: 'ou-owner' });
    expect(texts(h.channel)).toContain('「重试刷新」只能在确认卡片上点');
    await h.run('/dream refresh 7', { senderId: 'ou-admin', fromCardAction: true, messageId: 'om_card' });
    expect(texts(h.channel)).toContain('只有 bot 主人能重试刷新');
    const before = h.channel.sent.length;
    await h.run('/dream refresh 7', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card', chatType: 'group' });
    expect(JSON.stringify(h.channel.sent.slice(before))).toContain('私聊');
    await h.run('/dream refresh x', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(texts(h.channel)).toContain('按钮不完整');
    expect(h.dream.retryRefresh).not.toHaveBeenCalled();
    expect(h.dream.refreshCalls).not.toHaveBeenCalled();
    expect(h.updateCard).not.toHaveBeenCalled();
  });

  it('redraws the card for 重试刷新 before the refresh runs, and says so when one is already running', async () => {
    const h = await createHarness();
    await h.run('/dream refresh 7', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(h.dream.retryRefresh).toHaveBeenCalledWith('om_card', 7);
    expect(h.updateCard).toHaveBeenLastCalledWith('om_card', { schema: '2.0', retrying: 7 });
    expect(h.dream.refreshCalls).toHaveBeenCalledTimes(1);
    expect(h.updateCard.mock.invocationCallOrder[0]!).toBeLessThan(h.dream.refreshCalls.mock.invocationCallOrder[0]!);

    await h.run('/dream refresh 9', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(texts(h.channel)).toContain('正在刷新');
    expect(texts(h.channel)).not.toContain('❌ 正在刷新');
    await h.run('/dream refresh 8', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(texts(h.channel)).toContain('❌ 刷新的每一步都已完成');
    expect(h.dream.refreshCalls).toHaveBeenCalledTimes(1);

    // a merge starts the refresh once its card is up
    await h.run('/dream merge 7', { senderId: 'ou-owner', fromCardAction: true, messageId: 'om_card' });
    expect(h.dream.refreshCalls).toHaveBeenCalledTimes(2);
  });

  it('sends the cards of PRs waiting for a merge when /dream review finds nothing pending', async () => {
    const h = await createHarness();
    h.dream.sendReviewCard.mockImplementation(async () => 0);
    h.dream.sendMergeCards.mockImplementationOnce(async () => ({ sent: 1 }));
    await h.run('/dream review', { senderId: 'ou-owner' });
    expect(h.dream.sendMergeCards).toHaveBeenCalledTimes(1);
    expect(texts(h.channel)).not.toContain('没有待确认的标记');

    h.dream.sendMergeCards.mockImplementationOnce(async () => ({ sent: 0, error: 'gh 超时' }));
    await h.run('/dream review', { senderId: 'ou-owner' });
    expect(texts(h.channel)).toContain('gh 超时');
    expect(texts(h.channel)).not.toContain('没有待确认的标记');

    await h.run('/dream review', { senderId: 'ou-owner' });
    expect(texts(h.channel)).toContain('没有待确认的标记');
  });
});
