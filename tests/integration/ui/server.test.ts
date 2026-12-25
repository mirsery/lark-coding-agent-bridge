import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import {
  createRootConfig,
  loadRootConfig,
  runtimeProfileConfig,
  saveRootConfig,
  writeActiveProfile,
} from '../../../src/config/profile-store';
import { register } from '../../../src/runtime/registry';
import { Supervisor } from '../../../src/runtime/supervisor';
import type { BridgeChannel } from '../../../src/bot/channel';
import { startUiServer } from '../../../src/ui/server';
import type { UiServerHandle, UiSupervisor } from '../../../src/ui/types';
import type { MonitorSnapshot } from '../../../src/terminal/snapshot';

const app = { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' as const };

const roots: string[] = [];
let handle: UiServerHandle;
let rootDir: string;
let configPath: string;
let base: string;
// profile -> controls (a MutableProfileState/Controls-ish object)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let online: Map<string, any>;
// What the status page's snapshot reader returns (never probes a real agent CLI).
let snapshot: MonitorSnapshot;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function makeControls(profile: string): Promise<any> {
  const root = (await loadRootConfig(configPath))!;
  return {
    configPath,
    profile,
    cfg: runtimeProfileConfig(root, profile),
    profileConfig: root.profiles[profile]!,
    ownerRefreshState: 'unknown',
    processId: 'test',
    refreshOwner: async () => {},
    restart: async () => {},
  };
}

function stubSupervisor(): UiSupervisor {
  return {
    isOnline: (p) => online.has(p),
    controlsFor: (p) => online.get(p),
    channelFor: () => undefined,
    list: () =>
      [...online.keys()].map((p) => ({
        profile: p,
        agentKind: 'claude' as const,
        online: true,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        botName: `bot-${p}`,
      })),
    startProfile: async (p) => {
      online.set(p, await makeControls(p));
    },
    stopProfile: async (p) => {
      online.delete(p);
    },
    restartProfile: async () => {},
  };
}

function get(path: string, token?: string, headers: Record<string, string> = {}) {
  return fetch(`${base}${path}`, { headers: { ...(token ? { 'x-ui-token': token } : {}), ...headers } });
}
function post(path: string, token: string, body: unknown) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'x-ui-token': token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function json(res: Response): Promise<any> {
  return res.json();
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'bridge-ui-'));
  roots.push(rootDir);
  configPath = join(rootDir, 'config.json');
  await mkdir(join(rootDir, 'profiles', 'claude'), { recursive: true });
  await saveRootConfig(
    createRootConfig('claude', createDefaultProfileConfig({ agentKind: 'claude', accounts: { app } })),
    configPath,
  );
  // second profile 'work' on disk (offline)
  const rc = (await loadRootConfig(configPath))!;
  await mkdir(join(rootDir, 'profiles', 'work'), { recursive: true });
  rc.profiles.work = createDefaultProfileConfig({ agentKind: 'claude', accounts: { app: { ...app, id: 'cli_work' } } });
  await saveRootConfig(rc, configPath);
  await writeActiveProfile(rootDir, 'claude');

  online = new Map();
  online.set('claude', await makeControls('claude')); // claude online, work offline

  snapshot = { now: 0, host: 'host', cores: 8, load: 1, bots: [] };
  handle = await startUiServer({
    supervisor: stubSupervisor(),
    version: 'test',
    rootDir,
    readMonitor: async (_root, now) => ({ ...snapshot, now }),
  });
  base = `http://127.0.0.1:${handle.port}`;
});

afterEach(async () => {
  await handle.close();
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe('ui server (supervisor-backed)', () => {
  it('switches an offline profile via the authenticated config API', async () => {
    await handle.close();
    const supervisor = new Supervisor({
      configPath, rootDir, runPreflight: false, serviceAdapter: () => null,
      startChannelFn: async () => ({
        channel: { botIdentity: { name: 'bot-work' } },
        disconnect: async () => {},
      } as BridgeChannel),
    });
    handle = await startUiServer({ supervisor, version: 'test', rootDir });
    base = `http://127.0.0.1:${handle.port}`;
    try {
      const url = '/api/config/agent?profile=work';
      expect((await get(url)).status).toBe(401);
      expect(await json(await get(url, handle.token))).toMatchObject({
        current: 'claude',
        standby: null,
        online: false,
        agents: expect.arrayContaining([expect.objectContaining({ kind: 'agy', ownerDmOnly: true })]),
      });
      expect(await json(await post(url, handle.token, { action: 'standby', standby: 'agy' })))
        .toMatchObject({ current: 'claude', standby: 'agy', online: false });
      const request = { action: 'switch', expected: 'claude', target: 'agy', interrupt: false };
      expect(await json(await post(url, handle.token, request)))
        .toMatchObject({ current: 'agy', standby: 'claude', online: true });
      expect((await post(url, handle.token, request)).status).toBe(400);
      expect(supervisor.list()[0]).toMatchObject({ profile: 'work', appId: 'cli_work', agentKind: 'agy' });
    } finally {
      await supervisor.shutdown();
    }
  });

  it.each(['claude', 'work', 'codex'])('persists smart-session toggle for online/offline profile %s', async (profile) => {
    if (profile === 'codex') {
      const root = (await loadRootConfig(configPath))!;
      root.profiles.codex = createDefaultProfileConfig({ agentKind: 'codex', codex: { binaryPath: join(rootDir, 'unavailable-codex'), inheritCodexHome: false }, accounts: { app } });
      await saveRootConfig(root, configPath);
    }
    const url = `/api/config?profile=${profile}`;
    expect((await json(await get(url, handle.token))).smartSession).toBe(false);
    expect((await json(await get(url, handle.token))).autoWorktreeCleanup).toBe(false);
    expect((await json(await post(url, handle.token, { autoWorktreeCleanup: true }))).autoWorktreeCleanup).toBe(true);
    await post(url, handle.token, { autoWorktreeCleanup: 'false' });
    expect((await loadRootConfig(configPath))!.profiles[profile]!.preferences?.autoWorktreeCleanup).toBe(true);
    expect((await json(await post(url, handle.token, { autoWorktreeCleanup: false }))).autoWorktreeCleanup).toBe(false);
    expect((await json(await get(url, handle.token))).dream).toBe(false);
    expect((await json(await post(url, handle.token, { dream: true }))).dream).toBe(true);
    await post(url, handle.token, { dream: 'false' });
    expect((await loadRootConfig(configPath))!.profiles[profile]!.preferences?.dream).toBe(true);
    expect((await json(await post(url, handle.token, { dream: false }))).dream).toBe(false);
    expect((await json(await get(url, handle.token))).dreamAuto).toBe(false);
    expect((await json(await post(url, handle.token, { dreamAuto: true }))).dreamAuto).toBe(true);
    await post(url, handle.token, { dreamAuto: 'false' });
    expect((await loadRootConfig(configPath))!.profiles[profile]!.preferences?.dreamAuto).toBe(true);
    expect((await json(await post(url, handle.token, { dreamAuto: false }))).dreamAuto).toBe(false);
    expect((await json(await post(url, handle.token, { smartSession: true }))).smartSession).toBe(true);
    if (online.has(profile)) expect(online.get(profile).cfg.preferences.smartSession).toBe(true);
    expect((await loadRootConfig(configPath))!.profiles[profile]!.preferences?.smartSession).toBe(true);
    // Older clients/invalid submissions must preserve the existing preference.
    await post(url, handle.token, { maxConcurrentRuns: 4 });
    await post(url, handle.token, { smartSession: 'false' });
    expect((await json(await get(url, handle.token))).smartSession).toBe(true);
    expect((await json(await post(url, handle.token, { smartSession: false }))).smartSession).toBe(false);
    expect((await loadRootConfig(configPath))!.profiles[profile]!.preferences?.smartSession).toBe(false);
  });
  it('shows 梦境整理 status and runs it only for a profile this process hosts', async () => {
    // offline profile: read from its state file, nothing written back, no actions
    await writeFile(
      join(rootDir, 'profiles', 'work', 'dream-state.json'),
      JSON.stringify({
        version: 1,
        sessions: {},
        published: [],
        runs: [{ id: 'b1', status: 'running', actorId: 'ou', startedAt: 1, sessions: 0, scopes: 0, exchanges: 0, memoryItems: 0, skillItems: 0, rejected: 0, deferred: [], targets: [{ repo: 'knowledge', label: '知识库', branch: 'dream/b1', phase: 'pr-created', items: 1, prUrl: 'https://x/pull/3', prNumber: 3, checkoutDir: '/secret/path', body: 'draft text' }] }],
      }),
    );
    const offline = await json(await get('/api/dream?profile=work', handle.token));
    expect(offline).toMatchObject({ live: false, enabled: false, running: { id: 'b1', trigger: 'manual' }, openedPrs: 1, auto: { enabled: false } });
    expect(JSON.stringify(offline)).not.toContain('/secret/path');
    expect(JSON.stringify(offline)).not.toContain('draft text');
    const refused = await post('/api/dream?profile=work', handle.token, { action: 'run' });
    expect(refused.status).toBe(409);
    expect(JSON.parse(await readFile(join(rootDir, 'profiles', 'work', 'dream-state.json'), 'utf8')).runs[0].status).toBe('running');

    // hosted profile: actions go to its live service
    const start = vi.fn(async () => ({ run: { id: 'b2' } }));
    const revert = vi.fn(async (id: string) => ({ id, results: [{ label: '知识库', prUrl: 'https://x/pull/4', note: '撤销 Draft PR 已开' }] }));
    online.get('claude').dream = {
      status: async () => ({ enabled: true, settings: {}, agent: 'Claude Code', targets: { knowledge: {}, skills: {} }, runs: [], openedPrs: 0, pendingDrafts: 0, trackedSessions: 0, auto: { enabled: false, settings: {}, ledger: { consecutiveFailures: 0 } } }),
      start,
      cancel: () => false,
      revert,
    };
    const started = await json(await post('/api/dream?profile=claude', handle.token, { action: 'run' }));
    expect(started).toMatchObject({ live: true, message: expect.stringContaining('b2') });
    expect(start).toHaveBeenCalledWith({ id: 'web-console', name: 'Web 控制台' });
    const reverted = await json(await post('/api/dream?profile=claude', handle.token, { action: 'revert', id: 'b1' }));
    expect(reverted).toMatchObject({ message: expect.stringContaining('撤销 Draft PR 已开') });
    expect(revert).toHaveBeenCalledWith('b1');
    expect((await post('/api/dream?profile=claude', handle.token, { action: 'revert' })).status).toBe(400);
    expect((await post('/api/dream?profile=claude', handle.token, { action: 'nope' })).status).toBe(400);
  });

  it('rejects API calls without the token', async () => {
    expect((await get('/api/status')).status).toBe(401);
    expect((await get('/api/config', 'wrong-token-value')).status).toBe(401);
  });

  it('rejects cross-origin requests', async () => {
    const res = await get('/api/status', handle.token, { origin: 'http://evil.example.com' });
    expect(res.status).toBe(403);
  });

  it('serves the console shell without a token', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('控制台');
  });

  it('returns status and config for the active (online) profile', async () => {
    const status = await json(await get('/api/status', handle.token));
    expect(status).toMatchObject({ hosted: true, version: 'test', activeProfile: 'claude', online: 1 });

    const config = await json(await get('/api/config', handle.token));
    expect(config.mode).toBe('personal');
    expect(config.live).toBe(true);
  });

  it('CFG-02 uses the selected profile’s Codex catalog and falls back to its local file', async () => {
    const home = join(rootDir, 'profiles', 'work', 'codex-home');
    const binaryPath = join(rootDir, 'fake-codex');
    await mkdir(home);
    await writeFile(join(home, 'models_cache.json'), '{"models":[{"slug":"gpt-local"}]}');
    await writeFile(binaryPath, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const root = (await loadRootConfig(configPath))!;
    root.profiles.work = createDefaultProfileConfig({
      agentKind: 'codex',
      codex: { binaryPath, inheritCodexHome: false },
      accounts: { app },
    });
    await saveRootConfig(root, configPath);

    const url = '/api/config?profile=work';
    const fallback = await json(await get(url, handle.token));
    expect(fallback.models.map((m: { value: string }) => m.value)).toEqual(['default', 'gpt-local']);

    await writeFile(join(home, 'remote-models.json'), '{"models":[{"slug":"gpt-remote"}]}');
    await writeFile(binaryPath, '#!/bin/sh\ncat "$CODEX_HOME/remote-models.json"\n');
    const refreshed = await json(await get(url, handle.token));
    expect(refreshed.models.map((m: { value: string }) => m.value)).toEqual(['default', 'gpt-remote']);
    expect((await json(await post(url, handle.token, { model: 'gpt-remote' }))).model).toBe('gpt-remote');
  });

  it('applies a config change live to an online profile and persists it', async () => {
    const view = await json(
      await post('/api/config', handle.token, { mode: 'team', maxConcurrentRuns: 7, requireMentionInGroup: false }),
    );
    expect(view.mode).toBe('team');
    expect(view.live).toBe(true);
    expect(online.get('claude').profileConfig.mode).toBe('team'); // in-memory controls updated

    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    expect(saved.profiles.claude.mode).toBe('team');
  });

  it('CARD-01 persists a theme for one bot without switching its reply mode', async () => {
    const url = '/api/config?profile=claude';
    const before = await json(await get(url, handle.token));
    expect(before.cardTheme).toBe('classic');
    const saved = await json(await post(url, handle.token, { cardTheme: 'turquoise' }));
    expect(saved.cardTheme).toBe('turquoise');
    expect(saved.messageReply).toBe(before.messageReply);
    expect((await loadRootConfig(configPath))!.profiles.claude!.preferences.cardTheme).toBe('turquoise');
    expect(online.get('claude').profileConfig.preferences.cardTheme).toBe('turquoise');
    expect((await json(await get('/api/config?profile=work', handle.token))).cardTheme).toBe('classic');
    expect((await json(await post(url, handle.token, { cardTheme: 'invalid' }))).cardTheme).toBe('turquoise');
    expect((await json(await post(url, handle.token, { cardTheme: 'classic' }))).cardTheme).toBe('classic');
  });

  it('round-trips the memory pressure protection switch', async () => {
    const url = '/api/config?profile=claude';
    expect((await json(await get(url, handle.token))).memoryPressureGate).toBe(false);
    expect((await json(await post(url, handle.token, { memoryPressureGate: true }))).memoryPressureGate).toBe(true);
    expect((await loadRootConfig(configPath))!.profiles.claude!.preferences.memoryPressureGate).toBe(true);
    expect(online.get('claude').profileConfig.preferences.memoryPressureGate).toBe(true);
    expect((await json(await post(url, handle.token, { memoryPressureGate: false }))).memoryPressureGate).toBe(false);
  });

  it('persists the forced thread reply setting', async () => {
    const url = '/api/config?profile=claude';
    expect((await json(await get(url, handle.token))).forceReplyInThread).toBe(false);
    expect((await json(await post(url, handle.token, { forceReplyInThread: true }))).forceReplyInThread).toBe(true);
    expect((await loadRootConfig(configPath))!.profiles.claude!.preferences.forceReplyInThread).toBe(true);
  });

  it('round-trips topic-session retention and rejects invalid values', async () => {
    const url = '/api/config?profile=claude';
    expect((await json(await get(url, handle.token))).topicSessionRetentionMonths).toBe(3);
    const saved = await json(await post(url, handle.token, { topicSessionRetentionMonths: 6 }));
    expect(saved.topicSessionRetentionMonths).toBe(6);
    expect(online.get('claude').cfg.preferences.topicSessionRetentionMonths).toBe(6);
    expect((await loadRootConfig(configPath))!.profiles.claude!.preferences.topicSessionRetentionMonths).toBe(6);

    for (const invalid of [-1, 1.5, '3']) {
      const response = await post(url, handle.token, { topicSessionRetentionMonths: invalid });
      expect(response.status).toBe(400);
    }
    expect((await json(await post(url, handle.token, { topicSessionRetentionMonths: 0 }))).topicSessionRetentionMonths).toBe(0);
  });

  it('reads and writes an offline profile on disk (deferred, live=false)', async () => {
    const view = await json(await get('/api/config?profile=work', handle.token));
    expect(view.live).toBe(false);

    const saved = await json(
      await post('/api/config?profile=work', handle.token, { mode: 'team' }),
    );
    expect(saved.live).toBe(false);
    const disk = JSON.parse(await readFile(configPath, 'utf8'));
    expect(disk.profiles.work.mode).toBe('team');
    expect(disk.profiles.claude.mode).toBe('personal');
  });

  it('adds and removes access entries', async () => {
    const added = await json(await post('/api/access', handle.token, { action: 'add', kind: 'user', id: 'ou_alice' }));
    expect(added.allowedUsers).toContain('ou_alice');
    const removed = await json(await post('/api/access', handle.token, { action: 'remove', kind: 'user', id: 'ou_alice' }));
    expect(removed.allowedUsers).not.toContain('ou_alice');
  });

  it('sets and clears a per-chat @-mention override, and drops it when the chat is removed', async () => {
    await json(await post('/api/access', handle.token, { action: 'add', kind: 'chat', id: 'oc_grp' }));

    // Set an override (respond to all — no @ needed).
    const set = await json(
      await post('/api/access', handle.token, { action: 'set-mention', kind: 'chat', id: 'oc_grp', requireMention: false }),
    );
    expect(set.chatRequireMention).toEqual({ oc_grp: false });
    expect(online.get('claude').profileConfig.access.chatRequireMention).toEqual({ oc_grp: false });

    // Clear it (follow global) with null.
    const cleared = await json(
      await post('/api/access', handle.token, { action: 'set-mention', kind: 'chat', id: 'oc_grp', requireMention: null }),
    );
    expect(cleared.chatRequireMention).toEqual({});

    // Re-set then remove the chat → override is dropped too.
    await json(await post('/api/access', handle.token, { action: 'set-mention', kind: 'chat', id: 'oc_grp', requireMention: true }));
    const afterRemove = await json(
      await post('/api/access', handle.token, { action: 'remove', kind: 'chat', id: 'oc_grp' }),
    );
    expect(afterRemove.allowedChats).not.toContain('oc_grp');
    expect(afterRemove.chatRequireMention).toEqual({});
  });

  it('lists profiles with online flag from the supervisor', async () => {
    const { profiles } = await json(await get('/api/profiles', handle.token));
    const byName = Object.fromEntries(profiles.map((p: { name: string }) => [p.name, p]));
    expect(byName.claude.running).toBe(true);
    expect(byName.claude.hostedHere).toBe(true);
    expect(byName.work.running).toBe(false);
    expect(byName.work.hostedHere).toBe(false);
  });

  it('reports a profile kept alive by another process as running but not hosted here', async () => {
    // Simulate a separate `start --profile work` daemon: a live registry
    // entry this console's in-memory supervisor never started.
    await register({
      appId: 'cli_work',
      tenant: 'feishu',
      profileName: 'work',
      agentKind: 'claude',
      configPath,
      version: 'test',
      registryFile: resolveAppPaths({ rootDir }).userRegistryFile,
    });

    const { profiles } = await json(await get('/api/profiles', handle.token));
    const byName = Object.fromEntries(profiles.map((p: { name: string }) => [p.name, p]));
    expect(byName.work.running).toBe(true);
    expect(byName.work.hostedHere).toBe(false);
  });

  it('lists online channels from the supervisor', async () => {
    const { bots } = await json(await get('/api/bots', handle.token));
    expect(bots.map((b: { profileName: string }) => b.profileName)).toEqual(['claude']);
  });

  it('starts and stops a profile via the supervisor', async () => {
    expect((await post('/api/profiles/start', handle.token, { profile: 'work' })).status).toBe(200);
    expect(online.has('work')).toBe(true);
    expect((await post('/api/profiles/stop', handle.token, { profile: 'claude' })).status).toBe(200);
    expect(online.has('claude')).toBe(false);
  });

  it('returns 404 for an unknown QR registration session', async () => {
    const res = await get('/api/profiles/qr/status?sessionId=nope', handle.token);
    expect(res.status).toBe(404);
  });

  it('lists runs from a hosted profile via its runsMonitor', async () => {
    // Fixed before the request: computing it inside snapshot() would land
    // after the server read its clock and make the elapsed time 4999ms.
    const startedAt = Date.now() - 5_000;
    online.get('claude').runsMonitor = {
      snapshot: () => [
        {
          scope: 'oc_chat_a',
          source: 'im',
          chatId: 'oc_chat_a',
          promptPreview: '写周报',
          startedAt,
          queueDepth: 1,
        },
      ],
      interrupt: () => true,
    };
    online.get('claude').knownChats = [{ id: 'oc_chat_a', name: '研发群' }];

    const { runs } = await json(await get('/api/runs', handle.token));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      profile: 'claude',
      scope: 'oc_chat_a',
      chatName: '研发群',
      promptPreview: '写周报',
      queueDepth: 1,
      source: 'im',
      status: 'running',
    });
    expect(runs[0].elapsedMs).toBeGreaterThanOrEqual(5_000);
  });

  it('groups the status page by bot with sponsor, quota and enriched sessions', async () => {
    const startedAt = Date.now() - 5_000;
    online.get('claude').runsMonitor = {
      snapshot: () => [{ scope: 'oc_chat_a', source: 'im', chatId: 'oc_chat_a', promptPreview: '写周报', startedAt, queueDepth: 2 }],
      interrupt: () => true,
    };
    online.get('claude').knownChats = [{ id: 'oc_chat_a', name: '研发群' }];
    const record = { runId: 'r1', scope: 'oc_chat_a', chatId: 'oc_chat_a', originMessageId: 'om_1', promptPreview: '写周报', startedAt, ownerPid: process.pid,
      chatType: 'group' as const, actorName: '李爽', orphan: false, activity: { ts: startedAt + 1_000, event: 'tool-in-flight', phase: 'start', tool: 'Bash' } };
    snapshot = {
      now: 0, host: 'mac.local', cores: 8, load: 1.5,
      metrics: { cpuPercent: 12, memoryTotal: 16, memoryNonFree: 15, memoryUsed: 10, memoryCached: 5, memoryPressureLevel: 1, uptimeSeconds: 60 },
      bots: [
        { profile: 'claude', name: 'stale-name', agent: 'claude', online: true, runs: [record],
          subscription: { sponsor: 'alice', loading: false, quota: { blocked: true, windows: [
            { label: '5 小时窗口', usedPercent: 100, resets: '2026-10-23T12:00:00Z' },
            { label: '本周', usedPercent: 21, resets: 'whenever' },
          ] } } },
        { profile: 'ghost', name: 'ghost', agent: 'unknown', online: false, runs: [] },
        { profile: 'work', name: 'work', agent: 'claude', online: false, runs: [], subscription: { loading: true } },
      ],
    };

    const view = await json(await get('/api/monitor', handle.token));
    expect(view).toMatchObject({ host: 'mac', cores: 8, metrics: { cpuPercent: 12, memoryTotal: 16, memoryNonFree: 15, memoryUsed: 10, memoryCached: 5, memoryPressureLevel: 1 } });
    // Stable snapshot order; a profile with nothing to show is left out.
    expect(view.bots.map((b: { profile: string }) => b.profile)).toEqual(['claude', 'work']);
    const [claude, work] = view.bots;
    expect(claude).toMatchObject({ name: 'bot-claude', agent: 'claude', online: true, hosted: true, sponsor: 'alice', quotaLoading: false });
    expect(claude.quota).toEqual({ blocked: true, windows: [
      { label: '5 小时窗口', usedPercent: 100, resets: '2026-10-23T12:00:00Z', resetAt: Date.parse('2026-10-23T12:00:00Z') },
      { label: '本周', usedPercent: 21, resets: 'whenever' },
    ] });
    expect(claude.runs).toHaveLength(1);
    expect(claude.runs[0]).toMatchObject({ scope: 'oc_chat_a', chatName: '研发群', chatType: 'group', actorName: '李爽',
      activity: 'Bash', activityAt: startedAt + 1_000, queueDepth: 2, status: 'running', promptPreview: '写周报' });
    expect(work).toMatchObject({ online: false, hosted: false, quotaLoading: true, runs: [] });
    expect(work.quota).toBeUndefined();

    expect((await get('/api/monitor')).status).toBe(401);
  });

  it('exposes the shared coding board only to an authenticated client', async () => {
    snapshot.codingBoard = { observedAt: 123, tasks: [{ key: 'ABC-1', jira: 'ABC-1', title: 'Example', repo: 'repo', phase: '等 review', worktrees: [] }], merged: [], queue: [], workers: [], counts: { '等 review': 1 }, idle: 0, projects: [] };
    expect((await get('/api/monitor')).status).toBe(401);
    const result = await json(await get('/api/monitor', handle.token));
    expect(result.codingBoard).toMatchObject({ observedAt: 123, tasks: [{ key: 'ABC-1', jira: 'ABC-1', phase: '等 review' }] });
  });

  it('BOARD-02 switches a project gear from the console with auth, validation and 404', async () => {
    const { projectsDir, readProject, registerProject } = await import('../../../src/coding-board/projects');
    const dir = projectsDir(resolveAppPaths({ rootDir }).rootDir);
    await registerProject(dir, { id: 'ems-sim-p1', title: 'ems-sim 一期', repo: '/w/ems-sim', milestones: [{ id: 'M0', title: 'm', items: [{ id: 'a', title: 'a', state: 'done' }, { id: 'b', title: 'b' }] }] });
    const unauth = await fetch(`${base}/api/coding/projects/ems-sim-p1/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'manual' }) });
    expect(unauth.status).toBe(401);
    expect((await post('/api/coding/projects/ems-sim-p1/mode', handle.token, { mode: 'turbo' })).status).toBe(400);
    expect((await post('/api/coding/projects/missing/mode', handle.token, { mode: 'manual' })).status).toBe(404);
    expect((await post('/api/coding/projects/..%2Fetc/mode', handle.token, { mode: 'manual' })).status).toBe(404);
    expect((await readProject(dir, 'ems-sim-p1')).mode).toBe('auto');
    const res = await post('/api/coding/projects/ems-sim-p1/mode', handle.token, { mode: 'manual' });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ id: 'ems-sim-p1', mode: 'manual', totals: { done: 1, total: 2, percent: 50 } });
    expect(await readProject(dir, 'ems-sim-p1')).toMatchObject({ mode: 'manual', modeChangedBy: 'web' });
  });

  it('BOARD-05 switches a build machine from the console with auth, validation and the refusal reason', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ui-workers-'));
    const bin = join(dir, 'build-queue'), log = join(dir, 'log');
    await writeFile(bin, `#!/bin/bash\n[ "$2" = mac ] || { echo "[build-queue] 机器池里没有 $2" >&2; exit 2; }\necho "$*" >> ${log}\n`);
    const before = process.env.BUILD_QUEUE_BIN;
    process.env.BUILD_QUEUE_BIN = bin;
    try {
      const unauth = await fetch(`${base}/api/coding/workers/mac/accepting`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accepting: false }) });
      expect(unauth.status).toBe(401);
      expect((await post('/api/coding/workers/mac/accepting', handle.token, { accepting: 'no' })).status).toBe(400);
      expect((await post('/api/coding/workers/..%2Fetc/accepting', handle.token, { accepting: false })).status).toBe(404);
      expect((await post('/api/coding/workers/--until/accepting', handle.token, { accepting: false })).status).toBe(404);
      const refused = await post('/api/coding/workers/nope/accepting', handle.token, { accepting: false });
      expect(refused.status).toBe(409);
      expect(JSON.stringify(await json(refused))).toContain('机器池里没有 nope');
      expect(await json(await post('/api/coding/workers/mac/accepting', handle.token, { accepting: false }))).toEqual({ name: 'mac', accepting: false });
      expect(await json(await post('/api/coding/workers/mac/accepting', handle.token, { accepting: true }))).toEqual({ name: 'mac', accepting: true });
      expect(await readFile(log, 'utf8')).toBe('--pause mac\n--resume mac\n');
    } finally {
      if (before === undefined) delete process.env.BUILD_QUEUE_BIN; else process.env.BUILD_QUEUE_BIN = before;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('BOARD-07 lists, adds, edits, checks and removes build machines with auth and validation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ui-pool-'));
    const bin = join(dir, 'build-queue'), log = join(dir, 'log');
    await writeFile(bin, `#!/bin/bash
[ "$1" = --status ] && { echo '{"version":1,"manage":true,"workers":[]}'; exit; }
[ "$1" = --check ] && { echo "[$2] 可连接"; exit; }
[ "$2" = list ] && { echo '{"version":1,"workers":[{"name":"mac","host":"me@box"}]}'; exit; }
[ "$3" = busy ] && { echo "[build-queue] busy 上还有 1 个构建在跑" >&2; exit 1; }
echo "$* $(cat)" >> ${log}
`);
    const before = process.env.BUILD_QUEUE_BIN;
    process.env.BUILD_QUEUE_BIN = bin;
    try {
      expect((await fetch(`${base}/api/coding/workers`)).status).toBe(401);
      for (const path of ['', '/mac', '/mac/remove', '/mac/check']) expect((await fetch(`${base}/api/coding/workers${path}`, { method: 'POST', body: '{}' })).status).toBe(401);
      expect(await json(await fetch(`${base}/api/coding/workers`, { headers: { 'x-ui-token': handle.token } }))).toEqual({ supported: true, workers: [{ name: 'mac', host: 'me@box' }] });
      expect((await post('/api/coding/workers', handle.token, { host: 'b' })).status).toBe(400);
      expect((await post('/api/coding/workers', handle.token, { name: 'x', host: 'b', ssh: ['sh'] })).status).toBe(400);
      expect((await post('/api/coding/workers/mac', handle.token, {})).status).toBe(400);
      expect((await post('/api/coding/workers/--x/remove', handle.token, {})).status).toBe(404);
      expect((await post('/api/coding/workers/..%2Fx', handle.token, { slots: 2 })).status).toBe(404);
      expect(await json(await post('/api/coding/workers', handle.token, { name: 'x', host: 'b' }))).toEqual({ name: 'x' });
      expect((await post('/api/coding/workers/x', handle.token, { envFile: null })).status).toBe(200);
      expect(await json(await post('/api/coding/workers/x/check', handle.token, {}))).toEqual({ ok: true, output: '[x] 可连接' });
      expect((await post('/api/coding/workers/x/remove', handle.token, {})).status).toBe(200);
      const refused = await post('/api/coding/workers/busy/remove', handle.token, {});
      expect(refused.status).toBe(409);
      expect(await json(refused)).toEqual({ error: 'busy 上还有 1 个构建在跑' });
      expect(await readFile(log, 'utf8')).toBe('--pool add {"name":"x","host":"b"}\n--pool set x {"env_file":null}\n--pool remove x \n');
    } finally {
      if (before === undefined) delete process.env.BUILD_QUEUE_BIN; else process.env.BUILD_QUEUE_BIN = before;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('archives and restores a plan project from the console', async () => {
    const { projectsDir, readProject, registerProject } = await import('../../../src/coding-board/projects');
    const dir = projectsDir(resolveAppPaths({ rootDir }).rootDir);
    await registerProject(dir, { id: 'to-archive', title: 'x', repo: '/w/x', milestones: [{ id: 'M0', title: 'm', items: [{ id: 'a', title: 'a', state: 'done' }] }] });
    const unauth = await fetch(`${base}/api/coding/projects/to-archive/archive`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived: true }) });
    expect(unauth.status).toBe(401);
    expect((await post('/api/coding/projects/to-archive/archive', handle.token, { archived: 'yes' })).status).toBe(400);
    expect((await post('/api/coding/projects/missing/archive', handle.token, { archived: true })).status).toBe(404);
    expect((await post('/api/coding/projects/..%2Fetc/archive', handle.token, { archived: true })).status).toBe(404);
    const res = await post('/api/coding/projects/to-archive/archive', handle.token, { archived: true });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ id: 'to-archive', archived: true });
    expect((await readProject(dir, 'to-archive')).archived).toBe(true);
    expect(await json(await post('/api/coding/projects/to-archive/archive', handle.token, { archived: false }))).toEqual({ id: 'to-archive', archived: false });
    expect((await readProject(dir, 'to-archive')).archived).toBe(false);
  });

  it('stops a hosted run and rejects stop for a non-hosted profile', async () => {
    const interrupted: string[] = [];
    online.get('claude').runsMonitor = {
      snapshot: () => [],
      interrupt: (scope: string) => {
        interrupted.push(scope);
        return true;
      },
    };

    const ok = await post('/api/runs/stop', handle.token, { profile: 'claude', scope: 'oc_chat_a' });
    expect(ok.status).toBe(200);
    expect(await json(ok)).toEqual({ ok: true, interrupted: true });
    expect(interrupted).toEqual(['oc_chat_a']);

    // 'work' is on disk but not hosted here → observe-only.
    const denied = await post('/api/runs/stop', handle.token, { profile: 'work', scope: 'oc_x' });
    expect(denied.status).toBe(409);

    const missing = await post('/api/runs/stop', handle.token, { profile: 'claude' });
    expect(missing.status).toBe(400);
  });
});
