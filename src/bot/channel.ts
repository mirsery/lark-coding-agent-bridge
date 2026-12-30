import { protectedWorkspacePaths, startWorktreeCleanup } from '../git/worktree-cleanup';
import type {
  LarkChannel,
  LarkChannelOptions,
  NormalizedMessage,
} from '@larksuite/channel';
import { createLarkChannel, LarkChannelError } from '@larksuite/channel';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { agentAccountName } from '../agent/account';
import { readBrainVersion } from '../agent/brain-version';
import { agentCapability } from '../agent/capability';
import { agentDescriptor } from '../agent/registry';
import {
  modelCatalogHome,
  modelLabel,
  normalizeModelSelection,
  resolveEffortArg,
  resolveModelArg,
  resolvedModelLabel,
  supportedEfforts,
} from '../agent/models';
import {
  buildAgentPrompt,
  extractUserInputText,
  promptSection,
  type BridgePromptInteractiveCard,
  type BridgePromptKnowledge,
  type BridgePromptMention,
  type BridgePromptChatContext,
  type BridgePromptContextMessage,
  type BridgePromptQuotedMessage,
  type BridgePromptWorklist,
} from '../agent/prompt';
import type { AgentAdapter, AgentEvent, RunRequester } from '../agent/types';
import {
  ackThenRun,
  callbackClickToast,
  cardActionLagMs,
  isAgentCallbackClick,
  withLookupTimeout,
} from '../card/ack';
import { handleCardAction } from '../card/dispatcher';
import { CallbackAuth, operatorForAction } from '../card/callback-auth';
import { CallbackNonceStore } from '../card/callback-store';
import { CodeSnippetStore } from '../card/code-snippets';
import { fitCardToBudget, fullText } from '../card/card-budget';
import { runningToolLabel } from '../card/run-activity';
import { renderCard } from '../card/run-renderer';
import type { RunActivity, RunCardRenderOptions } from '../card/run-renderer';
import {
  finalizeIfRunning,
  initialState,
  reduce,
  stripControlMarkers,
  type RunState,
  type Terminal,
} from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { CARD_TITLE_INSTRUCTION } from '../card/task-title';
import { tryHandleCommand, type Controls } from '../commands';
import { coffeeLeadInKey, coffeeLeadIns, parseCoffeeRequest } from '../commands/coffee-intent';
import { getCardTheme } from '../config/card-theme';
import { readProfileCardTheme } from '../config/profile-store';
import type { AppConfig } from '../config/schema';
import {
  effortPrefForChat,
  isAutoEffortEnabled,
  isLightEffortTurn,
  getAgentStopGraceMs,
  getCotMessages,
  getMaxConcurrentRuns,
  getMessageReplyMode,
  getLongRunNoticeMs,
  getRunIdleTimeoutMs,
  getShowToolCalls,
  getSmartSession,
  getTopicSessionRetentionMonths,
  getWorktreeCleanupIdleDays,
  resolveBotOverload,
  resolveDreamSettings,
} from '../config/schema';
import { resolveAppSecret } from '../config/secret-resolver';
import { overloadCard } from '../card/templates';
import { botOwnersOf, BotOverloadGuard, isBotOnlyBatch, isOverloadExempt } from './bot-overload';
import { holdReleaseAt, QuotaHold, quotaHoldNotice } from './quota-hold';
import { log, reportMetric, withTrace } from '../core/logger';
import { MediaCache, type LocalAttachment } from '../media/cache';
import {
  toPolicyAttachment,
  toPromptAttachment,
} from '../media/attachment';
import {
  canRunAdminCommand,
  canUseDm,
  canUseGroup,
  chatGrantedReadOnlyRoots,
  chatGrantedSkills,
  chatSkillAccess,
  isCreator,
  requireMentionForChat,
  runNeedsApproval,
} from '../policy/access';
import { MeetingManager } from '../meeting/manager';
import type { VcRequestClient } from '../meeting/api';
import { attachMeetingAgent, summarizeEndedMeeting } from '../meeting/orchestrator';
import type { RunPolicyAllow, ScopeContext } from '../policy/run-policy';
import { digestCanonical } from '../policy/fingerprint';
import { SpawnFailed } from '../runtime/errors';
import { createOwnerRefreshController } from '../policy/owner';
import {
  RunExecutor,
  type BackgroundTurn,
  type BackgroundTurnHandler,
  type RunApprovalGates,
} from '../runtime/run-executor';
import { agentSessionGone, probeAgentSession } from '../agent/session-probe';
import type { SessionCatalog } from '../session/catalog';
import {
  newSessionRequest,
  rotationNotice,
  SMART_SESSION_INSTRUCTION,
} from '../session/smart-session';
import {
  autoEffortInstruction,
  type AutoEffortState,
  effortRequest,
  stripEffortMarker,
} from '../session/effort-marker';
import { recommendCurrentTurnEffort } from '../session/current-turn-effort';
import { pickTurnStage, stageRequest, stageSpec, type StagedMessage, type StageState } from '../session/stage-model';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import { ActiveRuns, type RunHandle } from './active-runs';
import {
  AutoResumer,
  INTERRUPT_REASONS,
  MAX_AUTO_RESUMES,
  ensureResumeAnchor,
  formatMoment,
  resumeAtFor,
  resumePromptFor,
  type PendingResume,
} from './auto-resume';
import { KickoffInbox, kickoffScope, type Kickoff } from './kickoff-inbox';
import {
  findLedger,
  INTERRUPT_RESUME_DELAY_MS,
  MAX_INTERRUPT_RESUMES,
  MAX_NETWORK_RESUMES,
  NETWORK_GIVE_UP_MS,
  NETWORK_PROBE_INTERVAL_MS,
  isKilledExit,
  isNetworkFailure,
} from './task-ledger';
import { isAgentApiReachable } from '../runtime/network-probe';
import { inheritLedger, ScopeLedgers } from './scope-ledgers';
import { loadDreamTasks, openLedgersForScope } from '../dream/tasks';
import {
  grantedToolsFor,
  isOwnerBatch,
  ownerOnlyGuard,
  readDenyPaths,
  restrictedChatGuard,
  restrictedChatInstruction,
  restrictedChatWorkspace,
} from '../policy/owner-guard';
import type { ProfileAccess } from '../config/profile-schema';
import { paths } from '../config/paths';
import type { RunRecord } from '../runtime/run-registry';
import { CardPatchHealth, instrumentCardPatches } from './card-patch-health';
import { processAgentStream } from './agent-stream';
import { createRunsMonitor } from './runs-monitor';
import { ChatModeCache, type ChatMode } from './chat-mode-cache';
import { handleCommentMention } from './comments';
import { recordRunSessionEvent, startRunFlow } from './run-flow';
import { legacyAgentHandoff } from './legacy-agent-handoff';
import { reportInterruptedRuns } from './interrupted-notice';
import { RunRegistry } from '../runtime/run-registry';
import { buildKnowledgeContext, knowledgeStub, withKnowledgeVersion, withoutSkillWrite } from '../knowledge/inject';
import { WorklistStore, worklistForPrompt } from '../knowledge/worklist';
import { writeKnowledgeSnapshot } from '../knowledge/snapshot';
import { getKnowledgeSyncIntervalMinutes, KnowledgeAutoSync } from '../knowledge/auto-sync';
import { armSkillReadHook, KnowledgeLibraries } from '../knowledge/knowledge-libraries';
import { getSkillSyncIntervalMinutes, SkillLibraries } from '../knowledge/libraries';
import { KnowledgeStore } from '../knowledge/store';
import { brainMemberLookup, brainMemoryDirs } from '../agent/brain-memory';
import { BrainTools, mergeBrokerTools } from '../runtime/brain-tools';
import { BRAIN_JOBS_FILE } from '../scheduler/brain-jobs';
import { Scheduler } from '../scheduler/scheduler';
import { pullKnowledgeForRefresh } from '../dream/refresh';
import { DreamService } from '../dream/service';
import { jobOriginScope } from '../scheduler/runner';
import { JobStore } from '../scheduler/store';
import { commandSessionCatalogIdentity } from './session-catalog-identity';
import { startKeepalive } from './keepalive';
import { PendingQueue } from './pending-queue';
import { PendingStore, type PendingRecord } from './pending-store';
import { PendingRotationStore } from '../session/rotation-store';
import { AgentHandoffStore } from '../session/agent-handoff';
import { startTopicSessionRetention } from '../session/topic-retention';
import { formatUsageLine, UsageLedger } from '../runtime/usage-ledger';
import { ApprovalBroker, type GateContext } from '../runtime/approvals';
import { ApprovalSocketServer } from '../runtime/approval-socket';
import { ToolBroker, ToolBrokerServer } from '../runtime/tool-broker';
import { buildLarkChannelEnv } from '../agent/lark-channel-env';
import { AuditLog } from '../runtime/audit-log';
import { createApprovalNotifier } from './approval-notifier';
import { ProcessPool } from './process-pool';
import { MemoryGateControl, startHostMemoryMonitor } from './host-memory';
import { fetchQuotedContext, type QuotedContext } from './quote';
import { ChatContextCursorStore, fetchChatContext, planChatContext, planTopicLeadIn } from './chat-context';
import { lookupMessageThreadId } from './thread-id';
import { ForcedTopicJoiner, replyTargetOf, type ForcedTopic, type ForcedTopicMember } from './forced-topic';
import { addDoneReaction, addSupplementReaction, addWorkingReaction, removeReaction } from './reaction';
import {
  bypassesMentionGate,
  isRunPrincipal,
  maySupplement,
  OTHERS_SUPPLEMENT_INSTRUCTION,
  quotesRun,
  SUPPLEMENT_INSTRUCTION,
  supplementPreview,
  supplementSignal,
} from './supplement';
import { mediaPlaceholders } from './media-placeholders';
import { applyRecall, parseRecallEvent, RECALL_EVENT, RecalledMessages, settleEarlyRecalls } from './recall';
import { detectLocale } from '../card/locale';
import { withoutOffLocaleProgress } from '../card/progress-language';
import { planLongRunNotice, sendLongRunNotice, type LongRunRequester } from './long-run-notice';
import { fetchKnownChats } from './lark-info';
import type { AppPaths } from '../config/app-paths';
import {
  consumeCotEvents,
  CotClient,
  CotPublisher,
  finalAnswerOnlyState,
} from './cot';

const DEBOUNCE_MS = 600;
const STREAM_TERMINAL_GRACE_MS = 3000;
const REACTION_CLEANUP_GRACE_MS = 1000;

const BRIDGE_AGENT_INSTRUCTIONS = [
  '你在 bridge 进程中运行，普通 lark-cli 会继承 LARK_CHANNEL=1 并进入 bridge-bound 模式。',
  '不要 unset LARK_CHANNEL / LARK_CHANNEL_HOME / LARK_CHANNEL_PROFILE / LARKSUITE_CLI_CONFIG_DIR，也不要用 env -u LARK_CHANNEL 绕回本机普通配置。',
  'Codex bridge 默认使用 danger-full-access 对齐 Claude bridge 的 bypassPermissions 行为，因此 lark-cli 应能像用户本机终端一样访问 keychain。',
  '如果提示 lark-channel context detected but not bound，停止当前操作并请用户重启 bridge 或运行 bridge doctor/preflight；不要改用普通 profile，不要自行 bind，也不要直接读取 config.json 里的账号或密钥。',
];

// Lark SDK logs API errors at error level even when the caller catches them.
// These specific codes are EXPECTED in our flow (wiki-node lookup that
// usually misses, fileComment.get that we deliberately let fall back to
// .list) and the surrounding noise is already covered by our own logs.
const SUPPRESSED_API_ERROR_CODES = new Set([
  131005, // wiki.space.getNode "not found" — the doc isn't a wiki node
  1069307, // drive.fileComment.get "not exist" — fall back to .list
  1069302, // drive.fileCommentReply.create — whole-doc comments don't accept replies; fall back to fileComment.create
]);

const SUPPRESSED_ENDPOINT_API_ERRORS = [
  {
    code: 99991672,
    urlPart: '/open-apis/wiki/v2/spaces/get_node',
  },
];

function codeFromObj(m: unknown): number | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const top = (m as { code?: unknown }).code;
  if (typeof top === 'number') return top;
  const nested = (m as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
  return typeof nested === 'number' ? nested : undefined;
}

function urlFromObj(m: unknown): string | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const configUrl = (m as { config?: { url?: unknown } })?.config?.url;
  if (typeof configUrl === 'string') return configUrl;
  const requestPath = (m as { request?: { path?: unknown } })?.request?.path;
  return typeof requestPath === 'string' ? requestPath : undefined;
}

function isSuppressedSdkMessage(msg: unknown): boolean {
  if (Array.isArray(msg)) return msg.some(isSuppressedSdkMessage);
  const code = codeFromObj(msg);
  if (code === undefined) return false;
  if (SUPPRESSED_API_ERROR_CODES.has(code)) return true;
  const url = urlFromObj(msg);
  return SUPPRESSED_ENDPOINT_API_ERRORS.some(
    (rule) => code === rule.code && url?.includes(rule.urlPart),
  );
}

export function shouldSuppressSdkErrorLog(args: unknown[]): boolean {
  return args.some(isSuppressedSdkMessage);
}

function buildQuietLogger(): {
  error: (...m: unknown[]) => void;
  warn: (...m: unknown[]) => void;
  info: (...m: unknown[]) => void;
  debug: (...m: unknown[]) => void;
  trace: (...m: unknown[]) => void;
} {
  return {
    error: (...args: unknown[]) => {
      if (shouldSuppressSdkErrorLog(args)) return;
      log.warn('sdk', 'error', { args: stringifyArgs(args) });
    },
    warn: (...args: unknown[]) => log.warn('sdk', 'warn', { args: stringifyArgs(args) }),
    info: (...args: unknown[]) => log.info('sdk', 'info', { args: stringifyArgs(args) }),
    debug: () => {},
    trace: () => {},
  };
}

function stringifyArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
}

/** How long shutdown will wait on interruption notices before giving up. */
const SHUTDOWN_NOTICE_BUDGET_MS = 5_000;

/**
 * Await `task`, but never for longer than `ms`. Failures and timeouts are
 * logged, not thrown — every caller is on a teardown path where the work is
 * a courtesy, not a requirement.
 */
async function withDeadline(task: Promise<void>, ms: number, step: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([task.then(() => 'done' as const), deadline]);
    if (outcome === 'timeout') log.warn(step, 'deadline-exceeded', { ms });
  } catch (err) {
    log.warn(step, 'failed', { err: String(err) });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface BridgeChannel {
  channel: LarkChannel;
  disconnect(options?: { agentSwitch?: boolean }): Promise<void>;
  prepareAgentSwitch?(interrupt: boolean): Promise<() => void>;
}

export interface StartChannelDeps {
  cfg: AppConfig;
  agent: AgentAdapter;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  agentHandoff?: AgentHandoffStore;
  workspaces: WorkspaceStore;
  controls: Controls;
  appPaths?: Pick<
    AppPaths,
    | 'secretsFile'
    | 'keystoreSaltFile'
    | 'mediaDir'
    | 'runsFile'
    | 'knowledgeDir'
    | 'jobsFile'
    | 'pendingFile'
    | 'usageFile'
    | 'auditFile'
    | 'profileDir'
  > &
    Partial<
      Pick<
        AppPaths,
        | 'rotationsFile'
        | 'agentHandoffFile'
        | 'contextCursorsFile'
        | 'skillLibrariesDir'
        | 'knowledgeLibrariesDir'
        | 'userLockDir'
        | 'autoResumeFile'
        | 'scopeLedgersFile'
        | 'kickoffDir'
        | 'rootDir'
        | 'profile'
        | 'configFile'
        | 'larkCliConfigDir'
        | 'larkCliSourceConfigFile'
      >
    >;
  /** Whether the agent's API answers again, before a network-failure resume (tests stub it). */
  apiReachable?: (provider: string) => Promise<boolean>;
}

/** lark-channel env for broker-run tools; empty context outside a profile. */
export function brokerLarkChannelEnv(paths: StartChannelDeps['appPaths']): NodeJS.ProcessEnv {
  if (!paths?.rootDir || !paths.profile) return {};
  return buildLarkChannelEnv({
    profile: paths.profile,
    rootDir: paths.rootDir,
    ...(paths.configFile ? { configPath: paths.configFile } : {}),
    ...(paths.larkCliConfigDir ? { larkCliConfigDir: paths.larkCliConfigDir } : {}),
    ...(paths.larkCliSourceConfigFile ? { larkCliSourceConfigFile: paths.larkCliSourceConfigFile } : {}),
  });
}

export async function startChannel(deps: StartChannelDeps): Promise<BridgeChannel> {
  const { cfg, agent, sessions, sessionCatalog, workspaces, controls } = deps;
  const activeRuns = new ActiveRuns();
  // Durable twin of `activeRuns`: survives this process so the next one can
  // see which runs never finished. Absent only in tests that omit appPaths.
  const runs = deps.appPaths?.runsFile ? new RunRegistry(deps.appPaths.runsFile) : undefined;
  await runs?.load();
  // Durable twin of the pending queue. Whatever the previous process left is
  // taken now, before any new message can overwrite a scope's entry, and is
  // re-queued or reported once the channel is up.
  const pendingStore = deps.appPaths?.pendingFile ? new PendingStore(deps.appPaths.pendingFile, controls.profileConfig.agentKind) : undefined;
  await pendingStore?.load();
  const handoffFile = deps.appPaths?.agentHandoffFile;
  const agentHandoff = deps.agentHandoff ?? (handoffFile ? new AgentHandoffStore(handoffFile) : undefined);
  if (!deps.agentHandoff) await agentHandoff?.load();
  const clearAgentHandoff = agentHandoff ? (scope: string) => agentHandoff.clear(scope) : undefined;
  const leftoverPending = pendingStore?.snapshot() ?? [];
  // Who consumed how much of the owner's agent quota (/usage, card byline).
  const usageLedger = deps.appPaths?.usageFile ? new UsageLedger(deps.appPaths.usageFile) : undefined;
  await usageLedger?.load();
  controls.usage = usageLedger;
  // Cross-session memory + skills. Absent only in tests that omit appPaths,
  // where every run simply gets no knowledge block.
  const knowledge = deps.appPaths?.knowledgeDir
    ? new KnowledgeStore(deps.appPaths.knowledgeDir)
    : undefined;
  if (knowledge) {
    controls.knowledge = knowledge;
    // Create the skeleton up front so `/skills` has a directory to point at and
    // `/knowledge bind` has something to commit.
    await knowledge.ensure().catch((err: unknown) =>
      log.warn('knowledge', 'ensure-failed', { err: String(err) }),
    );
  }
  // Shared skill libraries (`/skills lib`): read-only git mirrors merged into
  // the skill index behind the profile's own skills, pulled on start-up and
  // then periodically.
  const skillLibraries = deps.appPaths?.skillLibrariesDir
    ? new SkillLibraries({
        dir: deps.appPaths.skillLibrariesDir,
        libraries: () => controls.profileConfig.skills?.libraries ?? [],
      })
    : undefined;
  if (skillLibraries) {
    controls.skillLibraries = skillLibraries;
    knowledge?.addSkillSource(skillLibraries);
    skillLibraries.startAutoSync(() => getSkillSyncIntervalMinutes(controls.profileConfig.skills));
  }
  // Subscribed knowledge repositories (`/knowledge lib`): read-only mirrors
  // indexed into every run, pulled on the knowledge repo's interval, writable
  // through their work clone only while a write window is open.
  const knowledgeLibraries = deps.appPaths?.knowledgeLibrariesDir
    ? new KnowledgeLibraries({
        dir: deps.appPaths.knowledgeLibrariesDir,
        libraries: () => controls.profileConfig.knowledge?.libraries ?? [],
      })
    : undefined;
  if (knowledgeLibraries) {
    controls.knowledgeLibraries = knowledgeLibraries;
    knowledge?.setLibrarySource(knowledgeLibraries);
    knowledgeLibraries.startAutoSync(() => getKnowledgeSyncIntervalMinutes(controls.profileConfig.knowledge));
  }
  // Scheduled jobs (`/cron`). Absent only in tests that omit appPaths — the
  // bridge then simply has no scheduler, and `/cron` says so.
  const jobs = deps.appPaths?.jobsFile ? new JobStore(deps.appPaths.jobsFile) : undefined;
  await jobs?.load();
  // Tasks stopped halfway (quota ran out, or killed with a task ledger),
  // resumed on their starter's behalf. `fire` is bound below, once the
  // pending queue it feeds exists.
  let fireAutoResume: (resume: PendingResume) => Promise<void> = async () => {};
  const autoResumer = new AutoResumer({
    ...(deps.appPaths?.autoResumeFile ? { file: deps.appPaths.autoResumeFile } : {}),
    fire: (resume) => fireAutoResume(resume),
  });
  await autoResumer.load();
  // Quota spent with a known reset: new messages wait for it (quota-hold.ts).
  const quotaHold = new QuotaHold();
  // The hold lives in memory; a restart during a spent quota rebuilds it from
  // the quota resumes still on disk, so the first message after it waits too.
  quotaHold.restore(autoResumer.list());
  const quotaHoldTimers = new Set<NodeJS.Timeout>();
  const clearQuotaHoldTimers = (): void => {
    for (const timer of quotaHoldTimers) clearTimeout(timer);
    quotaHoldTimers.clear();
  };
  // The ledger each conversation last announced, for runs that don't repeat it.
  const scopeLedgers = new ScopeLedgers(deps.appPaths?.scopeLedgersFile);
  await scopeLedgers.load();
  const knowledgeDir = deps.appPaths?.knowledgeDir;
  const taskListLedgers = async (scopeId: string): Promise<string[]> => {
    const path = resolveDreamSettings(controls.cfg.preferences?.dreamTuning).taskList;
    if (!knowledgeDir || !path) return [];
    return openLedgersForScope(await loadDreamTasks(knowledgeDir, path), scopeId);
  };
  // ChatModeCache stays per-bridge-instance — invalidated on restart along
  // with everything else. Topic-mode chats only need one chat.get() call ever.
  const chatModeCache = new ChatModeCache();
  // Forced topics opened in the last few seconds, so a burst of flat messages
  // from one sender lands in one topic instead of one topic each.
  const forcedTopics = new ForcedTopicJoiner();
  // Concurrency cap — reads `preferences.maxConcurrentRuns` on each acquire,
  // so /config bumps take effect for the next run.
  const pool = new ProcessPool(() => getMaxConcurrentRuns(controls.cfg));
  // The sampler tracks pressure even when the gate is disabled. Reconcile the
  // live setting independently so closing the switch releases queued runs.
  const memoryGate = new MemoryGateControl(
    () => controls.cfg.preferences?.memoryPressureGate === true,
    (paused) => pool.setPressurePaused(paused),
  );
  const memoryGateTimer = setInterval(() => memoryGate.sync(), 1000);
  memoryGateTimer.unref();
  const stopHostMemorySampling = deps.appPaths?.profileDir
    ? startHostMemoryMonitor(deps.appPaths.profileDir, (paused) => {
        memoryGate.observe(paused);
      })
    : () => {};
  const stopHostMemoryMonitor = () => {
    clearInterval(memoryGateTimer);
    stopHostMemorySampling();
  };
  // Who had the bot do what (/audit), and approvals for runs non-admins drive.
  const auditLog = deps.appPaths?.auditFile ? new AuditLog(deps.appPaths.auditFile) : undefined;
  await auditLog?.load().catch((err: unknown) => log.warn('audit', 'load-failed', { err: String(err) }));
  controls.audit = auditLog;
  let channelRef: LarkChannel | undefined;
  const approvalBroker: ApprovalBroker = new ApprovalBroker({
    notifier: createApprovalNotifier({
      channel: () => {
        if (!channelRef) throw new Error('channel not ready');
        return channelRef;
      },
      controls,
      timeoutMinutes: () => approvalBroker.timeoutMinutes,
    }),
    ...(auditLog ? { audit: auditLog } : {}),
    allowlist: () => controls.profileConfig.approvals,
  });
  controls.approvals = approvalBroker;
  // Claude's approval hook calls back over this socket. Without it, gated
  // Claude runs are read-only rather than unguarded.
  const approvalSocket = deps.appPaths?.profileDir
    ? await ApprovalSocketServer.listen(approvalBroker, deps.appPaths.profileDir, controls.profile).catch((err: unknown) => {
        log.warn('approvals', 'socket-listen-failed', { err: String(err) });
        return undefined;
      })
    : undefined;
  // Credentialed tools of sandboxed guest runs (`bt …`); the tool list is read
  // per call, so editing `access.guestSandbox.tools` or the brain repo's
  // `tools.yaml` needs no restart.
  // The broker lists its tools as soon as it listens, before the channel
  // exists; the bot's IM name joins the match once the channel is up.
  let botName: () => string | undefined = () => undefined;
  const brainTools = deps.appPaths?.knowledgeDir
    ? new BrainTools(deps.appPaths.knowledgeDir, () => {
        const name = botName();
        return {
          profile: controls.profile,
          appId: controls.profileConfig.accounts.app.id,
          ...(name ? { botName: name } : {}),
        };
      })
    : undefined;
  const toolBroker = deps.appPaths?.profileDir
    ? await ToolBrokerServer.listen(
        new ToolBroker({
          tools: () =>
            mergeBrokerTools(controls.profileConfig.access.guestSandbox?.tools ?? [], brainTools?.current() ?? []),
          ...(auditLog ? { audit: auditLog } : {}),
          // Same lark-channel env as agent runs, so `bt lark-cli` and the
          // scripts that shell out to it use this profile's lark-cli config.
          env: { ...process.env, ...brokerLarkChannelEnv(deps.appPaths) },
          // 在办清单 writes of sandboxed runs (IM-05), on their own chat only.
          worklists: WorklistStore.forProfile(deps.appPaths.profileDir),
        }),
        deps.appPaths.profileDir,
        controls.profile,
      ).catch((err: unknown) => {
        log.warn('broker', 'socket-listen-failed', { err: String(err) });
        return undefined;
      })
    : undefined;
  controls.toolBroker = toolBroker;
  const approvalGates: RunApprovalGates = {
    open: (ctx) => {
      const gate = approvalBroker.openGate(ctx);
      return {
        token: gate.token,
        approvals: {
          ...(approvalSocket
            ? { hookCommand: approvalSocket.hookCommand(gate.token), hookTimeoutSec: approvalBroker.timeoutMinutes * 60 + 30 }
            : {}),
          decide: gate.decide,
        },
      };
    },
    update: (token, ctx) => approvalBroker.updateGate(token, ctx),
    close: (token) => approvalBroker.closeGate(token),
  };
  const executor = new RunExecutor({
    agent,
    pool,
    activeRuns,
    approvals: approvalGates,
    ...(usageLedger ? { usage: usageLedger } : {}),
    ...(auditLog ? { audit: auditLog } : {}),
  });

  // Resolve the App Secret to plaintext. The config field can be a literal
  // string, a "${VAR}" template, or a {source, id} SecretRef referencing
  // the encrypted keystore / env / file / exec provider. Re-resolved on
  // every startChannel so /account change picks up new secrets.
  const appSecret = await resolveAppSecret(cfg, deps.appPaths);
  const callbackNonceStore = deps.appPaths?.mediaDir
    ? new CallbackNonceStore(join(dirname(deps.appPaths.mediaDir), 'callback-nonces.json'))
    : undefined;
  await callbackNonceStore?.load();
  const callbackAuth = callbackNonceStore
    ? new CallbackAuth({
        keys: [{ version: 1, secret: appSecret }],
        nonceStore: callbackNonceStore,
      })
    : undefined;
  const activePolicyFingerprints = new Map<string, string>();
  // 会话智能压缩: scopes whose last answer asked to close the conversation
  // (`[[NEW_SESSION]]`); applied when the next message arrives. On disk, so a
  // restart in between still closes it.
  const pendingRotations = new PendingRotationStore(deps.appPaths?.rotationsFile);
  await pendingRotations.load();
  controls.pendingRotations = pendingRotations;
  // 复制代码: finished cards' copy buttons carry a key into this store.
  if (deps.appPaths?.profileDir) {
    const codeSnippets = new CodeSnippetStore(join(deps.appPaths.profileDir, 'code-snippets.json'));
    await codeSnippets.load();
    controls.codeSnippets = codeSnippets;
  }
  // 群聊 / 话题上下文: per scope, the newest message a run was given — where
  // the next run's catch-up of what the group said in between starts.
  const contextCursors = new ChatContextCursorStore(deps.appPaths?.contextCursorsFile);
  await contextCursors.load();
  // Per-scope record of the model used on the last run, so a `/config` model
  // switch can inject a one-time "model changed" note into the next (resumed)
  // prompt. In-memory only: on restart the first run re-seeds silently.
  const lastRunModelByScope = new Map<string, string>();
  // 自动切档: per scope, the level the last answer asked for and the level the
  // last turn ran at. In-memory only: losing it falls back to the default.
  const autoEfforts = new Map<string, AutoEffortState>();
  // 按阶段切模型: per scope, the stage the last answer asked for and the one
  // the last turn ran in. In-memory only: losing it falls back to the profile model.
  const stageStates = new Map<string, StageState>();
  const cotClient = new CotClient({
    tenant: cfg.accounts.app.tenant,
    appId: cfg.accounts.app.id,
    appSecret,
  });
  const threadModeOverrideWarnedChats = new Set<string>();
  const logThreadModeOverride: LogThreadModeOverride = ({ chatId, resolvedMode, threadId }) => {
    const fields = { chatId, cachedMode: resolvedMode, threadId };
    if (threadModeOverrideWarnedChats.has(chatId)) {
      log.info('chat', 'mode-overridden-by-thread', fields);
      return;
    }
    threadModeOverrideWarnedChats.add(chatId);
    log.warn('chat', 'mode-overridden-by-thread', fields);
  };

  const opts: LarkChannelOptions = {
    appId: cfg.accounts.app.id,
    appSecret,
    domain:
      cfg.accounts.app.tenant === 'lark'
        ? 'https://open.larksuite.com'
        : 'https://open.feishu.cn',
    source: 'lark-channel-bridge',
    logger: buildQuietLogger(),
    policy: {
      dmMode: 'open',
      requireMention: false,
      respondToMentionAll: false,
    },
    // Disable per-chat serialization so we can implement our own
    // debounce + run-chain policy (see pending-queue + runChain below).
    safety: {
      chatQueue: { enabled: false },
    },
    // Attach raw Feishu event body to normalized events so we can read fields
    // the normalizer drops (e.g. action.form_value on CardKit 2.0 form submits).
    includeRawEvent: true,
    // The SDK caches chat rosters; task observers only read persisted names.
    resolveSenderNames: true,
    outbound: {
      streamThrottleMs: 400,
    },
    // SDK 1.65.0-alpha.3+ knobs.
    wsConfig: {
      // 3s liveness watchdog: if no inbound message arrives within 3s after
      // the last ping, SDK presumes connection dead and forces a reconnect.
      pingTimeout: 3,
    },
    // 8s handshake timeout (replaces hardcoded 15s). Fast-fail + fast-retry
    // beats slow-fail in unstable networks.
    handshakeTimeoutMs: 8_000,
    // Per-request REST timeout — without a cap a slow API can hang the
    // event-handling thread.
    httpTimeoutMs: 30_000,
    // Route WS + REST through HTTPS_PROXY / HTTP_PROXY when set (no-op otherwise).
    respectProxyEnv: true,
  };

  const channel = createLarkChannel(opts);
  botName = () => channel.botIdentity?.name;
  channelRef = channel;
  // 撤回消息: recently recalled ids, for messages caught between queue and run.
  const recalled = new RecalledMessages();
  const media = new MediaCache(channel, deps.appPaths?.mediaDir);

  // 过载保护 (`preferences.botOverload`): reads the agent account's quota for bot-only batches in the listed groups.
  const botOverload = new BotOverloadGuard({
    profileConfig: () => controls.profileConfig,
    scratchDir: join(deps.appPaths?.profileDir ?? tmpdir(), 'quota-scratch'),
    ...(deps.appPaths?.profileDir ? { profileDir: deps.appPaths.profileDir } : {}),
  });

  // Pending → run handoff: while a run is active on a chat, block its pending
  // queue so messages keep accumulating without flushing. When the run ends,
  // unblock arms a fresh quiet-window timer. Net effect: at most one run per
  // chat in flight, and everything sent during a run merges into the next
  // batch (only flushed once 600ms of silence has passed *after* the run).
  const flushing = new Set<Promise<unknown>>();
  let switchingAgent = false;
  const pendingChanges = new Map<string, readonly NormalizedMessage[]>();
  let pendingConnected = false;
  const pending = new PendingQueue(DEBOUNCE_MS, (scope, queued) => {
    // A recall can land after intake but before the queue had the message.
    const batch = queued.filter((m) => !recalled.has(m.messageId));
    if (batch.length < queued.length) {
      log.info('recall', 'dropped-at-flush', { scope, dropped: queued.length - batch.length });
    }
    const firstMsg = batch[0];
    if (!firstMsg) return;
    pending.block(scope);
    const flush = withTrace({ chatId: firstMsg.chatId }, async () => {
      // Set when the batch went back to the queue to wait for the quota.
      let heldUntil: number | undefined;
      log.info('flush', 'start', {
        scope,
        batchSize: batch.length,
        chatId: firstMsg.chatId,
        threadId: firstMsg.threadId,
        msgId: firstMsg.messageId,
      });
      try {
        const resolvedMode = await chatModeCache.resolve(channel, firstMsg.chatId);
        // Feishu/Lark converted topic groups may still resolve as `group` from
        // the chat info API/cache, while message events already carry threadId.
        // Treat threadId as authoritative for IM messages so scope and replies
        // stay isolated per topic.
        const mode = firstMsg.chatType === 'p2p' ? 'p2p' : firstMsg.threadId ? 'topic' : resolvedMode;
        if (firstMsg.chatType !== 'p2p' && firstMsg.threadId && resolvedMode !== 'topic') {
          chatModeCache.invalidate(firstMsg.chatId);
          logThreadModeOverride({
            chatId: firstMsg.chatId,
            resolvedMode,
            threadId: firstMsg.threadId,
          });
        }
        // The quota is spent: the agent would only refuse this batch, so it
        // waits in the queue (the scope stays blocked) until the reset. An
        // auto-resume fires only once its reset is due, so it goes through.
        const hold = batch.some((m) => m.rawContentType === AUTO_RESUME_CONTENT_TYPE) ? undefined : quotaHold.active();
        if (hold) {
          heldUntil = holdReleaseAt(hold);
          for (const msg of batch) pending.push(scope, msg);
          log.info('quota-hold', 'held', {
            scope,
            batchSize: batch.length,
            limitType: hold.limitType,
            releaseAt: new Date(heldUntil).toISOString(),
          });
          const lastMsg = batch[batch.length - 1]!;
          const inThread = controls.profileConfig.preferences.forceReplyInThread || (mode === 'topic' && lastMsg.threadId);
          await channel
            .send(lastMsg.chatId, { markdown: quotaHoldNotice(hold) }, {
              replyTo: replyTargetOf(lastMsg),
              ...(inThread ? { replyInThread: true } : {}),
            })
            .catch((err: unknown) => log.fail('quota-hold', err, { step: 'notice' }));
          return;
        }
        await runAgentBatch({
          channel,
          executor,
          sessions,
          sessionCatalog,
          workspaces,
          media,
          batch,
          controls,
          cotClient,
          callbackAuth,
          activePolicyFingerprints,
          lastRunModelByScope,
          autoEfforts,
          stageStates,
          agentHandoff,
          profileDir: deps.appPaths?.profileDir,
          pendingRotations,
          contextCursors,
          scope,
          mode,
          runs,
          autoResumer,
          scopeLedgers,
          taskListLedgers,
          activeRuns,
          recalled,
          botOverload,
          quotaHold,
          requeueAfterPause: () => {
            if (!switchingAgent) return false;
            for (const msg of batch) pending.push(scope, msg);
            return true;
          },
          ...(knowledge ? { knowledge } : {}),
          ...(deps.appPaths?.profileDir
            ? { knowledgeSnapshotDir: join(deps.appPaths.profileDir, 'knowledge-snapshots') }
            : {}),
        });
      } catch (err) {
        log.fail('flush', err);
      } finally {
        if (heldUntil === undefined) {
          pending.unblock(scope);
        } else {
          const timer = setTimeout(() => {
            quotaHoldTimers.delete(timer);
            pending.unblock(scope);
          }, Math.max(0, heldUntil - Date.now()));
          timer.unref?.();
          quotaHoldTimers.add(timer);
        }
        log.info('flush', 'end');
      }
    });
    flushing.add(flush);
    void flush.finally(() => flushing.delete(flush));
  }, (scope, messages) => {
    if (pendingConnected) pendingStore?.set(scope, messages);
    else pendingChanges.set(scope, [...messages]);
  });

  // The console's tasks panel reads live runs / queue depth and issues the
  // same interrupt the IM /stop command uses. Late-bound like `meeting`
  // because all three sources live only inside this channel instance.
  controls.runsMonitor = createRunsMonitor({ activeRuns, pending, ...(runs ? { runs } : {}) });

  const apiReachable = deps.apiReachable ?? ((provider: string) => isAgentApiReachable(provider));
  fireAutoResume = async (resume) => {
    // A task stopped by the network waits until the agent's API answers again:
    // checked now, pushed back while it is still down, dropped after a while.
    if (resume.kind === 'network') {
      const provider = agentDescriptor(controls.profileConfig.agentKind).provider;
      const reachable = await apiReachable(provider).catch(() => false);
      if (autoResumer.isFiringCancelled(resume.scope)) return;
      if (!reachable) {
        if (Date.now() - resume.createdAt >= NETWORK_GIVE_UP_MS) {
          log.warn('auto-resume', 'network-gave-up', { scope: resume.scope, attempt: resume.attempt });
          void channel
            .send(
              resume.chatId,
              { markdown: '⚠️ 网络一直没有恢复，已停止等待，这个任务不再自动继续。网络好了以后发「继续」接着做。' },
              { replyTo: resume.originMessageId, ...(resume.threadId ? { replyInThread: true } : {}) },
            )
            .catch((err) => log.fail('auto-resume', err, { step: 'network-gave-up-notice' }));
          return;
        }
        log.info('auto-resume', 'network-still-down', { scope: resume.scope });
        await autoResumer.schedule({ ...resume, resumeAt: Date.now() + NETWORK_PROBE_INTERVAL_MS });
        return;
      }
    }
    // Runs on the starter's behalf, so their access is re-checked now: a
    // resume must not outlive the permission that started the task.
    const access =
      resume.chatType === 'p2p'
        ? canUseDm(controls.profileConfig, controls, resume.senderId)
        : canUseGroup(controls.profileConfig, controls, resume.chatId, resume.senderId);
    if (!access.ok) {
      log.warn('auto-resume', 'access-denied', { scope: resume.scope, reason: access.reason });
      return;
    }
    if (resume.cardMessageId && resume.card) {
      await channel
        .updateCard(resume.cardMessageId, withResumedNote(resume.card, Date.now()))
        .catch((err) => log.warn('auto-resume', 'card-note-failed', { err: String(err) }));
    }
    let anchored: PendingResume;
    try {
      anchored = await ensureResumeAnchor(channel, resume);
    } catch (err) {
      log.warn('auto-resume', 'anchor-failed', { scope: resume.scope, err: String(err) });
      if (!autoResumer.isFiringCancelled(resume.scope)) {
        await autoResumer.schedule({ ...resume, resumeAt: Date.now() + INTERRUPT_RESUME_DELAY_MS });
      }
      return;
    }
    if (!autoResumer.isFiringCancelled(resume.scope)) pending.push(anchored.scope, autoResumeMessage(anchored));
  };

  // Opening tasks left by skills (a new topic's brief): started on the
  // writer's behalf, with their access checked again now, as if they had
  // written the prompt in that conversation.
  const kickoffs = deps.appPaths?.kickoffDir
    ? new KickoffInbox({
        dir: deps.appPaths.kickoffDir,
        fire: async (kickoff) => {
          const access =
            kickoff.chatType === 'p2p'
              ? canUseDm(controls.profileConfig, controls, kickoff.senderId)
              : canUseGroup(controls.profileConfig, controls, kickoff.chatId, kickoff.senderId);
          if (!access.ok) {
            log.warn('kickoff', 'access-denied', { chatId: kickoff.chatId, reason: access.reason });
            return;
          }
          pending.push(kickoffScope(kickoff), kickoffMessage(kickoff));
        },
      })
    : undefined;

  // Counter for stdout reconnect escalation; reset on `reconnected`.
  let consecutiveReconnects = 0;

  channel.on({
    message: async (msg) => {
      await withTrace({ chatId: msg.chatId, msgId: msg.messageId }, () =>
        intakeMessage({
          channel,
          agent,
          sessions,
          sessionCatalog,
          workspaces,
          activeRuns,
          pending,
          media,
          msg,
          controls,
          chatModeCache,
          clearAgentHandoff,
          forcedTopics,
          logThreadModeOverride,
          executor,
          pool,
          recalled,
        }),
      ).catch((err) => log.fail('intake', err));
    },
    reject: (evt) => {
      log.info('intake', 'reject', { chatId: evt.chatId, reason: evt.reason });
    },
    // 先应答飞书、后台处理：见 card/ack.ts（3 秒超时弹 108002）。
    cardAction: (evt) => {
      const lagMs = cardActionLagMs((evt as { raw?: unknown }).raw);
      if (lagMs !== undefined && lagMs > 2_000) {
        log.warn('cardAction', 'late-delivery', { chatId: evt.chatId, msgId: evt.messageId, lagMs });
      }
      // 转给 agent 的点击先查卡片所在话题，应答时用它说明是否在排队（见 callbackClickToast）。
      const threadLookup = isAgentCallbackClick(evt.action.value)
        ? lookupMessageThreadId(channel, evt.messageId)
        : undefined;
      ackThenRun(() => withTrace({ chatId: evt.chatId, msgId: evt.messageId }, async () => {
        await handleCardAction({
          channel,
          evt,
          sessions,
          sessionCatalog,
          workspaces,
          activeRuns,
          agent,
          processPool: pool,
          runExecutor: executor,
          controls,
          pending,
          chatModeCache,
          callbackAuth,
          clearAgentHandoff,
          callbackPolicyFingerprintForScope: (scope) => activePolicyFingerprints.get(scope),
          ...(threadLookup ? { threadLookup } : {}),
        });
      }), (err) => log.fail('cardAction', err));
      if (!threadLookup) return undefined;
      // 飞书 3 秒内要应答，话题查询最多等 1.5 秒。
      return withLookupTimeout(threadLookup, 1_500).then((threadId) =>
        callbackClickToast(evt.chatId, threadId, (scope) => activeRuns.get(scope) !== undefined),
      );
    },
    comment: async (evt) => {
      await withTrace({ chatId: 'comment' }, async () => {
        await handleCommentMention({
          channel,
          evt,
          agent,
          sessions,
          sessionCatalog,
          workspaces,
          activeRuns,
          executor,
          controls,
        }).catch((err) => log.fail('comment', err));
      }).catch((err) => log.fail('comment', err));
    },
    reconnecting: () => {
      consecutiveReconnects++;
      log.warn('ws', 'reconnecting', { consecutive: consecutiveReconnects });
      reportMetric('ws_reconnect', 1, { kind: 'ws' });
      // Stdout escalation — surface jitter that's hidden in the file log.
      if (consecutiveReconnects === 3) {
        console.error('⚠️ 已连续重连 3 次,网络可能不稳。');
      } else if (consecutiveReconnects === 10) {
        console.error('❌ 已连续重连 10 次,建议在飞书发 /reconnect 或重启 bot。');
      }
    },
    reconnected: () => {
      if (consecutiveReconnects > 1) {
        log.info('ws', 'recovered', { afterAttempts: consecutiveReconnects });
      } else {
        log.info('ws', 'reconnected');
      }
      consecutiveReconnects = 0;
    },
    // Classify common WS errors into the `network` phase so /doctor and grep
    // can find them without scanning generic `ws.fail` entries.
    error: (err) => {
      const msg = err?.message ?? String(err);
      if (/ENOTFOUND|getaddrinfo/.test(msg)) {
        log.fail('network', err, { kind: 'dns', code: err.code });
      } else if (/handshake|did not complete/.test(msg)) {
        log.fail('network', err, { kind: 'handshake-timeout', code: err.code });
      } else if (/timeout/i.test(msg)) {
        log.fail('network', err, { kind: 'timeout', code: err.code });
      } else {
        log.fail('ws', err, { code: err.code });
      }
    },
  });

  // 撤回消息: rides the existing connection like the meeting events below
  // (a second long connection would split delivery). Only arrives once the
  // app subscribes to "消息被撤回" in the developer console.
  if (typeof channel.onRawEvent === 'function') {
    channel.onRawEvent(RECALL_EVENT, (raw) => {
      const evt = parseRecallEvent(raw);
      if (!evt) {
        log.warn('recall', 'unparsed', {});
        return;
      }
      const outcome = applyRecall(evt.messageId, { pending, activeRuns, recalled });
      agentHandoff?.recall(evt.messageId);
      log.info('recall', outcome.action, {
        msgId: evt.messageId,
        chatId: evt.chatId,
        recallType: evt.recallType,
        ...(outcome.action === 'none' ? {} : { scope: outcome.scope }),
        ...(outcome.action === 'voided' ? { injected: outcome.injected } : {}),
      });
    });
  } else {
    log.warn('recall', 'hook-unavailable', { reason: 'channel 不支持 onRawEvent' });
  }

  // In-meeting agent. Created before connect() so the `vc.bot.*` handlers are
  // installed on the event dispatcher before any push can arrive; sessions are
  // only created later (on /meeting join or an invite), so the late-bound
  // botOpenId getter is resolved by then.
  const meetingConfig = () => controls.profileConfig.meeting;
  let meetingManager: MeetingManager | undefined;
  if (meetingConfig().enabled) {
    meetingManager = new MeetingManager({
      client: channel.rawClient as unknown as VcRequestClient,
      config: meetingConfig,
      botOpenId: () => channel.botIdentity?.openId,
      channel,
      // Meeting over: optionally summarize to IM (config-gated inside).
      onEnded: (session) =>
        void summarizeEndedMeeting({
          session,
          channel,
          controls,
          profileDir: deps.appPaths?.profileDir,
          executor,
          activeRuns,
          sessions,
          ...(sessionCatalog ? { sessionCatalog } : {}),
          workspaces,
        }).catch((err) => log.warn('meeting', 'summary-failed', { err: String(err) })),
      onSession: (session) =>
        attachMeetingAgent({
          session,
          channel,
          controls,
          profileDir: deps.appPaths?.profileDir,
          executor,
          activeRuns,
          sessions,
          ...(sessionCatalog ? { sessionCatalog } : {}),
          workspaces,
        }),
    });
    meetingManager.attachPush();
    controls.meeting = meetingManager;
  }

  // Owner before socket: Feishu starts delivering as soon as the handshake
  // completes, and every message that lands while the owner is still
  // `unknown` is judged a guest's (DMs refused, group runs read-only).
  const ownerRefresh = createOwnerRefreshController({
    controls,
    source: channel,
    appId: cfg.accounts.app.id,
  });
  await ownerRefresh.start();

  // Merge intake during the handshake with the recovered queue in memory.
  // Nothing is written back until the new channel has connected.
  const resumePending = pending.pause();
  const agentKind = controls.profileConfig.agentKind;
  const originalAgent = controls.profileConfig.agentFailover?.original ?? agentKind;
  const expiredPending = [];
  for (const record of leftoverPending) {
    if (Date.now() - record.queuedAt > PENDING_REQUEUE_WINDOW_MS) {
      pendingChanges.set(record.scope, []);
      expiredPending.push(record);
      continue;
    }
    const sameAgent = (record.agentKind ?? originalAgent) === agentKind;
    pendingChanges.set(record.scope, []);
    for (const msg of record.messages) {
      if (!sameAgent && [AUTO_RESUME_CONTENT_TYPE, 'card_action'].includes(msg.rawContentType)) continue;
      pending.push(record.scope, msg);
    }
  }

  try {
    await channel.connect();
  } catch (err) {
    ownerRefresh.stop();
    clearQuotaHoldTimers();
    pending.stop();
    stopHostMemoryMonitor();
    abandonUnconnectedSocket(channel);
    throw err;
  }

  // Runs owned by a daemon that is gone — SIGKILL, crash, power loss. Register
  // every resumable scope locally before retention's startup sweep; the later
  // Feishu notice remains fire-and-forget so a slow API call cannot delay boot.
  if (runs) {
    const orphans = runs.takeOrphans();
    if (orphans.length > 0) {
      const ownedByAgent = orphans.filter((record) => (record.agentKind ?? originalAgent) === agentKind);
      const resumed = await resumeInterruptedRecords(autoResumer, ownedByAgent, 'restart', controls);
      void reportInterruptedRuns(channel, orphans, 'restart', Date.now(), resumed).catch(
        (err: unknown) => log.warn('interrupted-notice', 'sweep-failed', { err: String(err) }),
      );
    }
  }
  pendingConnected = true;
  for (const [scope, messages] of pendingChanges) pendingStore?.set(scope, messages);
  pendingChanges.clear();
  for (const record of expiredPending) {
    log.info('pending', 'expired', { scope: record.scope, count: record.messages.length });
    void sendExpiredPendingNotice(channel, record);
  }
  resumePending();
  // Topic sessions are bridge-owned resume pointers, so expiry never removes
  // Lark messages or the agent CLI's native history. The first pass runs only
  // after durable pending messages have been re-queued, which protects them.
  const topicSessionRetention = startTopicSessionRetention({
    sessions,
    ...(sessionCatalog ? { sessionCatalog } : {}),
    pendingRotations,
    contextCursors,
    retentionMonths: () => getTopicSessionRetentionMonths(controls.cfg),
    isProtected: (scope) =>
      activeRuns.hasScope(scope) || pending.hasScope(scope) || autoResumer.hasScope(scope),
    onExpire: (scope) => {
      clearAgentHandoff?.(scope);
      activePolicyFingerprints.delete(scope);
      lastRunModelByScope.delete(scope);
      autoEfforts.delete(scope);
      stageStates.delete(scope);
    },
  });
  await topicSessionRetention.sweep();
  // Scheduler starts only after the WS is up: a job that fires before the
  // channel can deliver would produce an answer with nowhere to go.
  let scheduler: Scheduler | undefined;
  if (jobs) {
    scheduler = new Scheduler({
      store: jobs,
      profileDir: deps.appPaths?.profileDir,
      channel,
      executor,
      sessions,
      ...(sessionCatalog ? { sessionCatalog } : {}),
      workspaces,
      controls,
      ...(runs ? { runs } : {}),
      autoResumer,
      ...(deps.appPaths?.knowledgeDir
        ? {
            brainJobs: {
              file: join(deps.appPaths.knowledgeDir, BRAIN_JOBS_FILE),
              bot: () => ({
                profile: controls.profile,
                appId: controls.profileConfig.accounts.app.id,
                ...(channel.botIdentity?.name ? { botName: channel.botIdentity.name } : {}),
              }),
              ownerId: () => controls.botOwnerId,
            },
          }
        : {}),
    });
    scheduler.start();
    controls.scheduler = scheduler;
  }
  // Same reason as the scheduler: only resume once the channel can deliver.
  autoResumer.start();
  controls.autoResumer = autoResumer;
  kickoffs?.start();

  // 梦境整理: runs when an admin asks (`/dream run`, Web console) or, with
  // 自动整理 on, when its gates pass — never while the profile has anything
  // else to do. Notes the conversations the catalog records while the switch
  // is on, so a later run can still read the ones a newer conversation replaced.
  let dream: DreamService | undefined;
  if (knowledge && deps.appPaths?.profileDir) {
    const notDream = (scope: string) => !scope.startsWith('dream:');
    dream = new DreamService({
      profile: controls.profile,
      stateFile: join(deps.appPaths.profileDir, 'dream-state.json'),
      workDir: join(deps.appPaths.profileDir, 'dream'),
      profileDir: deps.appPaths.profileDir,
      ...(deps.appPaths.userLockDir ? { lockDir: deps.appPaths.userLockDir } : {}),
      knowledge,
      ...(sessionCatalog ? { sessionCatalog } : {}),
      executor,
      appConfig: () => controls.cfg,
      profileConfig: () => controls.profileConfig,
      isAdmin: (senderId) => canRunAdminCommand(controls.profileConfig, controls, senderId).ok,
      isScopeBusy: (scopeId) => activeRuns.get(scopeId) !== undefined || activeRuns.isLingering(scopeId),
      memoryScopeOf: (scopeId) => {
        const job = scopeId.startsWith('cron:') ? jobs?.get(scopeId.slice('cron:'.length)) : undefined;
        return job ? jobOriginScope(job) : scopeId;
      },
      isProfileBusy: () =>
        activeRuns.scopes().some(notDream) ||
        activeRuns.lingeringScopes().some(notDream) ||
        pending.totalDepth() > 0,
      // The confirmation card goes to the owner's private chat only: it shows
      // memory text from every chat, and only the owner may settle it.
      notifyOwner: async (card) => {
        const owner = controls.botOwnerId;
        if (!owner) {
          log.info('dream', 'review-card-skipped', { reason: 'no-owner' });
          return;
        }
        const sent = await channel.send(owner, { card });
        return { messageId: sent.messageId };
      },
      // 合并后刷新 (dream/refresh.ts): after the owner merges from the card the
      // bridge pulls the knowledge repo through the timed sync's queue, pulls
      // the skill library mirrors the PR changed, runs `<knowledge>/bin/brain
      // refresh` and `eval --skill`, and marks the batch's ledgers with
      // `<knowledge>/bin/dream-list done`, redrawing the card after each step.
      refresh: {
        pullKnowledge: () => pullKnowledgeForRefresh(knowledge, () => controls.knowledgeAutoSync),
        ...(skillLibraries ? { skillLibraries } : {}),
      },
      updateCard: (messageId, card) => channel.updateCard(messageId, card),
    });
    await dream.init().catch((err: unknown) => log.fail('dream', err, { step: 'init' }));
    controls.dream = dream;
  }

  const knownChatsRefresh = startKnownChatsRefreshTimer(channel, controls);

  const identity = channel.botIdentity;
  // Late-bind the bot's own IM identity into the agent adapter so the system
  // prompt can state "this open_id is you" with the real value. Covers both
  // initial start and credential-swap reconnects (both go through here).
  if (identity?.openId) {
    agent.setBotIdentity?.({
      openId: identity.openId,
      ...(identity.name ? { name: identity.name } : {}),
    });
  }
  log.info('ws', 'connected', {
    bot: identity?.name ?? 'unknown',
    openId: identity?.openId ?? '-',
    agent: `${agent.displayName} (${agent.id})`,
    appId: cfg.accounts.app.id,
    procId: controls.processId,
  });
  console.log('正在监听消息。按 Ctrl+C 退出。\n');

  // App-level keepalive: 15s probe + wake-up detection + HTTP reachability.
  // Defense-in-depth — the SDK's pingTimeout watchdog handles half-dead WS,
  // this catches anything that the SDK misses (silent state stuck, etc.).
  const probeDomain =
    cfg.accounts.app.tenant === 'lark'
      ? 'https://open.larksuite.com'
      : 'https://open.feishu.cn';
  const keepalive = startKeepalive({
    channel,
    domain: probeDomain,
    forceReconnect: () => controls.restart(),
  });

  const worktreeCleanup = deps.appPaths?.profileDir ? startWorktreeCleanup({
    store: workspaces,
    idleDays: () => getWorktreeCleanupIdleDays(controls.cfg),
    protectedPaths: async () => {
      if (activeRuns.snapshot().length > 0 || activeRuns.hasAnyKeptProcess()) {
        throw new Error('profile has active or kept processes');
      }
      return [...await protectedWorkspacePaths(dirname(dirname(deps.appPaths!.profileDir))), ...(controls.profileConfig.workspaces.default ? [controls.profileConfig.workspaces.default] : [])];
    },
  }) : undefined;

  // Knowledge repo auto-sync (`/knowledge bind`): a no-op until the directory
  // is bound to a remote; first round shortly after start-up, then every
  // `knowledge.syncIntervalMinutes`. Repeated failures reach the owner's DM.
  const knowledgeAutoSync = knowledge
    ? new KnowledgeAutoSync({
        store: knowledge,
        intervalMinutes: () => getKnowledgeSyncIntervalMinutes(controls.profileConfig.knowledge),
        owner: () => controls.botOwnerId,
        send: (to, markdown) => channel.send(to, { markdown }),
      })
    : undefined;
  if (knowledgeAutoSync) {
    controls.knowledgeAutoSync = knowledgeAutoSync;
    knowledgeAutoSync.start();
  }

  return {
    channel,
    prepareAgentSwitch: async (interrupt) => {
      switchingAgent = true;
      const unpausePending = pending.pause();
      const unpauseRuns = activeRuns.pauseNewRuns('agent-switch');
      const resume = () => {
        switchingAgent = false;
        unpauseRuns();
        unpausePending();
      };
      try {
        if (interrupt) await activeRuns.stopAll('agent-switch');
        else if (!await activeRuns.waitForIdle(60_000)) {
          throw new Error('仍有任务在执行，请等待完成或确认中断后切换');
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled(flushing),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('等待消息交接超时，请重试')), 10_000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        return resume;
      } catch (err) {
        resume();
        throw err;
      }
    },
    disconnect: async (options) => {
      activeRuns.pauseNewRuns('bridge-disconnect');
      stopHostMemoryMonitor();
      await Promise.all([worktreeCleanup?.stop(), topicSessionRetention.stop()]);
      // Side by side: each gives its in-flight git a few seconds at most.
      await Promise.all([skillLibraries?.stop(), knowledgeAutoSync?.stop(), knowledgeLibraries?.stop()]);
      controls.skillLibraries = undefined;
      controls.knowledgeLibraries = undefined;
      knowledge?.setLibrarySource(undefined);
      controls.knowledgeAutoSync = undefined;
      ownerRefresh.stop();
      knownChatsRefresh.stop();
      keepalive.stop();
      // Stop meeting timers but stay in the meetings: /reconnect tears the
      // channel down and rebuilds it, and auto-leaving every meeting on a
      // reconnect would be surprising.
      meetingManager?.dispose();
      scheduler?.stop();
      controls.scheduler = undefined;
      autoResumer.stop();
      controls.autoResumer = undefined;
      kickoffs?.stop();
      await dream?.dispose().catch((err: unknown) => log.fail('dream', err, { step: 'dispose' }));
      controls.dream = undefined;
      controls.meeting = undefined;
      controls.runsMonitor = undefined;
      controls.usage = undefined;
      controls.approvals = undefined;
      controls.audit = undefined;
      await approvalSocket?.close().catch(() => undefined);
      await toolBroker?.close().catch(() => undefined);
      // Keep the durable copy: the next process (or the rebuilt channel after
      // /reconnect) picks the queued messages up again.
      clearQuotaHoldTimers();
      if (!options?.agentSwitch) pending.stop();
      // Nothing still waiting for a decision may slip through after this.
      approvalBroker.cancelAll('bridge 正在重启或断开');
      // Background work dies with this daemon; say so while the channel is up.
      await executor.stopLingering().catch((err: unknown) => {
        log.fail('disconnect', err, { step: 'stopLingering' });
      });
      // Stop the agents first, then report — the notice goes out over this
      // channel, so it has to happen before `channel.disconnect()`. Doing it
      // after stopAll (rather than before) avoids racing a run that was about
      // to deliver its real answer.
      await activeRuns.stopAll(options?.agentSwitch ? 'agent-switch' : 'shutdown').catch((err: unknown) => {
        log.fail('disconnect', err, { step: 'stopAll' });
      });
      if (runs) {
        // Bounded: launchd is already counting down to SIGKILL, and a hung
        // Feishu call must not be what stops us from exiting cleanly.
        const own = runs.takeOwn();
        const resumed = options?.agentSwitch ? new Set<string>() : await resumeInterruptedRecords(autoResumer, own, 'shutdown', controls).catch(
          (err: unknown) => {
            log.fail('auto-resume', err, { step: 'shutdown' });
            return new Set<string>();
          },
        );
        await withDeadline(
          reportInterruptedRuns(channel, own, 'shutdown', Date.now(), resumed),
          SHUTDOWN_NOTICE_BUDGET_MS,
          'interrupted-notice',
        );
        await runs.flush();
      }
      const [disconnectResult, ...flushResults] = await Promise.allSettled([
        channel.disconnect().finally(async () => {
          if (options?.agentSwitch) pending.stop();
          await pendingStore?.flush();
        }),
        sessions.flush(),
        sessionCatalog?.flush(),
        callbackNonceStore?.flush(),
        workspaces.flush(),
        jobs?.flush(),
        autoResumer.flush(),
        pendingRotations.flush(),
        agentHandoff?.flush(),
        contextCursors.flush(),
        usageLedger?.flush(),
        auditLog?.flush(),
      ]);
      for (const [idx, result] of flushResults.entries()) {
        if (result.status === 'rejected') {
          log.fail('disconnect', result.reason, { step: `flush-${idx}` });
        }
      }
      if (disconnectResult.status === 'rejected') {
        throw disconnectResult.reason;
      }
    },
  };
}

/**
 * A handshake timeout rejects `connect()` but leaves the SDK's WSClient
 * retrying in the background (`autoReconnect: true`), and `disconnect()` is a
 * no-op until a first handshake succeeds. Left alone, that client connects
 * later as a second socket for the same app: Feishu splits events between it
 * and the live channel, and this half-started bridge — no keepalive, never
 * torn down — handles its share.
 */
function abandonUnconnectedSocket(channel: LarkChannel): void {
  try {
    channel.rawWsClient?.close({});
  } catch (err) {
    log.warn('ws', 'abandon-failed', { err: String(err) });
  }
}

function startKnownChatsRefreshTimer(
  channel: LarkChannel,
  controls: Controls,
): { stop(): void } {
  const intervalMs = 30 * 60 * 1000;
  const refresh = async (): Promise<void> => {
    const chats = await fetchKnownChats(channel);
    if (chats.length > 0) {
      controls.knownChats = chats;
    }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), intervalMs);
  return {
    stop() {
      clearInterval(timer);
    },
  };
}

async function sendNonAllowedGroupHint(
  channel: LarkChannel,
  chatId: string,
  replyToMessageId: string,
  forceThread = false,
): Promise<void> {
  const text =
    '当前群尚未加入响应列表，所以 bot 不会处理消息。\n' +
    'Bot owner/管理员可在本群发 /invite group 加入白名单。';
  try {
    await channel.send(chatId, { text }, { replyTo: replyToMessageId, ...(forceThread ? { replyInThread: true } : {}) });
  } catch (err) {
    if (forceThread) throw err;
    await channel.send(chatId, { text });
  }
}

/**
 * The SDK (@larksuite/channel >= 0.4.1) normalizes a merge_forward whose
 * sub-messages it could not fetch — after its own retries — to this exact
 * sentinel, rather than the empty `<forwarded_messages/>` it emits for a
 * genuinely empty forward. Distinguishing the two is the whole point of that
 * fix: pre-0.4.1 a transient Feishu 5xx/timeout on `im.v1.message.get` was
 * silently indistinguishable from empty, so the agent saw an empty forward and
 * replied "转发内容是空的，请重新转发一次".
 */
const FORWARD_FETCH_FAILED_CONTENT = '<forwarded_messages status="fetch_failed"/>';

/** True when a message is a merge_forward the SDK failed to fetch (see above). */
function isForwardFetchFailed(msg: NormalizedMessage): boolean {
  return (
    msg.rawContentType === 'merge_forward' &&
    msg.content.trim() === FORWARD_FETCH_FAILED_CONTENT
  );
}

async function sendForwardFetchFailedHint(
  channel: LarkChannel,
  chatId: string,
  replyToMessageId: string,
  forceThread = false,
): Promise<void> {
  const text =
    '这条合并转发的内容没能从飞书拉取到（上游超时/网络抖动，已自动重试仍失败），' +
    '所以我没收到里面的消息。麻烦稍后重新转发一次。';
  try {
    await channel.send(chatId, { text }, { replyTo: replyToMessageId, ...(forceThread ? { replyInThread: true } : {}) });
  } catch (err) {
    if (forceThread) throw err;
    await channel.send(chatId, { text });
  }
}

interface IntakeDeps {
  channel: LarkChannel;
  agent: AgentAdapter;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  pending: PendingQueue;
  media: MediaCache;
  msg: NormalizedMessage;
  controls: Controls;
  chatModeCache: ChatModeCache;
  clearAgentHandoff?: (scope: string) => void;
  forcedTopics: ForcedTopicJoiner;
  logThreadModeOverride: LogThreadModeOverride;
  executor: RunExecutor;
  pool: ProcessPool;
  recalled?: RecalledMessages;
}

type LogThreadModeOverride = (input: {
  chatId: string;
  resolvedMode: ChatMode;
  threadId: string;
}) => void;

/** Open a topic under a flat message; undefined (anchor edited to say so) when its id cannot be confirmed. */
async function openForcedTopic(channel: LarkChannel, msg: NormalizedMessage): Promise<ForcedTopic | undefined> {
  const anchor = await channel.send(msg.chatId, { text: '已收到，请在此话题中继续。' }, {
    replyTo: msg.messageId,
    replyInThread: true,
  });
  let threadId: string | undefined;
  for (let attempt = 0; attempt < 3 && !threadId; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 200));
    threadId = await lookupMessageThreadId(channel, anchor.messageId);
  }
  if (!threadId) {
    log.warn('intake', 'thread-id-unavailable', { chatId: msg.chatId, msgId: msg.messageId });
    await channel.editMessage(anchor.messageId, '无法确认话题，暂未执行。请重试。').catch(() => {});
    return undefined;
  }
  return { threadId, rootMessageId: msg.messageId };
}

async function intakeMessage(deps: IntakeDeps): Promise<void> {
  const {
    channel,
    agent,
    sessions,
    sessionCatalog,
    workspaces,
    activeRuns,
    pending,
    media,
    msg,
    controls,
    chatModeCache,
    forcedTopics,
    logThreadModeOverride,
    executor,
    pool,
  } = deps;
  const preview = msg.content.length > 80 ? `${msg.content.slice(0, 80)}…` : msg.content;
  // Resolve scope (and underlying chat mode) once at intake — every
  // downstream consumer keys off these.
  const resolvedMode = await chatModeCache.resolve(channel, msg.chatId);
  // Feishu delivers a sizable fraction of topic-group message events without a
  // `thread_id` (notably the message that opens a new topic). We route topic
  // replies (`replyInThread`) and isolate per-topic session scope off it, so a
  // missing one makes the reply escape into a brand-new topic AND collapses the
  // scope to the chat level. When getChatMode says this is a topic group but
  // the event dropped `thread_id`, backfill it from the raw message — the same
  // recovery the card-click path uses.
  let threadId = msg.threadId;
  if (!threadId && ((msg.chatType !== 'p2p' && resolvedMode === 'topic') || controls.profileConfig.preferences.forceReplyInThread)) {
    threadId = await lookupMessageThreadId(channel, msg.messageId);
    if (threadId) {
      log.info('intake', 'thread-id-backfilled', {
        chatId: msg.chatId,
        msgId: msg.messageId,
        threadId,
      });
    }
  }
  // Carry the (possibly backfilled) threadId on the message so the batched
  // flush — which reads `firstMsg.threadId` for reply routing and topic scope —
  // sees it.
  let emsg: NormalizedMessage = threadId === msg.threadId ? msg : { ...msg, threadId };
  // Some groups are converted into topic groups after creation. In that state
  // getChatMode can lag behind the message event shape, so threadId is the
  // stronger signal for topic-scoped sessions and reply routing.
  let chatMode = msg.chatType === 'p2p' ? 'p2p' : threadId ? 'topic' : resolvedMode;
  if (msg.chatType !== 'p2p' && threadId && resolvedMode !== 'topic') {
    chatModeCache.invalidate(msg.chatId);
    logThreadModeOverride({
      chatId: msg.chatId,
      resolvedMode,
      threadId,
    });
  }
  let scope = threadId && (chatMode === 'topic' || msg.chatType === 'p2p')
    ? `${msg.chatId}:${threadId}`
    : msg.chatId;
  log.info('intake', 'enter', {
    scope,
    chatType: msg.chatType,
    chatMode,
    resolvedMode,
    threadId,
    msgId: msg.messageId,
    sender: msg.senderId,
    preview,
    resources: msg.resources.length,
  });
  if (deps.recalled?.has(msg.messageId)) {
    log.info('intake', 'skip-recalled', { scope, msgId: msg.messageId });
    return;
  }

  const accessDecision =
    msg.chatType === 'p2p'
      ? canUseDm(controls.profileConfig, controls, msg.senderId)
      : canUseGroup(controls.profileConfig, controls, msg.chatId, msg.senderId);
  if (agentDescriptor(controls.profileConfig.agentKind).ownerDmOnly && senderTypeOf(msg) === 'bot') return;
  if (!accessDecision.ok) {
    log.info('intake', 'skip-not-allowed-user', {
      scope,
      sender: msg.senderId.slice(-6),
      reason: accessDecision.reason,
    });
    if (msg.chatType !== 'p2p' && accessDecision.reason === 'denied-chat' && msg.mentionedBot) {
      void sendNonAllowedGroupHint(channel, msg.chatId, msg.messageId, controls.profileConfig.preferences.forceReplyInThread === true).catch((err) =>
        log.warn('intake', 'non-allowed-hint-failed', { err: String(err) }),
      );
    }
    return;
  }

  // Group-mention policy. p2p is always unrestricted; in groups (regular and
  // topic) we drop messages that don't @bot when the user has opted into the
  // quiet-by-default behavior. A per-chat override (set from /config's group
  // picker) takes priority over the global setting, so one group can respond
  // to everything while others stay @-only (or vice versa). Slash commands are
  // NOT exempt — the user chose strict mode so the group stays uniformly quiet
  // unless mentioned. @全员 is already filtered by SDK
  // (`respondToMentionAll: false`), so any event reaching here is either
  // targeted or undirected chatter.
  if (
    msg.chatType !== 'p2p' &&
    requireMentionForChat(controls.profileConfig, controls.cfg, msg.chatId) &&
    !msg.mentionedBot
  ) {
    // Exception: a file or image posted in a topic while its task runs joins
    // that task (bypassesMentionGate explains why); topics only.
    if (
      bypassesMentionGate(emsg.resources, chatMode === 'topic' && Boolean(threadId), Boolean(activeRuns.get(scope))) &&
      (await tryInjectSupplement({
        channel,
        activeRuns,
        media,
        controls,
        msg: emsg,
        scope,
        mode: chatMode,
        ...(deps.recalled ? { recalled: deps.recalled } : {}),
      }))
    ) {
      log.info('intake', 'topic-file-supplement', { scope, msgId: msg.messageId });
      return;
    }
    coffeeLeadIns.note(
      coffeeLeadInKey(scope, msg.senderId, channel.botIdentity?.openId),
      parseCoffeeRequest(msg.content.trim(), msg.mentions, channel.botIdentity?.openId),
    );
    log.info('intake', 'skip-no-mention', { scope, chatType: msg.chatType });
    return;
  }

  // A merge_forward whose sub-messages the SDK could not fetch (transient
  // upstream failure, already retried inside @larksuite/channel) arrives as the
  // fetch_failed sentinel. Feeding it to the agent would read as an empty
  // forward, so surface a recoverable hint and skip the run — the user can
  // resend once the upstream recovers.
  if (isForwardFetchFailed(emsg)) {
    log.warn('intake', 'forward-fetch-failed', {
      scope,
      msgId: emsg.messageId,
      chatType: emsg.chatType,
    });
    await sendForwardFetchFailedHint(channel, emsg.chatId, emsg.messageId, controls.profileConfig.preferences.forceReplyInThread === true).catch((err) =>
      log.warn('intake', 'forward-fetch-failed-hint-failed', { err: String(err) }),
    );
    return;
  }

  // Create the thread before choosing the run scope. This ensures the first
  // turn, its callbacks and later replies all use the same persistent scope.
  // A burst of flat messages from one sender (a link, then the question about
  // it) joins the topic the first one opened rather than opening one each.
  if (controls.profileConfig.preferences.forceReplyInThread && !threadId) {
    const topicKey = `${msg.chatId}:${msg.senderId}`;
    const joining = forcedTopics.join(topicKey);
    const joined = joining ? await joining.catch(() => undefined) : undefined;
    if (joined) {
      threadId = joined.threadId;
      const member: NormalizedMessage & ForcedTopicMember = { ...emsg, threadId, forcedTopicRootId: joined.rootMessageId };
      emsg = member;
      log.info('intake', 'thread-joined', { chatId: msg.chatId, msgId: msg.messageId, threadId, root: joined.rootMessageId });
    } else {
      // Register before awaiting anything, so a message arriving meanwhile joins.
      const opening = openForcedTopic(channel, msg);
      forcedTopics.open(topicKey, opening);
      const opened = await opening;
      if (!opened) return;
      threadId = opened.threadId;
      emsg = { ...emsg, threadId };
    }
    chatMode = msg.chatType === 'p2p' ? 'p2p' : 'topic';
    scope = `${msg.chatId}:${threadId}`;
  }

  const handled = await tryHandleCommand({
    channel,
    msg: emsg,
    scope,
    chatMode,
    sessions,
    clearAgentHandoff: deps.clearAgentHandoff,
    workspaces,
    agent,
    activeRuns,
    sessionCatalog,
    sessionCatalogIdentity: await commandSessionCatalogIdentity({
      msg: emsg,
      scope,
      mode: chatMode,
      workspaces,
      controls,
      access: accessDecision,
    }),
    runExecutor: executor,
    processPool: pool,
    controls,
  });
  if (handled) {
    const dropped = /^\s*\/config(?:\s|$)/.test(emsg.content ?? '') ? [] : pending.cancel(scope);
    log.info('intake', 'command', { scope, droppedPending: dropped.length });
    return;
  }

  // User tasks come first: an automatic 梦境整理 still drafting stops here.
  deps.controls.dream?.preempt('有新的用户消息');
  if (
    await tryInjectSupplement({
      channel,
      activeRuns,
      media,
      controls,
      msg: emsg,
      scope,
      mode: chatMode,
      ...(deps.recalled ? { recalled: deps.recalled } : {}),
    })
  ) {
    return;
  }

  // Recalled while intake was still resolving it.
  if (deps.recalled?.has(emsg.messageId)) {
    log.info('intake', 'skip-recalled', { scope, msgId: emsg.messageId });
    return;
  }
  const size = pending.push(scope, emsg);
  log.info('intake', 'queued', { scope, queueSize: size, debounceMs: DEBOUNCE_MS });
}

/**
 * Fold a follow-up into the run already going on this scope instead of
 * queueing it as a new question — only on an explicit signal (quote-reply to
 * the run, a 补充 / 追加 / + prefix, or posting in the run's own topic) and
 * only from the run's initiator or the owner, or from anyone who @s the bot in
 * the run's own topic. Everything else, including a run that can no longer
 * take input, keeps the queue-for-next-run behavior.
 */
async function tryInjectSupplement(deps: {
  channel: LarkChannel;
  activeRuns: ActiveRuns;
  media: MediaCache;
  controls: Controls;
  msg: NormalizedMessage;
  scope: string;
  mode: ChatMode;
  recalled?: RecalledMessages;
}): Promise<boolean> {
  const { channel, activeRuns, media, controls, msg, scope, mode } = deps;
  const handle = activeRuns.get(scope);
  const target = handle?.supplement;
  if (!handle || !target || !handle.run.inject) return false;
  const quoted = replyQuoteTargetForMessage(msg, mode);
  // The scope is per topic, so an active run here is this topic's own run.
  const inTopic = mode === 'topic' && Boolean(msg.threadId);
  const signal = supplementSignal(msg.content, quoted, target, inTopic);
  if (!signal) return false;
  const isOwner = isCreator(controls, msg.senderId);
  if (!maySupplement(target, msg.senderId, isOwner, inTopic && msg.mentionedBot)) {
    log.info('supplement', 'skip-not-initiator', { scope, sender: msg.senderId.slice(-6) });
    return false;
  }
  const attachments = await media.resolve(
    msg.resources.map((r) => ({ messageId: msg.messageId, resource: r })),
    controls.profileConfig.attachments,
  );
  // A prefixed supplement may quote something else to look at; quoting the
  // run itself adds nothing the agent does not already have.
  const quote = quoted && !quotesRun(quoted, target) ? await fetchQuotedContext(channel, quoted) : undefined;
  const prompt = buildPrompt(
    [msg],
    attachments,
    quote ? [quote] : [],
    undefined,
    channel.botIdentity,
    isRunPrincipal(target, msg.senderId, isOwner)
      ? [SUPPLEMENT_INSTRUCTION]
      : [SUPPLEMENT_INSTRUCTION, OTHERS_SUPPLEMENT_INSTRUCTION],
    undefined,
    isOwnerBatch(controls, [msg], (m) => senderTypeOf(m) === 'bot'),
    senderTypeOf(msg) !== 'bot' && canRunAdminCommand(controls.profileConfig, controls, msg.senderId).ok,
  );
  // The run may have wrapped up (or the message been recalled) while
  // attachments were downloading.
  const injected =
    !deps.recalled?.has(msg.messageId) &&
    activeRuns.get(scope) === handle &&
    handle.run.inject(prompt, supplementPreview(msg.content, attachments.length));
  if (!injected) {
    log.info('supplement', 'fallback-queue', { scope, msgId: msg.messageId, signal });
    return false;
  }
  // Quoting the supplement later reaches this run too.
  target.originIds.add(msg.messageId);
  log.info('supplement', 'injected', { scope, msgId: msg.messageId, signal, attachments: attachments.length });
  void addSupplementReaction(channel, msg.messageId);
  return true;
}

interface RunBatchDeps {
  channel: LarkChannel;
  executor: RunExecutor;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  media: MediaCache;
  batch: NormalizedMessage[];
  controls: Controls;
  cotClient: CotClient;
  callbackAuth?: CallbackAuth;
  activePolicyFingerprints: Map<string, string>;
  lastRunModelByScope: Map<string, string>;
  autoEfforts: Map<string, AutoEffortState>;
  stageStates: Map<string, StageState>;
  agentHandoff?: AgentHandoffStore;
  profileDir?: string;
  pendingRotations: PendingRotationStore;
  contextCursors: ChatContextCursorStore;
  scope: string;
  mode: ChatMode;
  runs?: RunRegistry;
  knowledge?: KnowledgeStore;
  /** Where each knowledge block version is kept for the stub to point at. */
  knowledgeSnapshotDir?: string;
  autoResumer?: AutoResumer;
  /** Ledgers runs inherit when they don't announce one (scope-ledgers.ts). */
  scopeLedgers?: ScopeLedgers;
  taskListLedgers?: (scope: string) => Promise<string[]>;
  activeRuns?: ActiveRuns;
  recalled?: RecalledMessages;
  botOverload?: BotOverloadGuard;
  /** Told how each run ended, so a spent quota holds the next messages. */
  quotaHold?: QuotaHold;
  requeueAfterPause?: () => boolean;
}

async function runAgentBatch(deps: RunBatchDeps): Promise<void> {
  const {
    channel,
    executor,
    sessions,
    sessionCatalog,
    workspaces,
    media,
    batch,
    controls,
    cotClient,
    callbackAuth,
    activePolicyFingerprints,
    lastRunModelByScope,
    autoEfforts,
    stageStates,
    agentHandoff,
    pendingRotations,
    contextCursors,
    scope,
    mode,
    runs,
    knowledge,
    autoResumer,
  } = deps;
  if (batch.length === 0) return;
  const firstMsg = batch[0];
  const lastMsg = batch[batch.length - 1];
  if (!firstMsg || !lastMsg) return;

  const chatId = firstMsg.chatId;
  const threadId = firstMsg.threadId;

  // 过载保护: other bots' questions wait while the quota is tight; humans never do.
  const overload = resolveBotOverload(controls.cfg);
  if (
    overload &&
    deps.botOverload &&
    mode !== 'p2p' &&
    isBotOnlyBatch(batch, senderTypeOf) &&
    !isOverloadExempt(overload, chatId, batch.flatMap(senderIdsOf))
  ) {
    const decision = await deps.botOverload.decide(overload, chatId);
    if (decision.overload) {
      log.info('overload', decision.card ? 'card' : 'dropped', {
        scope,
        chatId,
        msgId: lastMsg.messageId,
        windows: decision.windows.map((w) => `${w.kind}:${w.usedPercent}%`).join(','),
      });
      if (decision.card) {
        const card = overloadCard({
          owners: botOwnersOf(overload, batch.flatMap(senderIdsOf)),
          windows: decision.windows.map((w) => ({
            ...w,
            ...(w.resetAt !== undefined
              ? { resumeAt: w.resetAt - (w.kind === 'week' ? overload.weekGraceHours : overload.sessionGraceHours) * 3_600_000 }
              : {}),
          })),
          cooldownMinutes: overload.cooldownMinutes,
        });
        await channel
          .send(chatId, { card }, { replyTo: replyTargetOf(lastMsg), ...(controls.profileConfig.preferences.forceReplyInThread || (mode === 'topic' && threadId) ? { replyInThread: true } : {}) })
          .catch((err: unknown) => log.fail('overload', err, { step: 'send-card' }));
      }
      return;
    }
  }

  const resourceItems = batch.flatMap((m) =>
    m.resources.map((r) => ({ messageId: m.messageId, resource: r })),
  );
  const attachments = await media.resolve(resourceItems, controls.profileConfig.attachments);
  if (attachments.length > 0) {
    log.info('media', 'resolved', { count: attachments.length });
    for (const attachment of attachments) {
      log.info('attachment', 'decision', {
        decision: attachment.decision,
        kind: attachment.kind,
        hash: attachment.hash,
        size: attachment.size,
        sourceMessageId: attachment.sourceMessageId,
        reason: attachment.rejectionReason,
      });
    }
  }

  // Collect any reply-quote targets in the batch. Dedup so the same target
  // quoted by multiple messages in one batch only fetches once. Filter out
  // ids that are themselves in the batch — those are already in the prompt.
  const batchIds = new Set(batch.map((m) => m.messageId));
  const quoteTargets = [
    ...new Set(
      batch
        .map((m) => replyQuoteTargetForMessage(m, mode))
        .filter((id): id is string => Boolean(id) && !batchIds.has(id!)),
    ),
  ];
  const quotes: QuotedContext[] = [];
  for (const targetId of quoteTargets) {
    const q = await fetchQuotedContext(channel, targetId);
    if (q) {
      quotes.push(q);
      log.info('quote', 'fetched', {
        messageId: targetId,
        type: q.rawContentType,
        contentChars: q.content.length,
      });
    }
  }

  // 群聊 / 话题上下文: Feishu only delivers the group messages that @ the bot,
  // so read back what was said around them — see chat-context.ts for which
  // slice each situation gets.
  const batchNewestMs = Math.max(...batch.map((m) => m.createTime || 0));
  const contextUntilMs = batchNewestMs > 0 ? batchNewestMs : Date.now();
  const contextPlan = planChatContext({
    mode,
    chatId,
    ...(threadId ? { threadId } : {}),
    cursorMs: contextCursors.get(scope),
    hasSession: Boolean(sessions.getRaw(scope)?.sessionId),
    untilMs: contextUntilMs,
  });
  let chatContext: BridgePromptChatContext | undefined;
  if (contextPlan) {
    const contextOpts = {
      chatId,
      ownAppId: controls.profileConfig.accounts.app.id,
      excludeIds: new Set([...batchIds, ...quoteTargets]),
    };
    const fetched = await fetchChatContext(channel, contextPlan, contextOpts);
    log.info('chat-context', 'fetched', {
      scope,
      window: contextPlan.window,
      count: fetched.messages.length,
      truncated: fetched.truncated,
    });
    // The mention opened this topic: what it asks about is on the main
    // timeline just before it.
    const batchOldestMs = Math.min(...batch.map((m) => m.createTime || Number.POSITIVE_INFINITY));
    const leadInPlan = planTopicLeadIn({
      chatId,
      topicPlan: contextPlan,
      topicMessages: fetched.messages,
      batchOldestMs,
    });
    // That opener may be a quote-reply to a main-timeline message: a thread
    // root whose root_id / parent_id point outside the thread. For in-topic
    // messages that pointer is the topic root and is skipped as structure
    // (replyQuoteTargetForMessage), so recover it here as a real quote.
    if (leadInPlan) {
      for (const target of topicOpenerQuoteTargets(batch, fetched.listedIds)) {
        if (quoteTargets.includes(target) || batchIds.has(target)) continue;
        const q = await fetchQuotedContext(channel, target);
        if (!q) continue;
        quotes.push(q);
        quoteTargets.push(target);
        contextOpts.excludeIds.add(target);
        log.info('quote', 'fetched', {
          messageId: target,
          type: q.rawContentType,
          contentChars: q.content.length,
          topicOpener: true,
        });
      }
    }
    const leadIn = leadInPlan ? await fetchChatContext(channel, leadInPlan, contextOpts) : undefined;
    if (leadInPlan && leadIn) {
      log.info('chat-context', 'lead-in', { scope, count: leadIn.messages.length, truncated: leadIn.truncated });
    }
    const leadInMessages = leadIn?.messages ?? [];
    if (fetched.messages.length > 0 || leadInMessages.length > 0) {
      chatContext = {
        scope: contextPlan.container === 'thread' ? 'topic' : 'group',
        window: contextPlan.window,
        ...(fetched.truncated || leadIn?.truncated ? { truncated: true } : {}),
        ...(leadInMessages.length > 0 ? { leadIn: leadInMessages.map(toPromptContextMessage) } : {}),
        messages: fetched.messages.map(toPromptContextMessage),
      };
    }
  }

  // Detect a model switch since this scope's last run. When resuming an
  // existing conversation the transcript still claims the old model, so tell
  // the (now-switched) agent its model changed — otherwise it keeps echoing
  // the previously-announced model. Only fires when a prior model was seen
  // for this scope (never on the first run) and the selection actually
  // changed. `requestedModel` (the `--model` value, or undefined for default)
  // is reused below to log requested-vs-actual against the init event.
  const agentKind = controls.profileConfig.agentKind;
  // 按阶段切模型: a stage named by the messages (card click, kickoff, command)
  // or by the last answer runs this turn on its own model.
  const modelHome = modelCatalogHome(controls.profileConfig, deps.profileDir);
  const prevStage = stageStates.get(scope);
  const stage = pickTurnStage({
    prefs: controls.profileConfig.preferences,
    agentKind,
    modelHome,
    messages: batch,
    state: prevStage,
    backgroundWork: executor.hasBackgroundWork(scope),
    resumed: batch.some((m) => m.rawContentType === AUTO_RESUME_CONTENT_TYPE),
  });
  if (stage) log.info('session', 'stage', { scope, stage: stage.name, source: stage.source, model: stage.model });
  const modelPref = stage?.model ?? controls.profileConfig.preferences.model;
  const modelSelection = normalizeModelSelection(agentKind, modelPref, modelHome);
  const requestedModel = resolveModelArg(agentKind, modelPref, modelHome);
  const prevModel = lastRunModelByScope.get(scope);
  const modelSwitched = prevModel !== undefined && prevModel !== modelSelection;
  lastRunModelByScope.set(scope, modelSelection);
  const smartSession = getSmartSession(controls.cfg);
  // 自动切档 — off for a message of light commands (runs at `low` anyway,
  // and must not use up the level the last answer asked for) and while
  // `/effort` pins the conversation.
  const effortPrefs = controls.profileConfig.preferences;
  const currentTurnEffortMode = effortPrefs.currentTurnEffort ?? 'observe';
  const effortLevels = supportedEfforts(agentKind);
  const lightBatch = isLightEffortTurn(effortPrefs, batch.map((m) => m.content));
  const autoEffortOn =
    isAutoEffortEnabled(effortPrefs) && effortLevels.length > 0 && !lightBatch && !sessions.getEffort(scope);
  if (!autoEffortOn && !lightBatch) autoEfforts.delete(scope);
  // The level the last answer asked for — or, while a process still runs this
  // conversation's background work, the level it was started with: another one
  // would retire it, background tasks included.
  const autoState = autoEfforts.get(scope);
  const autoEffort = !autoEffortOn
    ? undefined
    : executor.hasBackgroundWork(scope)
      ? autoState?.ran
      : autoState?.next;
  const baseEffort = resolveEffortArg(agentKind, effortPrefForChat(effortPrefs, chatId));
  // A restricted chat fences every run there, the owner's included.
  const restrictedChat = controls.profileConfig.access.restrictedChats?.[chatId];
  const replyMode = getMessageReplyMode(controls.cfg);
  const instructions = [
    ...(replyMode === 'card' ? [CARD_TITLE_INSTRUCTION] : []),
    ...(restrictedChat ? [restrictedChatInstruction(restrictedChat)] : []),
    ...(modelSwitched
      ? [
          (stage
            ? `本轮进入「${stage.name}」阶段，模型切换为「${modelLabel(agentKind, modelPref, modelHome)}」。`
            : prevStage?.ran
              ? `本轮回到默认模型「${modelLabel(agentKind, modelPref, modelHome)}」。`
              : `用户刚把本会话使用的模型切换为「${modelLabel(agentKind, modelPref, modelHome)}」。`) +
            '之前的对话里可能提到别的模型,请以当前模型为准;若被问到你用的是什么模型,据此回答。',
        ]
      : []),
    ...(smartSession ? [SMART_SESSION_INSTRUCTION] : []),
    ...(autoEffortOn
      ? [autoEffortInstruction({
          levels: effortLevels,
          base: baseEffort,
          current: autoEffort ?? baseEffort,
          chooseCurrentTurn: currentTurnEffortMode === 'apply',
        })]
      : []),
  ];
  const extraInstructions = instructions.length > 0 ? instructions : undefined;

  // Changes to the bridge and the agent itself are the owner's alone: other
  // people's runs are told so and fenced off at the tool level.
  const ownerRun = isOwnerBatch(controls, batch, (m) => senderTypeOf(m) === 'bot');
  // Every sender is an admin (the owner counts): `senderIsAdmin`, and the
  // agent's long-term memory opens to the run.
  const adminRun =
    batch.length > 0 &&
    batch.every((m) => senderTypeOf(m) !== 'bot' && canRunAdminCommand(controls.profileConfig, controls, m.senderId).ok);
  // The real senders, for skill scripts (`LARK_REQUESTER_*`) and the tool broker.
  const runSenders = runRequester(
    batch,
    ownerRun,
    adminRun,
    chatId,
    chatGrantedSkills(controls.profileConfig.access, chatId),
  );
  // The chat's granted skills show in its index to everyone (AUTH-03).
  const runSkillAccess = chatSkillAccess(controls.profileConfig.access, chatId);
  // Memory and the skill index are read fresh on every run: `/memory add` in
  // the middle of a conversation has to take effect on the next message, not
  // the next restart.
  const builtKnowledge = knowledge
    ? await buildKnowledgeContext({
        store: knowledge,
        scopeId: scope,
        role: runSenders.role,
        ...(runSkillAccess ? { skillAccess: runSkillAccess } : {}),
      }).catch((err: unknown) => {
        log.warn('knowledge', 'build-failed', { scope, err: String(err) });
        return undefined;
      })
    : undefined;

  // Reading a bound skill (the bot meeting) opens a library's write window —
  // in the owner's runs only, so that is the only place it is announced.
  const readHook =
    ownerRun && knowledge && controls.knowledgeLibraries
      ? await armSkillReadHook(controls.knowledgeLibraries, knowledge, scope)
      : undefined;
  const knowledgeContext = withKnowledgeVersion(readHook ? builtKnowledge : withoutSkillWrite(builtKnowledge));
  // A resumed conversation that still holds this version gets a stub instead
  // (see startRunFlow); the snapshot keeps the full block readable for it.
  const knowledgeSnapshot =
    knowledgeContext && deps.knowledgeSnapshotDir
      ? await writeKnowledgeSnapshot(deps.knowledgeSnapshotDir, knowledgeContext)
      : undefined;
  const knowledgeSwap = knowledgeContext?.version
    ? {
        version: knowledgeContext.version,
        full: promptSection('bridge_knowledge', knowledgeContext),
        stub: promptSection('bridge_knowledge', knowledgeStub(knowledgeContext.version, knowledgeSnapshot)),
      }
    : undefined;
  // A guest Claude run under the OS sandbox (`access.guestSandbox`): its
  // shell cannot read credentials, so credentialed tools go through `bt`.
  const guestSandboxConfig = controls.profileConfig.access.guestSandbox;
  const sandboxRun =
    !ownerRun &&
    agentDescriptor(agentKind).guestOsSandbox === true &&
    guestSandboxConfig?.enabled === true &&
    (!guestSandboxConfig.chats || guestSandboxConfig.chats.includes(chatId)) &&
    Boolean(controls.toolBroker);
  const runInstructions = sandboxRun
    ? [
        ...(extraInstructions ?? []),
        guestSandboxInstruction(
          (guestSandboxConfig?.tools ?? []).filter((t) => adminRun || !t.adminOnly).map((t) => t.name),
        ),
      ]
    : extraInstructions;
  // 在办清单 (IM-05): per chat, so every topic of a group sees the same list.
  const worklist = await worklistForPrompt(deps.profileDir, chatId, (err) =>
    log.warn('worklist', 'read-failed', { chatId, err: String(err) }),
  );
  const prompt = buildPrompt(
    batch,
    attachments,
    quotes,
    chatContext,
    channel.botIdentity,
    runInstructions,
    knowledgeContext,
    ownerRun,
    adminRun,
    worklist,
  );
  log.info('prompt', 'built', {
    promptChars: prompt.length,
    quotes: quotes.length,
    chatContext: chatContext?.messages.length ?? 0,
    worklist: worklist?.items.length ?? 0,
    ...(modelSwitched ? { modelSwitchedTo: modelSelection } : {}),
  });

  // For topic groups: thread the reply so it lands in the same topic as the
  // user's message. Otherwise the SDK posts at top level and the user's
  // topic discussion breaks visually.
  const sendOpts = {
    replyTo: replyTargetOf(lastMsg),
    ...(controls.profileConfig.preferences.forceReplyInThread || (mode === 'topic' && threadId) ? { replyInThread: true } : {}),
  };
  log.info('flush', 'reply-target', {
    scope,
    mode,
    chatId,
    threadId,
    replyTo: sendOpts.replyTo,
    replyInThread: sendOpts.replyInThread === true,
  });

  const capability = agentCapability(controls.profileConfig);
  const accessDecision =
    capability.descriptor.ownerDmOnly && !ownerRun
      ? { ok: false, reason: 'owner-dm-only' as const }
      : firstMsg.chatType === 'p2p'
        ? canUseDm(controls.profileConfig, controls, firstMsg.senderId)
        : canUseGroup(controls.profileConfig, controls, firstMsg.chatId, firstMsg.senderId);
  const scopeContext: ScopeContext = {
    source: 'im',
    chatId,
    chatType: firstMsg.chatType === 'p2p' ? 'p2p' : 'group',
    actorId: firstMsg.senderId,
    ...(threadId ? { threadId } : {}),
  };
  // Agents that post the answer as its own reply (see AgentDescriptor.finalReply)
  // treat the progress stream as best-effort: its failures are logged, not fatal.
  const separateFinalReply = capability.descriptor.finalReply === 'separate';
  // An agent that streams its whole answer into the progress message opens it
  // as soon as the run starts. Waiting for visible text left runs that go
  // straight to tool calls (hidden when showToolCalls is off) with no card and
  // no stop button for a minute or more. Agents with a separate final reply
  // keep the lazy open: their final-only rounds would leave an empty
  // placeholder behind (see createLazyProgressStream). An eagerly opened
  // stream that ends with nothing to show is still recalled.
  const opensProgressEagerly = !separateFinalReply;
  // Assigned once the reply surface below is set up. A background turn only
  // arrives after this run's own reply, so it is always ready by then.
  let deliverBackgroundTurn: BackgroundTurnHandler | undefined;
  // With approvals on, a batch carrying anyone's words but an admin's is
  // gated: the agent may read freely, but each side-effecting step waits
  // for an admin.
  const requester = batch.find((m) => runNeedsApproval(controls.profileConfig, controls, m.senderId));
  const gate: GateContext | undefined = requester
    ? {
        actor: { id: requester.senderId, ...(requester.senderName ? { name: requester.senderName } : {}) },
        source: 'im',
        scopeId: scope,
        chatId,
        ...(threadId ? { threadId } : {}),
        originMessageId: replyTargetOf(lastMsg),
        where:
          mode === 'p2p'
            ? '私聊'
            : (controls.knownChats?.find((c) => c.id === chatId)?.name ?? '群聊'),
        agent: capability.agentId,
      }
    : undefined;
  // 会话智能压缩: an agent-requested close is consumed by this message either
  // way. Never rotate under a process this scope still keeps (its background
  // work would be cut off — and a fresh submit would reuse it anyway). A quote
  // points back into the old context, so it keeps the conversation — up to
  // hardIdleMinutes (decideRotation).
  const pendingRotation = pendingRotations.take(scope);
  const rotationBlocked = executor.hasLiveProcess(scope);
  // 长任务完成提醒 measures from here: queueing behind the concurrency cap is
  // waiting the requester does too.
  const runSubmittedAt = Date.now();
  // Someone else's run may only touch what the owner opened to others.
  const access = controls.profileConfig.access;
  // A restricted chat's own directory wins over /cd and the default.
  const restrictedCwd = restrictedChat ? restrictedChatWorkspace(restrictedChat) : undefined;
  const guestWorkspace = restrictedCwd ?? workspaces.cwdFor(scope) ?? controls.profileConfig.workspaces.default;
  const memberLookup = adminRun && !ownerRun ? brainMemberLookup() : undefined;
  const guestGuard = ownerRun
    ? undefined
    : ownerOnlyGuard({
        larkChannelHome: paths.appDir,
        guestRoots: access.guestRoots ?? [],
        guestReadOnlyRoots: [...(access.guestReadOnlyRoots ?? []), ...chatGrantedReadOnlyRoots(access, chatId)],
        deniedTools: access.guestDeniedTools ?? [],
        grantedTools: grantedToolsFor(access.guestToolGrants, batch, (m) => senderTypeOf(m) === 'bot'),
        deniedCommands: access.guestDeniedCommands ?? [],
        memoryWritable: adminRun,
        brainMemory: brainMemoryDirs(),
        ...(memberLookup ? { memberLookup } : {}),
        ...(guestWorkspace ? { workspace: guestWorkspace } : {}),
        ...(sandboxRun && controls.toolBroker
          ? { sandbox: guestRunSandbox(controls.toolBroker, access, runSenders, scope, agentKind) }
          : {}),
      });
  const runGuard = restrictedChat ? restrictedChatGuard(guestGuard, restrictedChat) : guestGuard;
  // Broker tools run outside the sandbox: hold their path arguments to what the sandbox reaches.
  const runSandbox = runGuard?.sandbox;
  if (runSandbox?.broker && controls.toolBroker) {
    controls.toolBroker.broker.fence(runSandbox.broker.caller, {
      allow: [...runSandbox.allowRead, ...runSandbox.allowWrite],
      deny: runSandbox.denyRead,
    });
  }
  // A process still serving this scope (background work) would be retired by
  // a different effort; the light rule is not worth killing that work for.
  const lightTurn = !rotationBlocked && lightBatch;
  const currentTurnEligible = autoEffortOn && !rotationBlocked && !stage &&
    batch.every((message) => message.rawContentType === 'text');
  const botMentionPrefix = channel.botIdentity?.name ? `@${channel.botIdentity.name} ` : undefined;
  const currentTurnRecommendation = currentTurnEligible
    ? recommendCurrentTurnEffort(
        batch.map(({ content }) => botMentionPrefix && content.startsWith(botMentionPrefix)
          ? content.slice(botMentionPrefix.length) : content),
        resourceItems.length > 0 || quoteTargets.length > 0 || quotes.length > 0,
      )
    : undefined;
  // Button payloads belong to the session that created the card.
  const handoff = batch.some((msg) => msg.rawContentType === 'card_action') ? undefined : agentHandoff;
  // Match participants and permissions without binding the history to CLI
  // settings. Snapshot the audience before awaiting this run's submission.
  const profile = controls.profileConfig;
  const audience = handoff && digestCanonical({
    appId: profile.accounts.app.id,
    tenant: profile.accounts.app.tenant,
    scope: scopeContext,
    participants: [...new Set(batch.map((msg) => `${msg.senderId}:${senderTypeOf(msg) ?? ''}`))].sort(),
    ownerRun,
    adminRun,
    access: profile.access,
    approvals: profile.approvals,
    attachments: profile.attachments,
    gated: Boolean(gate),
  });
  const audienceFor = (policy: RunPolicyAllow) => digestCanonical({
    audience,
    cwd: policy.cwdRealpath,
    accessMode: policy.accessMode,
    permissionMode: policy.permissionMode,
  });
  const flow = await startRunFlow({
    scopeId: scope,
    scope: scopeContext,
    prompt,
    attachments: attachments.map(toPolicyAttachment),
    access: accessDecision,
    capability,
    profileConfig: controls.profileConfig,
    profileDir: deps.profileDir,
    sessions,
    sessionCatalog,
    workspaces,
    executor,
    now: Date.now(),
    sessionGone: (handle, cwd) => agentSessionGone(controls.profileConfig, handle, cwd),
    stopGraceMs: getAgentStopGraceMs(controls.cfg),
    ...(runGuard ? { guard: runGuard } : {}),
    requester: runSenders,
    ...(restrictedCwd ? { cwd: restrictedCwd } : {}),
    ...(lightTurn ? { lightTurn } : {}),
    ...(autoEffort ? { autoEffort } : {}),
    ...(currentTurnEligible ? { currentTurnEffort: {
      mode: currentTurnEffortMode,
      ...(currentTurnRecommendation && (currentTurnRecommendation === 'follow-up' || effortLevels.includes(currentTurnRecommendation))
        ? { recommendation: currentTurnRecommendation } : {}),
      ...(autoState?.previous ? { previous: autoState.previous } : {}),
    } } : {}),
    ...(stage ? { stage } : {}),
    ...(readHook ? { readHook } : {}),
    ...(knowledgeSwap ? { knowledge: knowledgeSwap } : {}),
    ...(handoff ? {
      agentHandoff: async (policy, resumeFrom) => {
        const shared = handoff.prompt(scope, audienceFor(policy), agentKind, resumeFrom);
        if (shared || resumeFrom || handoff.hasScope(scope) || !deps.profileDir || !ownerRun || restrictedChat) return shared;
        return legacyAgentHandoff({
          profileDir: deps.profileDir, profile, scopeId: scope, scope: scopeContext, policy,
        });
      },
    } : {}),
    ...(smartSession
      ? {
          compactWindowTokens: smartSession.compactWindowTokens,
          ...(rotationBlocked
            ? {}
            : {
                rotation: {
                  settings: smartSession,
                  ...(pendingRotation ? { pending: pendingRotation } : {}),
                  ...(quotes.length > 0 ? { quoted: true } : {}),
                  probe: (handle: string, cwd: string) => probeAgentSession(controls.profileConfig, handle, cwd),
                },
              }),
        }
      : {}),
    ...(firstMsg.senderName ? { actorName: firstMsg.senderName } : {}),
    ...(gate ? { gate } : {}),
    onBackgroundTurn: (turn) => deliverBackgroundTurn?.(turn) ?? Promise.resolve(),
    observability: {
      profile: controls.profile,
      agent: capability.agentId,
      source: 'im',
      stage: 'submit',
    },
  }).catch((err: unknown) => {
    if (!(err instanceof SpawnFailed)) throw err;
    return err;
  });
  if (flow instanceof SpawnFailed) {
    log.fail('run-flow', flow, { scope, code: flow.code });
    if (batch.every((msg) => deps.recalled?.has(msg.messageId))) return;
    // Diagnostics can include private paths, arguments and stderr.
    const markdown = flow.code === 'agent-version-check-timeout'
      ? '启动前的版本检查超时，自动重试一次后仍未通过。任务未执行，请稍后重发。'
      : '任务启动失败，请稍后重试。如果仍然失败，请联系管理员检查本机程序。';
    await channel.send(chatId, { markdown }, sendOpts);
    return;
  }
  if (!flow.ok) {
    if (flow.rejectReason.code === 'reconnect-in-progress' && deps.requeueAfterPause?.()) return;
    log.info('run-flow', 'rejected', { scope, code: flow.rejectReason.code });
    log.warn('policy', 'denied', {
      scope,
      source: 'im',
      code: flow.rejectReason.code,
    });
    await channel.send(chatId, { markdown: flow.rejectReason.userVisible }, sendOpts);
    return;
  }

  const { execution, cwdRealpath: cwd } = flow;
  if (handoff && !batch.some((msg) => deps.recalled?.has(msg.messageId))) {
    handoff.begin(scope, {
      runId: execution.runId,
      agent: agentKind,
      audience: audienceFor(flow.policy),
      messageIds: batch.map((msg) => msg.messageId),
      request: extractUserInputText(prompt),
    });
  }
  // The asked-for level is spent; what this turn ran at is kept for a turn
  // that arrives while its background work is still running.
  if (autoEffortOn) autoEfforts.set(scope, {
    ...(flow.effort ? { previous: flow.effort } : {}),
    ...(flow.effortSource === 'auto' && flow.effort ? { ran: flow.effort } : {}),
  });
  // Likewise the stage: spent, but kept as the one this turn ran in.
  if (stage) stageStates.set(scope, { ran: stage.name });
  else stageStates.delete(scope);
  // A reused app-server/Claude process need not emit another system event, so
  // touch the existing resume pointers on every accepted turn.
  const acceptedAt = Date.now();
  sessions.touch(scope, acceptedAt);
  sessionCatalog?.touchScope(scope, acceptedAt);
  // Written before the first token so a hard kill at any point after this
  // leaves a trace the next process can act on.
  const chatName = mode === 'p2p' ? undefined : controls.knownChats?.find(c => c.id === chatId)?.name;
  runs?.start({
    runId: execution.runId,
    agentKind,
    scope,
    chatId,
    originMessageId: replyTargetOf(lastMsg),
    ...(threadId ? { threadId } : {}),
    promptPreview: mediaPlaceholders(lastMsg.content ?? ''),
    chatType: mode === 'p2p' ? 'p2p' : 'group',
    ...(chatName ? { chatName } : {}),
    actorId: firstMsg.senderId,
    ...(firstMsg.senderName ? { actorName: firstMsg.senderName } : {}),
    startedAt: Date.now(),
    // Only the owner's runs are picked up again unasked (task-ledger.ts).
    ...(ownerRun
      ? {
          resumeAs: {
            senderId: lastMsg.senderId,
            ...(lastMsg.senderName ? { senderName: lastMsg.senderName } : {}),
            chatType: resumeChatType(lastMsg, mode),
          },
        }
      : {}),
  });
  activePolicyFingerprints.set(scope, flow.policy.policyFingerprint);
  // The agent now holds everything up to this batch; the next run catches up
  // from here. p2p scopes never read it back, so they don't keep one.
  if (mode !== 'p2p') contextCursors.advance(scope, contextUntilMs);
  const handle = execution.handle;
  const supplementTarget = {
    originIds: new Set(batch.map((m) => m.messageId)),
    replyIds: new Set<string>(),
    initiators: new Set(batch.map((m) => m.senderId)),
  };
  handle.supplement = supplementTarget;
  if (deps.activeRuns && deps.recalled) {
    // Recalled while this batch was being prepared (context, pool slot).
    for (const outcome of settleEarlyRecalls(scope, handle, { activeRuns: deps.activeRuns, recalled: deps.recalled })) {
      log.info('recall', outcome.action, { scope, early: true });
    }
  }
  handle.onLedger = (ledger) => {
    runs?.annotate(execution.runId, { ledger });
    if (mode === 'p2p') handoff?.update(scope, execution.runId, { status: 'running', ledger });
    void deps.scopeLedgers?.remember(scope, ledger);
  };
  // Most turns of a long task don't repeat the ledger line; without one, a
  // shutdown halfway could not resume the task. Inherit the scope's ledger
  // until (unless) this run announces its own.
  let ledgerInheritance: Promise<void> | undefined;
  if (deps.scopeLedgers) {
    const scopeLedgers = deps.scopeLedgers;
    const taskListLedgers = deps.taskListLedgers;
    ledgerInheritance = inheritLedger({
      rotated: flow.rotated?.ledger,
      remembered: scopeLedgers.get(scope),
      ...(taskListLedgers ? { taskList: () => taskListLedgers(scope) } : {}),
    })
      .then((found) => {
        if (!found || handle.ledger) return;
        handle.ledger = found.ledger;
        handle.ledgerInherited = true;
        log.info('agent', 'task-ledger-inherited', { scope, ledger: found.ledger, source: found.source });
        handle.onLedger?.(found.ledger);
      })
      .catch((err) => log.warn('agent', 'task-ledger-inherit-failed', { scope, err: String(err) }));
  }
  for (const id of supplementTarget.initiators) handle.initiators?.add(id);
  const eventStream = execution.subscribe();
  if (flow.resumeFrom) {
    log.info('session', 'resume', { sessionId: flow.resumeFrom, cwd });
  } else {
    log.info('session', 'fresh', { cwd });
  }
  if (flow.rotated) {
    log.info('session', 'rotated', {
      scope,
      reason: flow.rotated.reason,
      ...(flow.rotated.idleMinutes !== undefined ? { idleMinutes: flow.rotated.idleMinutes } : {}),
      ...(flow.rotated.contextTokens !== undefined ? { contextTokens: flow.rotated.contextTokens } : {}),
    });
  }
  // The conversation this run lands in — what an `[[NEW_SESSION]]` at its end closes.
  const sessionHandleKey = capability.descriptor.sessionHandle;
  let conversationHandle = flow.resumeFrom;
  const recordSession = (evt: AgentEvent): void => {
    if (evt.type === 'system' && evt[sessionHandleKey]) conversationHandle = evt[sessionHandleKey];
    recordRunSessionEvent({
      scopeId: scope,
      sessions,
      sessionCatalog,
      capability,
      policy: flow.policy,
      event: evt,
    });
    if (evt.type === 'system' && evt.sessionId) {
      log.info('session', 'set', { sessionId: evt.sessionId });
    }
    if (evt.type === 'usage' && cardRenderOptions.meta) {
      cardRenderOptions.meta.usage = usageLineOf([evt]);
    }
    // Ground truth for "which model is actually running": claude reports the
    // model it loaded in its init event. Logging requested-vs-actual reveals
    // whether the --model pin took effect or claude silently fell back (e.g.
    // an id this claude build/account doesn't recognize).
    if (evt.type === 'system' && evt.model) {
      log.info('session', 'model', {
        requested: requestedModel ?? 'default',
        actual: evt.model,
      });
      // Same ground truth for the reader: the byline shows the concrete model
      // (e.g. Opus 5.5) instead of only the "always latest" alias picked in /config.
      if (cardRenderOptions.meta) {
        cardRenderOptions.meta.model = resolvedModelLabel(agentKind, modelPref, evt.model, modelHome);
      }
    }
    if (evt.type === 'system' && evt.threadId) {
      log.info('session', 'set-thread', { threadId: evt.threadId });
    }
  };

  // Resolve idle-timeout for this run: scope override (on SessionEntry) wins
  // over global default (preferences). 0 / undefined = no watchdog.
  const scopeOverride = sessions.getIdleTimeoutMinutes(scope);
  const idleTimeoutMs =
    scopeOverride !== undefined
      ? scopeOverride > 0
        ? scopeOverride * 60_000
        : undefined
      : getRunIdleTimeoutMs(controls.cfg);
  if (idleTimeoutMs) {
    log.info('flush', 'idle-watchdog', { idleTimeoutMs });
  }

  log.info('flush', 'reply-mode', { mode: replyMode });
  const cotMessages = getCotMessages(controls.cfg);
  const cotEnabled = cotMessages !== 'off';

  // Re-read prefs on every flush so toggling /config mid-stream takes
  // effect immediately. Cheap object lookups, no allocation when on.
  // The thinking panel is process detail too, so it follows `showToolCalls`:
  // someone who turned tool calls off wants the answer, not the reasoning that
  // led to it. Only card mode renders it — `renderText` never did.
  // Marker-only answers ([[NO_REPLY]]) are stripped first, for every pref
  // combination: the run already delivered its result (e.g. a skill-posted card).
  // So is a trailing `[[NEW_SESSION…]]`, read from `lastRawState` (the answer as
  // the agent wrote it) once the run is over.
  let lastRawState: RunState | undefined;
  // A task the plan quota stops is resumed by the bridge once the quota resets
  // (see AutoResumer) — unless resuming already failed MAX_AUTO_RESUMES times
  // in a row. The paused card says which of the two will happen.
  const resumedRun = batch.some((m) => m.rawContentType === AUTO_RESUME_CONTENT_TYPE);
  const resumeAttempt = autoResumer?.nextAttempt(scope, resumedRun) ?? 1;
  const canAutoResume = Boolean(autoResumer) && resumeAttempt <= MAX_AUTO_RESUMES;
  const withAutoResume = (state: RunState): RunState =>
    canAutoResume && state.terminal === 'paused' && state.limit
      ? { ...state, limit: { ...state.limit, autoResumeAt: resumeAtFor(state.limit) } }
      : state;
  // English progress notes in a Chinese conversation are hidden (see the
  // helper); the conversation's language is read off what the caller wrote.
  const locale = detectLocale(batch.map((m) => m.content));
  const filterForPrefs = (raw: RunState): RunState => {
    lastRawState = raw;
    const state = withAutoResume(withoutOffLocaleProgress(stripControlMarkers(raw), locale));
    if (getShowToolCalls(controls.cfg)) return state;
    return {
      ...state,
      blocks: state.blocks.filter((b) => b.kind !== 'tool'),
      reasoning: { content: '', active: false },
    };
  };
  const configuredTheme = replyMode === 'card'
    ? await readProfileCardTheme(controls.configPath, controls.profile).catch(() => undefined)
    : undefined;
  const cardRenderOptions: RunCardRenderOptions = {
    theme: configuredTheme ?? getCardTheme(controls.cfg.preferences?.cardTheme),
    meta: {
      title: locale === 'zh' ? '任务回复' : 'Task reply',
      agent: capability.agentId,
      model: modelLabel(agentKind, modelPref, modelHome),
      ...(stage ? { stage: stage.name } : {}),
      ...(flow.effort ? { effort: flow.effort } : {}),
      ...(flow.effortSource ? { effortSource: flow.effortSource } : {}),
      provider: capability.descriptor.provider,
      ...(flow.rotated ? { notice: rotationNotice(flow.rotated) } : {}),
    },
    ...(controls.codeSnippets ? { copyCode: (code: string) => controls.codeSnippets!.put(code) } : {}),
    ...(callbackAuth
      ? {
          signCallback: (action: string) =>
            callbackAuth.sign({
              runId: execution.runId,
              scope,
              chatId,
              operatorOpenId: operatorForAction(action, firstMsg.senderId),
              action,
              policyFingerprint: flow.policy.policyFingerprint,
              ttlMs: 24 * 60 * 60 * 1000,
            }),
        }
      : {}),
  };
  // The byline only shows on the final card, long after this lookup settles,
  // so resolve the paying account in the background instead of delaying the run.
  void agentAccountName(controls.profileConfig).then((sponsor) => {
    if (cardRenderOptions.meta) cardRenderOptions.meta.sponsor = sponsor;
  });
  void readBrainVersion(controls.profileConfig).then((brain) => {
    if (cardRenderOptions.meta && brain) cardRenderOptions.meta.brain = brain;
  });

  // Set once a background turn of this run was stopped by the quota.
  let backgroundPaused = false;
  // Turns the agent runs on its own after this reply (a background task it
  // started reported back) go out as a follow-up reply to the same message.
  deliverBackgroundTurn = async (turn) => {
    // How the turn itself ended — `paused` when the quota refused it. Such a
    // turn is resumed like a paused user turn; claiming it before the send
    // keeps this run's own `done` (in `finally` below) from cancelling it.
    const ended = turn.kind === 'turn' ? turn.events.reduce(reduce, initialState) : undefined;
    if (ended?.terminal === 'paused') backgroundPaused = true;
    deps.quotaHold?.observe(ended?.terminal, ended?.limit);
    const state = backgroundTurnState(turn, filterForPrefs);
    let sent: { messageId: string; card: object } | undefined;
    try {
      if (!state) return;
      // The follow-up's byline reports the background turn's own consumption.
      const usage = turn.kind === 'turn' ? usageLineOf(turn.events) : undefined;
      sent = await sendFinalReply({
        channel,
        chatId,
        scope,
        state: separateFinalReply ? finalAnswerOnlyState(state) : state,
        replyMode,
        sendOpts,
        cardRenderOptions: cardRenderOptions.meta
          ? { ...cardRenderOptions, meta: { ...cardRenderOptions.meta, usage } }
          : cardRenderOptions,
      });
    } finally {
      const backgroundReply = answerTextOf(state);
      if (handoff && backgroundReply && (mode === 'p2p' || sent)) {
        handoff.update(scope, execution.runId, { backgroundReply });
      }
      if (autoResumer && (ended?.terminal === 'paused' || ended?.terminal === 'done')) {
        scheduleAutoResume({
          autoResumer,
          channel,
          scope,
          chatId,
          mode,
          ...(threadId ? { threadId } : {}),
          sendOpts,
          lastMsg,
          handle,
          terminal: ended.terminal,
          finalState: ended,
          pausedCard: ended.terminal === 'paused' ? sent : undefined,
          canAutoResume,
          resumeAttempt,
          ownerRun,
        });
      }
    }
  };

  // Add a "Typing" reaction to the triggering message as an instant ack that
  // the bot noticed it, never letting that outbound API call block agent
  // event draining. Card mode's own footer ("🧠 正在思考…") already gives this
  // feedback *inside* the card, but the reaction is what shows up in the bare
  // chat message list — useful when scrolling back, or for onlookers who
  // haven't opened the card. COT mode posts its own separate bubble, so it
  // stays excluded.
  const reactionPromise = cotEnabled ? undefined : addWorkingReaction(channel, lastMsg.messageId);

  // Captured from whichever branch below actually runs, so the `finally`
  // block can decide whether to mark the triggering message "answered"
  // without needing to know which reply mode produced the run.
  let runTerminal: Terminal | undefined;
  // Whether the answer went out as a message of its own (which pushes), as
  // opposed to landing in the progress card that was created at the start.
  let answerIsNewMessage = false;
  // The paused card, for the auto-resume to note that the task went on.
  let pausedCard: { messageId: string; card: object } | undefined;

  try {
    if (cotEnabled) {
      const cotPublisher = new CotPublisher({
        client: cotClient,
        chatId,
        // The CoT bubble follows this origin message's thread. In a topic the
        // triggering message is itself in-topic, so the bubble lands in the
        // topic; message_cot has no thread_id receive type, so origin is the
        // only lever we have (see CotClient.create).
        originMessageId: replyTargetOf(lastMsg),
        runId: execution.runId,
        scope,
        inputPreview: lastMsg.content,
      });
      await cotPublisher.start();
      if (!cotPublisher.disabled) {
        const cotDone = consumeCotEvents(execution.subscribe(), cotPublisher, {
          detail: cotMessages,
        });
        const finalState = await processAgentStream(
          handle,
          eventStream,
          scope,
          idleTimeoutMs,
          recordSession,
          async () => {},
        );
        await cotDone;
        runTerminal = finalState.terminal;
        if (cotPublisher.degradedReason) {
          await sendCotDegradedNotice({
            channel,
            chatId,
            scope,
            sendOpts,
            reason: cotPublisher.degradedReason,
          });
        }
        answerIsNewMessage = true;
        await sendFinalReply({
          channel,
          chatId,
          scope,
          state: finalAnswerOnlyState(stripControlMarkers((lastRawState = finalState))),
          replyMode,
          sendOpts,
          cardRenderOptions,
        });
        return;
      }
      log.warn('cot', 'fallback-existing-reply', { reason: 'create-disabled' });
    }

    if (replyMode === 'card') {
      let latestState: RunState = initialState;
      let producerStarted = false;
      let cardCtrl:
        | { update(next: object | ((current: object) => object)): Promise<void>; readonly messageId?: string }
        | undefined;
      // Whether the last card rendered had to cut the answer to fit.
      let cardTrimmed = false;
      let lastLiveCard: object | undefined;
      // The "card is stuck" notice, taken back if the card starts updating again.
      let brokenNotice: Promise<string | undefined> | undefined;
      const cardHealth = new CardPatchHealth(
        (code) => {
          brokenNotice = channel
            .send(chatId, { markdown: cardBrokenNotice(code) }, sendOpts)
            .then((result) => result.messageId)
            .catch((err) => {
              log.fail('stream', err, { step: 'card-broken-notice' });
              return undefined;
            });
        },
        {
          onRecovered: () => {
            const notice = brokenNotice;
            brokenNotice = undefined;
            void notice?.then(async (messageId) => {
              if (!messageId) return;
              try {
                await channel.recallMessage(messageId);
              } catch (err) {
                log.fail('stream', err, { step: 'card-broken-notice-recall' });
              }
            });
          },
        },
      );
      // The card as the user should see it now: live clock while running,
      // shrunk to fit Feishu's size limit (see fitCardToBudget).
      const renderLiveCard = (state: RunState): object => {
        const options: RunCardRenderOptions =
          state.terminal === 'running'
            ? { ...cardRenderOptions, activity: runActivity(handle, state) }
            : cardRenderOptions;
        const fitted = fitCardToBudget(filterForPrefs(state), (s) => renderCard(s, options));
        cardTrimmed = fitted.trimmed;
        lastLiveCard = fitted.card;
        return fitted.card;
      };
      const progress = createLazyProgressStream(scope, replyMode, () =>
        channel.stream(
          chatId,
          {
            card: {
              initial: renderCard(initialState, cardRenderOptions),
              producer: async (ctrl) => {
                producerStarted = true;
                if (progress.abandoned()) return;
                cardCtrl = ctrl;
                instrumentCardPatches(ctrl, cardHealth);
                if (ctrl.messageId) supplementTarget.replyIds.add(ctrl.messageId);
                await ctrl.update(renderLiveCard(latestState));
                await renderDone;
              },
            },
          },
          sendOpts,
        ),
      );
      if (opensProgressEagerly) progress.ensureOpen();
      const renderDone = processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        async (state) => {
          latestState = state;
          if (shouldOpenProgressStream(filterForPrefs(state))) progress.ensureOpen();
          if (cardCtrl) {
            await cardCtrl.update(renderLiveCard(state));
          }
        },
      );
      // Keep the clock ticking while the agent is quiet. Only touches a card
      // that is still running, so it can never overwrite the final one.
      const heartbeat = setInterval(() => {
        if (cardCtrl && latestState.terminal === 'running') {
          void cardCtrl.update(renderLiveCard(latestState));
        }
      }, CARD_HEARTBEAT_MS);
      heartbeat.unref?.();
      try {
        await awaitRenderAwareStream({
          mode: replyMode,
          progress,
          renderDone,
          producerStarted: () => producerStarted,
          fallback: async (state) => {
            if (separateFinalReply) return;
            if (renderText(filterForPrefs(state)).trim() === '') return;
            const fitted = fitCardToBudget(filterForPrefs(state), (s) =>
              renderCard(s, cardRenderOptions),
            );
            await channel.send(chatId, { card: fitted.card }, sendOpts);
            if (fitted.trimmed) {
              await sendAnswerOutsideCard({
                channel,
                chatId,
                scope,
                sendOpts,
                reason: 'too-long',
                state: filterForPrefs(state),
              });
            }
          },
          rescue: separateFinalReply
            ? undefined
            : (state) =>
                rescueCardReply({
                  channel,
                  chatId,
                  scope,
                  sendOpts,
                  cardRenderOptions,
                  streamedMessageId: cardCtrl?.messageId,
                  state: filterForPrefs(state),
                }),
        });
      } catch (err) {
        if (!separateFinalReply) throw err;
        log.fail('stream', err, { mode: replyMode, step: 'progress-stream' });
      } finally {
        clearInterval(heartbeat);
      }
      await recallIfEmptyStreamedReply(channel, progress, filterForPrefs(latestState), scope);
      if (separateFinalReply) {
        answerIsNewMessage = true;
        await sendFinalReply({
          channel,
          chatId,
          scope,
          state: finalReplyState(progress, filterForPrefs(latestState)),
          replyMode,
          sendOpts,
          cardRenderOptions,
        });
      } else if (progress.opened() && !progress.abandoned()) {
        // The card is the reply. If it doesn't hold the whole answer — its
        // last update was rejected, or the answer outgrew it — get the answer
        // out some other way so it is never lost. A stream still finishing
        // past the terminal grace window is checked once it settles.
        const checkCardDelivery = async (): Promise<void> => {
          const finalState = filterForPrefs(latestState);
          if (cardHealth.lastFailed) {
            log.warn('stream', 'card-final-update-failed', {
              scope,
              code: cardHealth.lastErrorCode ?? null,
            });
            await runFallbackReply(
              replyMode,
              finalState,
              (state) =>
                rescueCardReply({
                  channel,
                  chatId,
                  scope,
                  sendOpts,
                  cardRenderOptions,
                  streamedMessageId: cardCtrl?.messageId,
                  state,
                }),
              'rescue',
            );
          } else if (cardTrimmed) {
            await sendAnswerOutsideCard({
              channel,
              chatId,
              scope,
              sendOpts,
              reason: 'too-long',
              state: finalState,
            });
          }
        };
        const streamSettled = progress.settled.then(
          () => true,
          () => true,
        );
        const settledInTime = await Promise.race([
          streamSettled,
          delay(STREAM_TERMINAL_GRACE_MS).then(() => false),
        ]);
        if (settledInTime) await checkCardDelivery();
        else void streamSettled.then(checkCardDelivery);
      }
      runTerminal = latestState.terminal;
      if (runTerminal === 'paused' && cardCtrl?.messageId && lastLiveCard) {
        pausedCard = { messageId: cardCtrl.messageId, card: lastLiveCard };
      }
    } else if (replyMode === 'markdown') {
      let latestState: RunState = initialState;
      let producerStarted = false;
      let markdownCtrl: { setContent(markdown: string): Promise<void> } | undefined;
      const progress = createLazyProgressStream(scope, replyMode, () =>
        channel.stream(
          chatId,
          {
            markdown: async (ctrl) => {
              producerStarted = true;
              if (progress.abandoned()) return;
              markdownCtrl = ctrl;
              supplementTarget.replyIds.add(ctrl.messageId);
              await ctrl.setContent(renderText(filterForPrefs(latestState)));
              await renderDone;
            },
          },
          sendOpts,
        ),
      );
      if (opensProgressEagerly) progress.ensureOpen();
      const renderDone = processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        async (state) => {
          latestState = state;
          if (shouldOpenProgressStream(filterForPrefs(state))) progress.ensureOpen();
          if (markdownCtrl) {
            await markdownCtrl.setContent(renderText(filterForPrefs(state)));
          }
        },
      );
      try {
        await awaitRenderAwareStream({
          mode: replyMode,
          progress,
          renderDone,
          producerStarted: () => producerStarted,
          fallback: async (state) => {
            if (separateFinalReply) return;
            const body = renderText(filterForPrefs(state));
            if (body.trim()) {
              await channel.send(chatId, { markdown: body }, sendOpts);
            }
          },
          rescue: separateFinalReply
            ? undefined
            : async (state) => {
                const body = renderText(finalAnswerOnlyState(filterForPrefs(state)));
                if (!body.trim()) return;
                const result = await channel.send(chatId, { markdown: body }, sendOpts);
                requireMessageReceipt(result, 'markdown');
                log.info('outbound', 'rescue-sent', { scope, via: 'markdown', messageId: result.messageId });
              },
        });
      } catch (err) {
        if (!separateFinalReply) throw err;
        log.fail('stream', err, { mode: replyMode, step: 'progress-stream' });
      }
      await recallIfEmptyStreamedReply(channel, progress, filterForPrefs(latestState), scope);
      if (separateFinalReply) {
        answerIsNewMessage = true;
        await sendFinalReply({
          channel,
          chatId,
          scope,
          state: finalReplyState(progress, filterForPrefs(latestState)),
          replyMode,
          sendOpts,
          cardRenderOptions,
        });
      }
      runTerminal = latestState.terminal;
    } else {
      // text mode: drain the agent stream without sending anything during
      // the run, then post the final rendered text once as a plain markdown
      // (msg_type=post) message — no card, no streaming, no typewriter.
      const finalState = await processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        async () => {},
      );
      answerIsNewMessage = true;
      await sendFinalReply({
        channel,
        chatId,
        scope,
        state:
          separateFinalReply
            ? finalAnswerOnlyState(filterForPrefs(finalState))
            : filterForPrefs(finalState),
        replyMode,
        sendOpts,
        cardRenderOptions,
      });
      runTerminal = finalState.terminal;
    }
  } catch (err) {
    log.fail('stream', err);
  } finally {
    if (handoff) {
      const state = lastRawState && stripControlMarkers(lastRawState);
      // A group session itself can be used by other members later. Only carry
      // answer text that was sent to that group, along with visible ledger links.
      const privateChat = mode === 'p2p';
      const answer = privateChat || runTerminal ? answerTextOf(state) : undefined;
      const tools = privateChat ? state?.blocks.flatMap((block) =>
        block.kind === 'tool' && block.tool.status === 'done' ? [block.tool.name] : [],
      ) : undefined;
      handoff.update(scope, execution.runId, {
        answer,
        ledger: privateChat ? handle.ledger : answer ? findLedger(answer) : undefined,
        status: runTerminal ?? state?.terminal ?? 'error',
        handle: conversationHandle,
        tools: tools?.slice(-5),
      });
    }
    runs?.finish(execution.runId);
    activePolicyFingerprints.delete(scope);
    scheduleWorkingReactionCleanup(channel, lastMsg.messageId, reactionPromise);
    if (runTerminal === 'done') void addDoneReaction(channel, lastMsg.messageId);
    const longRunNotice = planLongRunNotice({
      thresholdMs: getLongRunNoticeMs(controls.cfg),
      elapsedMs: Date.now() - runSubmittedAt,
      terminal: runTerminal,
      p2p: mode === 'p2p',
      answerIsNewMessage,
      requesters: humanRequesters(batch),
    });
    if (longRunNotice) void sendLongRunNotice(channel, chatId, longRunNotice, sendOpts, scope);
    // A background turn may already have been stopped by the quota and
    // scheduled its resume; this run's own `done` must not cancel that.
    // A run cut right after it started may not have looked up its ledger yet.
    await ledgerInheritance;
    deps.quotaHold?.observe(runTerminal, lastRawState?.limit);
    if (autoResumer && !backgroundPaused) {
      scheduleAutoResume({
        autoResumer,
        channel,
        scope,
        chatId,
        mode,
        ...(threadId ? { threadId } : {}),
        sendOpts,
        lastMsg,
        handle,
        terminal: runTerminal,
        finalState: lastRawState,
        pausedCard,
        canAutoResume,
        resumeAttempt,
        ownerRun,
      });
    }
    if (runTerminal === 'done') {
      const next = stageRequest(answerTextOf(lastRawState));
      if (next && stageSpec(controls.profileConfig.preferences, agentKind, next, modelHome)) {
        stageStates.set(scope, { ...stageStates.get(scope), next });
        log.info('session', 'stage-request', { scope, stage: next });
      }
    }
    if (autoEffortOn && runTerminal === 'done') {
      const next = effortRequest(answerTextOf(lastRawState), effortLevels);
      if (next) {
        autoEfforts.set(scope, { ...autoEfforts.get(scope), next });
        log.info('session', 'auto-effort', { scope, effort: next });
      }
    }
    if (smartSession && runTerminal === 'done') {
      const request = newSessionRequest(stripEffortMarker(answerTextOf(lastRawState) ?? ''));
      if (request) {
        pendingRotations.set(scope, { ...request, ...(conversationHandle ? { handle: conversationHandle } : {}) });
        log.info('session', 'rotation-requested', { scope, hasSummary: Boolean(request.summary) });
      }
    }
  }
}

/**
 * After a run: plan its auto-resume, or drop one that is no longer wanted.
 *
 * - Paused for quota: resume once the quota resets (until MAX_AUTO_RESUMES).
 * - Killed from outside, or cut by a shutdown, halfway through an owner's
 *   task that keeps a ledger: pick it up again from the ledger.
 * - Finished normally: the quota is back and someone is steering this chat
 *   again; resuming on top of that would repeat work.
 */
function scheduleAutoResume(input: {
  autoResumer: AutoResumer;
  channel: LarkChannel;
  scope: string;
  chatId: string;
  mode: ChatMode;
  threadId?: string;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  lastMsg: NormalizedMessage;
  handle: RunHandle;
  terminal: Terminal | undefined;
  finalState: RunState | undefined;
  pausedCard: { messageId: string; card: object } | undefined;
  canAutoResume: boolean;
  resumeAttempt: number;
  ownerRun: boolean;
}): void {
  const { autoResumer, scope, lastMsg, terminal, resumeAttempt } = input;
  const base = {
    scope,
    chatId: input.chatId,
    chatType: resumeChatType(lastMsg, input.mode),
    ...(input.threadId ? { threadId: input.threadId } : {}),
    senderId: lastMsg.senderId,
    ...(lastMsg.senderName ? { senderName: lastMsg.senderName } : {}),
    originMessageId: lastMsg.messageId,
    attempt: resumeAttempt,
    createdAt: Date.now(),
  };
  const limit = input.finalState?.limit;
  if (terminal === 'paused') {
    if (!limit || !input.canAutoResume) {
      log.warn('auto-resume', 'gave-up', { scope, attempts: resumeAttempt - 1 });
      return;
    }
    void autoResumer.schedule({
      ...base,
      ...(input.pausedCard
        ? { cardMessageId: input.pausedCard.messageId, card: input.pausedCard.card }
        : {}),
      resumeAt: resumeAtFor(limit),
      ...(limit.limitType ? { limitType: limit.limitType } : {}),
      ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
      kind: 'quota',
    });
    return;
  }
  if (terminal === 'done') {
    void autoResumer.cancel(scope, 'run-completed');
    return;
  }
  // The model's API could not be reached: note where the task stopped and go
  // on once the network is back. Anyone's task, not just the owner's — it is
  // the run they asked for, never finished; access is checked again on resume.
  if (terminal === 'error' && isNetworkFailure(input.finalState?.errorCause, input.finalState?.errorMsg)) {
    if (scope.startsWith('cron:')) return;
    if (resumeAttempt > MAX_NETWORK_RESUMES) {
      log.warn('auto-resume', 'network-gave-up', { scope, attempts: resumeAttempt - 1 });
      return;
    }
    void autoResumer.schedule({
      ...base,
      resumeAt: Date.now() + NETWORK_PROBE_INTERVAL_MS,
      kind: 'network',
      ...(input.handle.ledger ? { ledger: input.handle.ledger } : {}),
    });
    const text =
      '⏸ 连不上模型服务（网络断开），任务停在这里，断点已记下。网络恢复后自动接着做' +
      `（每分钟检查一次，最多等 ${NETWORK_GIVE_UP_MS / 3_600_000} 小时）；发 \`/stop\` 可以取消。`;
    void input.channel
      .send(input.chatId, { markdown: text }, input.sendOpts)
      .catch((err) => log.fail('auto-resume', err, { step: 'network-notice' }));
    return;
  }
  const killed = terminal === 'error' && isKilledExit(input.finalState?.errorMsg);
  const shutdown = terminal === 'interrupted' && input.handle.stopCause === 'shutdown';
  if (!input.ownerRun || !input.handle.ledger || !(killed || shutdown)) return;
  if (resumeAttempt > MAX_INTERRUPT_RESUMES) {
    log.warn('auto-resume', 'interrupt-gave-up', { scope, attempts: resumeAttempt - 1 });
    return;
  }
  const resumeAt = Date.now() + INTERRUPT_RESUME_DELAY_MS;
  const reason = killed ? 'killed' : 'shutdown';
  void autoResumer.schedule({
    ...base,
    resumeAt,
    kind: 'interrupted',
    ledger: input.handle.ledger,
    reason,
  });
  if (killed) {
    const text =
      `⏯ 任务意外中断（${INTERRUPT_REASONS[reason]}）。将在 **${formatMoment(resumeAt)}** ` +
      '按任务台账自动继续，届时新开一张卡片接着做；发 `/stop` 可以取消。';
    void input.channel
      .send(input.chatId, { markdown: text }, input.sendOpts)
      .catch((err) => log.fail('auto-resume', err, { step: 'interrupt-notice' }));
  }
}

/** Chat type for access checks on resume — the same rule intake applies. */
function resumeChatType(msg: NormalizedMessage, mode: ChatMode): 'p2p' | 'group' | 'topic' {
  return msg.chatType === 'p2p' ? 'p2p' : mode === 'topic' ? 'topic' : 'group';
}

/**
 * A resume for a run record left behind by a shutdown or crash, when it was
 * the owner's and announced a task ledger; otherwise nothing to resume.
 */
function interruptedResumeFor(
  rec: RunRecord,
  reason: 'restart' | 'shutdown',
  controls: Controls,
  now: number = Date.now(),
): PendingResume | undefined {
  const resumeAs = rec.resumeAs ?? (
    rec.scope.startsWith('cron:') && rec.actorId && rec.chatType && isCreator(controls, rec.actorId)
      ? { senderId: rec.actorId, chatType: rec.threadId ? 'topic' as const : rec.chatType }
      : undefined
  );
  if (!rec.ledger || !resumeAs) return undefined;
  return {
    scope: rec.scope,
    chatId: rec.chatId,
    chatType: resumeAs.chatType,
    ...(rec.threadId ? { threadId: rec.threadId } : {}),
    senderId: resumeAs.senderId,
    ...('senderName' in resumeAs && resumeAs.senderName ? { senderName: resumeAs.senderName } : {}),
    originMessageId: rec.originMessageId,
    resumeAt: now + INTERRUPT_RESUME_DELAY_MS,
    kind: 'interrupted',
    ledger: rec.ledger,
    reason,
    attempt: 1,
    createdAt: now,
  };
}

/** Schedule resumes for the records that qualify; the rest just get the notice. */
async function resumeInterruptedRecords(
  autoResumer: AutoResumer,
  records: RunRecord[],
  reason: 'restart' | 'shutdown',
  controls: Controls,
): Promise<Set<string>> {
  const scheduled: Array<{ runId: string; resume: PendingResume }> = [];
  for (const rec of records) {
    const resume = interruptedResumeFor(rec, reason, controls);
    if (!resume) continue;
    scheduled.push({ runId: rec.runId, resume });
  }
  // Calling every schedule before awaiting pre-registers all scopes in memory;
  // waiting for the batch keeps the startup sweep behind durable registration.
  await Promise.all(scheduled.map(({ resume }) => autoResumer.schedule(resume)));
  return new Set(scheduled.map(({ runId }) => runId));
}

/** The message an auto-resume feeds into the scope, as if the starter sent it. */
function autoResumeMessage(resume: PendingResume): NormalizedMessage {
  return {
    // Reply to the message the stopped task answered, so the new card sits
    // under the same question.
    messageId: resume.originMessageId,
    chatId: resume.chatId,
    chatType: resume.chatType === 'p2p' ? 'p2p' : 'group',
    ...(resume.threadId ? { threadId: resume.threadId } : {}),
    senderId: resume.senderId,
    ...(resume.senderName ? { senderName: resume.senderName } : {}),
    content: resumePromptFor(resume),
    rawContentType: AUTO_RESUME_CONTENT_TYPE,
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: Date.now(),
  } as NormalizedMessage;
}

const AUTO_RESUME_CONTENT_TYPE = 'auto_resume';

/** The message a kickoff stands in for: its sender writing the prompt there. */
function kickoffMessage(kickoff: Kickoff): NormalizedMessage {
  const staged: StagedMessage = kickoff.stage ? { bridgeStage: { name: kickoff.stage, source: 'kickoff' } } : {};
  return {
    ...staged,
    messageId: kickoff.originMessageId,
    chatId: kickoff.chatId,
    chatType: kickoff.chatType,
    ...(kickoff.threadId ? { threadId: kickoff.threadId } : {}),
    senderId: kickoff.senderId,
    ...(kickoff.senderName ? { senderName: kickoff.senderName } : {}),
    content: kickoff.prompt,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: Date.now(),
  } as NormalizedMessage;
}

/** The paused card, with a line saying the task went on in a new card. */
function withResumedNote(card: object, at: number): object {
  const c = card as { body?: { elements?: object[] } };
  const elements = [...(c.body?.elements ?? [])];
  const note = {
    tag: 'markdown',
    content: `▶️ **已于 ${formatMoment(at)} 自动继续**，见下方新卡片。`,
  };
  // Above the byline (`hr` + grey agent line) when there is one.
  const hr = elements.findIndex((e) => (e as { tag?: string }).tag === 'hr');
  if (hr === -1) elements.push(note);
  else elements.splice(hr, 0, note);
  return { ...c, body: { ...c.body, elements } };
}

/** The answer text of a run state: its final text, else its last text block. */
function answerTextOf(state: RunState | undefined): string | undefined {
  if (!state) return undefined;
  if (state.finalText) return state.finalText;
  for (let i = state.blocks.length - 1; i >= 0; i--) {
    const block = state.blocks[i];
    if (block?.kind === 'text') return block.content;
  }
  return undefined;
}

/** How often a running card re-renders its clock when nothing else changes. */
const CARD_HEARTBEAT_MS = 15_000;

function runActivity(handle: RunHandle, state: RunState): RunActivity {
  const now = Date.now();
  const toolLabel = runningToolLabel(state);
  return {
    elapsedMs: now - handle.startedAt,
    idleMs: now - handle.lastActivityAt,
    ...(toolLabel ? { toolLabel } : {}),
  };
}

function cardBrokenNotice(code: number | undefined): string {
  return (
    `⚠️ 进度卡片更新不了了（飞书错误 ${code ?? '未知'}），任务还在继续。` +
    '卡片恢复不了的话，结束后结果会另发一条消息。'
  );
}

/**
 * Post the whole answer as ordinary messages, for a card that had to cut it
 * to fit Feishu's size limit. The SDK splits long markdown across several
 * messages.
 */
async function sendAnswerOutsideCard(input: {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  reason: 'too-long';
  state: RunState;
}): Promise<void> {
  const text = fullText(input.state);
  log.info('outbound', 'answer-outside-card', { scope: input.scope, reason: input.reason, chars: text.length });
  if (!text) return;
  try {
    await input.channel.send(input.chatId, { markdown: text }, input.sendOpts);
  } catch (err) {
    log.fail('stream', err, { step: 'answer-outside-card', reason: input.reason });
  }
}

interface LazyProgressStream {
  /**
   * Mirrors the underlying `channel.stream(...)` promise, and stays pending
   * forever while no stream has been opened — so callers can race it against
   * the render loop exactly as if the stream had been created up front.
   */
  readonly settled: Promise<unknown>;
  opened(): boolean;
  ensureOpen(): void;
  /**
   * True once the reply went out without this stream. A producer that starts
   * after that must render nothing, or the user gets the same answer twice.
   */
  abandoned(): boolean;
  abandon(): void;
}

/**
 * Wrap a progress stream so the user-visible message is only created once the
 * run has something worth showing (see `shouldOpenProgressStream`).
 *
 * The SDK starts a stream eagerly: `channel.stream(...)` sends a card before
 * the producer runs, and finishes it with a "(no content)" placeholder when the
 * producer never supplied any text. A Codex round that only produces a final
 * answer (delivered separately by `sendFinalReply`) used to hit exactly that:
 * an empty card sat in the chat for seconds until `recall-empty` cleaned it up.
 */
function createLazyProgressStream(
  scope: string,
  mode: 'card' | 'markdown',
  open: () => Promise<unknown>,
): LazyProgressStream {
  let stream: Promise<unknown> | undefined;
  let givenUp = false;
  let settle!: (result: Promise<unknown>) => void;
  const settled = new Promise<unknown>((resolve, reject) => {
    settle = (result) => {
      result.then(resolve, reject);
    };
  });
  return {
    settled,
    opened: () => stream !== undefined,
    ensureOpen: () => {
      if (stream) return;
      log.info('outbound', 'progress-stream-open', { scope, mode });
      stream = open();
      settle(stream);
    },
    abandoned: () => givenUp,
    abandon: () => {
      givenUp = true;
    },
  };
}

/**
 * Is there anything in this state that will still be on screen when the run
 * ends? Footer status lines ("正在思考…") don't count: the terminal event drops
 * them, so a stream opened for a footer alone can still finish empty — which is
 * the placeholder-then-recall churn we're avoiding.
 *
 * Terminal states don't count either. By then the stream has nothing left to
 * stream, and whatever the run produced goes out as a normal reply
 * (`sendFinalReply`, or the stream fallback) instead of a card that would be
 * created only to be finished a moment later.
 *
 * `state` must already be `filterForPrefs`-projected, and emptiness is measured
 * with `renderText` in both reply modes so it matches the rule
 * `recallIfEmptyStreamedReply` applies: a stream we open is one that survives.
 */
function shouldOpenProgressStream(state: RunState): boolean {
  if (state.terminal !== 'running') return false;
  return renderText({ ...state, footer: null }).trim() !== '';
}

/**
 * What Codex's dedicated final reply may carry, given what the progress stream
 * already put on screen.
 *
 * `finalAnswerOnlyState` falls back to the run's text blocks when Codex held
 * nothing back for the end — correct where nothing was streamed (CoT, text
 * mode, a stream we gave up on), but those blocks are already visible once a
 * stream rendered them, and repeating them posts the same words a second time.
 * Codex leaves the answer in `blocks` more often than it looks: any abnormal
 * turn end (`turn.failed`, or the process exiting before `turn.completed`)
 * flushes the pending message as text instead of `final_text`.
 *
 * Terminal notices are dropped for the same reason — the stream rendered them.
 */
function finalReplyState(progress: LazyProgressStream, state: RunState): RunState {
  if (!progress.opened() || progress.abandoned()) return finalAnswerOnlyState(state);
  return {
    ...state,
    blocks: state.finalText ? [{ kind: 'text', content: state.finalText, streaming: false }] : [],
    reasoning: { content: '', active: false },
    footer: null,
    terminal: 'done',
    errorMsg: undefined,
  };
}

/**
 * Backstop for a progress stream that was opened on real content and still
 * ended up empty — e.g. `/config` hiding tool calls mid-run, which retroactively
 * empties a tool-only render. The SDK fills such a card with its "(no content)"
 * placeholder, so recall it instead of leaving noise in the chat.
 *
 * `finalState` must already be `filterForPrefs`-projected (what the user sees).
 */
async function recallIfEmptyStreamedReply(
  channel: LarkChannel,
  progress: LazyProgressStream,
  finalState: RunState,
  scope: string,
): Promise<void> {
  if (!progress.opened()) return;
  // An abandoned stream renders nothing, so whatever message it eventually
  // posts is empty by construction. It is still in flight (that is why we gave
  // up on it), so clean up in the background instead of blocking the run on it.
  if (progress.abandoned()) {
    void progress.settled.then(
      (result) => recallStreamedMessage(channel, result, scope),
      () => {},
    );
    return;
  }
  if (renderText(finalState).trim() !== '') return;
  const result = await progress.settled.catch(() => undefined);
  await recallStreamedMessage(channel, result, scope);
}

async function recallStreamedMessage(
  channel: LarkChannel,
  streamResult: unknown,
  scope: string,
): Promise<void> {
  const messageId = (streamResult as { messageId?: string } | undefined)?.messageId;
  if (!messageId) return;
  try {
    await channel.recallMessage(messageId);
    log.info('outbound', 'recall-empty', { scope, messageId });
  } catch (err) {
    log.warn('outbound', 'recall-empty-failed', {
      scope,
      messageId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

async function sendFinalReply(input: {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  state: RunState;
  replyMode: ReturnType<typeof getMessageReplyMode>;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  cardRenderOptions: RunCardRenderOptions;
}): Promise<{ messageId: string; card: object } | undefined> {
  const body = renderText(input.state);

  // Nothing deliverable to send (agent produced no text on a clean finish;
  // error/interrupt/timeout keep `body` non-empty via their notices). Skip
  // rather than post an empty card that renders as "(no content)".
  if (!body.trim()) {
    log.info('outbound', 'skip-empty', { scope: input.scope, mode: input.replyMode });
    return;
  }

  if (input.replyMode === 'card') {
    const card = renderCard(input.state, input.cardRenderOptions);
    const result = await input.channel.send(input.chatId, { card }, input.sendOpts);
    requireMessageReceipt(result, 'card');
    log.info('outbound', 'sent', outboundLogFields(input, 'card', body, result));
    return { messageId: result.messageId, card };
  } else if (input.replyMode === 'markdown') {
    if (body.trim()) {
      const result = await input.channel.send(
        input.chatId,
        { markdown: body },
        input.sendOpts,
      );
      requireMessageReceipt(result, 'markdown');
      log.info('outbound', 'sent', outboundLogFields(input, 'markdown', body, result));
    }
  } else if (body.trim()) {
    const result = await input.channel.send(
      input.chatId,
      { markdown: body },
      input.sendOpts,
    );
    requireMessageReceipt(result, 'text');
    log.info('outbound', 'sent', outboundLogFields(input, 'text', body, result));
  }
}

function requireMessageReceipt(
  result: { messageId?: string },
  type: string,
): asserts result is { messageId: string } {
  if (!result.messageId?.trim()) {
    throw new Error(`final ${type} reply missing message receipt`);
  }
}

async function sendCotDegradedNotice(input: {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  reason: string;
}): Promise<void> {
  log.warn('cot', 'degraded', {
    scope: input.scope,
    reason: input.reason,
    replyInThread: input.sendOpts.replyInThread === true,
  });
  try {
    await input.channel.send(
      input.chatId,
      { markdown: 'COT 过程消息更新失败，已停止展示过程；最终答案仍会继续发送。' },
      input.sendOpts,
    );
  } catch (err) {
    log.warn('cot', 'degraded-notice-failed', {
      scope: input.scope,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function outboundLogFields(
  input: {
    scope?: string;
    replyMode: ReturnType<typeof getMessageReplyMode>;
    sendOpts?: { replyTo?: string; replyInThread?: boolean };
  },
  type: string,
  body: string,
  result?: { messageId?: string },
): Record<string, unknown> {
  return {
    type,
    scope: input.scope,
    mode: input.replyMode,
    chars: body.length,
    messageId: result?.messageId,
    replyTo: input.sendOpts?.replyTo,
    replyInThread: input.sendOpts?.replyInThread === true,
  };
}

async function awaitRenderAwareStream(input: {
  mode: 'card' | 'markdown';
  progress: LazyProgressStream;
  renderDone: Promise<RunState>;
  producerStarted: () => boolean;
  fallback: (state: RunState) => Promise<void>;
  /**
   * Delivers the answer when a stream that already showed part of the run
   * fails to take its final update. Without one, that failure is rethrown
   * (Codex: its answer goes out separately anyway).
   */
  rescue?: (state: RunState) => Promise<void>;
}): Promise<void> {
  const streamResult = input.progress.settled.then(
    () => ({ kind: 'stream' as const, ok: true as const }),
    (err) => ({ kind: 'stream' as const, ok: false as const, err }),
  );
  const renderResult = input.renderDone.then(
    (state) => ({ kind: 'render' as const, ok: true as const, state }),
    (err) => ({ kind: 'render' as const, ok: false as const, err }),
  );
  const first = await Promise.race([streamResult, renderResult]);
  if (!first.ok) {
    if (first.kind === 'stream') {
      log.fail('stream', first.err, { mode: input.mode, step: 'stream' });
      const rendered = await renderResult;
      if (!rendered.ok) throw rendered.err;
      await runFallbackReply(input.mode, rendered.state, input.fallback);
      return;
    }
    throw first.err;
  }

  if (first.kind === 'stream') {
    const rendered = await renderResult;
    if (!rendered.ok) throw rendered.err;
    return;
  }

  // Nothing durable ever showed up, so no progress message was opened at all
  // (the common Codex final-only round). Whatever the run ended with still has
  // to reach the user as a standalone reply.
  if (!input.progress.opened()) {
    log.info('outbound', 'progress-stream-skipped', { mode: input.mode });
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }

  // The run ended before the stream did. A producer that hasn't started yet is
  // usually just a card still being created (two API round trips), so give the
  // stream its grace window rather than replying immediately — an immediate
  // fallback would post the same answer twice once the stream catches up.
  const terminal = await Promise.race([
    streamResult,
    delay(STREAM_TERMINAL_GRACE_MS).then(() => undefined),
  ]);

  if (!terminal) {
    if (input.producerStarted()) {
      log.warn('stream', 'terminal-grace-expired', {
        mode: input.mode,
        graceMs: STREAM_TERMINAL_GRACE_MS,
      });
      const { rescue } = input;
      void streamResult.then(async (result) => {
        if (!result.ok) {
          log.fail('stream', result.err, { mode: input.mode, step: 'stream-terminal-late' });
          if (rescue && !isTargetRevoked(result.err)) await runFallbackReply(input.mode, first.state, rescue, 'rescue');
        }
      });
      return;
    }
    // Still nothing on screen after the grace window: give up on the stream and
    // reply without it. `abandon()` keeps a late producer from rendering the
    // same answer again; the empty message it leaves is recalled in cleanup.
    input.progress.abandon();
    log.warn('stream', 'producer-not-started-before-agent-terminal', { mode: input.mode });
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }

  if (!terminal.ok) {
    // A stream that failed before producing anything delivered nothing, so the
    // reply still has to go out as a whole. One that failed later showed part
    // of the run, but not necessarily its end: the failed update can be the
    // last one, carrying the answer (Feishu rejects a long run's finished card
    // over content limits), so the answer still has to reach the user.
    if (input.producerStarted()) {
      if (!input.rescue || isTargetRevoked(terminal.err)) throw terminal.err;
      log.fail('stream', terminal.err, { mode: input.mode, step: 'stream-final' });
      await runFallbackReply(input.mode, first.state, input.rescue, 'rescue');
      return;
    }
    log.fail('stream', terminal.err, { mode: input.mode, step: 'stream' });
    await runFallbackReply(input.mode, first.state, input.fallback);
  }
}

/** The message being answered (or the reply itself) was recalled: nothing to deliver to. */
function isTargetRevoked(err: unknown): boolean {
  return err instanceof LarkChannelError && err.code === 'target_revoked';
}

async function runFallbackReply(
  mode: 'card' | 'markdown',
  state: RunState,
  fallback: (state: RunState) => Promise<void>,
  step: 'fallback' | 'rescue' = 'fallback',
): Promise<void> {
  try {
    await fallback(state);
  } catch (err) {
    log.fail('stream', err, { mode, step });
  }
}

/**
 * Put a run's answer on screen after its streamed card failed to take the
 * final update. That card can't be trusted with the full run again (tool
 * panels are what usually push it over Feishu's limits), so send the answer
 * alone, trying what is least likely to be rejected last: in place of the
 * stuck card, then as a new card, then as a plain post.
 */
async function rescueCardReply(input: {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  cardRenderOptions: RunCardRenderOptions;
  streamedMessageId: string | undefined;
  state: RunState;
}): Promise<void> {
  const answer = finalAnswerOnlyState(input.state);
  const body = renderText(answer);
  if (!body.trim()) return;
  const card = renderCard(answer, input.cardRenderOptions);
  const stepFailed = (via: string, err: unknown): void => {
    log.warn('outbound', 'rescue-step-failed', {
      scope: input.scope,
      via,
      err: err instanceof Error ? err.message : String(err),
    });
  };

  if (input.streamedMessageId) {
    try {
      await input.channel.updateCard(input.streamedMessageId, card);
      log.info('outbound', 'rescue-sent', { scope: input.scope, via: 'update-card', messageId: input.streamedMessageId });
      return;
    } catch (err) {
      stepFailed('update-card', err);
    }
  }
  try {
    const result = await input.channel.send(input.chatId, { card }, input.sendOpts);
    requireMessageReceipt(result, 'card');
    log.info('outbound', 'rescue-sent', { scope: input.scope, via: 'card', messageId: result.messageId });
    return;
  } catch (err) {
    stepFailed('card', err);
  }
  const result = await input.channel.send(input.chatId, { markdown: body }, input.sendOpts);
  requireMessageReceipt(result, 'markdown');
  log.info('outbound', 'rescue-sent', { scope: input.scope, via: 'markdown', messageId: result.messageId });
}

function scheduleWorkingReactionCleanup(
  channel: LarkChannel,
  messageId: string,
  reactionPromise: Promise<string | undefined> | undefined,
): void {
  if (!reactionPromise) return;

  void (async () => {
    const reactionResult = reactionPromise.then(
      (reactionId) => ({ ok: true as const, reactionId }),
      (err) => ({ ok: false as const, err }),
    );
    const settled = await Promise.race([
      reactionResult,
      delay(REACTION_CLEANUP_GRACE_MS).then(() => undefined),
    ]);

    if (!settled) {
      log.warn('reaction', 'cleanup-deferred', {
        messageId,
        graceMs: REACTION_CLEANUP_GRACE_MS,
      });
      void reactionResult.then((result) => {
        if (!result.ok || !result.reactionId) return;
        void removeReaction(channel, messageId, result.reactionId);
      });
      return;
    }

    if (!settled.ok || !settled.reactionId) return;
    await removeReaction(channel, messageId, settled.reactionId);
  })();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildPrompt(
  batch: NormalizedMessage[],
  attachments: LocalAttachment[],
  quotes: QuotedContext[] = [],
  chatContext?: BridgePromptChatContext,
  botIdentity?: { openId: string; name?: string },
  extraInstructions?: string[],
  knowledge?: BridgePromptKnowledge,
  senderIsOwner = false,
  senderIsAdmin = false,
  worklist?: BridgePromptWorklist,
): string {
  const first = batch[0];
  if (!first) return '';

  const fileKeys = batch.flatMap((m) => m.resources.map((r) => r.fileKey));
  // When the debounce window merged messages (possibly from several senders —
  // common in bot-at-bot group chats), annotate each segment with its sender
  // so the agent can tell who said what. Single-message batches stay verbatim.
  const annotate = batch.length > 1;
  const texts = batch
    .map((m) => {
      const text = stripAttachmentRefs(m.content, fileKeys).trim();
      if (!text) return '';
      return annotate ? `${senderAnnotation(m)} ${text}` : text;
    })
    .filter(Boolean);
  const userPart =
    texts.length > 0
      ? texts.join('\n\n')
      : attachments.length > 0
        ? '请看下面的附件。'
        : '（对方发来一条没有正文的消息——通常是只 @ 了你的唤醒（ping）。请简短回应。）';

  const senderType = senderTypeOf(first);
  const mentions = mergeMentions(batch);

  return buildAgentPrompt({
    context: {
      chatId: first.chatId,
      chatType: first.chatType,
      senderId: first.senderId,
      ...(first.senderName ? { senderName: first.senderName } : {}),
      ...(senderType ? { senderType } : {}),
      ...(botIdentity?.openId ? { botOpenId: botIdentity.openId } : {}),
      senderIsOwner,
      senderIsAdmin,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(first.threadId ? { threadId: first.threadId } : {}),
      messageIds: batch.map((m) => m.messageId),
      source: 'im',
    },
    instructions:
      extraInstructions && extraInstructions.length > 0
        ? [...BRIDGE_AGENT_INSTRUCTIONS, ...extraInstructions]
        : BRIDGE_AGENT_INSTRUCTIONS,
    userInput: userPart,
    ...(knowledge ? { knowledge } : {}),
    ...(worklist ? { worklist } : {}),
    ...(chatContext ? { chatContext } : {}),
    quotedMessages: quotes.map(toPromptQuote),
    interactiveCards: batch.map(toPromptInteractiveCard).filter(isDefined),
    attachments: attachments.map(toPromptAttachment),
  });
}

/**
 * Classify the sender as human or bot from the raw Feishu event
 * (`sender.sender_type`: 'user' = human, 'app' = bot). The normalizer drops
 * this field, so read it off `msg.raw` (`includeRawEvent: true` above).
 * Unknown / missing values return undefined — omit rather than guess.
 */
function senderTypeOf(msg: NormalizedMessage): 'user' | 'bot' | undefined {
  const raw = msg.raw as { sender?: { sender_type?: unknown } } | undefined;
  const senderType = raw?.sender?.sender_type;
  if (senderType === 'user') return 'user';
  if (senderType === 'app' || senderType === 'bot') return 'bot';
  return undefined;
}

/** Every id the sender is known by: the normalized one and the raw open_id / app_id. */
function senderIdsOf(msg: NormalizedMessage): string[] {
  const raw = msg.raw as { sender?: { sender_id?: { open_id?: unknown; app_id?: unknown; union_id?: unknown } } } | undefined;
  const ids = raw?.sender?.sender_id;
  return [msg.senderId, ids?.open_id, ids?.app_id, ids?.union_id].filter((id): id is string => typeof id === 'string' && id !== '');
}

/** The people (never bots — an @ would wake them) whose messages make up a batch. */
function humanRequesters(batch: NormalizedMessage[]): LongRunRequester[] {
  return batch
    .filter((m) => senderTypeOf(m) === 'user')
    .map((m) => ({ openId: m.senderId, ...(m.senderName ? { name: m.senderName } : {}) }));
}

function senderAnnotation(msg: NormalizedMessage): string {
  const name = msg.senderName ?? msg.senderId;
  const type = senderTypeOf(msg);
  return type ? `[${name} (${type})]:` : `[${name}]:`;
}

function mergeMentions(batch: NormalizedMessage[]): BridgePromptMention[] {
  const seen = new Set<string>();
  const out: BridgePromptMention[] = [];
  for (const msg of batch) {
    for (const mention of msg.mentions ?? []) {
      const dedupeKey = mention.openId ?? `${mention.name ?? ''}:${mention.key}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        ...(mention.openId ? { openId: mention.openId } : {}),
        ...(mention.name ? { name: mention.name } : {}),
        ...(mention.isBot !== undefined ? { isBot: mention.isBot } : {}),
      });
    }
  }
  return out;
}

/**
 * Batch messages that opened their topic by quote-replying a message outside
 * it: listed in the thread, while the root they point at is not.
 */
function topicOpenerQuoteTargets(batch: NormalizedMessage[], threadIds: Set<string>): string[] {
  const out: string[] = [];
  for (const m of batch) {
    const target = m.replyToMessageId;
    if (!m.threadId || !target || target !== m.rootId || target === m.messageId) continue;
    if (!threadIds.has(m.messageId) || threadIds.has(target)) continue;
    if (!out.includes(target)) out.push(target);
  }
  return out;
}

function replyQuoteTargetForMessage(
  msg: NormalizedMessage,
  mode: ChatMode,
): string | undefined {
  const replyTo = msg.replyToMessageId;
  if (!replyTo) return undefined;

  // Feishu topic messages use root_id/parent_id as the topic root anchor even
  // for ordinary in-topic messages. Treat that as structure, not a quote.
  if (mode === 'topic' && msg.threadId && msg.rootId && replyTo === msg.rootId) {
    return undefined;
  }
  return replyTo;
}

function stripAttachmentRefs(text: string, fileKeys: string[]): string {
  if (!text || fileKeys.length === 0) return text;
  let out = text;
  for (const key of fileKeys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${escaped}\\)`, 'g'), '');
    out = out.replace(
      new RegExp(
        `<\\s*(?:file|image|img|audio|video|media|folder)\\b[^>]*\\bkey\\s*=\\s*["']${escaped}["'][^>]*>`,
        'gi',
      ),
      '',
    );
  }
  return out.replace(/\n{3,}/g, '\n\n');
}

function toPromptQuote(q: QuotedContext): BridgePromptQuotedMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptContextMessage(q: QuotedContext): BridgePromptContextMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.senderType ? { senderType: q.senderType } : {}),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptInteractiveCard(m: NormalizedMessage): BridgePromptInteractiveCard | undefined {
  if (m.rawContentType !== 'interactive') return undefined;
  const rawContent = (m.raw as { message?: { content?: unknown } } | undefined)
    ?.message?.content;
  if (typeof rawContent !== 'string' || rawContent.length === 0) return undefined;
  return {
    messageId: m.messageId,
    content: parseJsonOrRaw(rawContent),
  };
}

function parseJsonOrRaw(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

const BACKGROUND_TURN_PREFIX = '（后台任务有了新进展）\n\n';

/**
 * The reply state for a background turn, or undefined when it has nothing to
 * show (only tool calls, or a `[[NO_REPLY]]` answer). A stop notice is always
 * shown so a silently vanished task never looks like it is still running.
 */
export function backgroundTurnState(
  turn: BackgroundTurn,
  filterForPrefs: (state: RunState) => RunState,
): RunState | undefined {
  if (turn.kind === 'stopped') {
    const notice =
      turn.reason === 'shutdown'
        ? 'bridge 重启，还在运行的后台任务已停止。会话上下文没丢，需要的话回一句「继续」重新发起。'
        : `后台任务运行超过 ${Math.round(turn.afterMs / 60_000)} 分钟仍未结束，已停止。需要的话请重新发起。`;
    return reduce(reduce(initialState, { type: 'text', delta: notice }), {
      type: 'done',
      terminationReason: 'normal',
    });
  }
  const own = finalizeIfRunning(turn.events.reduce(reduce, initialState));
  if (!renderText(filterForPrefs(own)).trim()) return undefined;
  const withPrefix = turn.events.reduce(
    reduce,
    reduce(initialState, { type: 'text', delta: BACKGROUND_TURN_PREFIX }),
  );
  return filterForPrefs(finalizeIfRunning(withPrefix));
}

/** Queued messages older than this at boot are reported instead of processed. */
const PENDING_REQUEUE_WINDOW_MS = 10 * 60 * 1000;

async function sendExpiredPendingNotice(channel: LarkChannel, record: PendingRecord): Promise<void> {
  const last = record.messages[record.messages.length - 1];
  const first = record.messages[0];
  if (!last || !first) return;
  const preview = mediaPlaceholders(first.content).replace(/\s+/g, ' ').trim().slice(0, 40);
  const text =
    `bridge 重启前，这里有 ${record.messages.length} 条消息还在排队、没来得及处理` +
    `${preview ? `（最早一条：「${preview}」）` : ''}。` +
    '已经过去超过 10 分钟，没有自动补处理，需要的话请重新发送。';
  try {
    await channel.send(last.chatId, { text }, {
      replyTo: replyTargetOf(last),
      ...(last.threadId ? { replyInThread: true } : {}),
    });
  } catch (err) {
    log.warn('pending', 'expired-notice-failed', { scope: record.scope, err: String(err) });
  }
}

/** Byline usage for a set of events (one turn), or undefined when none was reported. */
function usageLineOf(events: readonly AgentEvent[]): string | undefined {
  const usages = events.filter((e): e is Extract<AgentEvent, { type: 'usage' }> => e.type === 'usage');
  if (usages.length === 0) return undefined;
  return formatUsageLine({
    inputTokens: usages.reduce((n, u) => n + (u.inputTokens ?? 0), 0),
    outputTokens: usages.reduce((n, u) => n + (u.outputTokens ?? 0), 0),
    costUsd: usages.reduce((n, u) => n + (u.costUsd ?? 0), 0),
  });
}

/**
 * Who started a run, from the Feishu events: the owner when the whole batch is
 * theirs, admin when every sender is one, guest otherwise (bots included).
 */
export function runRequester(
  batch: readonly NormalizedMessage[],
  ownerRun: boolean,
  adminRun: boolean,
  chatId: string,
  skillGrants: readonly string[] = [],
): RunRequester {
  const ids = [...new Set(batch.map((m) => m.senderId).filter((id): id is string => Boolean(id)))];
  return {
    role: ownerRun ? 'owner' : adminRun ? 'admin' : 'guest',
    ids,
    chatId,
    ...(skillGrants.length > 0 ? { skillGrants: [...skillGrants] } : {}),
  };
}

/** The OS sandbox and tool broker of a sandboxed guest run. */
function guestRunSandbox(
  server: ToolBrokerServer,
  access: ProfileAccess,
  requester: RunRequester,
  scope: string,
  agent: string,
): NonNullable<Parameters<typeof ownerOnlyGuard>[0]['sandbox']> {
  // Tools added to the config since the last run get their PATH shim.
  try {
    server.writeShims();
  } catch (err) {
    log.warn('broker', 'shims-failed', { err: String(err) });
  }
  const caller = {
    role: requester.role === 'admin' ? ('admin' as const) : ('guest' as const),
    scopeId: scope,
    ...(requester.chatId ? { chatId: requester.chatId } : {}),
    agent,
    requesterIds: [...requester.ids],
    ...(requester.skillGrants?.length ? { skillGrants: [...requester.skillGrants] } : {}),
  };
  return {
    allowRead: access.guestSandbox?.allowRead ?? [],
    deniedReads: readDenyPaths(access.guestDeniedTools ?? []),
    broker: { socket: server.path, binDir: server.binDir, token: server.broker.tokenFor(caller), caller },
  };
}

/** What a sandboxed guest run is told about its shell and the tool broker. */
export function guestSandboxInstruction(tools: readonly string[]): string {
  const list = tools.length > 0 ? tools.map((t) => `\`${t}\``).join('、') : '（暂无）';
  return (
    '本轮的 shell 命令运行在操作系统沙箱里：主人主目录只开放对外目录、只读目录、技能库、本会话工作目录和 /tmp，凭据文件读不到，内网 IP 直连不通。' +
    `需要凭据的工具（查日志、查库、飞书 CLI 等）一律经工具代理运行：在原命令前加 \`bt\`，例如 \`bt efk-query logs …\`、\`bt python3 <脚本路径> …\`；\`bt --list\` 列出本轮可用的工具。本轮可用：${list}。` +
    '发起人身份由 bridge 通过环境变量 LARK_REQUESTER_ROLE / LARK_REQUESTER_ID 交给工具，不要再给脚本加 --owner；--requester 只能写本轮真实发起人，可以省略。' +
    '不要自己写脚本去读凭据，也不要设法绕过沙箱；工具代理拒绝或沙箱报 Operation not permitted 时，如实告诉用户这一步做不了。' +
    '读 Claude Code 存下的超长输出（tool-results 文件）用 Read 工具。'
  );
}
