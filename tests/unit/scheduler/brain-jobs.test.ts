import { describe, expect, it } from 'vitest';
import { matchesBot, parseBrainJobs } from '../../../src/scheduler/brain-jobs';

const cc = { profile: 'claude', appId: 'cli_cc', botName: 'CC' };

const yaml = (body: string) => `jobs:\n${body}`;

describe('brain jobs.yaml', () => {
  it('keeps only the jobs whose runOn names this bot, by profile, app id or bot name', () => {
    const text = yaml(`
  - id: weekly
    runOn: CC
    cron: "0 17 * * 5"
    chat: oc_a
    prompt: 写周报
  - id: by-app
    runOn: [cli_other, cli_cc]
    cron: "0 9 * * *"
    chat: oc_b
    chatType: p2p
    session: continue
    effort: high
    prompt: 早报
  - id: poki-only
    runOn: codex
    cron: "0 9 * * *"
    chat: oc_c
    prompt: 不是我的
`);
    const result = parseBrainJobs(text, cc, 'ou_owner');
    expect(result.errors).toEqual([]);
    expect(result.otherBots).toBe(1);
    expect(result.jobs.map((j) => j.id)).toEqual(['weekly', 'by-app']);
    expect(result.jobs[0]).toMatchObject({
      schedule: { kind: 'cron', expr: '0 17 * * 5' },
      chatId: 'oc_a',
      chatType: 'group',
      session: 'fresh',
      enabled: true,
      creatorId: 'ou_owner',
      source: 'brain',
      runOn: ['CC'],
    });
    expect(result.jobs[1]).toMatchObject({ chatType: 'p2p', session: 'continue', effort: 'high' });
  });

  it('skips a broken declaration with a reason and keeps the rest', () => {
    const text = yaml(`
  - id: bad-cron
    runOn: CC
    cron: "every day"
    chat: oc_a
    prompt: x
  - id: no-runon
    cron: "0 9 * * *"
    chat: oc_a
    prompt: x
  - id: good
    runOn: CC
    cron: "0 9 * * *"
    chat: oc_a
    prompt: x
  - id: good
    runOn: CC
    cron: "0 9 * * *"
    chat: oc_a
    prompt: dup
  - id: bad-effort
    runOn: CC
    cron: "0 9 * * *"
    chat: oc_a
    effort: minimal
    prompt: x
`);
    const result = parseBrainJobs(text, cc, 'ou_owner');
    expect(result.jobs.map((j) => j.id)).toEqual(['good']);
    expect(result.errors).toHaveLength(4);
    expect(result.errors[0]).toContain('bad-cron');
    expect(result.errors[1]).toContain('runOn');
    expect(result.errors[2]).toContain('id 重复');
    expect(result.errors[3]).toContain('effort');
  });

  it('reports a file that is not YAML or has no jobs list, and accepts an empty file', () => {
    expect(parseBrainJobs('jobs: [', cc, 'ou').errors[0]).toContain('YAML');
    expect(parseBrainJobs('foo: 1', cc, 'ou').errors[0]).toContain('jobs');
    expect(parseBrainJobs('', cc, 'ou')).toEqual({ jobs: [], errors: [], otherBots: 0 });
  });

  it('matches nothing when the bot name is still unknown', () => {
    expect(matchesBot(['CC'], { profile: 'claude' })).toBe(false);
    expect(matchesBot(['claude'], { profile: 'claude' })).toBe(true);
  });
});
