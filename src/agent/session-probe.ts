import type { ProfileConfig } from '../config/profile-schema';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { transcriptPath } from './claude/session-cost';
import { claudeSessionHasKnowledge, probeClaudeSession } from './claude/session-probe';
import { effectiveCodexHome } from './codex/account';
import { probeCodexSession } from './codex/session-probe';
import type { AgentKind } from './registry';
import type { OwnerDmIdentity } from './prompt';

/**
 * What the bridge can tell about a stored conversation without resuming it —
 * read from the agent CLI's own transcript. Every field is best-effort and
 * absent when the transcript cannot say.
 */
export interface AgentSessionProbe {
  /** When the conversation last got a model response (epoch ms). */
  lastActivityAt?: number;
  /**
   * Prompt size of the conversation's latest model call, cached part included:
   * roughly what every call of the next turn re-reads.
   */
  contextTokens?: number;
  /** The last request the user made in it, for the hand-off note. */
  lastUserText?: string;
  /** The answer it ended with, for the hand-off note. */
  lastAnswerText?: string;
  /** The latest answer that names a task ledger (raw text; see `findLedger`). */
  ledgerText?: string;
  /** The latest bridge request, if its transcript establishes an owner DM. */
  ownerDm?: OwnerDmIdentity & { answer?: string };
}

type ProbeProfile = Pick<ProfileConfig, 'agentKind' | 'codex'>;

const SESSION_PROBES: Record<
  AgentKind,
  (profileConfig: ProbeProfile, handle: string, cwd: string) => Promise<AgentSessionProbe | undefined>
> = {
  agy: async () => undefined,
  claude: (_profileConfig, handle, cwd) => probeClaudeSession(handle, cwd),
  codex: (profileConfig, handle) => {
    const home = effectiveCodexHome(profileConfig.codex);
    return home ? probeCodexSession(home, handle) : Promise.resolve(undefined);
  },
};

/**
 * Probe the conversation `handle` (a Claude session id or a Codex thread id,
 * per the agent's descriptor) of the profile's agent. Never throws.
 */
export async function probeAgentSession(
  profileConfig: ProbeProfile,
  handle: string,
  cwd: string,
): Promise<AgentSessionProbe | undefined> {
  try {
    return await SESSION_PROBES[profileConfig.agentKind]?.(profileConfig, handle, cwd);
  } catch {
    return undefined;
  }
}

const KNOWLEDGE_CHECKS: Record<AgentKind, ((handle: string, cwd: string, version: string) => boolean) | undefined> = {
  agy: undefined,
  claude: (handle, cwd, version) => claudeSessionHasKnowledge(handle, cwd, version),
  // Codex keeps its thread elsewhere; it always gets the full block.
  codex: undefined,
};

/**
 * Whether the conversation `handle` still holds the full `<bridge_knowledge>`
 * block of `version` (not compacted away since). False when the agent cannot
 * tell. Never throws.
 */
export function sessionHasKnowledge(profileConfig: ProbeProfile, handle: string, cwd: string, version: string): boolean {
  try {
    return KNOWLEDGE_CHECKS[profileConfig.agentKind]?.(handle, cwd, version) ?? false;
  } catch {
    return false;
  }
}

const TRANSCRIPT_CHECKS: Record<AgentKind, ((handle: string, cwd: string) => boolean) | undefined> = {
  agy: undefined,
  // Claude Code deletes transcripts after `cleanupPeriodDays` (30 by default);
  // every account shares the CLI's config dir, so a missing file is final.
  // Only said when the cwd's project dir is there without it: a project dir
  // under another name (long paths get shortened) leaves it to `--resume`.
  claude: (handle, cwd) =>
    existsSync(claudeProjectDir(cwd)) && transcriptPath(handle, cwd) === undefined,
  // Codex keeps its threads elsewhere; resume as before.
  codex: undefined,
};

/**
 * Whether the conversation `handle` can no longer be resumed because the
 * agent CLI's own transcript of it is gone. False when the agent cannot tell,
 * so the caller resumes as before. Never throws.
 */
export function agentSessionGone(profileConfig: ProbeProfile, handle: string, cwd: string): boolean {
  try {
    return TRANSCRIPT_CHECKS[profileConfig.agentKind]?.(handle, cwd) ?? false;
  } catch {
    return false;
  }
}

/** Where Claude Code keeps the transcripts of conversations started in `cwd`. */
function claudeProjectDir(cwd: string): string {
  const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return join(config, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
}

/** What Claude Code prints when `--resume` names a conversation it no longer has. */
const RESUME_NOT_FOUND = /No conversation found with session ID/;

/** Whether a failed run's error says the conversation it resumed no longer exists. */
export function isResumeNotFound(message: string | undefined): boolean {
  return Boolean(message && RESUME_NOT_FOUND.test(message));
}
