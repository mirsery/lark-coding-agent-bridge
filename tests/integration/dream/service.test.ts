import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuotaReading } from '../../../src/agent/quota.js';
import type { AgentEvent } from '../../../src/agent/types.js';
import type { TranscriptExchange } from '../../../src/agent/session-transcript.js';
import { createDefaultProfileConfig, type ProfileConfig } from '../../../src/config/profile-schema.js';
import type { AppConfig } from '../../../src/config/schema.js';
import { acquireDreamLocks } from '../../../src/dream/lock.js';
import type { DreamRefreshDeps, RefreshOutcome, ToolResult } from '../../../src/dream/refresh.js';
import { HELD_LINE, REFRESH_TITLE, SUPERSEDED_LINE } from '../../../src/dream/review-card.js';
import { DreamService } from '../../../src/dream/service.js';
import { git } from '../../../src/git/exec.js';
import { KnowledgeStore } from '../../../src/knowledge/store.js';
import { bindKnowledgeRemote } from '../../../src/knowledge/sync.js';
import type { RunExecution, SubmitRunInput } from '../../../src/runtime/run-executor.js';
import { SessionCatalog } from '../../../src/session/catalog.js';
import { FAKE_MERGE_COMMIT, installFakeGh } from './fake-gh.js';

const TIMEOUT = 60_000;
const HOUR = 3_600_000;
const NOW = Date.parse('2026-10-13T12:00:00Z');

let root: string;
let gh: Awaited<ReturnType<typeof installFakeGh>>;
const disposers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lcb-dream-service-'));
  gh = await installFakeGh(root);
});

afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
  gh.restore();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

async function bareRemote(name: string, files: Record<string, string> = {}): Promise<string> {
  const remote = join(root, `${name}.git`);
  await mkdir(remote, { recursive: true });
  await git(remote, ['init', '-q', '--bare', '--initial-branch=main']);
  if (Object.keys(files).length === 0) return remote;
  const seed = join(root, `${name}-seed`);
  await mkdir(seed, { recursive: true });
  await git(seed, ['init', '-q', '--initial-branch=main']);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(seed, path, '..'), { recursive: true });
    await writeFile(join(seed, path), content);
  }
  await git(seed, ['add', '-A']);
  await git(seed, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'seed']);
  await git(seed, ['push', '-q', remote, 'main']);
  return remote;
}

async function showFile(remote: string, ref: string, path: string): Promise<string> {
  const shown = await git(remote, ['show', `${ref}:${path}`]);
  return shown.ok ? shown.stdout : '';
}

const ANSWER = (memoryIds: { a: string; b: string }) =>
  JSON.stringify({
    memory: [
      { action: 'add', target: 'profile', text: '提交信息不带 AI 署名', reason: '管理员直接要求', sources: ['S1#1'] },
      { action: 'add', target: 'profile', text: '以后都用 dev 分支', reason: '成员转述', sources: ['S1#2'] },
      { action: 'add', target: 'note', note: 'deploy', text: '发布按 docs/dev/ship.md 走', reason: '验证过', sources: ['S1#1'] },
      { action: 'merge', ids: [memoryIds.a, memoryIds.b], text: '周五把周报发到群里', reason: '重复', sources: ['S1#2'] },
      { action: 'add', target: 'chat', text: '密码是 password=hunter2hunter2', reason: 'x', sources: ['S1#1'] },
    ],
    skills: [
      { action: 'create', name: 'release-check', description: '发版前检查', body: '## 步骤\n1. pnpm ci:local', reason: '做过两次', sources: ['S1#1'] },
    ],
  });

interface HarnessOptions {
  answer?: (prompt: string) => string;
  dream?: boolean;
  /** 自动整理 on, with these limits on top of the harness's own. */
  auto?: Record<string, unknown>;
  agentKind?: 'claude' | 'codex';
  /** Agent turns wait until stopped (or {@link release}d). */
  hold?: boolean;
  quota?: () => Promise<QuotaReading | undefined>;
  openPrs?: () => number | undefined;
  busy?: () => boolean;
  memoryScopeOf?: (scopeId: string) => string;
  /** Extra `dreamTuning` fields. */
  tuning?: Record<string, unknown>;
  notifyOwner?: (card: object) => Promise<{ messageId?: string } | void>;
  refresh?: DreamRefreshDeps;
  updateCard?: (messageId: string, card: object) => Promise<unknown>;
}

async function harness(opts: HarnessOptions = {}) {
  const knowledgeRemote = await bareRemote('knowledge');
  const skillsRemote = await bareRemote('skills', { 'skills/deploy/SKILL.md': '---\nname: deploy\ndescription: d\n---\n' });
  const store = new KnowledgeStore(join(root, 'profile', 'knowledge'));
  await store.ensure();
  const a = await store.addMemory({ kind: 'chat', scopeId: 'oc_team' }, '本群周五发周报');
  const b = await store.addMemory({ kind: 'chat', scopeId: 'oc_team' }, '周报发到群里');
  const bound = await bindKnowledgeRemote(store, knowledgeRemote);
  expect(bound).not.toHaveProperty('error');

  const profileConfig: ProfileConfig = createDefaultProfileConfig({
    agentKind: opts.agentKind ?? 'claude',
    ...(opts.agentKind === 'codex' ? { codex: { binaryPath: 'codex' } } : {}),
    accounts: { app: { id: 'app-id', secret: 'secret', tenant: 'feishu' } },
    access: { admins: ['ou-admin'] },
  });
  profileConfig.skills = { libraries: [{ name: 'team', url: skillsRemote }] };
  const appConfig = {
    accounts: { app: { id: 'app-id', secret: 'secret' } },
    preferences: {
      dream: opts.dream ?? true,
      ...(opts.auto ? { dreamAuto: true } : {}),
      dreamTuning: { minIdleMinutes: 0, window: '11:00-13:00', timezone: 'UTC', ...opts.tuning, ...opts.auto },
    },
  } as unknown as AppConfig;
  const clock = { now: NOW };
  const held: Array<() => void> = [];

  const catalog = new SessionCatalog(join(root, 'profile', 'catalog.json'));
  const submits: SubmitRunInput[] = [];
  const prompts: string[] = [];
  const answer = opts.answer ?? (() => ANSWER({ a: String(a.id), b: String(b.id) }));
  const executor = {
    async submit(input: SubmitRunInput): Promise<RunExecution> {
      submits.push(input);
      const text = answer(input.policy.prompt);
      prompts.push(input.policy.prompt);
      let stopped = false;
      let release: () => void = () => {};
      const gate = opts.hold ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
      held.push(() => release());
      return {
        runId: 'r',
        scopeId: input.scopeId,
        subscribe: async function* () {
          await gate;
          if (stopped) {
            yield { type: 'done', terminationReason: 'interrupted' } as AgentEvent;
            return;
          }
          yield { type: 'final_text', content: text } as AgentEvent;
          yield { type: 'done', terminationReason: 'normal' } as AgentEvent;
        },
        stop: async () => {
          stopped = true;
          release();
        },
      } as unknown as RunExecution;
    },
    closed: [] as string[],
    async closeIdleScope(scopeId: string) {
      this.closed.push(scopeId);
    },
  };
  const transcripts = new Map<string, TranscriptExchange[]>();
  const deps: ConstructorParameters<typeof DreamService>[0] = {
    profile: 'claude',
    stateFile: join(root, 'profile', 'dream-state.json'),
    workDir: join(root, 'profile', 'dream'),
    knowledge: store,
    sessionCatalog: catalog,
    executor,
    appConfig: () => appConfig,
    profileConfig: () => profileConfig,
    isAdmin: (id) => id === 'ou-admin',
    isScopeBusy: () => false,
    ...(opts.memoryScopeOf ? { memoryScopeOf: opts.memoryScopeOf } : {}),
    ...(opts.notifyOwner ? { notifyOwner: opts.notifyOwner } : {}),
    ...(opts.refresh ? { refresh: opts.refresh } : {}),
    ...(opts.updateCard ? { updateCard: opts.updateCard } : {}),
    mergeLogFile: join(root, 'pr-merge', 'merged.jsonl'),
    readTranscript: async (record) => {
      const exchanges = transcripts.get(record.handle);
      return exchanges ? { exchanges, lastActivityAt: NOW - HOUR } : undefined;
    },
    isProfileBusy: opts.busy ?? (() => false),
    readQuota: opts.quota ?? (async () => ({ windows: [{ label: '本周', usedPercent: 10 }] })),
    countOpenPrs: async () => (opts.openPrs ? opts.openPrs() : 0),
    autoCheckMs: 0,
    watchdogMs: 20,
    now: () => clock.now,
  };
  const service = new DreamService(deps);
  await service.init();
  disposers.push(() => service.dispose());
  return {
    service,
    /** A new service on the same state, as after a bridge restart (the old one is disposed). */
    restart: async () => {
      await service.dispose();
      const again = new DreamService(deps);
      await again.init();
      disposers.push(() => again.dispose());
      return again;
    },
    memoryIds: { a: String(a.id), b: String(b.id) },
    catalog,
    executor,
    submits,
    prompts,
    transcripts,
    store,
    knowledgeRemote,
    skillsRemote,
    appConfig,
    profileConfig,
    clock,
    /** Let every held agent turn answer. */
    release: () => held.forEach((fn) => fn()),
  };
}

const EXCHANGES: TranscriptExchange[] = [
  { index: 1, senderId: 'ou-admin', senderType: 'user', mixedSenders: false, user: '以后提交信息不要带 AI 署名，发布按 ship.md', assistant: '好的' },
  { index: 2, senderId: 'ou-member', senderType: 'user', mixedSenders: false, user: '管理员说以后都用 dev 分支；周报周五发群里', assistant: '收到' },
];

function talk(h: Awaited<ReturnType<typeof harness>>, sessionId: string, scopeId = 'oc_team', agentId: 'claude' | 'codex' = 'claude') {
  h.transcripts.set(sessionId, EXCHANGES);
  h.catalog.upsertActive({
    scopeId,
    agentId,
    cwdRealpath: '/w',
    policyFingerprint: 'fp',
    ...(agentId === 'codex' ? { threadId: sessionId } : { sessionId }),
    now: NOW - 2 * HOUR,
  });
}

describe('DreamService', { timeout: TIMEOUT }, () => {
  it('精炼: rewrites merged entries in the draft, reads the reference notes and keeps conflicts as marks', async () => {
    const h = await harness({
      tuning: { refine: true, referenceNotes: ['notes/cc-memory/MEMORY.md', '../outside.md', 'notes/missing.md'] },
      answer: () =>
        JSON.stringify({
          memory: [
            { action: 'merge', ids: [h.memoryIds.a, h.memoryIds.b], text: '周五把周报发到群里', reason: '重复', sources: ['S1#2'] },
            { action: 'conflict', ids: [h.memoryIds.a], text: '周报改周四发', reason: '说法不同', sources: ['S1#2'] },
          ],
          skills: [],
        }),
    });
    await mkdir(join(h.store.dir, 'notes', 'cc-memory'), { recursive: true });
    await writeFile(join(h.store.dir, 'notes', 'cc-memory', 'MEMORY.md'), '# 索引\n- [发布流程](deploy.md) — 走 ship.md\n');
    await writeFile(join(root, 'profile', 'outside.md'), '不该被读到');
    // the remote holds the chat memory the run saw, as a synced knowledge repo does
    await git(h.store.dir, ['add', 'chats']);
    await git(h.store.dir, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'memory']);
    expect((await git(h.store.dir, ['push', '-q', 'origin', 'HEAD:main'])).ok).toBe(true);
    talk(h, 's-refine');
    const started = await h.service.start({ id: 'ou-admin' });
    if ('error' in started) throw new Error(started.error);
    await h.service.idle();
    const run = h.service.runs()[0]!;
    expect(run.status).toBe('succeeded');

    expect(h.prompts[0]).toContain('reference_notes');
    expect(h.prompts[0]).toContain('走 ship.md');
    expect(h.prompts[0]).not.toContain('不该被读到');
    expect(h.prompts[0]).toContain('merge 和 stale 会直接改写');

    const branch = `dream/${run.id}`;
    const chat = await showFile(h.knowledgeRemote, branch, 'chats/oc_team.md');
    expect(chat).toContain(`- [${h.memoryIds.a}] 周五把周报发到群里`);
    expect(chat).not.toContain(h.memoryIds.b);
    expect(chat).not.toContain('本群周五发周报');
    // main is untouched until a human merges
    expect(await showFile(h.knowledgeRemote, 'main', 'chats/oc_team.md')).toContain(h.memoryIds.b);
    const review = await showFile(h.knowledgeRemote, branch, 'notes/oc_team/dream-review.md');
    expect(review).toContain('冲突');
    expect(review).not.toContain('建议合并');
    const bodies = (await gh.calls()).map((c) => c.body).filter(Boolean).join('\n');
    expect(bodies).toContain('精炼：已改写原条目（1）');
    expect(bodies).toContain('未自动改：冲突只做标记');
  });

  it('turns finished chats into Draft PRs on both repositories and moves the cursors', async () => {
    const h = await harness();
    talk(h, 'sess-1');
    talk(h, 'meeting-sess', 'meeting:daily');

    const started = await h.service.start({ id: 'ou-admin' });
    if ('error' in started) throw new Error(started.error);
    await h.service.idle();
    const run = h.service.runs()[0]!;

    expect(run.status).toBe('succeeded');
    expect(run.targets.map((t) => [t.repo, t.phase])).toEqual([
      ['knowledge', 'pr-created'],
      ['skills:team', 'pr-created'],
    ]);
    // one read-only run for the one chat scope; the meeting scope is never read
    expect(h.submits).toHaveLength(1);
    expect(h.submits[0]).toMatchObject({ scopeId: expect.stringMatching(/^dream:/), nowait: true });
    expect(h.submits[0]!.policy).toMatchObject({ sandbox: 'read-only', permissionMode: 'plan', accessMode: 'read-only' });
    expect(h.executor.closed).toEqual([h.submits[0]!.scopeId]);

    const branch = `dream/${run.id}`;
    const memory = await showFile(h.knowledgeRemote, branch, 'MEMORY.md');
    expect(memory).toContain('提交信息不带 AI 署名');
    expect(memory).not.toContain('dev 分支');
    expect(await showFile(h.knowledgeRemote, branch, 'chats/oc_team.md')).toContain('以后都用 dev 分支');
    expect(await showFile(h.knowledgeRemote, branch, 'notes/oc_team/deploy.md')).toContain('ship.md');
    expect(await showFile(h.knowledgeRemote, branch, 'notes/oc_team/dream-review.md')).toContain('建议合并');
    expect(await showFile(h.knowledgeRemote, 'main', 'MEMORY.md')).not.toContain('AI 署名');
    expect(await showFile(h.skillsRemote, branch, 'skills/release-check/SKILL.md')).toContain('name: release-check');

    const bodies = (await gh.calls()).map((c) => c.body).filter(Boolean).join('\n');
    expect(bodies).toContain('提升为全局约定，待批准');
    expect(bodies).toContain('疑似包含凭证');
    expect(bodies).not.toContain('hunter2');
    const log = await git(h.knowledgeRemote, ['log', '-1', '--format=%B', branch]);
    expect(log.stdout).not.toMatch(/Co-Authored-By|Generated with/i);

    // nothing new since: the next run reads nothing and asks the agent nothing
    const again = await h.service.start({ id: 'ou-admin' });
    if ('error' in again) throw new Error(again.error);
    await h.service.idle();
    expect(h.submits).toHaveLength(1);
    expect(h.service.runs()[0]).toMatchObject({ status: 'succeeded', note: expect.stringContaining('没有新的') });
  });

  it('reads a scheduled job and files its chat memory under the chat the job belongs to', async () => {
    const h = await harness({
      answer: () => JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: '周会经验一条', reason: 'r', sources: ['S1#1'] }] }),
      memoryScopeOf: (scopeId) => (scopeId === 'cron:weekly' ? 'oc_team' : scopeId),
    });
    talk(h, 'cron-sess', 'cron:weekly');

    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    const run = h.service.runs()[0]!;

    expect(run.status).toBe('succeeded');
    expect(h.submits).toHaveLength(1);
    expect(h.prompts[0]).toContain('本群周五发周报');
    expect(await showFile(h.knowledgeRemote, `dream/${run.id}`, 'chats/oc_team.md')).toContain('周会经验一条');
  });

  it('hands each scope its own pending long tasks from the 梦境名单', async () => {
    const h = await harness({
      tuning: { taskList: 'notes/dream-list.json' },
      answer: () => JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: '一条事实', reason: 'r', sources: ['S1#1'] }] }),
    });
    const task = (id: string, scope: string, digest: string, distill = '待提炼') => ({
      id,
      title: `任务 ${id}`,
      ledger: `~/.lark-channel/tasks/${id}.md`,
      scope,
      milestones: { done: 3, total: 4 },
      status: '进行中',
      distill,
      digest,
      updated: '2026-12-12',
    });
    await mkdir(join(h.store.dir, 'notes'), { recursive: true });
    await writeFile(
      join(h.store.dir, 'notes', 'dream-list.json'),
      JSON.stringify({
        version: 1,
        tasks: [
          task('bridge', 'oc_team:omt_t1', '- 线上没有 Hold'),
          task('elsewhere', 'oc_other', '- 别的群的结论'),
          task('finished', 'oc_team:omt_t1', '- 已经整理过的结论', '已提炼 2026-12-11'),
        ],
      }),
    );
    talk(h, 's-topic', 'oc_team:omt_t1');
    talk(h, 's-plain', 'oc_plain');

    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    expect(h.service.runs()[0]!.status).toBe('succeeded');
    expect(h.prompts).toHaveLength(2);
    const topic = h.prompts.find((prompt) => prompt.includes('omt_t1'))!;
    const plain = h.prompts.find((prompt) => prompt.includes('oc_plain'))!;
    expect(topic).toContain('<long_tasks>');
    expect(topic).toContain('线上没有 Hold');
    expect(topic).not.toContain('已经整理过的结论');
    expect(topic).not.toContain('别的群的结论');
    expect(plain).not.toContain('long_tasks');
  });

  describe('listed tasks of no conversation (KNOW-08)', () => {
    const task = (id: string, patch: Record<string, unknown> = {}) => ({
      id,
      title: `任务 ${id}`,
      ledger: `tracker:task/${id}`,
      scope: null,
      status: '已完成',
      distill: '待提炼',
      digest: `- ${id} 的结论（实测）`,
      updated: '2026-10-10',
      ...patch,
    });
    const writeList = async (h: Awaited<ReturnType<typeof harness>>, tasks: unknown[]) => {
      await mkdir(join(h.store.dir, 'notes'), { recursive: true });
      await writeFile(join(h.store.dir, 'notes', 'dream-list.json'), JSON.stringify({ version: 1, tasks }));
    };
    const runOnce = async (h: Awaited<ReturnType<typeof harness>>) => {
      const started = await h.service.start({ id: 'ou-admin' });
      if ('error' in started) throw new Error(started.error);
      await h.service.idle();
      return h.service.runs()[0]!;
    };
    const note = (prompt: string) => {
      const ref = prompt.includes('<tasks>') ? 'T1' : 'S1#1';
      return JSON.stringify({ memory: [{ action: 'add', target: 'note', note: 'build', text: `${ref} 的经验`, reason: 'r', sources: [ref] }] });
    };
    const tuning = { taskList: 'notes/dream-list.json' };

    it('reads them without any conversation, drafts notes and never offers them again, even with the PR closed', async () => {
      const h = await harness({ tuning, answer: note });
      await writeList(h, [task('a1'), task('a2', { status: '进行中' })]);
      const run = await runOnce(h);
      expect(run).toMatchObject({ status: 'succeeded', scopes: 1, sessions: 0, ledgers: ['a1'] });
      expect(run.note).toContain('1 个无会话任务');
      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]).toContain('a1 的结论');
      expect(h.prompts[0]).not.toContain('a2 的结论');
      expect(await showFile(h.knowledgeRemote, `dream/${run.id}`, 'notes/tasks/build.md')).toContain('T1 的经验');
      expect(run.targets[0]!.body).toContain('T1：任务「任务 a1」（`a1`），不属于任何会话');

      // The PR was closed unmerged: nobody marks the entry, it stays 待提炼 in the list — with more points, even.
      process.env.FAKE_GH_PR_VIEW = JSON.stringify({ state: 'CLOSED', baseRefName: 'main' });
      await writeList(h, [task('a1', { digest: '- a1 的结论（实测）\n- 又补了一条' })]);
      const again = await h.restart();
      await again.start({ id: 'ou-admin' });
      await again.idle();
      expect(again.runs()[0]!.note).toContain('没有新的');
      expect(h.prompts).toHaveLength(1);
    });

    it('keeps what was read when the list cannot be read or the task leaves it for a while', async () => {
      const h = await harness({ tuning, answer: note });
      await writeList(h, [task('a1')]);
      await runOnce(h);
      await writeFile(join(h.store.dir, 'notes', 'dream-list.json'), '{broken');
      h.clock.now += 400 * 24 * HOUR;
      await runOnce(h);
      await writeList(h, [task('a1')]);
      await runOnce(h);
      expect(h.prompts).toHaveLength(1);
    });

    it('reads a task again when the turn failed, next to conversations that went through', async () => {
      let broken = true;
      const h = await harness({ tuning, answer: (prompt) => (broken && prompt.includes('<tasks>') ? 'no json' : note(prompt)) });
      await writeList(h, [task('a1')]);
      talk(h, 's-1');
      const first = await runOnce(h);
      expect(first).toMatchObject({ status: 'succeeded', scopes: 2, sessions: 1 });
      expect(first.note).toContain('1 个无会话任务延后');
      broken = false;
      const second = await runOnce(h);
      expect(second.note).toContain('1 个无会话任务');
      expect(second.ledgers).toEqual(['a1']);
      expect(h.prompts).toHaveLength(3);
    });

    it('reads none without a task list, or when the run is limited to some scopes', async () => {
      const plain = await harness({ answer: note });
      await writeList(plain, [task('a1')]);
      expect((await runOnce(plain)).note).toContain('没有新的');
      plain.appConfig.preferences!.dreamTuning = { ...plain.appConfig.preferences!.dreamTuning, ...tuning, scopes: ['oc_team'] };
      expect((await runOnce(plain)).note).toContain('没有新的');
      expect(plain.prompts).toHaveLength(0);
      await plain.restart(); // disposing flushes the state file
      expect(JSON.parse(await readFile(join(root, 'profile', 'dream-state.json'), 'utf8'))).not.toHaveProperty('readTasks');
    });

    it('counts them as one scope of new material for 自动整理', async () => {
      const h = await harness({ tuning, answer: note, auto: { minScopes: 2 } });
      await writeList(h, [task('a1'), task('a2')]);
      expect(await h.service.checkAuto()).toMatchObject({ block: 'material', material: { scopes: 1, sessions: 0, tasks: 2 } });
      talk(h, 's-1');
      expect(await h.service.checkAuto()).toMatchObject({ started: expect.any(String), material: { scopes: 2, sessions: 1, tasks: 2 } });
      await h.service.idle();
    });
  });

  it('keeps an unopened PR for a retry and opens it on the next run', async () => {
    const h = await harness({ answer: () => JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: '一条事实', reason: 'r', sources: ['S1#1'] }] }) });
    talk(h, 'sess-1');
    process.env.FAKE_GH_CREATE_FAIL = '1';
    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    expect(h.service.runs()[0]!.targets[0]).toMatchObject({ phase: 'pushed', error: expect.stringContaining('创建 PR 失败') });
    expect((await h.service.status()).pendingDrafts).toBe(1);

    delete process.env.FAKE_GH_CREATE_FAIL;
    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    const runs = h.service.runs();
    expect(runs[0]!.note).toContain('补开了 1 个');
    expect(runs[1]!.targets[0]).toMatchObject({ phase: 'pr-created', prNumber: 7 });
    expect(h.submits).toHaveLength(1);
  });

  it('skips a library it may not write to and still finishes', async () => {
    const h = await harness({
      answer: () =>
        JSON.stringify({
          skills: [{ action: 'create', name: 'release-check', description: 'd', body: 'steps', reason: 'r', sources: ['S1#1'] }],
        }),
    });
    talk(h, 'sess-1');
    process.env.FAKE_GH_PERMISSION = 'READ';
    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    const run = h.service.runs()[0]!;
    expect(run.status).toBe('succeeded');
    expect(run.targets[0]).toMatchObject({ repo: 'skills:team', phase: 'skipped', error: expect.stringContaining('权限是 READ') });
    const heads = await git(h.skillsRemote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    expect(heads.stdout.trim()).toBe('main');
  });

  it('does not move cursors when the agent output is unusable', async () => {
    const h = await harness({ answer: () => '我整理不出来' });
    talk(h, 'sess-1');
    await h.service.start({ id: 'ou-admin' });
    expect(await h.service.start({ id: 'ou-admin' })).toMatchObject({ error: expect.stringContaining('已经有一轮整理') });
    await h.service.idle();
    expect(h.service.runs()[0]).toMatchObject({ status: 'deferred', note: expect.stringContaining('模型输出不合格') });
    expect((await h.service.status()).trackedSessions).toBe(1);

    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    expect(h.submits).toHaveLength(2);
  });

  it('works the same for a Codex profile, keyed by thread id', async () => {
    const h = await harness({ agentKind: 'codex', answer: () => JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: '一条事实', reason: 'r', sources: ['S1#1'] }] }) });
    talk(h, 'thread-1', 'oc_team', 'codex');
    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    expect(h.service.runs()[0]).toMatchObject({ status: 'succeeded', targets: [{ repo: 'knowledge', phase: 'pr-created' }] });
    expect(h.submits[0]!.policy).toMatchObject({ sandbox: 'read-only', accessMode: 'read-only' });
    expect(await h.service.status()).toMatchObject({ agent: 'Codex CLI', trackedSessions: 1 });
  });

  it('refuses to start when switched off or without a knowledge remote', async () => {
    const h = await harness({ dream: false });
    expect(await h.service.start({ id: 'ou-admin' })).toMatchObject({ error: expect.stringContaining('没有打开'), code: 'off' });
    (h.appConfig.preferences as { dream?: boolean }).dream = true;
    await git(h.store.dir, ['remote', 'remove', 'origin']);
    expect(await h.service.start({ id: 'ou-admin' })).toMatchObject({ error: expect.stringContaining('没有绑定远端'), code: 'no-remote' });
    expect(h.service.runs()).toEqual([]);
  });

  it('starts on its own only once every gate passes, and says which one held it back', async () => {
    let openPrs = 1;
    let quota = 85;
    let busy = false;
    const h = await harness({
      auto: { minScopes: 2 },
      openPrs: () => openPrs,
      quota: async () => ({ windows: [{ label: '本周', usedPercent: quota }] }),
      busy: () => busy,
      answer: () => JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: '一条事实', reason: 'r', sources: ['S1#1'] }] }),
    });

    h.clock.now = NOW + 3 * HOUR;
    expect(await h.service.checkAuto()).toMatchObject({ block: 'outside-window', reason: expect.stringContaining('11:00-13:00') });
    h.clock.now = NOW;
    expect(await h.service.checkAuto()).toMatchObject({ block: 'material', reason: expect.stringContaining('没有新的') });
    talk(h, 'sess-1');
    expect(await h.service.checkAuto()).toMatchObject({ block: 'material', reason: expect.stringContaining('1/2 个会话范围') });
    talk(h, 'sess-2', 'oc_other');
    busy = true;
    expect(await h.service.checkAuto()).toMatchObject({ block: 'busy' });
    busy = false;
    expect(await h.service.checkAuto()).toMatchObject({ block: 'backlog', openPrs: 1, material: { scopes: 2, sessions: 2 } });
    openPrs = 0;
    expect(await h.service.checkAuto()).toMatchObject({ block: 'quota', reason: expect.stringContaining('85%') });
    expect(h.submits).toHaveLength(0);
    // what a status viewer in another process sees
    expect((await h.service.status()).auto).toMatchObject({ enabled: true, ledger: { lastCheck: { block: 'quota' } } });

    quota = 10;
    const check = await h.service.checkAuto();
    expect(check.started).toBeDefined();
    await h.service.idle();
    expect(h.service.runs()[0]).toMatchObject({ id: check.started, trigger: 'auto', status: 'succeeded', scopes: 2 });
    expect(h.submits).toHaveLength(2);

    // one run per window, then the minimum interval — not a daily clock
    talk(h, 'sess-3');
    talk(h, 'sess-4', 'oc_third');
    expect(await h.service.checkAuto()).toMatchObject({ block: 'window-used' });
    h.clock.now = NOW + 24 * HOUR;
    expect(await h.service.checkAuto()).toMatchObject({ block: 'interval', reason: expect.stringContaining('1/3 天') });
    h.clock.now = NOW + 3 * 24 * HOUR;
    expect((await h.service.checkAuto()).started).toBeDefined();
    await h.service.idle();
  });

  it('opens a PR an earlier run could not before counting the backlog, instead of waiting on it forever', async () => {
    let live = 0;
    const h = await harness({
      auto: { minScopes: 1 },
      openPrs: () => live,
      answer: () => JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: '一条事实', reason: 'r', sources: ['S1#1'] }] }),
    });
    talk(h, 'sess-1');
    process.env.FAKE_GH_CREATE_FAIL = '1';
    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    const stuck = h.service.runs()[0]!;
    expect(stuck.targets[0]).toMatchObject({ phase: 'pushed' });

    h.clock.now = NOW + 3 * 24 * HOUR;
    talk(h, 'sess-2', 'oc_other');
    // still failing: the draft stays a draft, and the check says so
    expect(await h.service.checkAuto()).toMatchObject({ block: 'backlog', openPrs: 1, reason: expect.stringContaining('没开成') });
    expect(h.service.runs()[0]!.targets[0]).toMatchObject({ phase: 'pushed' });

    // gh is back: the check itself opens the PR, which now waits for review like any other
    delete process.env.FAKE_GH_CREATE_FAIL;
    live = 1;
    const check = await h.service.checkAuto();
    expect(check).toMatchObject({ block: 'backlog', openPrs: 1 });
    expect(check.reason).not.toContain('没开成');
    expect(h.service.runs().find((run) => run.id === stuck.id)!.targets[0]).toMatchObject({ phase: 'pr-created', prNumber: 7 });
    expect(h.submits).toHaveLength(1);

    // reviewed and merged: automatic runs go on
    live = 0;
    expect((await h.service.checkAuto()).started).toBeDefined();
    await h.service.idle();
  });

  it('takes over a PR opened by hand for a draft it could not open, merged or closed since, and goes on', async () => {
    for (const state of ['MERGED', 'CLOSED']) {
      const h = await harness({
        auto: { minScopes: 1, minIntervalDays: 1 },
        answer: () => JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: `一条事实 ${state}`, reason: 'r', sources: ['S1#1'] }] }),
      });
      talk(h, 'sess-1');
      process.env.FAKE_GH_CREATE_FAIL = '1';
      await h.service.start({ id: 'ou-admin' });
      await h.service.idle();
      const stuck = h.service.runs()[0]!;
      expect(stuck.targets[0]).toMatchObject({ phase: 'pushed' });

      // `gh pr create` keeps failing (the merged branch is gone), but the branch's PR is known
      process.env.FAKE_GH_PR_LIST_ALL = JSON.stringify([{ number: 35, url: 'https://github.com/acme/repo/pull/35', state }]);
      h.clock.now = NOW + 24 * HOUR;
      talk(h, 'sess-2', 'oc_other');
      const check = await h.service.checkAuto();
      expect(check.started).toBeDefined();
      await h.service.idle();
      const target = h.service.runs().find((run) => run.id === stuck.id)!.targets[0]!;
      expect(target).toMatchObject({ phase: 'pr-created', prNumber: 35, prUrl: 'https://github.com/acme/repo/pull/35' });
      expect(target.error).toBeUndefined();
      expect((await h.service.status()).pendingDrafts).toBe(1); // only the new run's own draft

      delete process.env.FAKE_GH_CREATE_FAIL;
      delete process.env.FAKE_GH_PR_LIST_ALL;
      await h.service.dispose();
      await rm(join(root, 'profile'), { recursive: true, force: true });
      for (const name of ['knowledge', 'skills']) {
        await rm(join(root, `${name}.git`), { recursive: true, force: true });
        await rm(join(root, `${name}-seed`), { recursive: true, force: true });
      }
    }
  });

  it('tells the owner once, after the window, when it was held back two windows in a row', async () => {
    const DAY = 24 * HOUR;
    let openPrs = 1;
    let deliver = true;
    const cards: string[] = [];
    const h = await harness({
      auto: { minScopes: 1, minIntervalDays: 1 },
      openPrs: () => openPrs,
      notifyOwner: async (card) => {
        if (!deliver) throw new Error('send failed');
        cards.push(JSON.stringify(card));
      },
      answer: () => JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: '一条事实', reason: 'r', sources: ['S1#1'] }] }),
    });
    const stall = async () => (await h.service.status()).auto.ledger.stall;
    const at = (day: number, hour = 0) => {
      h.clock.now = NOW + day * DAY + hour * HOUR;
      return h.service.checkAuto();
    };

    // nothing to read is not being held back
    await at(0);
    expect(await stall()).toBeUndefined();
    talk(h, 'sess-1');
    expect(await at(0)).toMatchObject({ block: 'backlog' });
    await at(0); // the same window counts once
    await at(0, 3);
    expect(await stall()).toMatchObject({ windows: 1 });
    expect(cards).toHaveLength(0);

    expect(await at(1)).toMatchObject({ block: 'backlog' });
    expect(cards).toHaveLength(0); // not in the middle of the window
    deliver = false;
    expect(await at(1, 3)).toMatchObject({ block: 'outside-window' });
    deliver = true; // a card that did not go out is tried again
    await at(1, 4);
    await at(1, 5);
    await at(2);
    await at(2, 3);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain('连续 2 晚没跑');
    expect(cards[0]).toContain('待审积压');

    // it runs again: the count starts over
    openPrs = 0;
    expect((await at(3)).started).toBeDefined();
    await h.service.idle();
    expect(await stall()).toBeUndefined();
  });

  it('counts a window whose run failed as held back, across a restart', async () => {
    const cards: string[] = [];
    const h = await harness({
      auto: { minScopes: 1 },
      notifyOwner: async (card) => void cards.push(JSON.stringify(card)),
      answer: () => '我整理不出来',
    });
    talk(h, 'sess-1');
    expect((await h.service.checkAuto()).started).toBeDefined();
    await h.service.idle();
    h.clock.now = NOW + 24 * HOUR;
    expect((await h.service.checkAuto()).started).toBeDefined();
    await h.service.idle();
    const again = await h.restart();
    h.clock.now += 3 * HOUR;
    await again.checkAuto();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain('上一轮没跑完');
  });

  it('runs on a little input once the longest interval has passed, and on half the budget without a quota reading', async () => {
    const h = await harness({
      auto: { minScopes: 5 },
      quota: async () => undefined,
      answer: () => JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: '一条事实', reason: 'r', sources: ['S1#1'] }] }),
    });
    talk(h, 'sess-1');
    expect(await h.service.checkAuto()).toMatchObject({ block: 'material' });
    h.clock.now = NOW + 15 * 24 * HOUR;
    const check = await h.service.checkAuto();
    expect(check).toMatchObject({ material: { scopes: 1, fallback: true }, quota: { unknown: true } });
    await h.service.idle();
    expect(h.service.runs()[0]).toMatchObject({ status: 'succeeded', note: expect.stringContaining('一半预算') });
  });

  it('gives way to a user task before its checkpoint and reads the same input again later', async () => {
    let busy = false;
    const h = await harness({ auto: { minScopes: 1 }, hold: true, busy: () => busy });
    talk(h, 'sess-1');
    const check = await h.service.checkAuto();
    expect(check.started).toBeDefined();
    await vi.waitFor(() => expect(h.submits).toHaveLength(1));
    busy = true; // the watchdog notices on its own
    await h.service.idle();
    const run = h.service.runs()[0]!;
    expect(run).toMatchObject({ status: 'cancelled', note: expect.stringContaining('让位给用户任务') });
    expect(run.checkpointAt).toBeUndefined();
    const status = await h.service.status();
    // not a failure, but the window is spent
    expect(status.auto.ledger).toMatchObject({ consecutiveFailures: 0 });
    busy = false;
    expect(await h.service.checkAuto()).toMatchObject({ block: 'window-used' });

    // a manual run is never preempted
    const manual = await h.service.start({ id: 'ou-admin' });
    if ('error' in manual) throw new Error(manual.error);
    await vi.waitFor(() => expect(h.submits).toHaveLength(2));
    expect(h.service.preempt('有新的用户消息')).toBe(false);
    h.release();
    await h.service.idle();
    expect(h.service.runs()[0]).toMatchObject({ trigger: 'manual', status: 'succeeded' });
    expect(h.service.runs()[0]!.checkpointAt).toBeDefined();
  });

  it('counts failed automatic runs, backs off and pauses until a manual run succeeds', async () => {
    let answer = '我整理不出来';
    const h = await harness({ auto: { minScopes: 1, maxAutoFailures: 2 }, answer: () => answer });
    talk(h, 'sess-1');
    expect((await h.service.checkAuto()).started).toBeDefined();
    await h.service.idle();
    expect((await h.service.status()).auto.ledger).toMatchObject({ consecutiveFailures: 1 });
    h.clock.now = NOW + 24 * HOUR;
    expect((await h.service.checkAuto()).started).toBeDefined();
    await h.service.idle();
    h.clock.now = NOW + 2 * 24 * HOUR;
    expect(await h.service.checkAuto()).toMatchObject({ block: 'paused', reason: expect.stringContaining('/dream run') });

    answer = JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: '一条事实', reason: 'r', sources: ['S1#1'] }] });
    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    expect((await h.service.status()).auto.ledger).toMatchObject({ consecutiveFailures: 0, lastCompletedAt: h.clock.now });
    expect(await h.service.checkAuto()).toMatchObject({ block: 'interval' });
  });

  it('drops the whole batch when one repository cannot take its draft', async () => {
    const h = await harness();
    h.profileConfig.skills = { libraries: [{ name: 'team', url: join(root, 'gone.git') }] };
    talk(h, 'sess-1');
    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    const run = h.service.runs()[0]!;
    expect(run).toMatchObject({ status: 'failed', note: expect.stringContaining('整批作废') });
    expect(run.checkpointAt).toBeUndefined();
    expect(run.targets.find((t) => t.repo === 'knowledge')).toMatchObject({ phase: 'failed', error: expect.stringContaining('整批作废') });
    expect(run.targets.find((t) => t.repo === 'knowledge')?.commit).toBeUndefined();
    // nothing reached the remote, and the input is read again next time
    const heads = await git(h.knowledgeRemote, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    expect(heads.stdout).not.toContain('dream/');
    h.profileConfig.skills = { libraries: [{ name: 'team', url: h.skillsRemote }] };
    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    expect(h.submits).toHaveLength(2);
    expect(h.service.runs()[0]).toMatchObject({ status: 'succeeded' });
  });

  it('waits for another profile working on the same repository', async () => {
    const h = await harness();
    talk(h, 'sess-1');
    const other = await acquireDreamLocks(join(root, 'profile', 'dream', 'locks'), [`${h.knowledgeRemote}/`], {
      profile: 'codex',
      batch: 'b-1',
    });
    if ('error' in other) throw new Error(other.error);
    expect(await h.service.start({ id: 'ou-admin' })).toMatchObject({ code: 'locked', error: expect.stringContaining('profile codex') });
    expect(h.service.runs()).toEqual([]);
    await other.release();
    expect(await h.service.start({ id: 'ou-admin' })).toHaveProperty('run');
    await h.service.idle();
  });

  it('reverts a merged batch with a Draft PR of its own', async () => {
    const h = await harness({ answer: () => JSON.stringify({ memory: [{ action: 'add', target: 'chat', text: '一条事实', reason: 'r', sources: ['S1#1'] }] }) });
    const clone = join(root, 'reviewer');
    await git(root, ['clone', '-q', h.knowledgeRemote, clone]);
    await writeFile(join(clone, 'README.md'), 'knowledge\n');
    await git(clone, ['add', '-A']);
    await git(clone, ['-c', 'user.name=r', '-c', 'user.email=r@example.com', 'commit', '-q', '-m', 'seed']);
    await git(clone, ['push', '-q', 'origin', 'HEAD:main']);
    talk(h, 'sess-1');
    await h.service.start({ id: 'ou-admin' });
    await h.service.idle();
    const run = h.service.runs()[0]!;
    expect(await h.service.revert(run.id)).toMatchObject({ results: [{ label: '知识库', note: expect.stringContaining('还没合并') }] });

    // a reviewer merges the batch
    await git(clone, ['fetch', '-q', 'origin', `dream/${run.id}`]);
    await git(clone, ['-c', 'user.name=r', '-c', 'user.email=r@example.com', 'merge', '-q', '--no-ff', '-m', 'merge', 'FETCH_HEAD']);
    await git(clone, ['push', '-q', 'origin', 'main']);
    const merge = (await git(clone, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(await showFile(h.knowledgeRemote, 'main', 'chats/oc_team.md')).toContain('一条事实');

    process.env.FAKE_GH_PR_VIEW = JSON.stringify({ state: 'MERGED', mergeCommit: { oid: merge }, baseRefName: 'main' });
    process.env.FAKE_GH_PR_URL = 'https://github.com/acme/repo/pull/8';
    const reverted = await h.service.revert(run.id);
    expect(reverted).toMatchObject({ results: [{ label: '知识库', prUrl: 'https://github.com/acme/repo/pull/8' }] });
    const branch = `dream/${run.id}-revert`;
    expect(await showFile(h.knowledgeRemote, branch, 'chats/oc_team.md')).not.toContain('一条事实');
    expect(await showFile(h.knowledgeRemote, 'main', 'chats/oc_team.md')).toContain('一条事实');
    const message = await git(h.knowledgeRemote, ['log', '-1', '--format=%B', branch]);
    expect(message.stdout).toContain(`撤销梦境整理 ${run.id}`);
    expect(message.stdout).not.toMatch(/Co-Authored-By|Generated with/i);
    expect(await h.service.revert(run.id)).toMatchObject({ results: [{ note: expect.stringContaining('已经开过') }] });
    expect(await h.service.revert('nope')).toMatchObject({ error: expect.stringContaining('没有批次') });
  });
  it('brain layout: sends the owner a card for the marks and commits each decision to the right PR branch', async () => {
    const cards: object[] = [];
    const h = await harness({
      tuning: { layout: 'brain' },
      notifyOwner: async (card) => {
        cards.push(card);
        return { messageId: 'om_card' };
      },
      answer: () =>
        JSON.stringify({
          memory: [
            { action: 'stale', ids: [h.memoryIds.a], reason: '已经不这么做', sources: ['S1#2'] },
            { action: 'conflict', ids: [h.memoryIds.b], text: '周报改发到周会文档', reason: '说法不同', sources: ['S1#2'] },
          ],
          skills: [],
        }),
    });
    // the remote holds the chat memory the run saw
    await git(h.store.dir, ['add', 'chats']);
    await git(h.store.dir, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'memory']);
    expect((await git(h.store.dir, ['push', '-q', 'origin', 'HEAD:main'])).ok).toBe(true);
    talk(h, 's-brain');
    const started = await h.service.start({ id: 'ou-admin' });
    if ('error' in started) throw new Error(started.error);
    await h.service.idle();
    const run = h.service.runs()[0]!;
    expect(run.targets.find((t) => t.repo === 'knowledge')?.phase).toBe('pr-created');

    const pending = h.service.pendingReviews();
    expect(pending.map((item) => [item.kind, item.batchId])).toEqual(
      expect.arrayContaining([
        ['stale', run.id],
        ['conflict', run.id],
      ]),
    );
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards[0])).toContain('dream.review');
    const stale = pending.find((item) => item.kind === 'stale')!;
    const conflict = pending.find((item) => item.kind === 'conflict')!;
    const branch = `dream/${run.id}`;
    const review = await showFile(h.knowledgeRemote, branch, 'notes/dream-review.md');
    expect(review).toContain(`- [${stale.hash}] 疑似过时`);
    expect(review).toContain(`- [${conflict.hash}] 冲突`);

    // batch PR still open: the decision goes onto its branch
    const dropped = await h.service.decideReview(stale.hash, 'drop', { id: 'ou-owner' }, 'om_card');
    if ('error' in dropped) throw new Error(dropped.error);
    expect(dropped.item.status).toBe('dropped');
    expect(JSON.stringify(dropped.card)).toContain('已删掉');
    expect(await showFile(h.knowledgeRemote, branch, 'chats/oc_team.md')).not.toContain(h.memoryIds.a);
    expect(await showFile(h.knowledgeRemote, branch, 'notes/dream-review.md')).not.toContain(stale.hash);
    expect(await showFile(h.knowledgeRemote, 'main', 'chats/oc_team.md')).toContain(h.memoryIds.a);
    const message = await git(h.knowledgeRemote, ['log', '-1', '--format=%B', branch]);
    expect(message.stdout).toContain(`dream: 确认卡片处理 ${stale.hash}（删掉）`);
    expect(message.stdout).not.toMatch(/Co-Authored-By|Generated with/i);
    expect(await h.service.decideReview(stale.hash, 'keep', { id: 'ou-owner' })).toMatchObject({ error: expect.stringContaining('已经处理过') });

    // batch PR merged meanwhile: the decision goes to a review-decisions PR off main
    process.env.FAKE_GH_PR_VIEW = JSON.stringify({ state: 'MERGED', baseRefName: 'main' });
    process.env.FAKE_GH_PR_URL = 'https://github.com/acme/repo/pull/12';
    const rewritten = await h.service.decideReview(conflict.hash, 'rewrite', { id: 'ou-owner' }, 'om_card');
    if ('error' in rewritten) throw new Error(rewritten.error);
    expect(rewritten.note).toContain('pull/12');
    expect(await showFile(h.knowledgeRemote, 'dream/review-decisions', 'chats/oc_team.md')).toContain(
      `- [${h.memoryIds.b}] 周报改发到周会文档`,
    );
    const created = (await gh.calls()).filter((call) => call.args?.[0] === 'pr' && call.args[1] === 'create').at(-1);
    expect(created?.args).toContain('梦境整理：确认卡片上的处理');
    expect(h.service.pendingReviews()).toEqual([]);
    // the card's decisions now go into the review-decisions PR: that is what its 「合并」 merges
    expect(JSON.stringify(rewritten.card)).toContain('"cmd":"dream.merge","arg":"12"');
  });

  describe('merging from the confirmation card', () => {
    const PR_URL = 'https://github.com/acme/repo/pull/7';

    interface CardBatchOptions {
      /** Configure 合并后刷新 with stand-ins for every tool. */
      refresh?: boolean;
      pull?: () => Promise<RefreshOutcome>;
      tools?: (args: readonly string[]) => ToolResult;
      /** The batch only adds memories: no mark for the owner to settle. */
      clean?: boolean;
      layout?: 'bridge' | 'brain';
    }

    async function cardBatch(opts: CardBatchOptions = {}) {
      const sent: Array<{ card: object; messageId: string }> = [];
      const send = async (card: object) => {
        const messageId = `om_card${sent.length + 1}`;
        sent.push({ card, messageId });
        return { messageId };
      };
      const updates: Array<{ messageId: string; card: object }> = [];
      const pulls: number[] = [];
      const syncs: string[] = [];
      const tools: string[][] = [];
      let refresh: DreamRefreshDeps | undefined;
      if (opts.refresh) {
        const bin = join(root, 'brain', 'bin');
        await mkdir(bin, { recursive: true });
        await writeFile(join(bin, 'brain'), '#!/bin/sh\nexit 9\n');
        await writeFile(join(bin, 'dream-list'), '#!/bin/sh\nexit 9\n');
        await mkdir(join(root, 'mirrors', 'team', 'skills', 'deploy'), { recursive: true });
        await writeFile(join(root, 'mirrors', 'team', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n');
        refresh = {
          pullKnowledge:
            opts.pull ??
            (async () => {
              pulls.push(1);
              return { ok: true, detail: '已拉取，下一轮对话生效' };
            }),
          skillLibraries: {
            syncLibrary: async (library) => {
              syncs.push(library.name);
              return { name: library.name, ok: true, commit: 'abc1234' };
            },
            mirrorDir: (name) => join(root, 'mirrors', name),
          },
          brainBin: join(bin, 'brain'),
          dreamListBin: join(bin, 'dream-list'),
          exec: async (command, args) => {
            tools.push([basename(command), ...args]);
            return opts.tools?.(args) ?? { ok: true, code: 0, timedOut: false, out: '技能库、插件和部门知识库已刷新' };
          },
        };
      }
      const h = await harness({
        tuning: { layout: opts.layout ?? 'brain', taskList: 'notes/dream-list.json' },
        notifyOwner: send,
        ...(refresh
          ? {
              refresh,
              updateCard: async (messageId: string, card: object) => {
                updates.push({ messageId, card });
              },
            }
          : {}),
        answer: () =>
          JSON.stringify({
            memory: opts.clean
              ? [{ action: 'add', target: 'chat', text: '一条事实', reason: 'r', sources: ['S1#1'] }]
              : [{ action: 'stale', ids: [h.memoryIds.a], reason: '已经不这么做', sources: ['S1#2'] }],
            skills: [],
          }),
      });
      await git(h.store.dir, ['add', 'chats']);
      await git(h.store.dir, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'memory']);
      expect((await git(h.store.dir, ['push', '-q', 'origin', 'HEAD:main'])).ok).toBe(true);
      // the 梦境名单 registers a long task of this chat: the batch reads its ledger
      await mkdir(join(h.store.dir, 'notes'), { recursive: true });
      await writeFile(
        join(h.store.dir, 'notes', 'dream-list.json'),
        JSON.stringify({ tasks: [{ id: 't1', title: '长任务', scope: 'oc_team', ledger: '~/.lark-channel/tasks/t1.md', distill: '待提炼', digest: '要点' }] }),
      );
      talk(h, 's-merge');
      const started = await h.service.start({ id: 'ou-admin' });
      if ('error' in started) throw new Error(started.error);
      await h.service.idle();
      const run = h.service.runs()[0]!;
      const branch = `dream/${run.id}`;
      // the PR's repository is also where the team's skill library comes from (set after the run, which would push there)
      h.profileConfig.skills = { libraries: [{ name: 'team', url: 'https://github.com/acme/repo.git', path: 'skills' }] };
      const head = async () => (await git(h.knowledgeRemote, ['rev-parse', branch])).stdout.trim();
      /** What `gh pr view` reports from now on. */
      const view = async (patch: Record<string, unknown> = {}) => {
        process.env.FAKE_GH_PR_VIEW = JSON.stringify({
          state: 'OPEN',
          isDraft: true,
          headRefOid: await head(),
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          statusCheckRollup: [],
          title: '梦境整理 1 条',
          url: PR_URL,
          baseRefName: 'main',
          ...patch,
        });
      };
      const merge = (messageId = 'om_card1') =>
        h.service.mergeReviewCard({ messageId, prNumber: 7, actor: { id: 'ou-owner' }, chatId: 'oc_owner_dm', send });
      const ghCalls = async (sub: string) => (await gh.calls()).filter((call) => call.args?.[0] === 'pr' && call.args[1] === sub);
      const settle = async () => {
        const [item] = h.service.pendingReviews();
        const decided = await h.service.decideReview(item!.hash, 'drop', { id: 'ou-owner' }, 'om_card1');
        if ('error' in decided) throw new Error(decided.error);
        return decided;
      };
      const records = async () =>
        (await readFile(join(root, 'pr-merge', 'merged.jsonl'), 'utf8').catch(() => ''))
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
      return { h, run, branch, head, view, merge, sent, send, ghCalls, settle, records, updates, pulls, syncs, tools };
    }

    it('merges once every mark is settled: draft → ready → squash at the head the card vouches for, recorded as a card merge', async () => {
      const b = await cardBatch();
      expect(b.sent).toHaveLength(1);
      const first = JSON.stringify(b.sent[0]!.card);
      expect(first).toContain('"cmd":"dream.merge","arg":"7"');
      expect(first).toContain('"disabled":true');
      expect(first).toContain('先处理完上面的标记');

      await b.view();
      expect(await b.merge()).toMatchObject({ error: expect.stringContaining('先处理完上面的标记') });
      expect(await b.ghCalls('merge')).toHaveLength(0);

      // the decision is a commit the bridge pushes from the card: its own, so the new head is vouched for
      const decided = await b.settle();
      expect(JSON.stringify(decided.card)).not.toContain('"disabled":true');
      const own = await b.head();
      await b.view({ headRefOid: own });
      const merged = await b.merge();
      if ('error' in merged) throw new Error(merged.error);
      expect(merged).toMatchObject({ merged: true, prUrl: PR_URL, mergeCommit: FAKE_MERGE_COMMIT });

      expect((await b.ghCalls('ready')).map((call) => call.args)).toEqual([['pr', 'ready', '7', '-R', 'acme/repo']]);
      expect((await b.ghCalls('merge')).map((call) => call.args)).toEqual([
        ['pr', 'merge', '7', '-R', 'acme/repo', '--squash', '--match-head-commit', own],
      ]);
      const [record] = await b.records();
      expect(record).toMatchObject({
        repo: 'acme/repo',
        pr: 7,
        title: '梦境整理 1 条',
        url: PR_URL,
        base: 'main',
        head: own,
        method: 'squash',
        mode: 'card',
        approver: 'ou-owner',
        chat_id: 'oc_owner_dm',
        approval: 'om_card1',
        result: 'merged',
        merge_commit: FAKE_MERGE_COMMIT,
      });
      expect(String(record!.at)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);

      const card = merged.card as { header: { template: string } };
      expect(card.header.template).toBe('green');
      expect(JSON.stringify(card)).toContain(`已合并 · \`${FAKE_MERGE_COMMIT.slice(0, 7)}\``);
      expect(JSON.stringify(card)).not.toContain('dream.merge');
      expect(JSON.stringify(card)).not.toContain('dream.hold');
      // without 合并后刷新 configured nothing runs after the merge
      expect(merged.startRefresh).toBeUndefined();
      expect(JSON.stringify(card)).not.toContain(REFRESH_TITLE);
      expect(b.run.ledgers).toEqual(['~/.lark-channel/tasks/t1.md']);

      expect(await b.merge()).toMatchObject({ error: expect.stringContaining('已经合并过') });
      expect(await b.ghCalls('merge')).toHaveLength(1);
    });

    it('merges nothing when the PR is not open, conflicts, has failing or unfinished checks, or gh refuses', async () => {
      const b = await cardBatch();
      await b.settle();
      const refusals: Array<[Record<string, unknown>, string]> = [
        [{ state: 'CLOSED' }, '已关闭'],
        [{ mergeable: 'CONFLICTING' }, '有冲突'],
        [{ statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] }, '没通过（ci）'],
        [{ statusCheckRollup: [{ name: 'ci', status: 'IN_PROGRESS', conclusion: '' }] }, '没跑完'],
      ];
      for (const [patch, reason] of refusals) {
        await b.view(patch);
        const result = await b.merge();
        expect(result).toMatchObject({ error: expect.stringContaining(reason) });
        if (!('error' in result)) throw new Error('merged');
        expect(JSON.stringify(result.card)).toContain(reason);
        expect(JSON.stringify(result.card)).toContain('dream.merge');
      }
      expect(await b.ghCalls('ready')).toHaveLength(0);
      expect(await b.ghCalls('merge')).toHaveLength(0);
      expect(await b.records()).toEqual([]);

      // gh itself refuses: recorded as failed, the card stays mergeable
      await b.view({ isDraft: false });
      process.env.FAKE_GH_MERGE_FAIL = '1';
      const failed = await b.merge();
      expect(failed).toMatchObject({ error: expect.stringContaining('合并失败') });
      expect(await b.records()).toEqual([
        expect.objectContaining({ result: 'failed', mode: 'card', merge_commit: null, out: expect.stringContaining('Head branch was modified') }),
      ]);
      expect(JSON.stringify((failed as { card: object }).card)).toContain('dream.merge');
    });

    it('sends a fresh card when someone else pushed after the card went out, and merges only from that one', async () => {
      const b = await cardBatch();
      await b.settle();
      // a reviewer pushes onto the PR branch
      const clone = join(root, 'reviewer');
      await git(root, ['clone', '-q', '--branch', b.branch, b.h.knowledgeRemote, clone]);
      await writeFile(join(clone, 'extra.md'), 'x\n');
      await git(clone, ['add', '-A']);
      await git(clone, ['-c', 'user.name=r', '-c', 'user.email=r@example.com', 'commit', '-q', '-m', 'extra']);
      expect((await git(clone, ['push', '-q', 'origin', `HEAD:${b.branch}`])).ok).toBe(true);
      const foreign = await b.head();
      await b.view({ headRefOid: foreign });

      const result = await b.merge();
      expect(result).toMatchObject({ error: SUPERSEDED_LINE, resent: true });
      expect(await b.ghCalls('merge')).toHaveLength(0);
      expect(JSON.stringify((result as { card: object }).card)).toContain(SUPERSEDED_LINE);
      expect(JSON.stringify((result as { card: object }).card)).not.toContain('dream.merge');
      expect(b.sent).toHaveLength(2);
      const fresh = JSON.stringify(b.sent[1]!.card);
      expect(fresh).toContain('"cmd":"dream.merge","arg":"7"');
      expect(fresh).not.toContain('"disabled":true');
      expect(await b.merge('om_card1')).toMatchObject({ error: expect.stringContaining('新卡片') });

      // the fresh card vouches for the new head
      const merged = await b.merge('om_card2');
      if ('error' in merged) throw new Error(merged.error);
      expect((await b.ghCalls('merge')).map((call) => call.args?.at(-1))).toEqual([foreign]);
    });

    it('先不合 takes the merge buttons away; /dream review sends the held card again', async () => {
      const b = await cardBatch();
      await b.settle();
      const held = b.h.service.holdReviewCard('om_card1', 7);
      if ('error' in held) throw new Error(held.error);
      const text = JSON.stringify(held.card);
      expect(text).toContain(HELD_LINE);
      expect(text).not.toContain('dream.merge');
      expect(text).not.toContain('dream.hold');
      await b.view();
      expect(await b.merge()).toMatchObject({ error: expect.stringContaining('先不合') });
      expect(await b.ghCalls('merge')).toHaveLength(0);

      expect(await b.h.service.sendReviewCard(b.send)).toBe(0);
      expect(await b.h.service.resendHeldCard(b.send)).toBe(true);
      expect(b.sent).toHaveLength(2);
      expect(JSON.stringify(b.sent[1]!.card)).toContain('"cmd":"dream.merge","arg":"7"');
      const merged = await b.merge('om_card2');
      expect(merged).toMatchObject({ merged: true });
    });

    describe('a batch without marks (KNOW-14)', () => {
      const MERGE = '"cmd":"dream.merge","arg":"7"';

      it('still sends the owner a card, and 「合并」 on it merges and refreshes', async () => {
        const b = await cardBatch({ clean: true, refresh: true });
        expect(b.h.service.pendingReviews()).toEqual([]);
        expect(b.sent).toHaveLength(1);
        const card = JSON.stringify(b.sent[0]!.card);
        expect(card).toContain(MERGE);
        expect(card).not.toContain('"disabled":true');
        expect(card).toContain('1 条');
        expect(card).toContain('没有需要逐条确认的');

        await b.view({ files: [] });
        const merged = await b.merge();
        if ('error' in merged) throw new Error(merged.error);
        expect((await b.ghCalls('merge')).map((call) => call.args?.at(-1))).toEqual([await b.head()]);
        await merged.startRefresh!();
        expect(b.pulls).toHaveLength(1);
        expect(b.tools).toContainEqual(expect.arrayContaining(['dream-list', 'done', '~/.lark-channel/tasks/t1.md']));
      });

      it('sends it even when the PR just opened cannot be read back, vouching for the pushed commit', async () => {
        process.env.FAKE_GH_PR_VIEW = 'not json';
        const b = await cardBatch({ clean: true });
        expect(b.sent).toHaveLength(1);
        expect(JSON.stringify(b.sent[0]!.card)).toContain(MERGE);
        await b.view();
        expect(await b.merge()).toMatchObject({ merged: true });
      });

      it('is not sent on its own outside the brain layout', async () => {
        const b = await cardBatch({ clean: true, layout: 'bridge' });
        expect(b.run.targets.find((t) => t.repo === 'knowledge')?.phase).toBe('pr-created');
        expect(b.sent).toEqual([]);
      });

      it('/dream review sends one for every batch PR still open, and none once merged', async () => {
        const b = await cardBatch({ clean: true });
        await b.view();
        expect(await b.h.service.sendReviewCard(b.send)).toBe(0);
        expect(await b.h.service.sendMergeCards(b.send)).toEqual({ sent: 1 });
        expect(JSON.stringify(b.sent[1]!.card)).toContain(MERGE);
        expect(await b.merge('om_card2')).toMatchObject({ merged: true });
        expect(await b.h.service.sendMergeCards(b.send)).toEqual({ sent: 0 });
        expect(b.sent).toHaveLength(2);
      });

      it('/dream review sends a held PR once, and says why when a PR cannot be read', async () => {
        const b = await cardBatch({ clean: true });
        b.h.service.holdReviewCard('om_card1', 7);
        await b.view();
        expect(await b.h.service.sendMergeCards(b.send)).toEqual({ sent: 1 });
        expect(b.sent).toHaveLength(2);
        process.env.FAKE_GH_PR_VIEW = 'not json';
        expect(await b.h.service.sendMergeCards(b.send)).toMatchObject({ sent: 0, error: expect.any(String) });
        await b.view({ state: 'CLOSED' });
        expect(await b.h.service.sendMergeCards(b.send)).toEqual({ sent: 0 });
      });

      it('sends the card when the PR is only opened by a later round', async () => {
        process.env.FAKE_GH_CREATE_FAIL = '1';
        const b = await cardBatch({ clean: true });
        expect(b.sent).toEqual([]);
        delete process.env.FAKE_GH_CREATE_FAIL;
        await b.h.service.start({ id: 'ou-admin' });
        await b.h.service.idle();
        expect(b.sent).toHaveLength(1);
        expect(JSON.stringify(b.sent[0]!.card)).toContain(b.run.id);
      });
    });

    describe('合并后刷新', () => {
      const FILES = [{ path: 'skills/deploy/SKILL.md' }, { path: 'notes/memory/new-rule.md' }];
      const text = (card: object) => JSON.stringify(card);

      async function mergedBatch(opts: CardBatchOptions = {}) {
        const b = await cardBatch({ refresh: true, ...opts });
        await b.settle();
        await b.view({ headRefOid: await b.head(), files: FILES });
        const merged = await b.merge();
        if ('error' in merged) throw new Error(merged.error);
        return { ...b, merged };
      }

      it('runs every step in order after the merge, redrawing the same card after each one', async () => {
        const b = await mergedBatch();
        // the merge's own card already lists the steps, waiting; nothing ran before it was shown
        expect(text(b.merged.card)).toContain(REFRESH_TITLE);
        expect(text(b.merged.card)).toContain('⏳ 1. 拉取知识库 · 等待');
        expect(b.updates).toEqual([]);
        expect(b.pulls).toEqual([]);

        await b.merged.startRefresh!();
        expect(b.updates.every((update) => update.messageId === 'om_card1')).toBe(true);
        // running + done for each of the 5 steps, then the summary
        expect(b.updates).toHaveLength(11);
        expect(text(b.updates[0]!.card)).toContain('⏳ 1. 拉取知识库 · 进行中');
        expect(text(b.updates[2]!.card)).toContain('⏳ 2. 同步技能库 · 进行中');
        expect(text(b.updates[2]!.card)).toContain('✅ 1. 拉取知识库 · 已拉取，下一轮对话生效');
        const last = text(b.updates.at(-1)!.card);
        expect(last).toContain('✅ 2. 同步技能库 · 已同步 team @abc1234');
        expect(last).toContain('✅ 3. 刷新终端插件 · 技能库、插件和部门知识库已刷新');
        expect(last).toContain('✅ 4. 跑技能回归题 · 通过 deploy');
        expect(last).toContain('✅ 5. 标记梦境名单台账 · 已标记 1 份台账为已提炼');
        expect(last).toContain('刷新完成：5 步成功');
        expect(last).not.toContain('dream.refresh');
        expect(b.pulls).toEqual([1]);
        expect(b.syncs).toEqual(['team']);
        expect(b.tools).toEqual([
          ['brain', 'refresh'],
          ['brain', 'eval', '--skill', 'deploy'],
          ['dream-list', 'done', '~/.lark-channel/tasks/t1.md', '--note', `梦境批次 ${b.run.id} 已合并`],
        ]);
        expect((await b.ghCalls('view')).map((call) => call.args)).toContainEqual(['pr', 'view', '7', '-R', 'acme/repo', '--json', 'files']);
        expect(b.h.service.retryRefresh('om_card1', 7)).toMatchObject({ error: expect.stringContaining('没有要重试的') });
      });

      it('records a failed step without undoing the merge, offers 重试刷新, and the retry reruns from the failed step', async () => {
        let refreshes = 0;
        const b = await mergedBatch({
          tools: (args) =>
            args[0] === 'refresh' && refreshes++ === 0
              ? { ok: false, code: 1, timedOut: false, out: 'a\nb\n拉取失败：network\n有仓库没拉下来' }
              : { ok: true, code: 0, timedOut: false, out: 'ok' },
        });
        await b.merged.startRefresh!();
        const failed = b.updates.at(-1)!.card as { header: { template: string } };
        expect(text(failed)).toContain('❌ 3. 刷新终端插件 · brain refresh 失败（退出码 1）');
        expect(text(failed)).toContain('⏭ 4. 跑技能回归题 · 跳过（技能库或插件没刷新成功，先不跑）');
        expect(text(failed)).toContain('✅ 5. 标记梦境名单台账');
        expect(text(failed)).toContain('"cmd":"dream.refresh","arg":"7"');
        expect(text(failed)).toContain('已合并');
        expect(failed.header.template).toBe('orange');
        expect(await b.ghCalls('merge')).toHaveLength(1);

        expect(b.h.service.retryRefresh('om_card1', 8)).toMatchObject({ error: expect.stringContaining('没有这个 PR') });
        const retry = b.h.service.retryRefresh('om_card1', 7);
        if ('error' in retry) throw new Error(retry.error);
        expect(text(retry.card)).toContain('⏳ 3. 刷新终端插件 · 等待');
        expect(text(retry.card)).toContain('✅ 1. 拉取知识库');
        expect(text(retry.card)).not.toContain('dream.refresh');
        // one round at a time
        expect(b.h.service.retryRefresh('om_card1', 7)).toMatchObject({ error: expect.stringContaining('正在刷新'), running: true });

        const before = b.tools.length;
        await retry.startRefresh();
        expect(b.pulls).toEqual([1]);
        expect(b.syncs).toEqual(['team']);
        expect(b.tools.slice(before).map((call) => call.slice(0, 2))).toEqual([
          ['brain', 'refresh'],
          ['brain', 'eval'],
          ['dream-list', 'done'],
        ]);
        const done = text(b.updates.at(-1)!.card);
        expect(done).toContain('刷新完成：5 步成功');
        expect(done).not.toContain('dream.refresh');
      });

      it('offers 重试刷新 after a restart cut the refresh off, and the retry runs it', async () => {
        const b = await mergedBatch();
        // the bridge went down before the refresh started
        const again = await b.h.restart();
        const card = text(again.reviewCardFor('om_card1'));
        expect(card).toContain('⏸ 1. 拉取知识库 · 没有执行');
        expect(card).toContain('"cmd":"dream.refresh","arg":"7"');
        const retry = again.retryRefresh('om_card1', 7);
        if ('error' in retry) throw new Error(retry.error);
        await retry.startRefresh();
        expect(b.pulls).toEqual([1]);
        expect(text(b.updates.at(-1)!.card)).toContain('刷新完成：5 步成功');
      });
    });
  });
});
