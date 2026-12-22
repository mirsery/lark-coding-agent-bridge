import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  checkoutExistingBranch,
  checkPullRequestAccess,
  commitDraft,
  openDraftPullRequest,
  prepareCheckout,
  pushDraft,
  remoteBranchExists,
} from '../dream/publish';
import { git } from '../git/exec';
import { bridgeRoot } from '../policy/owner-guard';

/**
 * The `brain` command line tool ships with the bridge (`brain/` in this
 * package). A brain repo keeps a copy under `bin/`, because the tool finds its
 * repo from its own location, plus a lock file saying which version the copy
 * is and what it hashed to — so a hand edit can be told from an old copy
 * (KNOW-06, BDR-0006).
 */

export const BRAIN_TOOL_FILES = ['bin/brain', 'hooks/brain-sync-ask.sh'] as const;
export const BRAIN_TOOL_LOCK = 'bin/brain-tool.json';

export type BrainToolState = 'current' | 'outdated' | 'newer' | 'modified' | 'missing';

export interface BrainToolInfo {
  state: BrainToolState;
  /** Version of the repo's copy; undefined for one from before versions. */
  version: string | undefined;
  /** Version that comes with this bridge. */
  shipped: string;
  /** Files that differ: from the lock when hand-edited, else from the shipped ones. */
  files: string[];
  message: string;
}

export function shippedBrainToolDir(): string {
  return join(bridgeRoot(), 'brain');
}

/** Where the brain repo is linked, same rule as the tool itself. */
export function defaultBrainDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.BRAIN_LINK || join(homedir(), '.brain');
}

const VERSION = /^TOOL_VERSION = '(\d+\.\d+\.\d+)'/m;

function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

const sha256 = (content: Buffer): string => createHash('sha256').update(content).digest('hex');

async function readOptional(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw err;
  }
}

async function readShipped(dir: string): Promise<{ version: string; files: Map<string, Buffer> }> {
  const files = new Map<string, Buffer>();
  for (const file of BRAIN_TOOL_FILES) files.set(file, await readFile(join(dir, file)));
  const version = VERSION.exec(files.get('bin/brain')!.toString('utf8'))?.[1];
  if (!version) throw new Error('bridge 自带的 bin/brain 没有版本号');
  return { version, files };
}

async function readLock(brain: string): Promise<Record<string, string> | undefined> {
  const raw = await readOptional(join(brain, BRAIN_TOOL_LOCK));
  if (!raw) return undefined;
  try {
    const files = (JSON.parse(raw.toString('utf8')) as { files?: unknown }).files;
    return files && typeof files === 'object' ? (files as Record<string, string>) : undefined;
  } catch {
    return undefined;
  }
}

/** Compare a brain repo's copy with the shipped tool. Reads only. */
export async function inspectBrainTool(brain: string, shippedDir: string = shippedBrainToolDir()): Promise<BrainToolInfo> {
  const shipped = await readShipped(shippedDir);
  const info = (state: BrainToolState, version: string | undefined, files: string[], message: string): BrainToolInfo => ({
    state,
    version,
    shipped: shipped.version,
    files,
    message,
  });
  const script = await readOptional(join(brain, 'bin/brain'));
  if (!script || !(await readOptional(join(brain, 'brain.toml')))) {
    return info('missing', undefined, [], `${brain} 不是大脑仓库（没有 brain.toml 或 bin/brain）`);
  }
  const version = VERSION.exec(script.toString('utf8'))?.[1];
  const lock = await readLock(brain);
  const differs: string[] = [];
  const edited: string[] = [];
  for (const [file, want] of shipped.files) {
    const have = await readOptional(join(brain, file));
    if (have?.equals(want)) continue;
    differs.push(file);
    if (lock?.[file] && (!have || sha256(have) !== lock[file])) edited.push(file);
  }
  if (differs.length === 0) return info('current', version, [], `brain 工具 ${shipped.version}，和 bridge 自带的一致`);
  if (edited.length > 0) {
    return info(
      'modified',
      version,
      edited,
      `brain 工具被手工改过：${edited.join('、')}。要保留的改动请提到 bridge 仓库的 brain/ 目录`,
    );
  }
  if (version && compareVersions(version, shipped.version) > 0) {
    return info('newer', version, differs, `brain 工具 ${version} 比 bridge 自带的 ${shipped.version} 新，请升级 bridge`);
  }
  return info(
    'outdated',
    version,
    differs,
    `brain 工具${version ? ` ${version}` : '没有版本号'}，bridge 自带 ${shipped.version}，运行 lark-channel-bridge brain upgrade 开 PR 更新`,
  );
}

export interface BrainToolUpgrade {
  state: BrainToolState;
  message: string;
  branch?: string;
  url?: string;
}

/**
 * Put the shipped tool into the brain repo through a Draft PR. Works in a
 * throwaway clone of the remote: the live clone may hold unsynced memory, and
 * the bridge commits and pushes whatever it finds there straight to main.
 */
export async function upgradeBrainTool(opts: {
  brain: string;
  shipped?: string;
  force?: boolean;
  dryRun?: boolean;
}): Promise<BrainToolUpgrade | { error: string }> {
  const shippedDir = opts.shipped ?? shippedBrainToolDir();
  const local = await inspectBrainTool(opts.brain, shippedDir);
  if (local.state === 'missing') return { error: local.message };
  const remote = await git(opts.brain, ['remote', 'get-url', 'origin']);
  const url = remote.ok ? remote.stdout.trim() : '';
  if (!url) return { error: `${opts.brain} 没有配置远端 origin，开不了 PR` };

  const { version, files } = await readShipped(shippedDir);
  const hashes = Object.fromEntries([...files].map(([file, content]) => [file, sha256(content)]));
  // Named after the content: running again finds the same branch instead of opening a second PR.
  const branch = `chore/brain-tool-${version}-${sha256(Buffer.from(JSON.stringify(hashes))).slice(0, 7)}`;
  const spec = { repo: 'knowledge', label: '大脑仓库', url };
  const work = await mkdtemp(join(tmpdir(), 'lcb-brain-upgrade-'));
  const dir = join(work, 'repo');
  const hooks = join(work, 'no-hooks');
  try {
    const prepared = await prepareCheckout(spec, dir, branch);
    if ('error' in prepared) return prepared;
    const latest = await inspectBrainTool(dir, shippedDir);
    if (latest.state === 'missing') return { error: '远端仓库里没有 brain.toml 或 bin/brain' };
    if (latest.state === 'current') return { state: 'current', message: `远端已经是 ${version}，不用更新` };
    if (latest.state === 'newer') return { error: latest.message };
    if (latest.state === 'modified' && !opts.force) return { error: `${latest.message}；确定不要这些改动就加 --force` };
    if (opts.dryRun) return { state: latest.state, message: `会更新：${latest.files.join('、')}（${latest.version ?? '没有版本号'} → ${version}）` };

    const access = await checkPullRequestAccess(dir);
    if ('error' in access) return access;
    const title = `chore(brain): brain 工具更新到 ${version}`;
    const pushed = await remoteBranchExists(dir, branch);
    if (pushed === undefined) return { error: '读不到远端分支，稍后再试' };
    if (pushed) {
      const reused = await checkoutExistingBranch(spec, dir, branch);
      if ('error' in reused) return reused;
    } else {
      for (const [file, content] of files) {
        const target = join(dir, file);
        await rm(target, { force: true });
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
        await chmod(target, 0o755);
      }
      await rm(join(dir, BRAIN_TOOL_LOCK), { force: true });
      await writeFile(join(dir, BRAIN_TOOL_LOCK), `${JSON.stringify({ version, files: hashes }, null, 2)}\n`);
      const committed = await commitDraft(dir, [...files.keys(), BRAIN_TOOL_LOCK], title, hooks);
      if ('error' in committed) return committed;
      const sent = await pushDraft(dir, branch, hooks);
      if ('error' in sent) return sent;
    }
    const body = [
      `把 brain 工具从 ${latest.version ?? '没有版本号的旧版'} 更新到 ${version}，内容和 lark-channel-bridge 自带的一致。`,
      '',
      ...[...files.keys()].map((file) => `- \`${file}\``),
      `- \`${BRAIN_TOOL_LOCK}\`：记录版本和校验值，用来分辨副本是旧了还是被手工改过`,
      ...(latest.state === 'modified' ? ['', `注意：会覆盖仓库里对 ${latest.files.join('、')} 的手工改动。`] : []),
      '',
      '合并后各台机器拉取仓库，再跑 `brain doctor` 确认。',
      '',
    ].join('\n');
    const opened = await openDraftPullRequest(dir, { branch, base: prepared.base, title, body });
    if ('error' in opened) return { error: `${opened.error}（分支 ${branch} 已推送，重跑会接着开 PR）` };
    return { state: latest.state, branch, url: opened.url, message: `已开草稿 PR：${opened.url}` };
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
}
