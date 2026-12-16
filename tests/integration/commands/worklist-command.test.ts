import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { tryHandleCommand, type CommandContext, type Controls } from '../../../src/commands/index.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { WorklistStore } from '../../../src/knowledge/worklist.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createFakeAgent } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function createHarness() {
  const tmp = await createTmpProfile('worklist-command-');
  const channel = createFakeChannel();
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'app-id', secret: 'secret', tenant: 'feishu' } },
    access: { admins: ['ou-admin'], allowedUsers: ['ou-member'] },
  });
  profileConfig.workspaces.default = tmp.workspace;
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
  } as unknown as Controls;
  // `/worklist` reads the list from the profile directory next to the config.
  const store = WorklistStore.forProfile(join(tmp.root, 'profiles', 'claude'));

  const run = (content: string, senderId = 'ou-admin', chatId = 'oc_chat'): Promise<boolean> =>
    tryHandleCommand({
      channel: channel as unknown as CommandContext['channel'],
      msg: {
        messageId: `om-${Math.random().toString(16).slice(2)}`,
        chatId,
        chatType: 'group',
        senderId,
        senderName: 'User',
        content,
        resources: [],
        mentions: [],
        mentionedBot: false,
      } as unknown as NormalizedMessage,
      scope: chatId,
      chatMode: 'group',
      sessions,
      workspaces,
      agent: createFakeAgent(),
      activeRuns: new ActiveRuns(),
      controls,
    });

  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return { channel, store, run };
}

function lastText(channel: FakeChannel): string {
  return JSON.stringify(channel.sent.at(-1)?.content ?? {});
}

describe('/worklist (IM-05)', () => {
  it("shows the chat's list to anyone allowed in the chat", async () => {
    const h = await createHarness();
    expect(await h.run('/worklist', 'ou-member')).toBe(true);
    expect(lastText(h.channel)).toContain('在办清单是空的');

    const { item } = await h.store.add('oc_chat', { text: '迁移 EU 日报 — 等王五确认', owner: '张三' });
    await h.store.add('oc_other', { text: '别的群的事' });
    await h.run('/worklist', 'ou-member');
    const shown = lastText(h.channel);
    expect(shown).toContain('（1/8）');
    expect(shown).toContain(`[${item.id}] 迁移 EU 日报 — 等王五确认（张三`);
    expect(shown).not.toContain('别的群的事');
  });

  it('keeps removing and clearing to admins', async () => {
    const h = await createHarness();
    const { item } = await h.store.add('oc_chat', { text: '事项一' });
    await h.store.add('oc_chat', { text: '事项二' });

    await h.run(`/worklist done ${item.id}`, 'ou-member');
    expect(lastText(h.channel)).toContain('仅管理员可用');
    await h.run('/worklist clear', 'ou-member');
    expect(lastText(h.channel)).toContain('仅管理员可用');
    expect(await h.store.list('oc_chat')).toHaveLength(2);

    await h.run(`/worklist done ${item.id}`, 'ou-admin');
    expect(lastText(h.channel)).toContain('已移除：事项一');
    await h.run('/worklist done beef', 'ou-admin');
    expect(lastText(h.channel)).toContain('❌ 在办清单里没有 beef');
    await h.run('/worklist clear', 'ou-owner');
    expect(lastText(h.channel)).toContain('已清空本会话的在办清单（1 条）');
    expect(await h.store.list('oc_chat')).toEqual([]);
  });

  it('prints help for an unknown subcommand', async () => {
    const h = await createHarness();
    await h.run('/worklist what', 'ou-member');
    expect(lastText(h.channel)).toContain('/worklist done <id>');
  });
});
