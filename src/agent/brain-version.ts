import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProfileConfig } from '../config/profile-schema';
import { effectiveCodexHome } from './codex/account';

/**
 * The brain (shared knowledge repo, `brain install`) version a profile's runs
 * load, for the reply card's `Brain:` line. Read from the stamp `brain install`
 * writes at the top of the CLI's entry file — the version actually in effect,
 * not whatever the repo checkout has moved on to since.
 */

/** `brain install` marks its entry files with this; a hand-written file has no version. */
const GEN_MARK = '由 brain install 生成';
const STAMP = /brain (\S+) ·/;

export function parseBrainStamp(text: string): string | undefined {
  const head = text.split('\n', 1)[0] ?? '';
  if (!head.includes(GEN_MARK)) return undefined;
  return STAMP.exec(head)?.[1];
}

type BrainProfile = Pick<ProfileConfig, 'agentKind'> & Partial<Pick<ProfileConfig, 'codex'>>;

/** The entry file the agent CLI loads every turn: `CLAUDE.md` / `AGENTS.md` in its config home. */
export function brainEntryFile(
  profile: BrainProfile,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string | undefined {
  if (profile.agentKind === 'claude') return join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'CLAUDE.md');
  if (profile.agentKind === 'codex') {
    const codexHome = profile.codex?.codexHome || (profile.codex?.inheritCodexHome === false
      ? effectiveCodexHome(profile.codex)
      : env.CODEX_HOME || join(home, '.codex'));
    return codexHome ? join(codexHome, 'AGENTS.md') : undefined;
  }
  return undefined;
}

/** Only the first line carries the stamp; the entry file itself can be tens of KB. */
const HEAD_BYTES = 512;

export async function readBrainVersion(
  profile: BrainProfile,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<string | undefined> {
  const path = brainEntryFile(profile, env, home);
  if (!path) return undefined;
  try {
    const fh = await open(path, 'r');
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
      return parseBrainStamp(buf.subarray(0, bytesRead).toString('utf8'));
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}
