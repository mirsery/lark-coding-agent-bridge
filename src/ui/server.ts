import { isAgentKind } from '../agent/registry';
import { agentFailoverView, parseAgentSwitch } from '../runtime/agent-failover';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { log } from '../core/logger';
import { readActiveProfile } from '../config/profile-store';
import type { MutableProfileState } from '../config/config-ops';
import consoleHtml from './generated/index.html';
import {
  addBotToChatView,
  meetingJoin,
  meetingPreflight,
  meetingLeave,
  meetingsView,
  applyConfig,
  applyConfigToDisk,
  readConfigView,
  listChats,
  loadProfileState,
  mutateAccess,
  userAuthStatus,
  userChatsView,
  userLoginComplete,
  userLoginStart,
} from './api';
import { activateProfile, listBots, listProfiles } from './fleet';
import { dreamView, mutateDream } from './dream';
import { knowledgeView, mutateKnowledge, mutateSkills, skillsView } from './knowledge';
import { listRuns, stopRun } from './runs';
import { monitorView, type MonitorReader } from './monitor';
import { addPoolWorkerView, checkPoolWorkerView, poolWorkersView, removePoolWorkerView, setProjectArchivedView, setProjectModeView, setWorkerAcceptingView, updatePoolWorkerView } from './coding';
import { createMonitorReader } from '../terminal/snapshot';
import { onboardCreate, onboardState, onboardValidate } from './onboard';
import { finishQrRegistration, qrStatus, startQrRegistration } from './qr-register';
import {
  checkToken,
  HttpError,
  isLocalRequest,
  readJsonBody,
  sendHtml,
  sendJson,
} from './http';
import type { Controls } from '../commands';
import type { UiServerDeps, UiServerHandle } from './types';

const DEFAULT_HOST = '127.0.0.1';
/** The status page polls every 5s; host metrics are sampled at most that often. */
const MONITOR_SAMPLE_MS = 5_000;

/** Deps plus the per-server state requests share (the status page's caches). */
type ServerContext = UiServerDeps & { readMonitor: MonitorReader };

/**
 * Start the supervisor's single management console. Binds 127.0.0.1, mints a
 * random per-process token gating every `/api/*` call, rejects non-localhost /
 * cross-origin. Backed by the supervisor: it can list/start/stop/configure any
 * profile in-process (online → live; offline → written to disk).
 */
export async function startUiServer(deps: UiServerDeps): Promise<UiServerHandle> {
  const host = deps.host ?? DEFAULT_HOST;
  const token = randomBytes(32).toString('hex');
  // One reader per server, so the account cache (60s) and CPU deltas survive between polls.
  const read = createMonitorReader(MONITOR_SAMPLE_MS);
  const ctx: ServerContext = { ...deps, readMonitor: deps.readMonitor ?? ((rootDir, now) => read(rootDir, undefined, now)) };

  const server = createServer((req, res) => {
    handle(req, res, ctx, token).catch((err) => {
      log.warn('ui', 'request-failed', { err: String(err) });
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.end();
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.port ?? 0, host, () => resolve((server.address() as AddressInfo).port));
  });

  const url = `http://${host}:${port}/?token=${token}`;
  log.info('ui', 'listening', { url: `http://${host}:${port}` });

  return {
    url,
    token,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerContext,
  token: string,
): Promise<void> {
  if (!isLocalRequest(req)) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  if (!path.startsWith('/api/')) {
    if (path === '/' || path === '/index.html') sendHtml(res, consoleHtml);
    else sendJson(res, 404, { error: 'not found' });
    return;
  }

  if (!checkToken(req, url, token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  try {
    await route(req, res, deps, url);
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, { error: err.message });
      return;
    }
    throw err;
  }
}

/** Resolve the target profile's state + whether edits apply live (online). */
async function resolveTargetState(
  deps: UiServerDeps,
  url: URL,
): Promise<{ state: MutableProfileState; live: boolean; controls?: Controls }> {
  const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
  if (!profile) throw new HttpError(400, 'no profile');
  const controls = deps.supervisor.controlsFor(profile);
  if (controls) return { state: controls, live: true, controls };
  return { state: await loadProfileState(profile, deps.rootDir), live: false };
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerContext,
  url: URL,
): Promise<void> {
  const path = url.pathname;
  const method = req.method ?? 'GET';
  const g = method === 'GET';
  const p = method === 'POST';
  const sup = deps.supervisor;

  if (path === '/api/status' && g) {
    sendJson(res, 200, {
      hosted: true,
      version: deps.version,
      activeProfile: await readActiveProfile(deps.rootDir),
      online: sup.list().length,
    });
    return;
  }

  // --- online channels ---
  if (path === '/api/bots' && g) {
    sendJson(res, 200, { bots: listBots(sup, deps.version, Date.now()) });
    return;
  }

  // --- status page: bots with quota and sessions, host metrics ---
  if (path === '/api/monitor' && g) {
    sendJson(res, 200, await monitorView(sup, deps.readMonitor, deps.rootDir));
    return;
  }

  // --- coding board: plan project gear (自动挡 / 手动挡) and 归档 ---
  const projectMode = /^\/api\/coding\/projects\/([^/]+)\/mode$/.exec(path);
  if (projectMode && p) {
    let id: string;
    try { id = decodeURIComponent(projectMode[1]!); } catch { throw new HttpError(404, 'project not found'); }
    sendJson(res, 200, await setProjectModeView(deps.rootDir, id, await readJsonBody(req)));
    return;
  }
  const projectArchive = /^\/api\/coding\/projects\/([^/]+)\/archive$/.exec(path);
  if (projectArchive && p) {
    let id: string;
    try { id = decodeURIComponent(projectArchive[1]!); } catch { throw new HttpError(404, 'project not found'); }
    sendJson(res, 200, await setProjectArchivedView(deps.rootDir, id, await readJsonBody(req)));
    return;
  }

  const workerAccepting = /^\/api\/coding\/workers\/([^/]+)\/accepting$/.exec(path);
  if (workerAccepting && p) {
    let name: string;
    try { name = decodeURIComponent(workerAccepting[1]!); } catch { throw new HttpError(404, 'build machine not found'); }
    sendJson(res, 200, await setWorkerAcceptingView(name, await readJsonBody(req)));
    return;
  }
  // --- build machines in the pool config: list, add, edit, remove, check (BOARD-07) ---
  if (path === '/api/coding/workers' && (g || p)) {
    sendJson(res, 200, g ? await poolWorkersView() : await addPoolWorkerView(await readJsonBody(req)));
    return;
  }
  const poolWorker = /^\/api\/coding\/workers\/([^/]+)(\/remove|\/check)?$/.exec(path);
  if (poolWorker && p) {
    let name: string;
    try { name = decodeURIComponent(poolWorker[1]!); } catch { throw new HttpError(404, 'build machine not found'); }
    sendJson(res, 200, poolWorker[2] === '/remove' ? await removePoolWorkerView(name) : poolWorker[2] === '/check' ? await checkPoolWorkerView(name) : await updatePoolWorkerView(name, await readJsonBody(req)));
    return;
  }

  // --- runs (tasks panel) ---
  if (path === '/api/runs' && g) {
    sendJson(res, 200, { runs: await listRuns(sup, deps.rootDir) });
    return;
  }
  if (path === '/api/runs/stop' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; scope?: string };
    sendJson(res, 200, stopRun(sup, body));
    return;
  }

  // --- profiles ---
  if (path === '/api/profiles' && g) {
    sendJson(res, 200, { profiles: await listProfiles(sup, deps.rootDir) });
    return;
  }
  if (path === '/api/profiles/start' && p) {
    const body = (await readJsonBody(req)) as { profile?: string };
    if (!body.profile) throw new HttpError(400, 'profile is required');
    try {
      await sup.startProfile(body.profile);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : String(err));
    }
    sendJson(res, 200, { ok: true, profile: body.profile });
    return;
  }
  if (path === '/api/profiles/stop' && p) {
    const body = (await readJsonBody(req)) as { profile?: string };
    if (!body.profile) throw new HttpError(400, 'profile is required');
    await sup.stopProfile(body.profile);
    sendJson(res, 200, { ok: true, profile: body.profile });
    return;
  }
  if (path === '/api/profiles/activate' && p) {
    const body = (await readJsonBody(req)) as { profile?: string };
    if (!body.profile) throw new HttpError(400, 'profile is required');
    sendJson(res, 200, await activateProfile(body.profile, deps.rootDir));
    return;
  }
  if (path === '/api/profiles/validate' && p) {
    sendJson(res, 200, await onboardValidate(await readJsonBody(req)));
    return;
  }
  if (path === '/api/profiles/qr/start' && p) {
    sendJson(res, 200, await startQrRegistration(deps.rootDir));
    return;
  }
  if (path === '/api/profiles/qr/status' && g) {
    const sessionId = url.searchParams.get('sessionId');
    if (!sessionId) throw new HttpError(400, 'sessionId is required');
    sendJson(res, 200, qrStatus(sessionId));
    return;
  }
  if (path === '/api/profiles/qr/finish' && p) {
    sendJson(res, 200, await finishQrRegistration(await readJsonBody(req), deps.rootDir));
    return;
  }
  if (path === '/api/profiles' && p) {
    sendJson(res, 200, await onboardCreate(await readJsonBody(req), deps.rootDir));
    return;
  }
  if (path === '/api/onboard/state' && g) {
    sendJson(res, 200, await onboardState(deps.rootDir));
    return;
  }

  // --- per-profile config ---
  if (path === '/api/config/agent' && (g || p)) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'no profile');
    if (p) {
      const body = await readJsonBody(req) as { action?: unknown; standby?: unknown } | null;
      try {
        if (body?.action === 'standby' && (body.standby === null || isAgentKind(body.standby)) && sup.configureStandby) {
          await sup.configureStandby(profile, body.standby);
        } else if (body?.action === 'switch' && sup.switchAgent) {
          await sup.switchAgent(profile, parseAgentSwitch(body));
        } else {
          throw new Error('无效的 agent 设置');
        }
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
    }
    const { profileConfig } = await loadProfileState(profile, deps.rootDir);
    const status = (await listProfiles(sup, deps.rootDir)).find((entry) => entry.name === profile);
    sendJson(res, 200, { ...agentFailoverView(profileConfig), online: status?.running === true });
    return;
  }
  if (path === '/api/config' && g) {
    const { state, live } = await resolveTargetState(deps, url);
    sendJson(res, 200, await readConfigView(state, live));
    return;
  }
  if (path === '/api/config' && p) {
    const { state, live, controls } = await resolveTargetState(deps, url);
    const body = await readJsonBody(req);
    sendJson(res, 200, live && controls ? await applyConfig(controls, body) : await applyConfigToDisk(state, body));
    return;
  }
  if (path === '/api/access' && p) {
    const { state } = await resolveTargetState(deps, url);
    sendJson(res, 200, await mutateAccess(state, await readJsonBody(req)));
    return;
  }
  if (path === '/api/chats' && g) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    sendJson(res, 200, await listChats(profile ? sup.channelFor(profile) : undefined));
    return;
  }

  // --- shared skill libraries (/skills lib) and knowledge repo (/knowledge) ---
  if (path === '/api/skills' && g) {
    sendJson(res, 200, await skillsView(await resolveTargetState(deps, url)));
    return;
  }
  if (path === '/api/skills' && p) {
    const target = await resolveTargetState(deps, url);
    sendJson(res, 200, await mutateSkills(target, await readJsonBody(req)));
    return;
  }
  if (path === '/api/knowledge' && g) {
    sendJson(res, 200, await knowledgeView(await resolveTargetState(deps, url)));
    return;
  }
  if (path === '/api/knowledge' && p) {
    const target = await resolveTargetState(deps, url);
    sendJson(res, 200, await mutateKnowledge(target, await readJsonBody(req)));
    return;
  }

  // --- 梦境整理 (/dream) ---
  if (path === '/api/dream' && g) {
    sendJson(res, 200, await dreamView(await resolveTargetState(deps, url)));
    return;
  }
  if (path === '/api/dream' && p) {
    const target = await resolveTargetState(deps, url);
    sendJson(res, 200, await mutateDream(target, await readJsonBody(req)));
    return;
  }

  // --- "我的群": owner's groups via user identity (lark-cli device-flow auth) ---
  if (path === '/api/auth/status' && g) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'no profile');
    sendJson(res, 200, await userAuthStatus(profile, deps.rootDir));
    return;
  }
  if (path === '/api/auth/login/start' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; scopes?: unknown };
    const profile = body.profile ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'profile is required');
    const scopes = Array.isArray(body.scopes)
      ? body.scopes.filter((s): s is string => typeof s === 'string')
      : undefined;
    sendJson(res, 200, await userLoginStart(profile, deps.rootDir, scopes));
    return;
  }
  if (path === '/api/auth/login/complete' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; deviceCode?: string };
    const profile = body.profile ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'profile is required');
    sendJson(res, 200, await userLoginComplete(profile, deps.rootDir, body));
    return;
  }
  if (path === '/api/user-chats' && g) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'no profile');
    const query = url.searchParams.get('query') ?? undefined;
    const pageToken = url.searchParams.get('pageToken') ?? undefined;
    sendJson(res, 200, await userChatsView(profile, deps.rootDir, sup.channelFor(profile), { query, pageToken }));
    return;
  }
  if (path === '/api/chats/add-bot' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; chatId?: string };
    const profile = body.profile ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'profile is required');
    sendJson(res, 200, await addBotToChatView(profile, deps.rootDir, body));
    return;
  }

  // --- in-meeting agent (智能体入会) ---
  if (path === '/api/meetings' && g) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'no profile');
    const controls = sup.controlsFor(profile);
    // Falls back to disk config so a stopped profile still reports why it's
    // unavailable rather than looking broken.
    const enabled = controls
      ? controls.profileConfig.meeting.enabled
      : (await loadProfileState(profile, deps.rootDir)).profileConfig.meeting.enabled;
    sendJson(res, 200, meetingsView(controls?.meeting, enabled));
    return;
  }
  if (path === '/api/meetings/preflight' && g) {
    const profile = url.searchParams.get('profile') ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'no profile');
    // The probe needs some user open_id; the bot owner is the natural choice.
    const probeUserId = sup.controlsFor(profile)?.botOwnerId;
    sendJson(res, 200, await meetingPreflight(profile, deps.rootDir, probeUserId));
    return;
  }
  if (path === '/api/meetings/join' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; meetingNo?: string };
    const profile = body.profile ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'profile is required');
    sendJson(res, 200, await meetingJoin(sup.controlsFor(profile)?.meeting, body));
    return;
  }
  if (path === '/api/meetings/leave' && p) {
    const body = (await readJsonBody(req)) as { profile?: string; meetingId?: string };
    const profile = body.profile ?? (await readActiveProfile(deps.rootDir));
    if (!profile) throw new HttpError(400, 'profile is required');
    sendJson(res, 200, await meetingLeave(sup.controlsFor(profile)?.meeting, body));
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}
