import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Scheduler } from '../../../src/scheduler/scheduler';
import { JobStore } from '../../../src/scheduler/store';
import type { JobRunRecord, ScheduledJob } from '../../../src/scheduler/types';

let dir: string;
let store: JobStore;
const sent: Array<{ chatId: string; payload: unknown }> = [];

const channel = {
  send: vi.fn(async (chatId: string, payload: unknown) => {
    sent.push({ chatId, payload });
    return { messageId: 'om_x' };
  }),
  botIdentity: { openId: 'ou_bot', name: 'bot' },
};

/** Minimal deps — every test injects `runJob`, so the agent path is never hit. */
function makeScheduler(opts: {
  now: () => number;
  runJob: (job: ScheduledJob) => Promise<JobRunRecord>;
}): Scheduler {
  return new Scheduler({
    store,
    channel: channel as never,
    executor: {} as never,
    sessions: {} as never,
    workspaces: {} as never,
    controls: {} as never,
    now: opts.now,
    runJob: opts.runJob,
  });
}

function job(overrides: Partial<ScheduledJob> = {}): Omit<ScheduledJob, 'id'> {
  return {
    prompt: '看一下昨天的日志',
    schedule: { kind: 'cron', expr: '0 9 * * *' },
    chatId: 'oc_chat',
    chatType: 'group',
    creatorId: 'ou_creator',
    session: 'fresh',
    enabled: true,
    createdAt: 0,
    ...overrides,
  } as Omit<ScheduledJob, 'id'>;
}

const ok = (): JobRunRecord => ({ startedAt: 1, finishedAt: 2, ok: true, terminal: 'done' });
const bad = (): JobRunRecord => ({ startedAt: 1, finishedAt: 2, ok: false, error: 'boom' });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lcb-scheduler-'));
  store = new JobStore(join(dir, 'jobs.json'));
  sent.length = 0;
  channel.send.mockClear();
});

afterEach(async () => {
  // Persists are fire-and-forget; drain them before the directory disappears.
  await store.flush();
  await rm(dir, { recursive: true, force: true });
});

describe('job store', () => {
  it('round-trips jobs through the file', async () => {
    const created = store.add(job());
    await store.flush();

    const reloaded = new JobStore(join(dir, 'jobs.json'));
    await reloaded.load();
    expect(reloaded.get(created.id)).toMatchObject({ prompt: '看一下昨天的日志', enabled: true });
  });

  it('persists with 0600 and drops entries that are not jobs', async () => {
    store.add(job());
    await store.flush();
    const raw = JSON.parse(await readFile(join(dir, 'jobs.json'), 'utf8')) as {
      jobs: Record<string, unknown>;
    };
    expect(Object.keys(raw.jobs)).toHaveLength(1);
    expect((await stat(join(dir, 'jobs.json'))).mode & 0o777).toBe(0o600);

    const corrupted = new JobStore(join(dir, 'jobs.json'));
    raw.jobs.broken = { id: 'broken' };
    await writeFile(join(dir, 'jobs.json'), JSON.stringify(raw));
    await corrupted.load();
    expect(corrupted.list()).toHaveLength(1);
  });

  it('only lists a chat’s own jobs', () => {
    store.add(job());
    store.add(job({ chatId: 'oc_other' }));
    expect(store.listForChat('oc_chat')).toHaveLength(1);
  });
});

describe('scheduler ticking', () => {
  it('fires a due job once and re-arms it for the next slot', async () => {
    let now = new Date('2026-09-22T08:59:00').getTime();
    const runJob = vi.fn(async () => ok());
    const scheduler = makeScheduler({ now: () => now, runJob });
    const created = store.add(job());
    scheduler.armJob(created.id);
    expect(store.get(created.id)?.nextRunAt).toBe(new Date('2026-09-22T09:00:00').getTime());

    await scheduler.tick();
    expect(runJob).not.toHaveBeenCalled();

    now = new Date('2026-09-22T09:00:30').getTime();
    await scheduler.tick();
    expect(runJob).toHaveBeenCalledTimes(1);
    expect(store.get(created.id)?.nextRunAt).toBe(new Date('2026-09-23T09:00:00').getTime());
    expect(store.get(created.id)?.lastRun?.ok).toBe(true);

    // Same tick window again: the job must not fire twice.
    await scheduler.tick();
    expect(runJob).toHaveBeenCalledTimes(1);
  });

  it('skips a cron fire that was missed by more than the catch-up window', async () => {
    const runJob = vi.fn(async () => ok());
    // Armed at 09:00, woken three days later.
    let now = new Date('2026-09-22T08:00:00').getTime();
    const scheduler = makeScheduler({ now: () => now, runJob });
    const created = store.add(job());
    scheduler.armJob(created.id);

    now = new Date('2026-09-25T08:00:00').getTime();
    await scheduler.tick();
    expect(runJob).not.toHaveBeenCalled();
    expect(store.get(created.id)?.nextRunAt).toBe(new Date('2026-09-25T09:00:00').getTime());
  });

  it('still fires a recently missed cron', async () => {
    const runJob = vi.fn(async () => ok());
    let now = new Date('2026-09-22T08:00:00').getTime();
    const scheduler = makeScheduler({ now: () => now, runJob });
    const created = store.add(job());
    scheduler.armJob(created.id);

    now = new Date('2026-09-22T11:00:00').getTime();
    await scheduler.tick();
    expect(runJob).toHaveBeenCalledTimes(1);
  });

  it('removes a one-shot after it fires', async () => {
    const now = new Date('2026-09-22T09:00:00').getTime();
    const runJob = vi.fn(async () => ok());
    const scheduler = makeScheduler({ now: () => now, runJob });
    const created = store.add(job({ schedule: { kind: 'once', at: now - 1000 } }));
    scheduler.armJob(created.id);
    // A one-shot whose moment already passed is still due on the next tick.
    store.update(created.id, { nextRunAt: now - 1000 });

    await scheduler.tick();
    expect(runJob).toHaveBeenCalledTimes(1);
    expect(store.get(created.id)).toBeUndefined();
  });

  it('never schedules a one-shot whose time has passed', () => {
    const now = new Date('2026-09-22T09:00:00').getTime();
    const scheduler = makeScheduler({ now: () => now, runJob: async () => ok() });
    const created = store.add(job({ schedule: { kind: 'once', at: now - 1 } }));
    expect(scheduler.armJob(created.id)?.nextRunAt).toBeUndefined();
  });

  it('reports a failure into the chat and auto-disables after repeated failures', async () => {
    let now = new Date('2026-09-22T08:00:00').getTime();
    const scheduler = makeScheduler({ now: () => now, runJob: async () => bad() });
    const created = store.add(job());
    scheduler.armJob(created.id);
    now = new Date('2026-09-22T09:00:30').getTime();

    for (let i = 0; i < 5; i++) {
      await scheduler.tick();
      now += 24 * 60 * 60 * 1000;
    }

    const stored = store.get(created.id);
    expect(stored?.failureStreak).toBe(5);
    expect(stored?.enabled).toBe(false);
    expect(stored?.nextRunAt).toBeUndefined();
    expect(sent).toHaveLength(5);
    expect(JSON.stringify(sent[4]?.payload)).toContain('自动暂停');
  });

  it('clears the failure streak after a success', async () => {
    let now = new Date('2026-09-22T08:00:00').getTime();
    let outcome = bad;
    const scheduler = makeScheduler({ now: () => now, runJob: async () => outcome() });
    const created = store.add(job());
    scheduler.armJob(created.id);
    now = new Date('2026-09-22T09:00:30').getTime();

    await scheduler.tick();
    expect(store.get(created.id)?.failureStreak).toBe(1);

    outcome = ok;
    now += 24 * 60 * 60 * 1000;
    await scheduler.tick();
    expect(store.get(created.id)?.failureStreak).toBe(0);
  });

  it('does not count a manual run toward auto-disable or move the schedule', async () => {
    const now = new Date('2026-09-22T08:00:00').getTime();
    const scheduler = makeScheduler({ now: () => now, runJob: async () => bad() });
    const created = store.add(job());
    scheduler.armJob(created.id);
    const armedAt = store.get(created.id)?.nextRunAt;

    for (let i = 0; i < 6; i++) await scheduler.runNow(created.id);

    const stored = store.get(created.id);
    expect(stored?.enabled).toBe(true);
    expect(stored?.failureStreak ?? 0).toBe(0);
    expect(stored?.nextRunAt).toBe(armedAt);
  });

  it('leaves a disabled job unarmed', async () => {
    const now = new Date('2026-09-22T09:00:30').getTime();
    const runJob = vi.fn(async () => ok());
    const scheduler = makeScheduler({ now: () => now, runJob });
    const created = store.add(job({ enabled: false }));
    scheduler.armJob(created.id);
    await scheduler.tick();
    expect(runJob).not.toHaveBeenCalled();
    expect(store.get(created.id)?.nextRunAt).toBeUndefined();
  });

  it('does not arm a job whose cron no longer parses', () => {
    const now = Date.now();
    const scheduler = makeScheduler({ now: () => now, runJob: async () => ok() });
    const created = store.add(job({ schedule: { kind: 'cron', expr: 'not a cron' } }));
    expect(scheduler.armJob(created.id)?.nextRunAt).toBeUndefined();
  });
});

describe('brain jobs (jobs.yaml)', () => {
  const brainJob = (overrides: Partial<ScheduledJob> = {}): ScheduledJob =>
    ({ ...job({ creatorId: 'ou_owner' }), id: 'weekly', source: 'brain', runOn: ['CC'], ...overrides }) as ScheduledJob;

  it('keeps run state across a reload and re-arms only when the cron changed', async () => {
    expect(store.setBrainJobs([brainJob()])).toEqual(['weekly']);
    store.update('weekly', { nextRunAt: 1000, lastRun: ok(), failureStreak: 0 });
    expect(store.setBrainJobs([brainJob({ prompt: '改了内容' })])).toEqual([]);
    expect(store.get('weekly')).toMatchObject({ prompt: '改了内容', nextRunAt: 1000 });

    expect(store.setBrainJobs([brainJob({ schedule: { kind: 'cron', expr: '0 10 * * *' } })])).toEqual(['weekly']);
    expect(store.get('weekly')?.nextRunAt).toBeUndefined();
    expect(store.get('weekly')?.lastRun?.ok).toBe(true);
  });

  it('writes only run state to jobs.json and restores a local pause after restart', async () => {
    store.setBrainJobs([brainJob()]);
    store.update('weekly', { enabled: false });
    await store.flush();
    const raw = JSON.parse(await readFile(join(dir, 'jobs.json'), 'utf8')) as {
      jobs: Record<string, unknown>;
      brainState: Record<string, unknown>;
    };
    expect(raw.jobs).toEqual({});
    expect(raw.brainState.weekly).toMatchObject({ paused: true });

    const reloaded = new JobStore(join(dir, 'jobs.json'));
    await reloaded.load();
    expect(reloaded.setBrainJobs([brainJob()])).toEqual([]);
    expect(reloaded.get('weekly')?.enabled).toBe(false);
    await reloaded.flush();
  });

  it('cannot be removed locally, cannot shadow a local job, and drops state when it leaves the file', async () => {
    store.add({ ...job(), id: 'local1' });
    store.setBrainJobs([brainJob(), brainJob({ id: 'local1' })]);
    expect(store.brainErrors[0]).toContain('local1');
    expect(store.get('local1')?.source).toBeUndefined();
    expect(store.remove('weekly')).toBe(false);
    expect(store.isBrain('weekly')).toBe(true);

    store.setBrainJobs([]);
    expect(store.get('weekly')).toBeUndefined();
    await store.flush();
    const raw = JSON.parse(await readFile(join(dir, 'jobs.json'), 'utf8')) as { brainState?: Record<string, unknown> };
    expect(raw.brainState ?? {}).toEqual({});
  });

  it('does not let a local resume turn on a job the repo disables', () => {
    store.setBrainJobs([brainJob({ enabled: false })]);
    store.update('weekly', { enabled: true });
    expect(store.get('weekly')?.enabled).toBe(false);
  });

  it('scheduler loads the file once the owner is known and picks up edits', async () => {
    const file = join(dir, 'jobs.yaml');
    const entry = (id: string) =>
      `  - id: ${id}\n    runOn: CC\n    cron: "0 9 * * *"\n    chat: oc_chat\n    prompt: 早报\n`;
    await writeFile(file, `jobs:\n${entry('daily')}`);
    let owner: string | undefined;
    const now = new Date('2026-09-22T08:00:00').getTime();
    const scheduler = new Scheduler({
      store,
      channel: channel as never,
      executor: {} as never,
      sessions: {} as never,
      workspaces: {} as never,
      controls: {} as never,
      now: () => now,
      runJob: async () => ok(),
      brainJobs: { file, bot: () => ({ profile: 'claude', botName: 'CC' }), ownerId: () => owner },
    });

    await scheduler.reloadBrainJobs();
    expect(store.list()).toHaveLength(0);

    owner = 'ou_owner';
    await scheduler.reloadBrainJobs();
    expect(store.get('daily')).toMatchObject({
      creatorId: 'ou_owner',
      nextRunAt: new Date('2026-09-22T09:00:00').getTime(),
    });

    await writeFile(file, `jobs:\n${entry('daily')}${entry('second')}`);
    // Force a different mtime: some filesystems round to the second.
    const { utimes } = await import('node:fs/promises');
    await utimes(file, new Date(), new Date(Date.now() + 5000));
    await scheduler.reloadBrainJobs();
    expect(store.list().map((j) => j.id)).toEqual(['daily', 'second']);

    await rm(file);
    await scheduler.reloadBrainJobs();
    expect(store.list()).toHaveLength(0);
  });
});
