import { appendFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { git, isSafeRef, runCapture } from '../git/exec';
import { describeGhFailure, rollupChecks } from '../git/pr';
import { isPlausibleGitUrl } from '../knowledge/sync';

/**
 * The merge step of the confirmation card: what the bridge asks `gh` when the
 * owner clicks 「合并」, and the line it leaves in the same record file the
 * host's `pr-merge` script writes. No decisions here — the service decides
 * whether to merge; this only talks to `gh` / git and formats.
 */

const GH_TIMEOUT_MS = 60_000;
const MERGE_TIMEOUT_MS = 120_000;
const OUT_MAX = 400;

/** Default record file, shared with the host's `pr-merge` script (`PR_MERGE_HOME` moves both). */
export function defaultMergeLogFile(): string {
  return join(process.env.PR_MERGE_HOME ?? join(homedir(), '.lark-channel', 'pr-merge'), 'merged.jsonl');
}

/** `gh -R` repository and number of a PR URL (`host/owner/repo` off github.com). */
export function prRefFromUrl(url: string): { repo: string; number: number } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const match = /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/.exec(parsed.pathname);
  if (!match) return undefined;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number) || number <= 0) return undefined;
  const slug = `${match[1]}/${match[2]}`;
  const host = parsed.hostname.toLowerCase();
  return { repo: host === 'github.com' ? slug : `${host}/${slug}`, number };
}

/** The commit `branch` points at on the remote `url`; undefined when it cannot be read. */
export async function remoteBranchHead(cwd: string, url: string, branch: string): Promise<string | undefined> {
  if (!isPlausibleGitUrl(url) || !isSafeRef(branch)) return undefined;
  await mkdir(cwd, { recursive: true }).catch(() => undefined);
  const listed = await git(cwd, ['-c', 'protocol.ext.allow=never', 'ls-remote', '--heads', url, `refs/heads/${branch}`], {
    timeoutMs: GH_TIMEOUT_MS,
  });
  if (!listed.ok) return undefined;
  const oid = listed.stdout.trim().split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{40,64}$/i.test(oid) ? oid : undefined;
}

export interface MergeView {
  state: string;
  isDraft: boolean;
  headRefOid: string;
  mergeable: string;
  mergeStateStatus: string;
  statusCheckRollup: unknown;
  title: string;
  url: string;
  baseRefName: string;
}

const MERGE_VIEW_FIELDS = 'state,isDraft,headRefOid,mergeable,mergeStateStatus,statusCheckRollup,title,url,baseRefName';

export async function viewPullRequestForMerge(cwd: string, repo: string, number: number): Promise<MergeView | { error: string }> {
  await mkdir(cwd, { recursive: true }).catch(() => undefined);
  const result = await runCapture('gh', cwd, ['pr', 'view', String(number), '-R', repo, '--json', MERGE_VIEW_FIELDS], {
    timeoutMs: GH_TIMEOUT_MS,
  });
  if (!result.ok) return { error: describeGhFailure(result.code, result.stderr.trim()) };
  try {
    const raw = JSON.parse(result.stdout) as Record<string, unknown>;
    return {
      state: String(raw.state ?? ''),
      isDraft: raw.isDraft === true,
      headRefOid: typeof raw.headRefOid === 'string' ? raw.headRefOid : '',
      mergeable: String(raw.mergeable ?? ''),
      mergeStateStatus: String(raw.mergeStateStatus ?? ''),
      statusCheckRollup: raw.statusCheckRollup,
      title: String(raw.title ?? ''),
      url: String(raw.url ?? ''),
      baseRefName: String(raw.baseRefName ?? ''),
    };
  } catch {
    return { error: 'gh 返回的 PR 信息无法解析' };
  }
}

/**
 * Why a PR in this state is not merged, in words; undefined when nothing in
 * the view stands in the way. No checks at all counts as passing.
 */
export function mergeBlocker(view: MergeView): string | undefined {
  if (view.state !== 'OPEN') {
    const word = view.state === 'MERGED' ? '已合并' : view.state === 'CLOSED' ? '已关闭' : view.state || '未知';
    return `PR 现在是「${word}」状态，没有合并。`;
  }
  if (view.mergeable === 'CONFLICTING') return 'PR 有冲突，先解决冲突再合并。';
  const checks = rollupChecks(view.statusCheckRollup);
  if (checks.failed > 0) {
    return `有 ${checks.failed} 个检查没通过${checks.failing.length > 0 ? `（${checks.failing.join('、')}）` : ''}，没有合并。`;
  }
  if (checks.pending > 0) return `还有 ${checks.pending} 个检查没跑完，跑完再合并。`;
  return undefined;
}

export async function markPullRequestReady(cwd: string, repo: string, number: number): Promise<{ ok: true } | { error: string; out: string }> {
  const result = await runCapture('gh', cwd, ['pr', 'ready', String(number), '-R', repo], { timeoutMs: GH_TIMEOUT_MS });
  if (result.ok) return { ok: true };
  return { error: `把草稿 PR 转成可合并失败：${describeGhFailure(result.code, result.stderr.trim())}`, out: snippet(result.stdout, result.stderr) };
}

/** `gh pr merge --squash`, only if the head is still `head`. */
export async function squashMerge(
  cwd: string,
  repo: string,
  number: number,
  head: string,
): Promise<{ ok: boolean; out: string; error?: string }> {
  const result = await runCapture(
    'gh',
    cwd,
    ['pr', 'merge', String(number), '-R', repo, '--squash', '--match-head-commit', head],
    { timeoutMs: MERGE_TIMEOUT_MS },
  );
  const out = snippet(result.stdout, result.stderr);
  return result.ok ? { ok: true, out } : { ok: false, out, error: describeGhFailure(result.code, result.stderr.trim()) };
}

/** The PR's state and merge commit after a merge attempt; empty when `gh` cannot say. */
export async function mergedState(cwd: string, repo: string, number: number): Promise<{ state?: string; mergeCommit?: string }> {
  const result = await runCapture('gh', cwd, ['pr', 'view', String(number), '-R', repo, '--json', 'state,mergeCommit'], {
    timeoutMs: GH_TIMEOUT_MS,
  });
  if (!result.ok) return {};
  try {
    const view = JSON.parse(result.stdout) as { state?: unknown; mergeCommit?: { oid?: unknown } | null };
    const oid = view.mergeCommit?.oid;
    return {
      ...(typeof view.state === 'string' ? { state: view.state } : {}),
      ...(typeof oid === 'string' && /^[0-9a-f]{7,64}$/i.test(oid) ? { mergeCommit: oid } : {}),
    };
  } catch {
    return {};
  }
}

/** One line of `merged.jsonl`, with the field names the `pr-merge` script uses. */
export interface MergeRecord {
  at: string;
  repo: string;
  pr: number;
  title: string;
  url: string;
  base: string;
  head: string;
  method: 'squash';
  mode: 'card';
  approver: string;
  chat_id: string;
  approval: string;
  result: 'merged' | 'failed';
  merge_commit: string | null;
  out: string;
}

export async function appendMergeRecord(file: string, record: MergeRecord): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
}

/** `2026-12-19T14:45:06+08:00`: local time with its offset, to the second. */
export function isoWithOffset(ms: number): string {
  const date = new Date(ms);
  const offset = -date.getTimezoneOffset();
  const local = new Date(ms + offset * 60_000).toISOString().slice(0, 19);
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

function snippet(stdout: string, stderr: string): string {
  const text = `${stdout}${stderr}`.trim();
  return text.length > OUT_MAX ? text.slice(-OUT_MAX) : text;
}
