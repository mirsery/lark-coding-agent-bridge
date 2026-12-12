import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoResumer } from '../../../src/bot/auto-resume';
import type { NormalizedMessage } from '@larksuite/channel';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { runCommandHandler, tryHandleCommand, type CommandContext, type Controls } from '../../../src/commands/index.js';
import { coffeeLeadInKey, coffeeLeadIns } from '../../../src/commands/coffee-intent.js';
import { createDefaultProfileConfig, type ProfileConfig } from '../../../src/config/profile-schema.js';
import { createRootConfig, loadRootConfig, saveRootConfig } from '../../../src/config/profile-store.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { UsageLedger } from '../../../src/runtime/usage-ledger.js';
import { ApprovalBroker } from '../../../src/runtime/approvals.js';
import { AuditLog } from '../../../src/runtime/audit-log.js';
import { createFakeAgent } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

interface RunOverrides {
  scope?: string;
  senderId?: string;
  chatId?: string;
  chatMode?: CommandContext['chatMode'];
  mentions?: NormalizedMessage['mentions'];
  mentionedBot?: boolean;
}

interface Harness {
  tmp: TmpProfile;
  channel: FakeChannel;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  agent: ReturnType<typeof createFakeAgent>;
  controls: Controls;
  run(content: string, overrides?: RunOverrides): Promise<boolean>;
}

const cleanups: Array<() => Promise<void>> = [];

describe('Bridge command contracts', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('serves coffee to @-mentioned people and leaves other groups to the agent', async () => {
    const h = await createHarness();
    expect(await h.run('在研发群发杯咖啡')).toBe(false);
    expect(h.channel.sent).toHaveLength(0);
    expect(await h.run('给 @同事 发杯咖啡', { mentions: [mention('ou-colleague', '同事')] })).toBe(true);
    const card = JSON.stringify(lastContent(h.channel).card);
    expect(card).toContain('<at id=ou-colleague></at> User请你喝一杯');
    expect(card).toContain('"tag":"img"');
    expect(await h.run('来杯咖啡')).toBe(true);
    expect(JSON.stringify(lastContent(h.channel).card)).not.toContain('<at ');
    expect(h.channel.sent).toHaveLength(2);
  });

  it('serves a coffee asked for without @bot once the same person follows up with a bare @bot', async () => {
    const h = await createHarness();
    const scope = 'chat-coffee-lead-in';
    coffeeLeadIns.note(coffeeLeadInKey(scope, 'ou-admin', undefined), {
      recipients: [{ openId: 'ou-colleague', name: '同事' }],
    });
    expect(await h.run('', { scope, senderId: 'ou-other', mentionedBot: true })).toBe(false);
    expect(await h.run('', { scope, mentionedBot: true })).toBe(true);
    expect(JSON.stringify(lastContent(h.channel).card)).toContain('<at id=ou-colleague></at> User请你喝一杯');
    // Fires once: another bare @ goes to the agent.
    expect(await h.run('', { scope, mentionedBot: true })).toBe(false);
    expect(h.channel.sent).toHaveLength(1);
  });

  it('switches /cd to any existing non-risk working directory', async () => {
    const h = await createHarness();
    const target = join(h.tmp.root, 'plain-workdir');
    const file = join(h.tmp.workspace, 'not-a-directory.txt');
    await mkdir(target, { recursive: true });
    await writeFile(file, 'not a directory', 'utf8');

    await expect(h.run('/cd relative')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('绝对路径');

    await expect(h.run(`/cd ${file}`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('路径不是目录');

    await expect(h.run(`/cd ${target}`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已切换 cwd');
    expect(lastMarkdown(h.channel)).not.toContain('允许访问目录');
    await expect(realpath(target)).resolves.toBe(h.workspaces.cwdFor('chat-1'));

    await expect(h.run(`/cd ${h.tmp.workspace}`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已切换 cwd');
    await expect(realpath(h.tmp.workspace)).resolves.toBe(h.workspaces.cwdFor('chat-1'));
  });

  it('scopes named workspaces by profile, scope, and owner', async () => {
    const h = await createHarness();
    const alternate = join(h.tmp.root, 'alternate');
    await mkdir(alternate, { recursive: true });

    h.workspaces.setCwd('chat-a', h.tmp.workspace);
    await expect(h.run('/ws save main', { scope: 'chat-a', chatId: 'chat-a' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('工作目录别名已保存');

    h.workspaces.setCwd('chat-b', alternate);
    await expect(h.run('/ws', { scope: 'chat-b', chatId: 'chat-b' })).resolves.toBe(true);
    expect(JSON.stringify(lastContent(h.channel))).not.toContain('main');

    await expect(h.run('/ws use main', { scope: 'chat-b', chatId: 'chat-b' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('未找到工作目录别名');
    expect(h.workspaces.cwdFor('chat-b')).toBe(alternate);
  });

  it('continues to support legacy unscoped workspace aliases', async () => {
    const h = await createHarness();
    const legacy = join(h.tmp.root, 'legacy-alias');
    await mkdir(legacy, { recursive: true });
    h.workspaces.saveNamed('legacy', legacy);

    await expect(h.run('/ws')).resolves.toBe(true);
    expect(JSON.stringify(lastContent(h.channel))).toContain('legacy');

    await expect(h.run('/ws use legacy')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已切换到 `legacy`');
    await expect(realpath(legacy)).resolves.toBe(h.workspaces.cwdFor('chat-1'));

    await expect(h.run('/ws remove legacy')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已删除工作目录别名');
    expect(h.workspaces.getNamed('legacy')).toBeUndefined();
  });

  it('removes scoped workspace aliases without deleting same-name legacy aliases', async () => {
    const h = await createHarness();
    const legacy = join(h.tmp.root, 'legacy-main');
    await mkdir(legacy, { recursive: true });
    h.workspaces.saveNamed('main', legacy);

    await expect(h.run('/ws save main')).resolves.toBe(true);
    await expect(h.run('/ws remove main')).resolves.toBe(true);

    expect(lastMarkdown(h.channel)).toContain('已删除工作目录别名');
    expect(h.workspaces.getNamed('main')).toBe(legacy);

    await expect(h.run('/ws use main')).resolves.toBe(true);
    await expect(realpath(legacy)).resolves.toBe(h.workspaces.cwdFor('chat-1'));
  });

  it('shows the Claude account table to admins only', async () => {
    const h = await createHarness();

    await expect(h.run('/accounts', { senderId: 'ou-not-admin' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('仅管理员可用');

    await expect(h.run('/accounts')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('**Claude 订阅账户**');
    expect(lastMarkdown(h.channel)).toContain('| 账户 |');

    await expect(h.run('/accounts switch')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('只有一个账户，没有可切换的');

    await expect(h.run('/accounts nope')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('用法：`/accounts`');
  });

  it('keeps directory commands admin-only', async () => {
    const h = await createHarness();

    await expect(h.run(`/cd ${h.tmp.workspace}`, { senderId: 'ou-not-admin' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('仅管理员可用');

    await expect(h.run('/ws save mine', { senderId: 'ou-not-admin' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('仅管理员可用');
  });

  it('lets anyone start a new session with /new or /reset', async () => {
    const h = await createHarness();

    for (const cmd of ['/new', '/reset']) {
      h.sessions.set('chat-1', 'shared-session', h.tmp.workspace);
      await expect(h.run(cmd, { senderId: 'ou-not-admin' })).resolves.toBe(true);
      expect(lastMarkdown(h.channel)).toBe('已开始新会话。');
      expect(h.sessions.getRaw('chat-1')).toBeUndefined();
    }
  });

  it('does not expose authorization root management commands', async () => {
    const h = await createHarness();
    const plain = join(h.tmp.root, 'plain-nongit');
    await mkdir(plain, { recursive: true });

    await expect(h.run(`/ws add ${plain} docs`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('用法');
    expect(lastMarkdown(h.channel)).not.toContain('允许访问目录');

    await expect(h.run(`/ws remove --root ${plain}`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('未找到工作目录别名');
  });

  it('keeps /ws remove as alias removal by default', async () => {
    const h = await createHarness();

    await expect(h.run('/ws save main')).resolves.toBe(true);
    await expect(h.run('/ws remove main')).resolves.toBe(true);

    expect(lastMarkdown(h.channel)).toContain('已删除工作目录别名');
  });

  it('shows workspace paths in group-visible workspace replies', async () => {
    const h = await createHarness();
    const target = join(h.tmp.root, 'sensitive-client-name');
    await mkdir(target, { recursive: true });
    const targetRealpath = await realpath(target);

    await expect(h.run(`/cd ${target}`, { chatMode: 'group' })).resolves.toBe(true);
    await expect(h.run('/ws save client', { chatMode: 'group' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('client');
    expect(lastMarkdown(h.channel)).toContain(targetRealpath);

    await expect(h.run('/ws save main', { chatMode: 'group' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('工作目录别名已保存');
    expect(lastMarkdown(h.channel)).toContain(targetRealpath);

    await expect(h.run('/ws', { chatMode: 'group' })).resolves.toBe(true);
    const card = JSON.stringify(lastContent(h.channel));
    expect(card).toContain(jsonStringFragment(targetRealpath));
    expect(card).not.toContain('使用 $HOME');

    await expect(h.run('/ws use main', { chatMode: 'group' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已切换到 `main`');
    expect(lastMarkdown(h.channel)).toContain(targetRealpath);
  });

  it('shows full workspace paths in p2p workspace replies', async () => {
    const h = await createHarness();
    const target = join(h.tmp.root, 'sensitive-p2p-client');
    await mkdir(target, { recursive: true });
    const targetRealpath = await realpath(target);

    await expect(h.run(`/cd ${target}`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain(targetRealpath);

    await expect(h.run('/ws save client')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain(targetRealpath);

    await expect(h.run('/ws')).resolves.toBe(true);
    const card = JSON.stringify(lastContent(h.channel));
    expect(card).toContain(jsonStringFragment(targetRealpath));
  });

  it('shows invalid /cd paths in group-visible replies', async () => {
    const h = await createHarness();
    const file = join(h.tmp.root, 'sensitive-client-name', 'not-a-directory.txt');
    await mkdir(join(h.tmp.root, 'sensitive-client-name'), { recursive: true });
    await writeFile(file, 'not a directory', 'utf8');

    await expect(h.run(`/cd ${file}`, { chatMode: 'group' })).resolves.toBe(true);

    expect(lastMarkdown(h.channel)).toContain('路径不是目录');
    expect(lastMarkdown(h.channel)).toContain(await realpath(file));
  });

  it('treats legacy document workspace commands as informational no-ops', async () => {
    const h = await createHarness();
    const target = join(h.tmp.root, 'sensitive-doc-root');
    await mkdir(target, { recursive: true });

    await expect(h.run(`/doc ws bind doc-token ${target}`, { chatMode: 'group' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('不需要绑定工作区');
    expect(lastMarkdown(h.channel)).not.toContain(target);
  });

  it('keeps Claude resume history details out of group chats', async () => {
    const h = await createHarness();

    await expect(h.run('/resume', { chatMode: 'group' })).resolves.toBe(true);

    expect(lastMarkdown(h.channel)).toContain('私聊');
    expect(lastMarkdown(h.channel)).not.toContain(h.tmp.workspace);
  });

  it('renders /status passively with policy and owner state', async () => {
    const h = await createHarness();

    await expect(h.run('/status')).resolves.toBe(true);

    expect(h.agent.runOptions).toHaveLength(0);
    const status = JSON.stringify(lastContent(h.channel));
    expect(status).toContain('Fake Agent');
    expect(status).toContain('工作目录');
    expect(status).toContain('**session**');
    expect(status).toContain('(无)');
    expect(status).not.toContain('**conversation**');
    expect(status).toContain('permission');
    expect(status).toContain('plan');
    expect(status).not.toContain('bypassPermissions');
    expect(status).not.toContain('workspace-write/workspace-write');
    expect(status).toContain('owner');
    expect(status).toContain(jsonStringFragment(await realpath(h.tmp.workspace)));
  });

  it('shows workspace paths in group-visible /status replies', async () => {
    const h = await createHarness();

    await expect(h.run('/status', { chatMode: 'group' })).resolves.toBe(true);

    const status = JSON.stringify(lastContent(h.channel));
    expect(status).toContain(jsonStringFragment(await realpath(h.tmp.workspace)));
    expect(status).toContain('chat-1');
  });

  it('/usage shows each person only their own numbers unless an admin asks in private', async () => {
    const h = await createHarness();
    const ledger = new UsageLedger(join(h.tmp.profile, 'usage.json'));
    ledger.record({
      actorId: 'ou-admin',
      actorName: 'Boss',
      source: 'im',
      scopeId: 'chat-1',
      usage: { type: 'usage', inputTokens: 2000, cachedInputTokens: 1500, outputTokens: 100, costUsd: 1.5 },
    });
    ledger.record({
      actorId: 'ou-other',
      actorName: 'Colleague',
      source: 'im',
      scopeId: 'chat-2',
      usage: { type: 'usage', inputTokens: 500, outputTokens: 20, costUsd: 0.4 },
    });
    (h.controls as Controls).usage = ledger;
    cleanups.push(() => ledger.flush());

    await expect(h.run('/usage')).resolves.toBe(true);
    const adminView = JSON.stringify(lastContent(h.channel).card);
    expect(adminView).toContain('2 人');
    expect(adminView).toContain('"tag":"table"');
    expect(adminView).toContain('Boss（你）');
    expect(adminView).toContain('Colleague');
    expect(adminView).toContain('$1.90');
    expect(adminView).toContain('79%');

    await h.run('/usage', { senderId: 'ou-other' });
    const ownView = JSON.stringify(lastContent(h.channel).card);
    expect(ownView).toContain('你自己的用量');
    expect(ownView).toContain('$0.40');
    expect(ownView).not.toContain('Boss');
    expect(ownView).not.toContain('"tag":"table"');

    await h.run('/usage week', { chatMode: 'group' });
    const groupView = JSON.stringify(lastContent(h.channel).card);
    expect(groupView).not.toContain('Colleague');
    expect(groupView).toContain('私聊');

    await h.run('/usage yesterday');
    expect(lastMarkdown(h.channel)).toContain('用法');
  });

  it('approval buttons: only an admin can allow; the requester can cancel', async () => {
    const h = await createHarness();
    const pending: string[] = [];
    const broker = new ApprovalBroker({
      notifier: { announce: async (p) => void pending.push(p.id), settled: async () => {} },
    });
    (h.controls as Controls).approvals = broker;
    const gate = broker.openGate({ actor: { id: 'ou-other' }, source: 'im', scopeId: 'chat-2', agent: 'claude' });
    const answer = gate.decide({ tool: 'Bash', summary: 'make deploy' });
    for (let i = 0; i < 50 && pending.length === 0; i++) await new Promise((r) => setTimeout(r, 5));

    await h.run(`/approval allow ${pending[0]}`, { senderId: 'ou-other' });
    expect(lastMarkdown(h.channel)).toContain('只有管理员可以允许');
    await h.run(`/approval allow ${pending[0]}`);
    await expect(answer).resolves.toMatchObject({ decision: 'allow' });
    await h.run(`/approval deny ${pending[0]}`);
    expect(lastMarkdown(h.channel)).toContain('已经处理过或已过期');
  });

  it('/audit lists who had the bot do what, for admins in private only', async () => {
    const h = await createHarness();
    const audit = new AuditLog(join(h.tmp.profile, 'audit.jsonl'));
    audit.append({ kind: 'tool', actorId: 'ou-other', actorName: 'Colleague', source: 'im', scopeId: 'chat-2', tool: 'Bash', summary: 'npm test', gated: true });
    audit.append({ kind: 'approval', event: 'requested', actorId: 'ou-other', source: 'im', scopeId: 'chat-2', tool: 'Bash', summary: 'rm -rf dist' });
    audit.append({ kind: 'approval', event: 'denied', actorId: 'ou-other', actorName: 'Colleague', source: 'im', scopeId: 'chat-2', tool: 'Bash', summary: 'rm -rf dist', decidedBy: 'ou-admin' });
    await audit.flush();
    (h.controls as Controls).audit = audit;

    await h.run('/audit');
    const listing = lastMarkdown(h.channel);
    expect(listing).toContain('最近 2 条操作记录');
    expect(listing).toContain('Colleague');
    expect(listing).toContain('rm -rf dist');
    expect(listing).toContain('已拒绝');
    expect(listing).not.toContain('requested');

    await h.run('/audit', { chatMode: 'group' });
    expect(lastMarkdown(h.channel)).toContain('私聊');
    await h.run('/audit', { senderId: 'ou-other' });
    expect(lastMarkdown(h.channel)).toContain('仅管理员可用');
  });

  it('/audit 拦截 lists only the steps the guest guard refused', async () => {
    const h = await createHarness();
    const audit = new AuditLog(join(h.tmp.profile, 'audit.jsonl'));
    audit.append({ kind: 'tool', actorId: 'ou-other', actorName: 'Colleague', source: 'im', scopeId: 'chat-2', tool: 'Bash', summary: 'npm test' });
    audit.append({ kind: 'tool', actorId: 'ou-other', actorName: 'Colleague', source: 'im', scopeId: 'chat-2', tool: 'Bash', summary: "git log --format='%an <%ae>'", blocked: '这条命令会改动只读目录 /repo' });
    await audit.flush();
    (h.controls as Controls).audit = audit;

    await h.run('/audit 拦截');
    const listing = lastMarkdown(h.channel);
    expect(listing).toContain('最近 1 次被拦截的访客操作');
    expect(listing).toContain("git log --format='%an <%ae>'");
    expect(listing).toContain('已拦截：这条命令会改动只读目录 /repo');
    expect(listing).not.toContain('npm test');

    await h.run('/audit blocked 5');
    expect(lastMarkdown(h.channel)).toContain('最近 1 次被拦截的访客操作');
    await h.run('/audit');
    expect(lastMarkdown(h.channel)).toContain('最近 2 条操作记录');
  });

  it('rejects admin-only commands for non owner/admin users', async () => {
    const h = await createHarness();

    await expect(
      h.run('/ps', { senderId: 'ou-not-admin' }),
    ).resolves.toBe(true);

    expect(lastMarkdown(h.channel)).toContain('仅管理员可用');
  });

  it('CARD-01 saves the theme submitted from the Feishu configuration card', async () => {
    const h = await createHarness();
    expect(await h.run('/config', { senderId: 'ou-owner' })).toBe(true);
    const ctx: CommandContext = {
      channel: h.channel as unknown as CommandContext['channel'],
      msg: { ...message('/config', { chatId: 'chat-1', senderId: 'ou-owner' }), messageId: 'om_fake_1' },
      scope: 'chat-1',
      chatMode: 'p2p',
      sessions: h.sessions,
      workspaces: h.workspaces,
      agent: h.agent,
      activeRuns: h.activeRuns,
      controls: h.controls,
      formValue: { card_theme: 'blue' },
      fromCardAction: true,
    };

    expect(await runCommandHandler('config', 'submit', ctx)).toBe(true);
    await vi.waitFor(() => {
      const update = h.channel.rawClient.requests.find(({ method }) => method === 'cardkit.v1.card.update');
      expect(JSON.stringify(update?.params)).toContain('清爽蓝');
    }, { timeout: 3000 });
    expect((await loadRootConfig(h.controls.configPath))?.profiles.claude?.preferences.cardTheme).toBe('blue');
  });

  it('CFG-02 refreshes the configured Codex catalog when reopening /config', async () => {
    const h = await createHarness();
    const home = join(h.tmp.root, 'isolated-codex');
    const binaryPath = join(h.tmp.root, 'fake-codex');
    await mkdir(home);
    await writeFile(join(home, 'models_cache.json'), '{"models":[{"slug":"gpt-old","visibility":"list"}]}');
    await writeFile(join(home, 'remote-models.json'), '{"models":[{"slug":"gpt-new","display_name":"GPT New","visibility":"list"}]}');
    await writeFile(binaryPath, [
      '#!/bin/sh',
      '[ "$*" = "debug models" ] || exit 1',
      'cat "$CODEX_HOME/remote-models.json"',
    ].join('\n'), { mode: 0o755 });
    h.controls.profileConfig.agentKind = 'codex';
    h.controls.profileConfig.codex = { binaryPath, codexHome: home };
    await saveRootConfig(createRootConfig('claude', h.controls.profileConfig), h.controls.configPath);

    await expect(h.run('/config')).resolves.toBe(true);
    expect(JSON.stringify(lastContent(h.channel).card)).toContain('"value":"gpt-new"');
    expect(JSON.stringify(lastContent(h.channel).card)).not.toContain('"value":"gpt-old"');

    await expect(runCommandHandler('config', 'submit', {
      channel: h.channel as unknown as CommandContext['channel'],
      msg: { ...message('/config', { chatId: 'chat-1', senderId: 'ou-owner' }), messageId: 'om_fake_1' },
      scope: 'chat-1',
      chatMode: 'p2p',
      sessions: h.sessions,
      workspaces: h.workspaces,
      agent: h.agent,
      activeRuns: h.activeRuns,
      controls: h.controls,
      formValue: { model: 'gpt-new' },
      fromCardAction: true,
    })).resolves.toBe(true);
    await vi.waitFor(() => {
      const update = h.channel.rawClient.requests.find(({ method }) => method === 'cardkit.v1.card.update');
      expect(JSON.stringify(update?.params)).toContain('GPT New');
    }, { timeout: 3000 });
    expect((await loadRootConfig(h.controls.configPath))?.profiles.claude?.preferences.model).toBe('gpt-new');
  });

  it('does not expose access allowlists through the Lark /config form', async () => {
    const h = await createHarness();

    await expect(h.run('/config')).resolves.toBe(true);

    const configCard = JSON.stringify(lastContent(h.channel));
    expect(configCard).not.toContain('allowed_users');
    expect(configCard).not.toContain('allowed_chats');
    expect(configCard).not.toContain('admins');
  });

  it('manages profile access lists through /invite and /remove', async () => {
    const h = await createHarness();

    await expect(
      h.run('/invite user @Alice', { mentions: [mention('ou-alice', 'Alice')] }),
    ).resolves.toBe(true);
    await expect(
      h.run('/invite admin @Bob', { mentions: [mention('ou-bob', 'Bob')] }),
    ).resolves.toBe(true);
    await expect(
      h.run('/invite group', {
        chatId: 'oc-group-1',
        scope: 'oc-group-1',
        chatMode: 'group',
      }),
    ).resolves.toBe(true);

    let root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.allowedUsers).toContain('ou-alice');
    expect(root?.profiles.claude?.access.admins).toEqual(['ou-admin', 'ou-bob']);
    expect(root?.profiles.claude?.access.allowedChats).toContain('oc-group-1');
    expect(root?.profiles.claude?.preferences).not.toHaveProperty('access');

    await expect(
      h.run('/remove user @Alice', { mentions: [mention('ou-alice', 'Alice')] }),
    ).resolves.toBe(true);
    root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.allowedUsers).not.toContain('ou-alice');
  });

  it('opens a group pre-restricted to specific members with no window where everyone is allowed', async () => {
    const h = await createHarness();

    await expect(
      h.run('/invite group restricted @Alice', {
        chatId: 'oc-group-restricted',
        scope: 'oc-group-restricted',
        chatMode: 'group',
        mentions: [mention('ou-alice', 'Alice')],
      }),
    ).resolves.toBe(true);

    let root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.allowedChats).toContain('oc-group-restricted');
    expect(root?.profiles.claude?.access.chatAllowedUsers).toEqual({
      'oc-group-restricted': ['ou-alice'],
    });

    // /invite member appends to the same chat's list.
    await expect(
      h.run('/invite member @Bob', {
        chatId: 'oc-group-restricted',
        scope: 'oc-group-restricted',
        chatMode: 'group',
        mentions: [mention('ou-bob', 'Bob')],
      }),
    ).resolves.toBe(true);
    root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.chatAllowedUsers?.['oc-group-restricted']).toEqual([
      'ou-alice',
      'ou-bob',
    ]);

    // /remove member removes just that one person, leaving the rest.
    await expect(
      h.run('/remove member @Alice', {
        chatId: 'oc-group-restricted',
        scope: 'oc-group-restricted',
        chatMode: 'group',
        mentions: [mention('ou-alice', 'Alice')],
      }),
    ).resolves.toBe(true);
    root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.chatAllowedUsers?.['oc-group-restricted']).toEqual(['ou-bob']);
  });

  it('refuses /invite member for a group that is not in allowedChats yet', async () => {
    const h = await createHarness();

    await expect(
      h.run('/invite member @Alice', {
        chatId: 'oc-group-not-added',
        scope: 'oc-group-not-added',
        chatMode: 'group',
        mentions: [mention('ou-alice', 'Alice')],
      }),
    ).resolves.toBe(true);

    const root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.chatAllowedUsers?.['oc-group-not-added']).toBeUndefined();
  });

  it('drops the per-chat member list when the chat is removed from allowedChats', async () => {
    const h = await createHarness();

    await h.run('/invite group restricted @Alice', {
      chatId: 'oc-group-cleanup',
      scope: 'oc-group-cleanup',
      chatMode: 'group',
      mentions: [mention('ou-alice', 'Alice')],
    });
    let root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.chatAllowedUsers?.['oc-group-cleanup']).toEqual(['ou-alice']);

    await h.run('/remove group', {
      chatId: 'oc-group-cleanup',
      scope: 'oc-group-cleanup',
      chatMode: 'group',
    });
    root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.allowedChats).not.toContain('oc-group-cleanup');
    expect(root?.profiles.claude?.access.chatAllowedUsers?.['oc-group-cleanup']).toBeUndefined();
  });

  it('removes an allowlisted chat by id or id suffix from p2p', async () => {
    const h = await createHarness();
    await saveAccess(h, {
      allowedChats: ['oc_aaaa1111bbbb', 'oc_cccc2222dddd'],
      chatAllowedUsers: { oc_aaaa1111bbbb: ['ou-alice'] },
      chatRequireMention: { oc_aaaa1111bbbb: false },
    });

    await expect(h.run('/remove group')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('/remove group <群 ID>');

    await expect(h.run('/remove group 11bbbb')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已把');
    let access = (await loadRootConfig(h.controls.configPath))?.profiles.claude?.access;
    expect(access?.allowedChats).toEqual(['oc_cccc2222dddd']);
    expect(access?.chatAllowedUsers?.['oc_aaaa1111bbbb']).toBeUndefined();
    expect(access?.chatRequireMention?.['oc_aaaa1111bbbb']).toBeUndefined();

    await expect(h.run('/remove group oc_cccc2222dddd')).resolves.toBe(true);
    access = (await loadRootConfig(h.controls.configPath))?.profiles.claude?.access;
    expect(access?.allowedChats).toEqual([]);
  });

  it('refuses ambiguous, too-short, or unknown chat id suffixes', async () => {
    const h = await createHarness();
    await saveAccess(h, { allowedChats: ['oc_one0000beef', 'oc_two1111beef'] });

    await expect(h.run('/remove group beef')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('有 2 个群');

    await expect(h.run('/remove group eef')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('至少写末 4 位');

    await expect(h.run('/remove group 9999')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('没有');

    const access = (await loadRootConfig(h.controls.configPath))?.profiles.claude?.access;
    expect(access?.allowedChats).toEqual(['oc_one0000beef', 'oc_two1111beef']);
  });

  it('removes another chat by id from inside a group without touching the current one', async () => {
    const h = await createHarness();
    await saveAccess(h, { allowedChats: ['oc_here000000', 'oc_gone123456'] });

    await expect(
      h.run('/remove group 123456', { chatId: 'oc_here000000', scope: 'oc_here000000', chatMode: 'group' }),
    ).resolves.toBe(true);

    const access = (await loadRootConfig(h.controls.configPath))?.profiles.claude?.access;
    expect(access?.allowedChats).toEqual(['oc_here000000']);
  });

  it('adds every known bot group through /invite all group', async () => {
    const h = await createHarness();
    h.controls.knownChats = [
      { id: 'oc-group-1', name: 'Group One' },
      { id: 'oc-group-2', name: 'Group Two' },
    ];

    await expect(h.run('/invite all group')).resolves.toBe(true);

    const root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.allowedChats).toEqual(['oc-group-1', 'oc-group-2']);
  });
});

async function createHarness(): Promise<Harness> {
  const tmp = await createTmpProfile('commands-v1-');
  const channel = createFakeChannel();
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const activeRuns = new ActiveRuns();
  const agent = createFakeAgent();
  const workspaceRealpath = await realpath(tmp.workspace);
  const profileConfig = appConfig(workspaceRealpath);
  const configPath = join(tmp.root, 'config.json');
  await saveRootConfig(createRootConfig('claude', profileConfig), configPath);
  const controls = {
    profile: 'claude',
    profileConfig,
    botOwnerId: 'ou-owner',
    ownerRefreshState: 'ok',
    ownerRefreshedAt: 1_700_000_000_000,
    async refreshOwner() {},
    restart: vi.fn(async () => {}),
    exit: vi.fn(async () => {}),
    configPath,
    cfg: profileConfig,
    processId: 'proc-1',
  } satisfies Controls;

  workspaces.setCwd('chat-1', workspaceRealpath);

  const run = (content: string, overrides: RunOverrides = {}): Promise<boolean> => {
    const chatId = overrides.chatId ?? 'chat-1';
    const scope = overrides.scope ?? chatId;
    return tryHandleCommand({
      channel: channel as unknown as CommandContext['channel'],
      msg: message(content, {
        chatId,
        senderId: overrides.senderId ?? 'ou-admin',
        mentions: overrides.mentions ?? [],
        mentionedBot: overrides.mentionedBot ?? false,
      }),
      scope,
      chatMode: overrides.chatMode ?? 'p2p',
      sessions,
      workspaces,
      agent,
      activeRuns,
      controls,
    });
  };

  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });

  return { tmp, channel, sessions, workspaces, activeRuns, agent, controls, run };
}

async function saveAccess(h: Harness, patch: Partial<ProfileConfig['access']>): Promise<void> {
  const root = await loadRootConfig(h.controls.configPath);
  const profile = root!.profiles.claude!;
  root!.profiles.claude = { ...profile, access: { ...profile.access, ...patch } };
  await saveRootConfig(root!, h.controls.configPath);
}

function appConfig(defaultWorkspace: string): ProfileConfig {
  const config = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'app-id', secret: 'secret', tenant: 'feishu' } },
    access: { admins: ['ou-admin'] },
    sandbox: { defaultMode: 'read-only', maxMode: 'workspace-write' },
    preferences: { maxConcurrentRuns: 2 },
  });
  config.workspaces.default = defaultWorkspace;
  return config;
}

function message(
  content: string,
  opts: {
    chatId: string;
    senderId: string;
    mentions?: NormalizedMessage['mentions'];
    mentionedBot?: boolean;
  },
): NormalizedMessage {
  return {
    messageId: `om-${content.replace(/\W+/g, '-').slice(0, 20)}`,
    chatId: opts.chatId,
    chatType: 'p2p',
    senderId: opts.senderId,
    senderName: 'User',
    content,
    resources: [],
    mentions: opts.mentions ?? [],
    mentionedBot: opts.mentionedBot ?? false,
  } as unknown as NormalizedMessage;
}

function mention(openId: string, name: string): NonNullable<NormalizedMessage['mentions']>[number] {
  return {
    openId,
    name,
    isBot: false,
  } as NonNullable<NormalizedMessage['mentions']>[number];
}

function lastContent(channel: FakeChannel): Record<string, unknown> {
  const content = channel.sent.at(-1)?.content;
  expect(content).toBeTypeOf('object');
  return content as Record<string, unknown>;
}

function lastMarkdown(channel: FakeChannel): string {
  const content = lastContent(channel);
  expect(content.markdown).toBeTypeOf('string');
  return content.markdown as string;
}

function jsonStringFragment(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}
