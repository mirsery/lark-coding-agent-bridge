import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SkillLibraryConfig } from '../../../src/config/profile-schema.js';
import {
  changedSkills,
  freshRefresh,
  repoSlugFromGitUrl,
  retryRefreshFrom,
  runRefresh,
  tail,
  type DreamRefreshEnv,
  type RefreshOutcome,
  type RefreshTarget,
  type ToolResult,
} from '../../../src/dream/refresh.js';
import type { DreamCardRefresh } from '../../../src/dream/state.js';

const ok = (out = ''): ToolResult => ({ ok: true, code: 0, timedOut: false, out });
const fail = (out: string, code = 1): ToolResult => ({ ok: false, code, timedOut: false, out });

describe('repoSlugFromGitUrl', () => {
  it('reads https, ssh and scp-style remotes the way gh -R wants them', () => {
    expect(repoSlugFromGitUrl('https://github.com/Acme/Skills.git')).toBe('acme/skills');
    expect(repoSlugFromGitUrl('https://x-access-token:t@github.com/acme/skills')).toBe('acme/skills');
    expect(repoSlugFromGitUrl('git@github.com:acme/skills.git')).toBe('acme/skills');
    expect(repoSlugFromGitUrl('ssh://git@git.example.com:2222/team/brain.git')).toBe('git.example.com/team/brain');
    expect(repoSlugFromGitUrl('/tmp/remote.git')).toBeUndefined();
    expect(repoSlugFromGitUrl('file:///tmp/remote.git')).toBeUndefined();
    expect(repoSlugFromGitUrl('https://github.com/only-owner')).toBeUndefined();
  });
});

describe('changedSkills', () => {
  const lib = (patch: Partial<SkillLibraryConfig>): SkillLibraryConfig => ({ name: 'team', url: 'git@github.com:acme/skills.git', ...patch });

  it('maps paths under a library\'s skills directory to that library and the skill directory', () => {
    const found = changedSkills(
      ['skills/deploy/SKILL.md', 'skills/deploy/scripts/run.sh', 'skills/review/SKILL.md', 'README.md', 'skills/.github/x.yml'],
      'acme/skills',
      { libraries: [{ config: lib({}), base: 'skills' }, { config: lib({ name: 'other', url: 'git@github.com:acme/other.git' }), base: '' }] },
    );
    expect(found).toEqual({
      libraries: ['team'],
      skills: [
        { name: 'deploy', library: 'team' },
        { name: 'review', library: 'team' },
      ],
    });
  });

  it('counts a directory only when the PR touched its SKILL.md or it already is a skill', () => {
    const files = ['docs/guide.md', 'deploy/run.sh', 'review/SKILL.md'];
    const opts = { libraries: [{ config: lib({}), base: '' }] };
    expect(changedSkills(files, 'acme/skills', { ...opts, hasSkill: (skill) => skill.name === 'deploy' })).toEqual({
      libraries: ['team'],
      skills: [
        { name: 'deploy', library: 'team' },
        { name: 'review', library: 'team' },
      ],
    });
    expect(changedSkills(['docs/guide.md'], 'acme/skills', { ...opts, hasSkill: () => false })).toEqual({ libraries: [], skills: [] });
  });

  it('counts a repository that is one skill as the library itself, and a configured path', () => {
    expect(changedSkills(['SKILL.md'], 'acme/skills', { libraries: [{ config: lib({ name: 'solo' }), base: '' }] })).toEqual({
      libraries: ['solo'],
      skills: [{ name: 'solo', library: 'solo' }],
    });
    expect(
      changedSkills(['plugins/cc/skills/x/SKILL.md', 'skills/y/SKILL.md'], 'acme/skills', {
        libraries: [{ config: lib({ path: 'plugins/cc/skills' }), base: 'plugins/cc/skills' }],
      }),
    ).toEqual({ libraries: ['team'], skills: [{ name: 'x', library: 'team' }] });
  });

  it('takes skills/ of the knowledge repository as its own skills, and nothing from memory files', () => {
    expect(
      changedSkills(['notes/memory/a.md', 'skills/brain-ops/SKILL.md', 'skills/README.md'], 'acme/brain', {
        knowledgeRepo: 'acme/brain',
        libraries: [{ config: lib({}), base: 'skills' }],
      }),
    ).toEqual({ libraries: [], skills: [{ name: 'brain-ops' }] });
    expect(changedSkills(['notes/memory/a.md'], 'acme/brain', { knowledgeRepo: 'acme/brain', libraries: [] })).toEqual({
      libraries: [],
      skills: [],
    });
  });
});

describe('retryRefreshFrom', () => {
  it('reruns from the first step that did not finish, clears what those steps left and counts the attempt', () => {
    const refresh: DreamCardRefresh = {
      steps: [
        { id: 'knowledge', status: 'ok' },
        { id: 'skills', status: 'skipped', detail: '跳过' },
        { id: 'plugins', status: 'failed', detail: 'x' },
        { id: 'evals', status: 'failed', detail: 'y' },
        { id: 'ledgers', status: 'ok', detail: 'z' },
      ],
      startedAt: 1,
      endedAt: 2,
      attempts: 1,
      skills: [{ name: 'deploy', library: 'team' }],
      evalFailures: [{ skill: 'deploy', tail: 'bad' }],
    };
    const next = retryRefreshFrom(refresh, 5)!;
    expect(next.steps).toEqual([
      { id: 'knowledge', status: 'ok' },
      { id: 'skills', status: 'skipped', detail: '跳过' },
      { id: 'plugins', status: 'pending' },
      { id: 'evals', status: 'pending' },
      { id: 'ledgers', status: 'pending' },
    ]);
    expect(next).toMatchObject({ startedAt: 5, attempts: 2, skills: [{ name: 'deploy', library: 'team' }] });
    expect(next).not.toHaveProperty('endedAt');
    expect(next).not.toHaveProperty('evalFailures');
    expect(retryRefreshFrom({ ...refresh, steps: refresh.steps.map((step) => ({ ...step, status: 'ok' as const })) }, 5)).toBeUndefined();
  });
});

describe('runRefresh', () => {
  const MIRROR = '/mirrors/team';
  const BRAIN = '/k/bin/brain';
  const DREAM_LIST = '/k/bin/dream-list';

  function env(patch: Partial<DreamRefreshEnv> & { files?: string[]; existing?: string[]; tools?: (args: readonly string[]) => ToolResult } = {}) {
    const calls: string[] = [];
    const existing = new Set(
      patch.existing ?? [BRAIN, DREAM_LIST, join(MIRROR, 'skills'), join(MIRROR, 'skills', 'deploy', 'SKILL.md'), join(MIRROR, 'skills', 'review', 'SKILL.md')],
    );
    const value: DreamRefreshEnv = {
      pullKnowledge: async (): Promise<RefreshOutcome> => {
        calls.push('pull');
        return { ok: true, detail: '已拉取，下一轮对话生效' };
      },
      prFiles: async () => {
        calls.push('files');
        return patch.files ?? ['skills/deploy/SKILL.md', 'skills/review/run.sh'];
      },
      libraries: () => [{ name: 'team', url: 'https://github.com/acme/skills.git' }],
      skillLibraries: {
        syncLibrary: async (library) => {
          calls.push(`sync ${library.name}`);
          return { name: library.name, ok: true, commit: 'abc1234' };
        },
        mirrorDir: () => MIRROR,
      },
      knowledgeDir: '/k',
      knowledgeRepo: async () => 'acme/brain',
      brainBin: BRAIN,
      dreamListBin: DREAM_LIST,
      exec: async (command, args) => {
        calls.push(`${command === BRAIN ? 'brain' : 'dream-list'} ${args.join(' ')}`);
        return patch.tools?.(args) ?? ok('技能库、插件和部门知识库已刷新');
      },
      exists: async (path) => existing.has(path),
      evalTimeoutMs: 1000,
      toolTimeoutMs: 1000,
      ...patch,
    };
    return { env: value, calls };
  }

  const target: RefreshTarget = { repo: 'acme/skills', prNumber: 7, batchId: 'b1', ledgers: ['~/.lark-channel/tasks/t1.md', '-evil'] };

  async function run(start: DreamCardRefresh, e: DreamRefreshEnv) {
    const saves: DreamCardRefresh[] = [];
    const final = await runRefresh(start, target, e, async (refresh) => {
      saves.push(refresh);
    }, { now: () => 99 });
    return { final, saves };
  }

  it('runs every step in order and saves after each step starts and ends', async () => {
    const e = env();
    const { final, saves } = await run(freshRefresh(1), e.env);
    expect(e.calls).toEqual([
      'pull',
      'files',
      'sync team',
      'brain refresh',
      'brain eval --skill deploy',
      'brain eval --skill review',
      'dream-list done ~/.lark-channel/tasks/t1.md --note 梦境批次 b1 已合并',
    ]);
    expect(saves).toHaveLength(10);
    expect(saves[0]!.steps.map((step) => step.status)).toEqual(['running', 'pending', 'pending', 'pending', 'pending']);
    expect(saves[3]!.steps.map((step) => step.status)).toEqual(['ok', 'ok', 'pending', 'pending', 'pending']);
    expect(final.steps).toEqual([
      { id: 'knowledge', status: 'ok', detail: '已拉取，下一轮对话生效' },
      { id: 'skills', status: 'ok', detail: '已同步 team @abc1234' },
      { id: 'plugins', status: 'ok', detail: '技能库、插件和部门知识库已刷新' },
      { id: 'evals', status: 'ok', detail: '通过 deploy、review' },
      { id: 'ledgers', status: 'ok', detail: '已标记 1 份台账为已提炼' },
    ]);
    expect(final.skills).toEqual([
      { name: 'deploy', library: 'team' },
      { name: 'review', library: 'team' },
    ]);
    expect(final.endedAt).toBe(99);
  });

  it('skips skill steps without skill changes, and plugins / ledgers without their tools', async () => {
    const e = env({ files: ['notes/memory/a.md'], existing: [] });
    const { final } = await run(freshRefresh(1), e.env);
    expect(e.calls).toEqual(['pull', 'files']);
    expect(final.steps.map((step) => [step.status, step.detail])).toEqual([
      ['ok', '已拉取，下一轮对话生效'],
      ['skipped', '跳过（没有技能改动）'],
      ['skipped', `跳过（没有找到 ${BRAIN}）`],
      ['skipped', '跳过（没有技能改动）'],
      ['skipped', `跳过（没有找到 ${DREAM_LIST}）`],
    ]);
  });

  it('keeps going after a failed step, but does not run evals when plugins failed', async () => {
    const e = env({
      pullKnowledge: async () => ({ error: '拉取失败（已回滚）：fatal: boom' }),
      tools: (args) => (args[0] === 'refresh' ? fail('one\ntwo\nthree\nfour') : ok()),
    });
    const { final } = await run(freshRefresh(1), e.env);
    expect(e.calls).not.toContain('brain eval --skill deploy');
    expect(e.calls).toContain('sync team');
    expect(final.steps.map((step) => [step.status, step.detail])).toEqual([
      ['failed', '拉取失败（已回滚）：fatal: boom'],
      ['ok', '已同步 team @abc1234'],
      ['failed', 'brain refresh 失败（退出码 1）：two / three / four'],
      ['skipped', '跳过（技能库或插件没刷新成功，先不跑）'],
      ['ok', '已标记 1 份台账为已提炼'],
    ]);
  });

  it('tells failing regression cases from skills without any, and lists the failures', async () => {
    const e = env({
      tools: (args) =>
        args[0] === 'eval' && args[2] === 'deploy'
          ? fail('跑 2 个用例\n  case-a 0.3\n{"pass": 1, "fail": 1}')
          : args[0] === 'eval'
            ? fail('没有用例：/k/evals/cases（技能 review）')
            : ok(),
    });
    const { final } = await run(freshRefresh(1), e.env);
    expect(final.steps[3]).toEqual({ id: 'evals', status: 'failed', detail: '1 个没通过：deploy；没有回归题 review' });
    expect(final.evalFailures).toEqual([{ skill: 'deploy', tail: '跑 2 个用例 / case-a 0.3 / {"pass": 1, "fail": 1}' }]);
  });

  it('runs only what is pending, so a retry starts at the failed step', async () => {
    const e = env();
    const start = retryRefreshFrom(
      {
        ...freshRefresh(1),
        steps: [
          { id: 'knowledge', status: 'ok' },
          { id: 'skills', status: 'ok' },
          { id: 'plugins', status: 'failed' },
          { id: 'evals', status: 'skipped' },
          { id: 'ledgers', status: 'ok' },
        ],
        skills: [{ name: 'deploy', library: 'team' }],
      },
      2,
    )!;
    const { final } = await run(start, e.env);
    expect(e.calls).toEqual([
      'brain refresh',
      'brain eval --skill deploy',
      'dream-list done ~/.lark-channel/tasks/t1.md --note 梦境批次 b1 已合并',
    ]);
    expect(final.steps.every((step) => step.status === 'ok')).toBe(true);
  });

  it('stops between steps when asked, leaving the rest pending', async () => {
    const e = env();
    let stop = false;
    const final = await runRefresh(
      freshRefresh(1),
      target,
      { ...e.env, pullKnowledge: async () => ((stop = true), { ok: true }) },
      async () => undefined,
      { now: () => 1, stopped: () => stop },
    );
    expect(final.steps.map((step) => step.status)).toEqual(['ok', 'pending', 'pending', 'pending', 'pending']);
  });

  it('reports a step that throws as failed', async () => {
    const e = env({ prFiles: async () => Promise.reject(new Error('gh exploded')) });
    const { final } = await run(freshRefresh(1), e.env);
    expect(final.steps[1]).toEqual({ id: 'skills', status: 'failed', detail: 'gh exploded' });
    expect(final.steps[3]!.status).toBe('skipped');
  });
});

describe('tail', () => {
  it('keeps the last non-empty lines, capped', () => {
    expect(tail('a\n\nb\nc\nd\n')).toBe('b / c / d');
    expect(tail('x'.repeat(500)).length).toBe(300);
  });
});
