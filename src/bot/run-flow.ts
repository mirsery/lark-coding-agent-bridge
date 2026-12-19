import type { AgentCapability } from '../agent/capability';
import { modelCatalogHome, resolveEffortArg, resolveModelArg } from '../agent/models';
import type { AgentEvent, RunRequester } from '../agent/types';
import type { ProfileConfig } from '../config/profile-schema';
import type { AccessDecision } from '../policy/access';
import {
  evaluateRunPolicy,
  type AgentAttachment,
  type RunPolicyAllow,
  type RunPolicyReject,
  type ScopeContext,
} from '../policy/run-policy';
import {
  resolveWorkingDirectory,
  type WorkingDirectoryRejectReason,
  type WorkingDirectoryResolveResult,
} from '../policy/workspace';
import type { BackgroundTurnHandler, RunExecution, RunExecutor } from '../runtime/run-executor';
import type { GateContext } from '../runtime/approvals';
import { RunRejected, type RunRejectedCode } from '../runtime/errors';
import { isResumeNotFound, sessionHasKnowledge, type AgentSessionProbe } from '../agent/session-probe';
import { log } from '../core/logger';
import { findLedger } from './task-ledger';
import { type EffortLevel, type EffortSource, pickTurnEffort, type SmartSessionSettings } from '../config/schema';
import type { TurnStage } from '../session/stage-model';
import type { CurrentTurnRecommendation } from '../session/current-turn-effort';
import type { SessionCatalog } from '../session/catalog';
import {
  decideRotation,
  handoffSection,
  type PendingRotation,
  type RotationVerdict,
} from '../session/smart-session';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import type { RunGuard } from '../policy/owner-guard';

export interface StartRunFlowInput {
  scopeId: string;
  scope: ScopeContext;
  prompt: string;
  attachments: AgentAttachment[];
  access: AccessDecision;
  capability: AgentCapability;
  profileConfig: ProfileConfig;
  profileDir?: string;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  executor: RunExecutor;
  now: number;
  /** Display name of `scope.actorId`, for usage reports. */
  actorName?: string;
  /** Set when a non-admin drives the run (see SubmitRunInput.gate). */
  gate?: GateContext;
  /** Passed to the executor as `SubmitRunInput.onBackgroundTurn`. */
  onBackgroundTurn?: BackgroundTurnHandler;
  stopGraceMs?: number;
  /** Limits for a run the bot owner didn't start (see ownerOnlyGuard). */
  guard?: RunGuard;
  /** See AgentRunOptions.requester. */
  requester?: RunRequester;
  /** See AgentRunOptions.readHook. */
  readHook?: string;
  /** Working directory pinned by the chat (`access.restrictedChats`); wins over `/cd`. */
  cwd?: string;
  /** Every message is a light command (see isLightEffortTurn): run at `low`. */
  lightTurn?: boolean;
  /** A scheduled job's own effort; wins over `/effort` and the preference. */
  jobEffort?: EffortLevel;
  /**
   * 自动切档: the level the agent asked for at the end of its last answer.
   * Only for the conversation that answer belongs to — dropped when this turn
   * starts a fresh one (`/new`, `/cd`, 会话智能压缩).
   */
  autoEffort?: EffortLevel;
  currentTurnEffort?: {
    mode: 'observe' | 'apply';
    recommendation?: CurrentTurnRecommendation;
    previous?: EffortLevel;
  };
  /** 按阶段切模型: the stage this turn runs in — its model replaces the profile's. */
  stage?: TurnStage;
  /** 会话智能压缩: see AgentRunOptions.compactWindowTokens. */
  compactWindowTokens?: number;
  /**
   * 会话智能压缩 (IM only): may leave the conversation this message would
   * resume and start fresh. Leave unset to always resume.
   */
  rotation?: {
    settings: SmartSessionSettings;
    /** The agent asked to close the conversation at the end of its last answer. */
    pending?: PendingRotation;
    /** The message quotes an earlier one (see decideRotation). */
    quoted?: boolean;
    probe: (handle: string, cwd: string) => Promise<AgentSessionProbe | undefined>;
  };
  /**
   * The prompt's `<bridge_knowledge>` section (`full`, exactly as in the
   * prompt) and the stub that replaces it when the conversation the run
   * resumes still holds this `version` in full (agents that can tell).
   */
  knowledge?: { version: string; full: string; stub: string };
  /**
   * Whether the conversation the run would resume is gone from the agent CLI
   * (its transcript was cleaned up). True starts the run fresh instead of
   * resuming into an error. Leave unset to always resume.
   */
  sessionGone?: (handle: string, cwd: string) => boolean;
  /** IM context from another agent, resolved after the current policy and session. */
  agentHandoff?: (policy: RunPolicyAllow, resumeFrom: string | undefined) => Promise<string | undefined>;
  observability?: {
    profile: string;
    agent: string;
    source: string;
    stage: string;
  };
}

export type RunFlowRejectCode =
  | WorkingDirectoryRejectReason
  | RunPolicyReject['rejectReason']['code']
  | RunRejectedCode;

export type StartRunFlowResult =
  | {
      ok: true;
      execution: RunExecution;
      policy: RunPolicyAllow;
      cwdRealpath: string;
      resumeFrom?: string;
      /** Set when 会话智能压缩 archived the conversation this message would have resumed. */
      rotated?: RotationVerdict;
      /** The effort handed to the agent, and why when it is not the preference. */
      effort?: EffortLevel;
      effortSource?: EffortSource;
    }
  | {
      ok: false;
      rejectReason: {
        code: RunFlowRejectCode;
        userVisible: string;
      };
      workspace?: WorkingDirectoryResolveResult;
    };

export interface RecordRunSessionEventInput {
  scopeId: string;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  capability: AgentCapability;
  policy: RunPolicyAllow;
  event: AgentEvent;
}

export async function startRunFlow(input: StartRunFlowInput): Promise<StartRunFlowResult> {
  const requestedCwd =
    input.cwd ?? input.workspaces.cwdFor(input.scopeId) ?? input.profileConfig.workspaces.default ?? '';
  const workspace = await resolveWorkingDirectory(requestedCwd);
  if (!workspace.ok) {
    return {
      ok: false,
      rejectReason: {
        code: workspace.reason,
        userVisible: workspace.userVisible,
      },
      workspace,
    };
  }

  const policy = evaluateRunPolicy({
    scope: input.scope,
    attachments: input.attachments,
    prompt: input.prompt,
    requestedCwd,
    cwdRealpath: workspace.cwdRealpath,
    access: input.access,
    capability: input.capability,
    profileConfig: input.profileConfig,
    now: input.now,
    codexHome: input.profileConfig.codex?.codexHome,
    inheritCodexHome: input.profileConfig.codex?.inheritCodexHome,
  });
  if (!policy.ok) {
    return {
      ok: false,
      rejectReason: policy.rejectReason,
      workspace,
    };
  }

  const { descriptor } = input.capability;
  let resumeFrom: string | undefined;
  if (input.sessionCatalog) {
    const catalogEntry = input.sessionCatalog.activeFor({
      scopeId: input.scopeId,
      agentId: input.capability.agentId,
      cwdRealpath: workspace.cwdRealpath,
      policyFingerprint: policy.policyFingerprint,
    });
    resumeFrom = catalogEntry?.[descriptor.sessionHandle];
  }
  if (!resumeFrom && descriptor.scopeSessionStore) {
    resumeFrom = input.sessions.resumeFor(input.scopeId, workspace.cwdRealpath);
    const stale = input.sessions.getRaw(input.scopeId);
    if (!resumeFrom && stale?.cwd && stale.cwd !== workspace.cwdRealpath) {
      input.sessions.clear(input.scopeId);
    }
  }
  if (resumeFrom && input.sessionGone?.(resumeFrom, workspace.cwdRealpath)) {
    log.warn('session', 'resume-gone', { scope: input.scopeId, handle: resumeFrom });
    forgetConversation({
      scopeId: input.scopeId,
      sessions: input.sessions,
      ...(input.sessionCatalog ? { sessionCatalog: input.sessionCatalog } : {}),
      capability: input.capability,
      cwdRealpath: workspace.cwdRealpath,
      policyFingerprint: policy.policyFingerprint,
      now: input.now,
    });
    resumeFrom = undefined;
  }
  let runPolicy = policy;
  let rotated: RotationVerdict | undefined;
  if (resumeFrom && input.rotation) {
    const probe = await input.rotation.probe(resumeFrom, workspace.cwdRealpath).catch(() => undefined);
    rotated = decideRotation({
      settings: input.rotation.settings,
      probe,
      ...(input.rotation.pending ? { pending: input.rotation.pending } : {}),
      ...(input.rotation.quoted ? { quoted: true } : {}),
      resumeHandle: resumeFrom,
      now: input.now,
    });
    const ledger = rotated && probe?.ledgerText ? findLedger(probe.ledgerText) : undefined;
    if (rotated && ledger) rotated = { ...rotated, ledger };
    if (rotated) {
      // Same as `/new`: the conversation stays listed in /resume.
      input.sessionCatalog?.archiveActive({
        scopeId: input.scopeId,
        agentId: input.capability.agentId,
        cwdRealpath: workspace.cwdRealpath,
        policyFingerprint: policy.policyFingerprint,
        now: input.now,
      });
      if (descriptor.scopeSessionStore) input.sessions.clear(input.scopeId);
      // `/effort` belongs to the conversation just archived, whatever the agent keeps resume state in.
      else input.sessions.clearEffort(input.scopeId);
      resumeFrom = undefined;
      runPolicy = { ...policy, prompt: `${handoffSection(rotated)}\n\n${policy.prompt}` };
    }
  }
  // The conversation already holds this knowledge block (unchanged since, and
  // not compacted away): send a stub instead of another full copy.
  if (
    input.knowledge &&
    resumeFrom &&
    runPolicy.prompt.includes(input.knowledge.full) &&
    sessionHasKnowledge(input.profileConfig, resumeFrom, workspace.cwdRealpath, input.knowledge.version)
  ) {
    const { full, stub } = input.knowledge;
    runPolicy = { ...runPolicy, prompt: runPolicy.prompt.replace(full, () => stub) };
    log.info('knowledge', 'stub', {
      scope: input.scopeId,
      version: input.knowledge.version,
      savedChars: full.length - stub.length,
    });
  }
  if (input.agentHandoff) {
    const handoff = await input.agentHandoff(policy, resumeFrom);
    if (handoff) runPolicy = { ...runPolicy, prompt: `${handoff}\n\n${runPolicy.prompt}` };
  }
  // Read after 会话智能压缩: a rotated conversation has dropped its override.
  const sessionEffort = input.sessions.getEffort(input.scopeId);
  const effortInput: Parameters<typeof pickTurnEffort>[0] = {
    prefs: input.profileConfig.preferences,
    chatId: input.scope.chatId,
    light: input.lightTurn,
    ...(input.autoEffort && resumeFrom ? { auto: input.autoEffort } : {}),
    ...(input.stage?.effort ? { stage: input.stage.effort } : {}),
    ...(input.jobEffort
      ? { override: { level: input.jobEffort, source: 'job' as const } }
      : sessionEffort
        ? { override: { level: sessionEffort, source: 'session' as const } }
        : {}),
  };
  const current = input.currentTurnEffort;
  const proposedLevel = current?.recommendation === 'follow-up'
    ? (resumeFrom ? effortInput.auto ?? current.previous : undefined)
    : current?.recommendation;
  const baseline = pickTurnEffort(effortInput);
  const proposed = proposedLevel ? pickTurnEffort({ ...effortInput, auto: proposedLevel }) : baseline;
  const picked = current?.mode === 'apply' ? proposed : baseline;
  const effort = resolveEffortArg(input.profileConfig.agentKind, picked.level);
  if (current) {
    log.info('session', 'effort-decision', {
      scope: input.scopeId,
      mode: current.mode,
      reason: current.recommendation ?? 'unclassified',
      proposedEffort: resolveEffortArg(input.profileConfig.agentKind, proposed.level) ?? 'cli-default',
      effort: effort ?? 'cli-default',
      resumed: Boolean(resumeFrom),
    });
  }
  const effortSource = effort ? picked.source : undefined;
  const sessionId = descriptor.sessionHandle === 'sessionId' ? resumeFrom : undefined;
  const threadId = descriptor.sessionHandle === 'threadId' ? resumeFrom : undefined;

  let execution: RunExecution;
  try {
    execution = await input.executor.submit({
      scopeId: input.scopeId,
      policy: runPolicy,
      sessionId,
      threadId,
      model: input.stage?.model ?? resolveModelArg(
        input.profileConfig.agentKind,
        input.profileConfig.preferences.model,
        modelCatalogHome(input.profileConfig, input.profileDir),
      ),
      ...(input.stage?.fallbackModels?.length ? { fallbackModels: input.stage.fallbackModels } : {}),
      effort,
      images:
        descriptor.imageArgs
          ? policy.attachments
              .filter((attachment) => attachment.kind === 'image' && attachment.decision === 'accepted')
              .map((attachment) => attachment.path)
              .filter((path): path is string => Boolean(path))
          : undefined,
      stopGraceMs: input.stopGraceMs,
      ...(input.guard ? { guard: input.guard } : {}),
      ...(input.requester ? { requester: input.requester } : {}),
      ...(input.readHook ? { readHook: input.readHook } : {}),
      ...(input.compactWindowTokens ? { compactWindowTokens: input.compactWindowTokens } : {}),
      actor: { id: input.scope.actorId, ...(input.actorName ? { name: input.actorName } : {}) },
      ...(input.scope.chatId ? { chatId: input.scope.chatId } : {}),
      ...(input.gate ? { gate: input.gate } : {}),
      onBackgroundTurn: input.onBackgroundTurn,
      observability: input.observability,
    });
  } catch (err) {
    if (err instanceof RunRejected) {
      return {
        ok: false,
        rejectReason: {
          code: err.code,
          userVisible:
            err.code === 'reconnect-in-progress'
              ? '当前 bot 正在重连，稍后会继续处理新消息。'
              : err.code === 'run-already-active'
                ? '当前会话已有运行在执行，请稍后再试或先停止当前运行。'
              : '当前无法发起运行，请稍后重试。',
        },
        workspace,
      };
    }
    throw err;
  }

  return {
    ok: true,
    execution,
    policy: runPolicy,
    cwdRealpath: workspace.cwdRealpath,
    ...(resumeFrom ? { resumeFrom } : {}),
    ...(rotated ? { rotated } : {}),
    ...(effort ? { effort } : {}),
    ...(effortSource ? { effortSource } : {}),
  };
}

export function recordRunSessionEvent(input: RecordRunSessionEventInput): void {
  if (input.event.type === 'error' && isResumeNotFound(input.event.message)) {
    // The resumed conversation is gone from the agent CLI: drop it so the
    // next message starts fresh instead of failing the same way again.
    log.warn('session', 'resume-not-found', { scope: input.scopeId });
    forgetConversation({
      scopeId: input.scopeId,
      sessions: input.sessions,
      ...(input.sessionCatalog ? { sessionCatalog: input.sessionCatalog } : {}),
      capability: input.capability,
      cwdRealpath: input.policy.cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
    });
    return;
  }
  if (input.event.type !== 'system') return;
  const { descriptor } = input.capability;
  const handle = input.event[descriptor.sessionHandle];
  if (!handle) return;
  const cwdRealpath = input.event.cwd ?? input.policy.cwdRealpath;
  if (descriptor.scopeSessionStore) input.sessions.set(input.scopeId, handle, cwdRealpath);
  input.sessionCatalog?.upsertActive({
    scopeId: input.scopeId,
    agentId: input.capability.agentId,
    cwdRealpath,
    policyFingerprint: input.policy.policyFingerprint,
    [descriptor.sessionHandle]: handle,
  });
}

/**
 * Stop resuming the scope's current conversation — what `/new` does, minus the
 * listing: the conversation is archived (it stays in `/resume`) and the next
 * run starts fresh.
 */
function forgetConversation(input: {
  scopeId: string;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  capability: AgentCapability;
  cwdRealpath: string;
  policyFingerprint: string;
  now?: number;
}): void {
  input.sessionCatalog?.archiveActive({
    scopeId: input.scopeId,
    agentId: input.capability.agentId,
    cwdRealpath: input.cwdRealpath,
    policyFingerprint: input.policyFingerprint,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  if (input.capability.descriptor.scopeSessionStore) input.sessions.clear(input.scopeId);
  else input.sessions.clearEffort(input.scopeId);
}
