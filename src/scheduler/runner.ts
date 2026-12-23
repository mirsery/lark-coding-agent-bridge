import type { LarkChannel } from '@larksuite/channel';
import { agentAccountName } from '../agent/account';
import { readBrainVersion } from '../agent/brain-version';
import type { RequesterRole } from '../agent/types';
import { agentCapability } from '../agent/capability';
import { agentDescriptor } from '../agent/registry';
import { modelCatalogHome, modelLabel, resolveEffortArg } from '../agent/models';
import { processAgentStream } from '../bot/agent-stream';
import type { AutoResumer } from '../bot/auto-resume';
import { INTERRUPT_RESUME_DELAY_MS, isKilledExit } from '../bot/task-ledger';
import { recordRunSessionEvent, startRunFlow } from '../bot/run-flow';
import { renderCard, type RunCardRenderOptions } from '../card/run-renderer';
import { endsInNoReply, stripControlMarkers, type RunState } from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { promptSection, worklistSection } from '../agent/prompt';
import { agentSessionGone } from '../agent/session-probe';
import { buildKnowledgeContext, withoutSkillWrite } from '../knowledge/inject';
import { worklistForPrompt } from '../knowledge/worklist';
import { armSkillReadHook } from '../knowledge/knowledge-libraries';
import type { Controls } from '../commands';
import { getMessageReplyMode, getRunIdleTimeoutMs, getShowToolCalls, pickTurnEffort } from '../config/schema';
import { log } from '../core/logger';
import { canRunAdminCommand, canUseDm, canUseGroup, isCreator } from '../policy/access';
import type { RunExecutor } from '../runtime/run-executor';
import type { RunRegistry } from '../runtime/run-registry';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import { detectLocale } from '../card/locale';
import { withoutOffLocaleProgress } from '../card/progress-language';
import { describeCron } from './cron';
import { jobTitleMd, type JobRunRecord, type ScheduledJob } from './types';

export interface JobRunnerDeps {
  profileDir?: string;
  channel: LarkChannel;
  executor: RunExecutor;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  controls: Controls;
  runs?: RunRegistry;
  autoResumer?: AutoResumer;
}

/** Session scope for a job — one conversation per job, never shared with a chat. */
export function jobScopeId(jobId: string): string {
  return `cron:${jobId}`;
}

/**
 * The chat a job belongs to: where it was created and where its chat memory
 * lives. A job reads that memory on every fire, and 梦境整理 files what it
 * learns from the job's runs back there.
 */
export function jobOriginScope(job: Pick<ScheduledJob, 'chatId' | 'threadId'>): string {
  return job.threadId ? `${job.chatId}:${job.threadId}` : job.chatId;
}

/**
 * Run one scheduled job end to end: re-check the creator's access, submit the
 * run, drain it, and deliver the result into the job's chat.
 *
 * Never throws — a scheduler tick must survive one bad job, so every failure
 * comes back as a {@link JobRunRecord} with `ok: false` instead.
 */
export async function runScheduledJob(
  deps: JobRunnerDeps,
  job: ScheduledJob,
): Promise<JobRunRecord> {
  const startedAt = Date.now();
  const fail = (error: string): JobRunRecord => ({
    startedAt,
    finishedAt: Date.now(),
    ok: false,
    error,
  });

  // The creator's access is authority, re-evaluated on every fire: a job must
  // not outlive the permission that created it (`/remove user @them` has to
  // disarm whatever they scheduled, without anyone hunting for job ids).
  const access =
    job.chatType === 'p2p'
      ? canUseDm(deps.controls.profileConfig, deps.controls, job.creatorId)
      : canUseGroup(deps.controls.profileConfig, deps.controls, job.chatId, job.creatorId);
  if (!access.ok) {
    log.warn('scheduler', 'job-access-denied', { jobId: job.id, reason: access.reason });
    return fail(`创建者已无权限（${access.reason}）`);
  }

  const scopeId = jobScopeId(job.id);
  // The job remembers where it was created; without this the run would land in
  // whatever directory the scope happens to hold (or the profile default).
  if (job.cwd) deps.workspaces.setCwd(scopeId, job.cwd);
  // `fresh` is the default for a reason: a daily job that resumed forever would
  // drag a year of unrelated transcript into every run.
  if (job.session === 'fresh') deps.sessions.clear(scopeId);

  const capability = agentCapability(deps.controls.profileConfig);

  // A job a knowledge library names (the weekly meeting) gets that library's
  // write window before its prompt is built, so the knowledge block carries
  // the work clone.
  const writable = (await deps.controls.knowledgeLibraries?.openForJob(job.id)) ?? [];
  if (writable.length > 0) log.info('scheduler', 'job-knowledge-write', { jobId: job.id, libraries: writable });
  // The owner's jobs also get the skill Read hook, like the owner's chats.
  const readHook =
    deps.controls.knowledgeLibraries && deps.controls.knowledge && isCreator(deps.controls, job.creatorId)
      ? await armSkillReadHook(deps.controls.knowledgeLibraries, deps.controls.knowledge, scopeId)
      : undefined;

  const flow = await startRunFlow({
    scopeId,
    scope: {
      source: 'cron',
      actorId: job.creatorId,
      chatId: job.chatId,
      ...(job.threadId ? { threadId: job.threadId } : {}),
    },
    prompt: await buildJobPrompt(deps, job, startedAt, Boolean(readHook)),
    attachments: [],
    access,
    capability,
    profileConfig: deps.controls.profileConfig,
    profileDir: deps.profileDir,
    sessions: deps.sessions,
    ...(deps.sessionCatalog ? { sessionCatalog: deps.sessionCatalog } : {}),
    workspaces: deps.workspaces,
    executor: deps.executor,
    now: Date.now(),
    sessionGone: (handle, cwd) => agentSessionGone(deps.controls.profileConfig, handle, cwd),
    ...(readHook ? { readHook } : {}),
    // A job runs on its creator's authority, as their chat turns do.
    requester: { role: jobRole(deps.controls, job), ids: [job.creatorId], chatId: job.chatId },
    ...(job.effort ? { jobEffort: job.effort } : {}),
    observability: {
      profile: deps.controls.profile,
      agent: capability.agentId,
      source: 'cron',
      stage: 'submit',
    },
  });
  if (!flow.ok) {
    log.info('scheduler', 'job-rejected', { jobId: job.id, code: flow.rejectReason.code });
    return fail(flow.rejectReason.userVisible);
  }

  log.info('scheduler', 'job-started', {
    jobId: job.id,
    runId: flow.execution.runId,
    cwd: flow.cwdRealpath,
    resumed: Boolean(flow.resumeFrom),
  });

  const handle = flow.execution.handle;
  deps.runs?.start({
    runId: flow.execution.runId,
    scope: scopeId,
    chatId: job.chatId,
    originMessageId: job.anchorMessageId ?? '',
    ...(job.threadId ? { threadId: job.threadId } : {}),
    promptPreview: job.prompt.split(/\r?\n/, 1)[0] ?? '',
    chatType: job.chatType === 'p2p' ? 'p2p' : 'group',
    actorId: job.creatorId,
    startedAt,
    ...(isCreator(deps.controls, job.creatorId)
      ? { resumeAs: { senderId: job.creatorId, chatType: job.chatType } }
      : {}),
  });
  handle.onLedger = (ledger) => deps.runs?.annotate(flow.execution.runId, { ledger });

  let state: RunState;
  try {
    state = await processAgentStream(
      flow.execution.handle,
      flow.execution.subscribe(),
      scopeId,
      getRunIdleTimeoutMs(deps.controls.cfg),
      (event) =>
        recordRunSessionEvent({
          scopeId,
          sessions: deps.sessions,
          ...(deps.sessionCatalog ? { sessionCatalog: deps.sessionCatalog } : {}),
          capability,
          policy: flow.policy,
          event,
        }),
      async () => {},
    );
  } catch (err) {
    log.fail('scheduler', err, { jobId: job.id, step: 'stream' });
    if (handle.stopCause !== 'shutdown') deps.runs?.finish(flow.execution.runId);
    return fail(err instanceof Error ? err.message : String(err));
  }

  if (
    state.terminal === 'error' &&
    isKilledExit(state.errorMsg) &&
    handle.ledger &&
    isCreator(deps.controls, job.creatorId) &&
    deps.autoResumer
  ) {
    await deps.autoResumer.schedule({
      scope: scopeId,
      chatId: job.chatId,
      chatType: job.chatType,
      ...(job.threadId ? { threadId: job.threadId } : {}),
      senderId: job.creatorId,
      originMessageId: job.anchorMessageId ?? '',
      resumeAt: Date.now() + INTERRUPT_RESUME_DELAY_MS,
      kind: 'interrupted',
      ledger: handle.ledger,
      reason: 'killed',
      attempt: 1,
      createdAt: Date.now(),
    });
  }
  if (handle.stopCause !== 'shutdown') deps.runs?.finish(flow.execution.runId);

  const visible = getShowToolCalls(deps.controls.cfg)
    ? state
    : { ...state, blocks: state.blocks.filter((b) => b.kind !== 'tool'), reasoning: { content: '', active: false } };

  await deliver(deps, job, visible).catch((err: unknown) => {
    log.fail('scheduler', err, { jobId: job.id, step: 'deliver' });
  });

  const ok = state.terminal === 'done';
  log.info('scheduler', 'job-finished', {
    jobId: job.id,
    terminal: state.terminal,
    durationMs: Date.now() - startedAt,
  });
  return {
    startedAt,
    finishedAt: Date.now(),
    ok,
    terminal: state.terminal,
    ...(ok ? {} : { error: state.errorMsg ?? `运行结束状态：${state.terminal}` }),
  };
}

/**
 * Deliver the finished run into the job's chat.
 *
 * A scheduled run has no message to stream a reply onto and nobody is
 * necessarily watching when it starts, so the result goes out as one finished
 * message rather than a live card. In a topic group it replies to the message
 * that created the job, which is the only way to land inside that topic.
 */
async function deliver(deps: JobRunnerDeps, job: ScheduledJob, finished: RunState): Promise<void> {
  // A job with nothing to report ends on the marker. Nobody is watching a
  // scheduled run, so its progress notes and tool calls are not worth a message
  // either — unlike a chat reply, where they were already on screen.
  if (endsInNoReply(finished)) {
    log.info('scheduler', 'deliver-skip-no-reply', { jobId: job.id });
    return;
  }
  // Same rules as a chat reply: control markers are never shown, and English
  // progress notes stay off a Chinese job's result.
  const state = withoutOffLocaleProgress(stripControlMarkers(finished), detectLocale([job.prompt]));
  const body = renderText(state);
  if (!body.trim()) {
    log.info('scheduler', 'deliver-skip-empty', { jobId: job.id });
    return;
  }
  const replyMode = getMessageReplyMode(deps.controls.cfg);
  const header = `⏰ 定时任务 ${jobTitleMd(job)} · ${scheduleLabel(job)}`;
  const payload =
    replyMode === 'card'
      ? { card: renderCard(headedState(state, header), await cardOptions(deps, job)) }
      : { markdown: `${header}\n\n${body}` };
  await sendToJobChat(deps, job, payload);
}

/** Post a plain notice (failure, auto-disable) into the job's chat. */
export async function notifyJobChat(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  markdown: string,
): Promise<void> {
  await sendToJobChat(deps, job, { markdown }).catch((err: unknown) => {
    log.warn('scheduler', 'notify-failed', { jobId: job.id, err: String(err) });
  });
}

async function sendToJobChat(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  payload: { markdown: string } | { card: object },
): Promise<void> {
  const threaded =
    job.threadId && job.anchorMessageId
      ? { replyTo: job.anchorMessageId, replyInThread: true }
      : undefined;
  if (threaded) {
    try {
      await deps.channel.send(job.chatId, payload, threaded);
      return;
    } catch (err) {
      // The anchor can be recalled or expire; a job whose topic anchor is gone
      // should still deliver, just at chat level.
      log.warn('scheduler', 'thread-send-failed', { jobId: job.id, err: String(err) });
    }
  }
  await deps.channel.send(job.chatId, payload);
}

async function cardOptions(deps: JobRunnerDeps, job: ScheduledJob): Promise<RunCardRenderOptions> {
  const { profileConfig } = deps.controls;
  const picked = pickTurnEffort({
    prefs: profileConfig.preferences,
    chatId: job.chatId,
    ...(job.effort ? { override: { level: job.effort, source: 'job' as const } } : {}),
  });
  const effort = resolveEffortArg(profileConfig.agentKind, picked.level);
  return {
    meta: {
      title: deps.channel.botIdentity?.name ?? deps.controls.profile,
      agent: profileConfig.agentKind,
      model: modelLabel(
        profileConfig.agentKind,
        profileConfig.preferences.model,
        modelCatalogHome(profileConfig, deps.profileDir),
      ),
      ...(effort ? { effort } : {}),
      ...(effort && picked.source ? { effortSource: picked.source } : {}),
      provider: agentDescriptor(profileConfig.agentKind).provider,
      sponsor: await agentAccountName(profileConfig),
      brain: await readBrainVersion(profileConfig),
    },
    ...(deps.controls.codeSnippets ? { copyCode: (code: string) => deps.controls.codeSnippets!.put(code) } : {}),
  };
}

/** Put the job banner in front of the rendered answer so the card self-identifies. */
function headedState(state: RunState, header: string): RunState {
  return {
    ...state,
    blocks: [{ kind: 'text', content: `${header}\n\n`, streaming: false }, ...state.blocks],
  };
}

export function scheduleLabel(job: ScheduledJob): string {
  if (job.schedule.kind === 'cron') return describeCron(job.schedule.expr);
  return `单次 ${formatTime(job.schedule.at)}`;
}

export function formatTime(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Frame the ask so the agent knows it is running unattended: nobody is waiting
 * to answer a clarifying question, and the reply lands in a chat as-is.
 *
 * The job's own chat memory and the profile's skill index come along too: a
 * scheduled run has no conversation to pick context up from, so without this it
 * would be the one place the bot forgets everything it was taught.
 */
/** A job runs on its creator's authority, as their chat turns do. */
function jobRole(controls: Controls, job: ScheduledJob): RequesterRole {
  if (isCreator(controls, job.creatorId)) return 'owner';
  return canRunAdminCommand(controls.profileConfig, controls, job.creatorId).ok ? 'admin' : 'guest';
}

async function buildJobPrompt(
  deps: JobRunnerDeps,
  job: ScheduledJob,
  firedAt: number,
  skillHook = false,
): Promise<string> {
  const store = deps.controls.knowledge;
  // Chat memory is keyed by the *originating* chat's scope, not the job's own
  // `cron:<id>` scope — the job should inherit what that conversation taught
  // the bot, which is where it was created.
  const originScope = jobOriginScope(job);
  const built = store
    ? await buildKnowledgeContext({
        store,
        scopeId: originScope,
        role: jobRole(deps.controls, job),
        ...(deps.controls.profileConfig.access.skillAccess ? { skillAccess: deps.controls.profileConfig.access.skillAccess } : {}),
      }).catch(() => undefined)
    : undefined;
  const knowledge = skillHook ? built : withoutSkillWrite(built);
  // The 在办清单 of the chat the job belongs to (IM-05).
  const worklist = worklistSection(
    await worklistForPrompt(deps.profileDir, job.chatId, (err) =>
      log.warn('worklist', 'read-failed', { jobId: job.id, err: String(err) }),
    ),
  );
  return [
    ...(knowledge ? [promptSection('bridge_knowledge', knowledge), ''] : []),
    ...(worklist ? [worklist, ''] : []),
    `[定时任务 ${job.id}]`,
    `本次运行由 bridge 调度器在 ${formatTime(firedAt)} 触发（${scheduleLabel(job)}），没有人在旁边等着回答追问。`,
    '请直接完成任务并给出可以直接发到群里的结论；需要澄清的地方按最合理的假设推进，并在结论里说明假设。',
    '',
    '任务内容：',
    job.prompt,
  ].join('\n');
}
