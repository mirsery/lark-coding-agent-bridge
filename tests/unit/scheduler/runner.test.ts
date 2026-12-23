import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ startRunFlow: vi.fn(), recordRunSessionEvent: vi.fn() }));

vi.mock('../../../src/bot/run-flow', () => ({
  startRunFlow: mocks.startRunFlow,
  recordRunSessionEvent: mocks.recordRunSessionEvent,
}));

const { runScheduledJob, jobScopeId } = await import('../../../src/scheduler/runner');
const { createDefaultProfileConfig } = await import('../../../src/config/profile-schema');
import type { AgentEvent } from '../../../src/agent/types';
import type { ScheduledJob } from '../../../src/scheduler/types';

const OWNER = 'ou_owner';

const sent: Array<{ chatId: string; payload: Record<string, unknown>; opts?: unknown }> = [];

const profileConfig = createDefaultProfileConfig({
  agentKind: 'claude',
  accounts: { app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' } },
});

function makeDeps(overrides: { clear?: () => void; setCwd?: () => void } = {}) {
  return {
    channel: {
      send: vi.fn(async (chatId: string, payload: Record<string, unknown>, opts?: unknown) => {
        sent.push({ chatId, payload, ...(opts ? { opts } : {}) });
        return { messageId: 'om_out' };
      }),
      botIdentity: { openId: 'ou_bot', name: 'bot' },
    },
    executor: {},
    sessions: { clear: overrides.clear ?? vi.fn(), getRaw: vi.fn(), resumeFor: vi.fn() },
    workspaces: { setCwd: overrides.setCwd ?? vi.fn(), cwdFor: vi.fn() },
    controls: {
      profile: 'claude',
      profileConfig,
      cfg: { accounts: profileConfig.accounts, preferences: {} },
      botOwnerId: OWNER,
      ownerRefreshState: 'ok',
    },
  } as never;
}

function job(overrides: Partial<ScheduledJob> = {}): ScheduledJob {
  return {
    id: 'abc123',
    prompt: '看一下昨天的日志',
    schedule: { kind: 'cron', expr: '0 9 * * *' },
    chatId: 'oc_chat',
    chatType: 'group',
    creatorId: OWNER,
    session: 'fresh',
    enabled: true,
    createdAt: 0,
    ...overrides,
  };
}

/** A flow whose run emits `events` then completes. */
function flowEmitting(events: AgentEvent[]) {
  return {
    ok: true as const,
    execution: {
      runId: 'run_1',
      handle: { interrupted: false, run: { stop: vi.fn() } },
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          for (const event of events) yield event;
        },
      }),
    },
    policy: { policyFingerprint: 'fp' },
    cwdRealpath: '/repo',
  };
}

const answer: AgentEvent[] = [
  { type: 'text', delta: '昨天有两次构建失败' },
  { type: 'done', terminationReason: 'normal' },
];

beforeEach(() => {
  sent.length = 0;
  mocks.startRunFlow.mockReset();
  mocks.recordRunSessionEvent.mockReset();
});

describe('scheduled job runs', () => {
  it('allows an owner job without a message anchor to resume after being killed', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting([
      { type: 'text', delta: '📒 任务台账：~/.lark-channel/tasks/test.md' },
      { type: 'error', message: 'exited with code 137', terminationReason: 'failed' },
    ]));
    const runs = { start: vi.fn(), annotate: vi.fn(), finish: vi.fn() };
    const autoResumer = { schedule: vi.fn().mockResolvedValue(undefined) };
    await runScheduledJob(Object.assign(makeDeps(), { runs, autoResumer }), job());
    expect(runs.start).toHaveBeenCalledWith(expect.objectContaining({
      originMessageId: '', resumeAs: { senderId: OWNER, chatType: 'group' },
    }));
    expect(autoResumer.schedule).toHaveBeenCalledWith(expect.objectContaining({
      originMessageId: '', scope: 'cron:abc123', reason: 'killed',
    }));
  });
  it('registers the run and its ledger until completion', async () => {
    const flow = flowEmitting([
      { type: 'text', delta: '📒 任务台账：~/.lark-channel/tasks/test.md' },
      ...answer,
    ]);
    mocks.startRunFlow.mockResolvedValue(flow);
    const runs = { start: vi.fn(), annotate: vi.fn(), finish: vi.fn() };
    await runScheduledJob(Object.assign(makeDeps(), { runs }), job({ anchorMessageId: 'om_anchor' }));
    expect(runs.start).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run_1', scope: 'cron:abc123', chatId: 'oc_chat', originMessageId: 'om_anchor',
      resumeAs: { senderId: OWNER, chatType: 'group' },
    }));
    expect(runs.annotate).toHaveBeenCalledWith('run_1', { ledger: '~/.lark-channel/tasks/test.md' });
    expect(runs.finish).toHaveBeenCalledWith('run_1');
  });

  it('schedules a ledger resume after the agent is killed', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting([
      { type: 'text', delta: '📒 任务台账：~/.lark-channel/tasks/test.md' },
      { type: 'error', message: 'exited with code 137', terminationReason: 'failed' },
    ]));
    const autoResumer = { schedule: vi.fn().mockResolvedValue(undefined) };
    await runScheduledJob(Object.assign(makeDeps(), { autoResumer }), job({ anchorMessageId: 'om_anchor' }));
    expect(autoResumer.schedule).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'cron:abc123', reason: 'killed', ledger: '~/.lark-channel/tasks/test.md',
    }));
  });

  it('keeps shutdown records for the interruption sweep', async () => {
    const flow = flowEmitting([{ type: 'done', terminationReason: 'normal' }]);
    Object.assign(flow.execution.handle, { stopCause: 'shutdown', interrupted: true });
    mocks.startRunFlow.mockResolvedValue(flow);
    const runs = { start: vi.fn(), annotate: vi.fn(), finish: vi.fn() };
    await runScheduledJob(Object.assign(makeDeps(), { runs }), job());
    expect(runs.finish).not.toHaveBeenCalled();
  });
  it('runs the job and delivers the answer to its chat', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const deps = makeDeps();

    const record = await runScheduledJob(deps, job());

    expect(record.ok).toBe(true);
    expect(record.terminal).toBe('done');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.chatId).toBe('oc_chat');
    expect(JSON.stringify(sent[0]?.payload)).toContain('昨天有两次构建失败');
    expect(JSON.stringify(sent[0]?.payload)).toContain('abc123');
  });

  it('runs under its own scope and remembers the job’s working directory', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const setCwd = vi.fn();
    const deps = makeDeps({ setCwd });

    await runScheduledJob(deps, job({ cwd: '/repo/service' }));

    expect(setCwd).toHaveBeenCalledWith(jobScopeId('abc123'), '/repo/service');
    expect(mocks.startRunFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        scopeId: 'cron:abc123',
        scope: expect.objectContaining({ source: 'cron', actorId: OWNER, chatId: 'oc_chat' }),
      }),
    );
  });

  it('starts a fresh session by default and keeps one when asked to continue', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const clear = vi.fn();

    await runScheduledJob(makeDeps({ clear }), job());
    expect(clear).toHaveBeenCalledWith('cron:abc123');

    clear.mockClear();
    await runScheduledJob(makeDeps({ clear }), job({ session: 'continue' }));
    expect(clear).not.toHaveBeenCalled();
  });

  it('refuses to run when the creator lost access, without starting the agent', async () => {
    const deps = makeDeps();
    // Not the owner, not on any allowlist.
    const record = await runScheduledJob(deps, job({ creatorId: 'ou_stranger' }));

    expect(record.ok).toBe(false);
    expect(record.error).toContain('创建者已无权限');
    expect(mocks.startRunFlow).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it('reports a rejected run instead of delivering an empty answer', async () => {
    mocks.startRunFlow.mockResolvedValue({
      ok: false,
      rejectReason: { code: 'run-already-active', userVisible: '当前会话已有运行在执行' },
    });

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(false);
    expect(record.error).toContain('当前会话已有运行在执行');
    expect(sent).toHaveLength(0);
  });

  it('marks a failed agent run as failed', async () => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([{ type: 'error', message: 'claude exited 1', terminationReason: 'failed' }]),
    );

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(false);
    expect(record.terminal).toBe('error');
  });

  it('delivers into the topic it was created in, falling back to chat level', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const deps = makeDeps();
    const topicJob = job({ threadId: 'omt_1', anchorMessageId: 'om_anchor', chatType: 'topic' });

    await runScheduledJob(deps, topicJob);
    expect(sent[0]?.opts).toEqual({ replyTo: 'om_anchor', replyInThread: true });

    // Anchor gone (recalled message): the result still has to arrive.
    sent.length = 0;
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const failingDeps = makeDeps();
    (failingDeps as { channel: { send: ReturnType<typeof vi.fn> } }).channel.send = vi
      .fn()
      .mockRejectedValueOnce(new Error('message not found'))
      .mockImplementationOnce(async (chatId: string, payload: Record<string, unknown>) => {
        sent.push({ chatId, payload });
        return { messageId: 'om_out' };
      });

    await runScheduledJob(failingDeps, topicJob);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.opts).toBeUndefined();
  });

  it('skips delivery when the agent produced nothing', async () => {
    mocks.startRunFlow.mockResolvedValue(
      flowEmitting([{ type: 'done', terminationReason: 'normal' }]),
    );

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(true);
    expect(sent).toHaveLength(0);
  });

  const lookup: AgentEvent[] = [
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'scan' } },
    { type: 'tool_result', id: 't1', output: '[]', isError: false },
  ];

  it('stays silent when the answer is [[NO_REPLY]], tool calls or not (SCHED-03)', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting([
      ...lookup,
      { type: 'text', delta: '[[NO_REPLY]]\n' },
      { type: 'done', terminationReason: 'normal' },
    ]));

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it('drops progress notes along with a closing [[NO_REPLY]] (SCHED-03)', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting([
      { type: 'text', delta: '扫描结果是空的，我核对一下。' },
      ...lookup,
      { type: 'text', delta: '[[NO_REPLY]]' },
      { type: 'done', terminationReason: 'normal' },
    ]));

    await runScheduledJob(makeDeps(), job());

    expect(sent).toHaveLength(0);
  });

  it('still delivers an answer that follows an earlier [[NO_REPLY]], without the marker (SCHED-03)', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting([
      { type: 'text', delta: '[[NO_REPLY]]' },
      ...lookup,
      { type: 'text', delta: '新建了 1 条待办' },
      { type: 'done', terminationReason: 'normal' },
    ]));

    await runScheduledJob(makeDeps(), job());

    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]?.payload)).toContain('新建了 1 条待办');
    expect(JSON.stringify(sent[0]?.payload)).not.toContain('NO_REPLY');
  });

  it('reports a run that failed after writing [[NO_REPLY]] (SCHED-03)', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting([
      { type: 'text', delta: '[[NO_REPLY]]' },
      { type: 'error', message: 'claude exited 1', terminationReason: 'failed' },
    ]));

    const record = await runScheduledJob(makeDeps(), job());

    expect(record.ok).toBe(false);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]?.payload)).toContain('claude exited 1');
    expect(JSON.stringify(sent[0]?.payload)).not.toContain('NO_REPLY');
  });
});

describe('scheduled runs and knowledge', () => {
  it('carries the originating chat’s memory and the skill index into the prompt', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { KnowledgeStore } = await import('../../../src/knowledge/store');

    const dir = await mkdtemp(join(tmpdir(), 'lcb-cron-knowledge-'));
    const store = new KnowledgeStore(join(dir, 'knowledge'));
    await store.ensure();
    await store.addMemory({ kind: 'chat', scopeId: 'oc_chat' }, '这个群关注 eur 区域');
    await mkdir(join(store.skillsDir, 'sweep'), { recursive: true });
    await writeFile(join(store.skillsDir, 'sweep', 'SKILL.md'), '---\nname: sweep\ndescription: 巡检\n---\n');

    const deps = makeDeps();
    (deps as { controls: { knowledge?: unknown } }).controls.knowledge = store;

    await runScheduledJob(deps, job());

    const prompt = mocks.startRunFlow.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain('<bridge_knowledge>');
    expect(prompt).toContain('这个群关注 eur 区域');
    expect(prompt).toContain('sweep');
    expect(prompt).toContain('看一下昨天的日志');
  });

  it('opens the knowledge library write window a job is bound to before building its prompt', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const order: string[] = [];
    const deps = makeDeps();
    const controls = (deps as { controls: Record<string, unknown> }).controls;
    controls.knowledgeLibraries = {
      openForJob: vi.fn(async (id: string) => {
        order.push(`open:${id}`);
        return ['dept'];
      }),
    };
    controls.knowledge = {
      listMemories: async () => [],
      listSkills: async () => [],
      listLibraryEntries: async () => [],
      libraryWriteTargets: async () => {
        order.push('prompt');
        return [{ library: 'dept', work: '/w', self: 'bots/cc', defaultBranch: 'main', until: 0 }];
      },
    };

    await runScheduledJob(deps, job());

    expect(order).toEqual([`open:${job().id}`, 'prompt']);
    expect(mocks.startRunFlow.mock.calls[0]?.[0]?.prompt as string).toContain('libraryWrite');
  });

  it("gives the owner's job the skill Read hook, and keeps the skill note out of a job without it", async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const binding = { library: 'dept', work: '/w', self: 'bots/cc', skills: ['bot-weekly-meeting'] };
    const knowledge = {
      listMemories: async () => [],
      listSkills: async () => [{ name: 'bot-weekly-meeting', description: 'd', path: '/s/SKILL.md' }],
      listLibraryEntries: async () => [],
      libraryWriteTargets: async () => [],
      librarySkillBindings: () => [binding],
    };
    const armSkillHook = vi.fn(async () => "'node' 'hook' 'skill-read' '/arm.json'");
    const deps = makeDeps();
    const controls = (deps as { controls: Record<string, unknown> }).controls;
    controls.knowledgeLibraries = { openForJob: async () => [], armSkillHook };
    controls.knowledge = knowledge;

    await runScheduledJob(deps, job());
    const owned = mocks.startRunFlow.mock.calls[0]?.[0] as { readHook?: string; prompt: string };
    expect(owned.readHook).toContain('skill-read');
    expect(owned.prompt).toContain('libraryWriteOnSkill');

    armSkillHook.mockResolvedValueOnce(undefined as unknown as string);
    await runScheduledJob(deps, job());
    const unarmed = mocks.startRunFlow.mock.calls[1]?.[0] as { readHook?: string; prompt: string };
    expect(unarmed.readHook).toBeUndefined();
    expect(unarmed.prompt).not.toContain('libraryWriteOnSkill');
  });

  it('runs without a knowledge store at all', async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    await runScheduledJob(makeDeps(), job());
    const prompt = mocks.startRunFlow.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).not.toContain('bridge_knowledge');
    expect(prompt).not.toContain('chat_worklist');
  });

  it("carries the job chat's 在办清单 (IM-05)", async () => {
    mocks.startRunFlow.mockResolvedValue(flowEmitting(answer));
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { WorklistStore } = await import('../../../src/knowledge/worklist');

    const profileDir = await mkdtemp(join(tmpdir(), 'lcb-cron-worklist-'));
    await WorklistStore.forProfile(profileDir).add('oc_chat', { text: '日报迁移 — 等确认窗口' });
    await WorklistStore.forProfile(profileDir).add('oc_other', { text: '别的群的事' });
    const deps = makeDeps();
    (deps as { profileDir?: string }).profileDir = profileDir;

    await runScheduledJob(deps, job());
    const prompt = mocks.startRunFlow.mock.calls[0]?.[0]?.prompt as string;
    expect(prompt).toContain('<chat_worklist>');
    expect(prompt).toContain('日报迁移 — 等确认窗口');
    expect(prompt).not.toContain('别的群的事');
    expect(prompt.indexOf('</chat_worklist>')).toBeLessThan(prompt.indexOf('看一下昨天的日志'));
  });
});
