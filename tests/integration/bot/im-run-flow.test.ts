import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentCapability, claudeCapability } from '../../../src/agent/capability';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { recordRunSessionEvent, startRunFlow } from '../../../src/bot/run-flow';
import { ProcessPool } from '../../../src/bot/process-pool';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { RunExecutor } from '../../../src/runtime/run-executor';
import { SessionCatalog } from '../../../src/session/catalog';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('IM run flow', () => {
  it('rejects missing cwd without falling back to the user home', async () => {
    const h = await createHarness();

    const result = await startRunFlow({
      scopeId: 'chat-1',
      scope: { source: 'im', chatId: 'chat-1', actorId: 'ou_user' },
      prompt: 'hello',
      attachments: [],
      access: { ok: true, reason: 'allowed-user' },
      capability: claudeCapability(h.profileConfig),
      profileConfig: h.profileConfig,
      sessions: h.sessions,
      workspaces: h.workspaces,
      executor: h.executor,
      now: 1000,
    });

    expect(result).toMatchObject({
      ok: false,
      rejectReason: {
        code: 'empty-requested-cwd',
      },
    });
    expect(h.agent.runOptions).toEqual([]);
  });

  it('submits cwd through RunExecutor and resumes matching sessions', async () => {
    const h = await createHarness();
    const workspaceRealpath = await realpath(h.tmp.workspace);
    h.workspaces.setCwd('chat-1', h.tmp.workspace);
    h.sessions.set('chat-1', 'sess-1', workspaceRealpath);

    const result = await startRunFlow({
      scopeId: 'chat-1',
      scope: { source: 'im', chatId: 'chat-1', actorId: 'ou_user' },
      prompt: 'hello',
      attachments: [],
      access: { ok: true, reason: 'allowed-user' },
      capability: claudeCapability(h.profileConfig),
      profileConfig: h.profileConfig,
      sessions: h.sessions,
      workspaces: h.workspaces,
      executor: h.executor,
      now: 1000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected run flow to start');
    expect(result.cwdRealpath).toBe(workspaceRealpath);
    expect(result.resumeFrom).toBe('sess-1');
    expect(h.agent.runOptions[0]).toMatchObject({
      runId: 'run-1',
      cwd: workspaceRealpath,
      sessionId: 'sess-1',
    });
  });

  it('starts fresh instead of resuming a conversation the agent CLI no longer has', async () => {
    const h = await createHarness();
    const workspaceRealpath = await realpath(h.tmp.workspace);
    h.workspaces.setCwd('chat-1', h.tmp.workspace);
    h.sessions.set('chat-1', 'sess-gone', workspaceRealpath);
    const asked: Array<[string, string]> = [];

    const result = await startRunFlow({
      scopeId: 'chat-1',
      scope: { source: 'im', chatId: 'chat-1', actorId: 'ou_user' },
      prompt: 'hello',
      attachments: [],
      access: { ok: true, reason: 'allowed-user' },
      capability: claudeCapability(h.profileConfig),
      profileConfig: h.profileConfig,
      sessions: h.sessions,
      workspaces: h.workspaces,
      executor: h.executor,
      now: 1000,
      sessionGone: (handle, cwd) => {
        asked.push([handle, cwd]);
        return true;
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected run flow to start');
    expect(asked).toEqual([['sess-gone', workspaceRealpath]]);
    expect(result.resumeFrom).toBeUndefined();
    expect(h.agent.runOptions[0]?.sessionId).toBeUndefined();
    expect(h.sessions.resumeFor('chat-1', workspaceRealpath)).toBeUndefined();
  });

  it('forgets the resumed conversation when the agent reports it no longer exists', async () => {
    const h = await createHarness();
    const workspaceRealpath = await realpath(h.tmp.workspace);
    h.sessions.set('chat-1', 'sess-gone', workspaceRealpath);
    const capability = claudeCapability(h.profileConfig);
    const policy = { cwdRealpath: workspaceRealpath, policyFingerprint: 'fp' } as Parameters<
      typeof recordRunSessionEvent
    >[0]['policy'];

    recordRunSessionEvent({
      scopeId: 'chat-1',
      sessions: h.sessions,
      capability,
      policy,
      event: { type: 'error', message: 'claude exited with code 1: No conversation found with session ID: sess-gone', terminationReason: 'failed' },
    });
    expect(h.sessions.resumeFor('chat-1', workspaceRealpath)).toBeUndefined();

    h.sessions.set('chat-1', 'sess-ok', workspaceRealpath);
    recordRunSessionEvent({
      scopeId: 'chat-1',
      sessions: h.sessions,
      capability,
      policy,
      event: { type: 'error', message: 'claude exited with code 1: boom', terminationReason: 'failed' },
    });
    expect(h.sessions.resumeFor('chat-1', workspaceRealpath)).toBe('sess-ok');
  });

  it('restores the recorded Antigravity session after reopening the catalog', async () => {
    const h = await createHarness({ defaultWorkspace: true });
    const profileConfig = { ...h.profileConfig, agentKind: 'agy' as const };
    const capability = agentCapability(profileConfig);
    const catalogPath = join(h.tmp.profile, 'sessions.catalog.json');
    const catalog = new SessionCatalog(catalogPath);
    const input = {
      scopeId: 'chat-1:thread-1',
      scope: { source: 'im', chatId: 'chat-1', chatType: 'p2p', actorId: 'ou_owner', threadId: 'thread-1' },
      prompt: 'hello',
      attachments: [],
      access: { ok: true, reason: 'owner' },
      capability,
      profileConfig,
      sessions: h.sessions,
      workspaces: h.workspaces,
      executor: h.executor,
      now: 1000,
    } as const;
    const first = await startRunFlow({ ...input, attachments: [], sessionCatalog: catalog });
    if (!first.ok) throw new Error(first.rejectReason.userVisible);
    recordRunSessionEvent({
      event: { type: 'system', sessionId: 'agy-conversation' },
      capability,
      scopeId: input.scopeId,
      sessions: h.sessions,
      sessionCatalog: catalog,
      policy: first.policy,
    });
    for await (const _ of first.execution.subscribe()) { /* drain the turn */ }
    await catalog.flush();

    const reopened = new SessionCatalog(catalogPath);
    await reopened.load();
    const second = await startRunFlow({ ...input, attachments: [], sessionCatalog: reopened });
    expect(second).toMatchObject({ ok: true, resumeFrom: 'agy-conversation' });
    expect(h.agent.runOptions.at(-1)?.sessionId).toBe('agy-conversation');
    if (second.ok) for await (const _ of second.execution.subscribe()) { /* drain the turn */ }
  });

  it('uses the profile default workspace when a scope has no explicit binding', async () => {
    const h = await createHarness({ defaultWorkspace: true });
    const workspaceRealpath = await realpath(h.tmp.workspace);

    const result = await startRunFlow({
      scopeId: 'chat-1',
      scope: { source: 'im', chatId: 'chat-1', actorId: 'ou_user' },
      prompt: 'hello',
      attachments: [],
      access: { ok: true, reason: 'allowed-user' },
      capability: claudeCapability(h.profileConfig),
      profileConfig: h.profileConfig,
      sessions: h.sessions,
      workspaces: h.workspaces,
      executor: h.executor,
      now: 1000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected run flow to start');
    expect(result.cwdRealpath).toBe(workspaceRealpath);
    expect(h.agent.runOptions[0]?.cwd).toBe(workspaceRealpath);
  });

});

async function createHarness(options: { defaultWorkspace?: boolean } = {}): Promise<{
  tmp: TmpProfile;
  agent: FakeAgentAdapter;
  executor: RunExecutor;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
}> {
  const tmp = await createTmpProfile('bridge-im-run-flow-');
  const agent = new FakeAgentAdapter({
    events: [{ type: 'done', terminationReason: 'normal' }],
  });
  const executor = new RunExecutor({
    agent,
    pool: new ProcessPool(() => 1),
    activeRuns: new ActiveRuns(),
    createRunId: () => 'run-1',
    now: () => 1000,
  });
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: {
      app: {
        id: 'cli_test',
        secret: '${APP_SECRET}',
        tenant: 'feishu',
      },
    },
  });
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return {
    tmp,
    agent,
    executor,
    sessions,
    workspaces,
    profileConfig: {
      ...profileConfig,
      workspaces: {
        ...profileConfig.workspaces,
        ...(options.defaultWorkspace ? { default: tmp.workspace } : {}),
      },
    },
  };
}
