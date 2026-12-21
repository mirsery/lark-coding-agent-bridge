import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SkillLibraryConfig } from '../config/profile-schema';
import { describeGhFailure } from '../git/pr';
import { isGitError, runCapture } from '../git/exec';
import { summarizeSyncError, type KnowledgeAutoSync } from '../knowledge/auto-sync';
import type { LibrarySyncResult } from '../knowledge/libraries';
import type { KnowledgeStore } from '../knowledge/store';
import { knowledgeSyncConfigured, syncKnowledge } from '../knowledge/sync';
import {
  cloneRefresh,
  DREAM_REFRESH_STEPS,
  type DreamCardRefresh,
  type DreamRefreshStep,
  type DreamRefreshStepId,
} from './state';

/**
 * 合并后刷新: what the bridge itself does once the owner merged a PR from the
 * confirmation card — no agent involved. Five steps, in order:
 *
 * 1. `knowledge` — pull the knowledge (brain) repository through the same
 *    per-directory queue as the timed sync (`syncKnowledge`), so the two never
 *    run git at once. Memory, lessons and index lines are read from disk on
 *    every turn, so they take effect with the next turn.
 * 2. `skills` — `gh pr view --json files` says what the PR changed; a skill
 *    library whose source repository is the PR's has its mirror pulled
 *    (`SkillLibraries.syncLibrary`, shared with the timed pull). Skills under
 *    the knowledge repository's own `skills/` came with step 1.
 * 3. `plugins` — `<brain> refresh` (terminal plugins, skill clones, knowledge
 *    bases installed by `brain install`); skipped when the binary is missing.
 * 4. `evals` — `<brain> eval --skill <name>` for every changed skill, one at a
 *    time; skipped when step 2 or 3 failed (it would test what is not there).
 * 5. `ledgers` — `<dream-list> done <ledger>` for the 梦境名单 ledgers the
 *    merged batch read.
 *
 * Steps 1, 2, 3 and 5 do not depend on each other: a failure is recorded and
 * the next step still runs. A failed step never undoes the merge; the card
 * offers 「重试刷新」, which reruns from the first step that did not finish.
 */

export const REFRESH_STEP_LABEL: Record<DreamRefreshStepId, string> = {
  knowledge: '拉取知识库',
  skills: '同步技能库',
  plugins: '刷新终端插件',
  evals: '跑技能回归题',
  ledgers: '标记梦境名单台账',
};

export const DEFAULT_EVAL_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_TOOL_TIMEOUT_MS = 5 * 60_000;
const GH_TIMEOUT_MS = 60_000;
const TAIL_LINES = 3;
const TAIL_CHARS = 300;
/** `brain eval --skill` says this (and exits 1) when the skill has no regression cases. */
const NO_CASES = '没有用例';
const SKILL_NAME_RE = /^\w[\w.-]{0,63}$/;

export type RefreshOutcome = { ok: true; detail?: string } | { skipped: string } | { error: string };

export interface ChangedSkill {
  name: string;
  /** The skill library it lives in; absent: the knowledge repository's own `skills/`. */
  library?: string;
}

export interface ToolResult {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  /** stdout and stderr together. */
  out: string;
}

/** What a refresh needs from the bridge; {@link DreamRefreshEnv} is built from it by the service. */
export interface DreamRefreshDeps {
  /** Step 1. Default wiring: {@link pullKnowledgeForRefresh}. */
  pullKnowledge: () => Promise<RefreshOutcome>;
  /** The profile's skill library mirrors (`skill-libraries/<name>`), shared with their timed pull. */
  skillLibraries?: Pick<SkillLibrariesLike, 'syncLibrary' | 'mirrorDir'>;
  /** Default `<knowledge dir>/bin/brain` — the brain repository is the knowledge directory. */
  brainBin?: string;
  /** Default `<knowledge dir>/bin/dream-list`. */
  dreamListBin?: string;
  /** Per skill. Default 10 minutes. */
  evalTimeoutMs?: number;
  /** `brain refresh`, each `dream-list done`. Default 5 minutes. */
  toolTimeoutMs?: number;
  /** Runs a tool; tests put a stand-in here. Default: spawn it in the knowledge directory. */
  exec?: (command: string, args: readonly string[], timeoutMs: number) => Promise<ToolResult>;
}

interface SkillLibrariesLike {
  syncLibrary(library: SkillLibraryConfig): Promise<LibrarySyncResult>;
  mirrorDir(name: string): string;
}

/** Everything one refresh round uses, resolved. */
export interface DreamRefreshEnv {
  pullKnowledge: () => Promise<RefreshOutcome>;
  prFiles: (repo: string, number: number) => Promise<string[] | { error: string }>;
  libraries: () => readonly SkillLibraryConfig[];
  skillLibraries?: Pick<SkillLibrariesLike, 'syncLibrary' | 'mirrorDir'>;
  knowledgeDir: string;
  /** `gh -R` form of the knowledge repository's remote, when it has one on a forge. */
  knowledgeRepo: () => Promise<string | undefined>;
  brainBin: string;
  dreamListBin: string;
  exec: (command: string, args: readonly string[], timeoutMs: number) => Promise<ToolResult>;
  exists: (path: string) => Promise<boolean>;
  evalTimeoutMs: number;
  toolTimeoutMs: number;
}

/** What was merged, for the steps that depend on it. */
export interface RefreshTarget {
  repo: string;
  prNumber: number;
  /** The batch whose own PR this is; absent for the review-decisions PR. */
  batchId?: string;
  /** That batch's 梦境名单 ledgers. */
  ledgers: readonly string[];
}

export function freshRefresh(now: number): DreamCardRefresh {
  return { steps: DREAM_REFRESH_STEPS.map((id) => ({ id, status: 'pending' as const })), startedAt: now, attempts: 1 };
}

/**
 * The refresh set up again from the first step that did not finish: that
 * step and every one after it wait to run. Undefined when every step finished.
 */
export function retryRefreshFrom(refresh: DreamCardRefresh, now: number): DreamCardRefresh | undefined {
  const from = refresh.steps.findIndex((step) => step.status !== 'ok' && step.status !== 'skipped');
  if (from < 0) return undefined;
  const steps = refresh.steps.map((step, index) => (index < from ? { ...step } : { id: step.id, status: 'pending' as const }));
  const evalsReset = steps.findIndex((step) => step.id === 'evals') >= from;
  const next: DreamCardRefresh = { ...cloneRefresh(refresh), steps, startedAt: now, attempts: refresh.attempts + 1 };
  delete next.endedAt;
  if (evalsReset) delete next.evalFailures;
  return next;
}

/**
 * Run every step still pending, in order. `save` hears the refresh after
 * each change (a step starting, a step done) and must not throw; `stopped`
 * is asked between steps (shutdown: the rest stays pending).
 */
export async function runRefresh(
  start: DreamCardRefresh,
  target: RefreshTarget,
  env: DreamRefreshEnv,
  save: (refresh: DreamCardRefresh) => Promise<void>,
  opts: { now: () => number; stopped?: () => boolean },
): Promise<DreamCardRefresh> {
  let current = cloneRefresh(start);
  for (const id of DREAM_REFRESH_STEPS) {
    if (current.steps.find((step) => step.id === id)?.status !== 'pending') continue;
    if (opts.stopped?.()) return current;
    current = withStep(current, { id, status: 'running' });
    await save(current);
    let result: StepResult;
    try {
      result = await STEPS[id](current, target, env);
    } catch (err) {
      result = { outcome: { error: err instanceof Error ? err.message : String(err) } };
    }
    current = withStep({ ...current, ...result.patch }, stepOf(id, result.outcome));
    await save(current);
  }
  return { ...current, endedAt: opts.now() };
}

interface StepResult {
  outcome: RefreshOutcome;
  patch?: Partial<Pick<DreamCardRefresh, 'skills' | 'evalFailures'>>;
}

type StepRunner = (refresh: DreamCardRefresh, target: RefreshTarget, env: DreamRefreshEnv) => Promise<StepResult>;

const STEPS: Record<DreamRefreshStepId, StepRunner> = {
  knowledge: async (_refresh, _target, env) => ({ outcome: await env.pullKnowledge() }),
  skills: syncChangedSkills,
  plugins: refreshPlugins,
  evals: runSkillEvals,
  ledgers: markLedgers,
};

async function syncChangedSkills(_refresh: DreamCardRefresh, target: RefreshTarget, env: DreamRefreshEnv): Promise<StepResult> {
  const files = await env.prFiles(target.repo, target.prNumber);
  if (!Array.isArray(files)) return { outcome: { error: `读不到 PR 改了哪些文件：${files.error}` }, patch: { skills: [] } };
  const libraries = env.libraries();
  const matching = libraries.filter((library) => sameRepo(repoSlugFromGitUrl(library.url), target.repo));
  const bases = await Promise.all(
    matching.map(async (config) => ({ config, base: await libraryBase(config, env) })),
  );
  const opts = { knowledgeRepo: await env.knowledgeRepo(), libraries: bases };
  // A directory counts as a skill when the PR touched its SKILL.md or the mirror has one (before the pull).
  const inMirror = new Set<string>();
  for (const skill of changedSkills(files, target.repo, opts).skills) {
    if (skill.library && (await env.exists(await skillFile(skill, env)))) inMirror.add(`${skill.library}/${skill.name}`);
  }
  const found = changedSkills(files, target.repo, {
    ...opts,
    hasSkill: (skill) => !skill.library || inMirror.has(`${skill.library}/${skill.name}`),
  });
  const patch = { skills: found.skills };
  if (found.libraries.length === 0) {
    return {
      outcome: { skipped: found.skills.length === 0 ? '跳过（没有技能改动）' : '技能在知识库里，第 1 步已一起拉取' },
      patch,
    };
  }
  if (!env.skillLibraries) return { outcome: { error: '这个 bridge 没有技能库镜像，没法同步' }, patch };
  const done: string[] = [];
  const failed: string[] = [];
  for (const name of found.libraries) {
    const config = libraries.find((library) => library.name === name)!;
    const result = await env.skillLibraries.syncLibrary(config);
    if (result.ok) done.push(`${name}${result.commit ? ` @${result.commit}` : ''}`);
    else failed.push(`${name}：${result.error ?? '同步失败'}`);
  }
  if (failed.length > 0) return { outcome: { error: failed.join('；') }, patch };
  return { outcome: { ok: true, detail: `已同步 ${done.join('、')}` }, patch };
}

async function refreshPlugins(_refresh: DreamCardRefresh, _target: RefreshTarget, env: DreamRefreshEnv): Promise<StepResult> {
  if (!(await env.exists(env.brainBin))) return { outcome: { skipped: `跳过（没有找到 ${env.brainBin}）` } };
  const result = await env.exec(env.brainBin, ['refresh'], env.toolTimeoutMs);
  if (result.ok) return { outcome: { ok: true, ...(lastLine(result.out) ? { detail: lastLine(result.out) } : {}) } };
  return { outcome: { error: toolFailure('brain refresh', result) } };
}

async function runSkillEvals(refresh: DreamCardRefresh, _target: RefreshTarget, env: DreamRefreshEnv): Promise<StepResult> {
  const status = (id: DreamRefreshStepId) => refresh.steps.find((step) => step.id === id)?.status;
  if (status('skills') === 'failed' || status('plugins') === 'failed') {
    return { outcome: { skipped: '跳过（技能库或插件没刷新成功，先不跑）' }, patch: { evalFailures: [] } };
  }
  const skills = uniqueByName(refresh.skills ?? []);
  if (skills.length === 0) return { outcome: { skipped: '跳过（没有技能改动）' }, patch: { evalFailures: [] } };
  if (!(await env.exists(env.brainBin))) return { outcome: { skipped: `跳过（没有找到 ${env.brainBin}）` }, patch: { evalFailures: [] } };
  const present: ChangedSkill[] = [];
  for (const skill of skills) if (await env.exists(await skillFile(skill, env))) present.push(skill);
  if (present.length === 0) return { outcome: { skipped: '跳过（改动的技能已删除）' }, patch: { evalFailures: [] } };
  const passed: string[] = [];
  const noCases: string[] = [];
  const failures: Array<{ skill: string; tail: string }> = [];
  for (const skill of present) {
    const result = await env.exec(env.brainBin, ['eval', '--skill', skill.name], env.evalTimeoutMs);
    if (result.ok) passed.push(skill.name);
    else if (!result.timedOut && result.out.includes(NO_CASES)) noCases.push(skill.name);
    else failures.push({ skill: skill.name, tail: result.timedOut ? `超过 ${Math.round(env.evalTimeoutMs / 60_000)} 分钟没跑完` : tail(result.out) || `退出码 ${result.code ?? '未知'}` });
  }
  const parts = [
    passed.length > 0 ? `通过 ${passed.join('、')}` : undefined,
    noCases.length > 0 ? `没有回归题 ${noCases.join('、')}` : undefined,
  ].filter(Boolean);
  if (failures.length > 0) {
    return {
      outcome: { error: [`${failures.length} 个没通过：${failures.map((item) => item.skill).join('、')}`, ...parts].join('；') },
      patch: { evalFailures: failures },
    };
  }
  return { outcome: { ok: true, detail: parts.join('；') }, patch: { evalFailures: [] } };
}

async function markLedgers(_refresh: DreamCardRefresh, target: RefreshTarget, env: DreamRefreshEnv): Promise<StepResult> {
  if (!target.batchId) return { outcome: { skipped: '跳过（合并的不是批次 PR）' } };
  const ledgers = [...new Set(target.ledgers.filter((ledger) => ledger && !ledger.startsWith('-')))];
  if (ledgers.length === 0) return { outcome: { skipped: '跳过（这一批没有用到梦境名单）' } };
  if (!(await env.exists(env.dreamListBin))) return { outcome: { skipped: `跳过（没有找到 ${env.dreamListBin}）` } };
  const failed: string[] = [];
  for (const ledger of ledgers) {
    const result = await env.exec(env.dreamListBin, ['done', ledger, '--note', `梦境批次 ${target.batchId} 已合并`], env.toolTimeoutMs);
    if (!result.ok) failed.push(`${ledger}：${toolFailure('dream-list done', result)}`);
  }
  if (failed.length > 0) return { outcome: { error: `${failed.length}/${ledgers.length} 份没标上：${failed.join('；')}` } };
  return { outcome: { ok: true, detail: `已标记 ${ledgers.length} 份台账为已提炼` } };
}

function stepOf(id: DreamRefreshStepId, outcome: RefreshOutcome): DreamRefreshStep {
  if ('error' in outcome) return { id, status: 'failed', detail: outcome.error };
  if ('skipped' in outcome) return { id, status: 'skipped', detail: outcome.skipped };
  return { id, status: 'ok', ...(outcome.detail ? { detail: outcome.detail } : {}) };
}

function withStep(refresh: DreamCardRefresh, step: DreamRefreshStep): DreamCardRefresh {
  const next = cloneRefresh(refresh);
  next.steps = next.steps.map((item) => (item.id === step.id ? { ...step } : item));
  if (next.evalFailures?.length === 0) delete next.evalFailures;
  return next;
}

// ---------------------------------------------------------------------------
// Which skills a PR touched.

/**
 * `gh -R` form of a git remote URL — `owner/repo` on github.com,
 * `host/owner/repo` elsewhere, lower case — or undefined for a local path or
 * anything that does not read as a forge URL.
 */
export function repoSlugFromGitUrl(url: string): string | undefined {
  const text = url.trim();
  let host: string;
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      return undefined;
    }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return undefined;
    host = parsed.hostname;
    path = parsed.pathname;
  } else {
    const scp = /^(?:[\w.-]+@)?([\w.-]+\.[\w.-]+):([^\\]+)$/.exec(text);
    if (!scp) return undefined;
    host = scp[1]!;
    path = scp[2]!;
  }
  const segments = path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split('/')
    .filter(Boolean);
  if (segments.length < 2 || !host || segments.some((part) => !/^[\w.-]+$/.test(part))) return undefined;
  const slug = segments.join('/').toLowerCase();
  const lowered = host.toLowerCase();
  return lowered === 'github.com' ? slug : `${lowered}/${slug}`;
}

function sameRepo(a: string | undefined, b: string): boolean {
  return a !== undefined && a === b.trim().toLowerCase();
}

/**
 * The skills `files` (paths in `repo`) touch, and the libraries whose mirror
 * reflects them. A library counts when its source repository is `repo`; a
 * path under its skills directory names the skill (its first directory
 * there, or the library itself when the repository is one skill) — when
 * the PR touched that directory's SKILL.md or `hasSkill` knows it as a skill.
 * On the knowledge repository, paths under `skills/` are its own skills.
 */
export function changedSkills(
  files: readonly string[],
  repo: string,
  opts: {
    knowledgeRepo?: string;
    libraries: ReadonlyArray<{ config: SkillLibraryConfig; base: string }>;
    /** A library directory the PR did not touch SKILL.md of is still a skill (it has one already). Default: yes. */
    hasSkill?: (skill: ChangedSkill) => boolean;
  },
): { libraries: string[]; skills: ChangedSkill[] } {
  const libraries: string[] = [];
  const skills: ChangedSkill[] = [];
  const touched = new Set(files);
  const add = (skill: ChangedSkill, declared: boolean): boolean => {
    if (!SKILL_NAME_RE.test(skill.name)) return false;
    if (!declared && skill.library && opts.hasSkill && !opts.hasSkill(skill)) return false;
    if (!skills.some((item) => item.name === skill.name && item.library === skill.library)) skills.push(skill);
    return true;
  };
  for (const { config, base } of opts.libraries) {
    if (!sameRepo(repoSlugFromGitUrl(config.url), repo)) continue;
    const prefix = base ? `${base}/` : '';
    let hit = false;
    for (const file of files) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length).split('/');
      if (rest.length === 1) {
        if (rest[0] === 'SKILL.md' && add({ name: config.name, library: config.name }, true)) hit = true;
        continue;
      }
      if (rest[0]!.startsWith('.')) continue;
      if (add({ name: rest[0]!, library: config.name }, touched.has(`${prefix}${rest[0]}/SKILL.md`))) hit = true;
    }
    if (hit && !libraries.includes(config.name)) libraries.push(config.name);
  }
  if (opts.knowledgeRepo && sameRepo(opts.knowledgeRepo, repo)) {
    for (const file of files) {
      const parts = file.split('/');
      if (parts[0] === 'skills' && parts.length >= 3 && !parts[1]!.startsWith('.')) add({ name: parts[1]! }, true);
    }
  }
  return { libraries, skills };
}

/** Skill directory root inside a library's repository: its `path`, else `skills` when the mirror has one, else the root. */
async function libraryBase(config: SkillLibraryConfig, env: DreamRefreshEnv): Promise<string> {
  if (config.path) return config.path.replace(/^\/+|\/+$/g, '');
  if (!env.skillLibraries) return 'skills';
  return (await env.exists(join(env.skillLibraries.mirrorDir(config.name), 'skills'))) ? 'skills' : '';
}

/** Where the skill's SKILL.md is now, after the steps before this one. */
async function skillFile(skill: ChangedSkill, env: DreamRefreshEnv): Promise<string> {
  if (!skill.library) return join(env.knowledgeDir, 'skills', skill.name, 'SKILL.md');
  const config = env.libraries().find((library) => library.name === skill.library);
  if (!config || !env.skillLibraries) return join(env.knowledgeDir, 'skills', skill.name, 'SKILL.md');
  const base = join(env.skillLibraries.mirrorDir(config.name), await libraryBase(config, env));
  return skill.name === config.name && (await env.exists(join(base, 'SKILL.md')))
    ? join(base, 'SKILL.md')
    : join(base, skill.name, 'SKILL.md');
}

function uniqueByName(skills: readonly ChangedSkill[]): ChangedSkill[] {
  const seen = new Set<string>();
  return skills.filter((skill) => (seen.has(skill.name) ? false : (seen.add(skill.name), true)));
}

// ---------------------------------------------------------------------------
// Default wiring.

/**
 * Step 1 as the bridge wires it: the knowledge directory's own sync, queued
 * with the timed one, its outcome noted on the timer's status like a
 * `/knowledge sync`.
 */
export async function pullKnowledgeForRefresh(
  store: KnowledgeStore,
  autoSync?: () => Pick<KnowledgeAutoSync, 'noteManual'> | undefined,
): Promise<RefreshOutcome> {
  if (!(await knowledgeSyncConfigured(store))) return { skipped: '跳过（知识库没有绑定远端）' };
  const result = await syncKnowledge(store).catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }));
  autoSync?.()?.noteManual(result);
  if (isGitError(result)) return { error: summarizeSyncError(result.error) };
  return { ok: true, detail: result.pulled ? '已拉取，下一轮对话生效' : '远端还没有内容' };
}

/** The paths a PR changed, from `gh pr view --json files`. */
export async function pullRequestFiles(cwd: string, repo: string, number: number): Promise<string[] | { error: string }> {
  const result = await runCapture('gh', cwd, ['pr', 'view', String(number), '-R', repo, '--json', 'files'], {
    timeoutMs: GH_TIMEOUT_MS,
  });
  if (!result.ok) return { error: describeGhFailure(result.code, result.stderr.trim()) };
  try {
    const files = (JSON.parse(result.stdout) as { files?: unknown }).files;
    if (!Array.isArray(files)) return { error: 'gh 没有返回文件列表' };
    return files
      .map((file) => (file && typeof file === 'object' ? (file as { path?: unknown }).path : undefined))
      .filter((path): path is string => typeof path === 'string');
  } catch {
    return { error: 'gh 返回的文件列表无法解析' };
  }
}

export async function runTool(cwd: string, command: string, args: readonly string[], timeoutMs: number): Promise<ToolResult> {
  const result = await runCapture(command, cwd, args, { timeoutMs });
  return { ok: result.ok, code: result.code, timedOut: result.timedOut, out: `${result.stdout}\n${result.stderr}`.trim() };
}

export async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** Last non-empty lines of a tool's output, for the card. */
export function tail(out: string, lines = TAIL_LINES): string {
  const text = out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-lines)
    .join(' / ');
  return text.length > TAIL_CHARS ? `…${text.slice(-(TAIL_CHARS - 1))}` : text;
}

function lastLine(out: string): string {
  return tail(out, 1);
}

function toolFailure(label: string, result: ToolResult): string {
  if (result.timedOut) return `${label} 超时`;
  const detail = tail(result.out);
  return `${label} 失败（退出码 ${result.code ?? '未知'}）${detail ? `：${detail}` : ''}`;
}
