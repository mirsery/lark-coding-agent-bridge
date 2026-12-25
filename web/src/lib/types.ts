import type { CardTheme } from "../../../src/config/card-theme";

/** An agent id from the backend registry (src/agent/registry.ts); the server validates it. */
export type AgentKind = string;
export type ProfileMode = "personal" | "team";
export type LarkCliIdentity = "bot-only" | "user-default";
export type MessageReply = "card" | "markdown" | "text";
export type CotMessages = "off" | "brief" | "detailed";

export interface Status {
  hosted: boolean;
  version: string;
  activeProfile?: string;
  online: number;
}

export interface BotInfo {
  id: string;
  pid: number;
  appId?: string;
  profileName: string;
  agentKind: AgentKind;
  version: string;
  botName?: string;
  startedAt?: string;
  uptimeMs: number;
}

export interface ProfileInfo {
  name: string;
  agentKind: AgentKind;
  active: boolean;
  running: boolean;
  /** True only when this console's own process hosts the channel; false with
   * running=true means a separate process owns it and start/stop here can't
   * act on it. */
  hostedHere: boolean;
}

export interface ModelOption {
  value: string;
  label: string;
}

export interface AgentFailoverView {
  current: AgentKind;
  standby: AgentKind | null;
  agents: { kind: AgentKind; name: string; ownerDmOnly: boolean }[];
  online: boolean;
}

export interface ConfigView {
  profile: string;
  agentKind: AgentKind;
  mode: ProfileMode;
  model: string;
  models: ModelOption[];
  /** '' means "follow the CLI default" (no `--effort` flag). */
  effort: string;
  /** Empty for non-claude profiles — hide the field when this is empty. */
  effortOptions: ModelOption[];
  effortHint: string;
  messageReply: MessageReply;
  cardTheme: CardTheme;
  showToolCalls: boolean;
  forceReplyInThread: boolean;
  smartSession: boolean;
  topicSessionRetentionMonths: number;
  autoWorktreeCleanup: boolean;
  /** 梦境整理 switch (manual runs: /dream run or the dream card). */
  dream: boolean;
  /** 自动整理 on top of {@link dream}. */
  dreamAuto: boolean;
  cotMessages: CotMessages;
  maxConcurrentRuns: number;
  memoryPressureGate: boolean;
  codingBoardRoots: string[];
  workspaceDir?: string;
  runIdleTimeoutMinutes: number;
  requireMentionInGroup: boolean;
  larkCliIdentity: LarkCliIdentity;
  meeting: MeetingConfig;
  access: {
    allowedUsers: string[];
    allowedChats: string[];
    admins: string[];
    /** chat_id → per-chat @-mention override (overrides requireMentionInGroup). */
    chatRequireMention: Record<string, boolean>;
  };
  /** True when this profile's process hosts the UI (edits apply live). */
  live?: boolean;
}

/** A chat the bot is a member of, for the group picker. */
export interface KnownChat {
  id: string;
  name: string;
}

/** One row of the tasks panel (an in-flight agent run, any profile). */
export interface RunInfo {
  profile: string;
  scope: string;
  /** Empty for runs with no chat (e.g. cloud-doc comment runs). */
  chatId: string;
  threadId?: string;
  /** Absent when unresolvable — show chatId instead. */
  chatName?: string;
  promptPreview: string;
  startedAt: number;
  elapsedMs: number;
  /** null = unknowable (run belongs to another process); 0 = known empty. */
  queueDepth: number | null;
  source: "im" | "comment";
  /** orphan = leftover record of a dead process; nothing actually running. */
  status: "running" | "orphan";
}

/** One session on the status page: a task row plus who started it and its latest step. */
export interface MonitorRun extends RunInfo {
  chatType?: "p2p" | "group";
  actorName?: string;
  /** 处理中 / a tool name / 子任务 · …, as the terminal monitor shows it. */
  activity: string;
  activityAt?: number;
}

export interface QuotaWindowInfo {
  /** 5 小时窗口 / 本周 */
  label: string;
  usedPercent: number;
  /** As the CLI words it; resetAt is the parsed instant when readable. */
  resets?: string;
  resetAt?: number;
}

/** One bot's group on the status page. */
export interface MonitorBot {
  profile: string;
  name: string;
  agent: string;
  online: boolean;
  /** Its runs live in the console's process, so they can be stopped here. */
  hosted: boolean;
  sponsor?: string;
  quota?: { windows: QuotaWindowInfo[]; blocked?: boolean };
  quotaLoading: boolean;
  runs: MonitorRun[];
}

export interface HostMetricsInfo {
  cpuPercent: number | null;
  temperatureC?: number | null;
  memoryTotal: number;
  memoryNonFree: number;
  /** Missing from an older backend, off macOS, or when sampling fails. */
  memoryUsed?: number;
  memoryCached?: number;
  memoryPressureLevel?: number;
  uptimeSeconds: number;
  disk?: { total: number; used: number; available: number; availableIncludingPurgeable?: number };
  io?: { disk: { read: number; write: number } | null; network: { read: number; write: number } | null };
}

/** Mirrors `CodingBoardSnapshot` in src/coding-board/snapshot.ts. */
export type CodingPhase = "构建中" | "构建排队" | "门禁失败" | "CI 失败" | "编码中" | "CI 中" | "待合并" | "等 review" | "门禁通过" | "闲置" | "已关闭" | "已合并";
export interface CodingJob { id: string; label: string; cmd: string; startedAt: number; state: "running" | "waiting" | "passed" | "failed" | "interrupted"; exitCode?: number; position?: number; logTail?: string[] }
export interface CodingSession { profile: string; scope: string; chatId: string; threadId?: string; chatName?: string; chatType?: string; running: boolean; startedAt?: number; ledger?: string; chatUrl?: string }
export interface CodingPr { number: number; title: string; branch: string; state: "open" | "closed" | "merged"; url?: string; review?: string; updatedAt?: number; checks?: { passed: number; failed: number; pending: number; skipped: number } }
export interface CodingWorktree { path: string; name: string; repo: string; branch?: string; dirty?: number; lastCommitAt?: number; phase: CodingPhase; jobs: CodingJob[]; pr?: CodingPr; sessions: CodingSession[]; activityAt?: number }
export interface CodingTask { key: string; jira?: string; title: string; repo: string; phase: CodingPhase; activityAt?: number; worktrees: CodingWorktree[]; ledger?: string; nextStep?: string }
export interface CodingWorker { name: string; type: "local" | "ssh"; online: boolean | null; reason?: string; checkedAt?: number; lastSeenAt?: number; downUntil?: number; accepting?: boolean; pausedAt?: number; pausedUntil?: number; network?: { state: "fast" | "slow"; detail: string; checkedAt: number }; cores?: number; memoryGb?: number; load?: number; web?: { ok: boolean; port: number; reason?: string }; slots: number; busy: number }
/** Mirrors `PoolWorker` in src/coding-board/workers.ts: one `[[worker]]` of the pool config (BOARD-07). */
export interface PoolWorker { name: string; host: string; slots?: number; dir?: string; paths?: string[]; envFile?: string; enabled?: boolean; web?: boolean; webPort?: number; custom?: string[] }
export interface CodingBoardInfo {
  observedAt: number;
  tasks: CodingTask[];
  merged: { key: string; title: string; worktrees: string[] }[];
  queue: { name: string; path: string; state: "running" | "waiting"; position?: number; sameTask?: boolean; cmd?: string; startedAt?: number; label?: string; worker?: string }[];
  /** Build machines (BOARD-03); absent from bridge versions before it. */
  workers?: CodingWorker[];
  workersError?: string;
  counts: Partial<Record<CodingPhase, number>>;
  idle: number;
  loading?: boolean;
  error?: string;
  /** Plan projects (BOARD-02); absent from bridge versions before it. */
  projects?: CodingProject[];
}

/** Mirrors `BoardProject` in src/coding-board/projects.ts. */
export type ProjectItemState = "todo" | "doing" | "waiting" | "blocked" | "done" | "cut";
export type ProjectMode = "auto" | "manual";
export interface CodingProjectItem { id: string; title: string; track?: string; due?: string; state: ProjectItemState; note?: string; pr?: string; updatedAt?: number; milestone: string }
export interface CodingProjectCounts { total: number; done: number; cut: number; doing: number; waiting: number; blocked: number; todo: number; percent: number }
export interface CodingProjectMilestone { id: string; title: string; due?: string; total: number; done: number; cut: number; percent: number; items: CodingProjectItem[] }
export interface CodingProject {
  id: string; title: string; mode: ProjectMode; due?: string; plan?: string; ledger?: string; repo: string; updatedAt: number; error?: string;
  totals: CodingProjectCounts; milestones: CodingProjectMilestone[]; current: CodingProjectItem[]; next?: CodingProjectItem; overdue: number;
  completedAt?: number;
}

/** Mirrors `ClusterBoard` in src/coding-board/cluster.ts: what a build machine's own page gets (BOARD-06). */
export type ClusterItem = Pick<CodingProjectItem, "id" | "title" | "state" | "due" | "pr">;
export interface ClusterBoard {
  version: 1;
  observedAt: number;
  host: { name: string; cores: number; load: number; cpuPercent?: number; memoryUsed?: number; memoryTotal?: number };
  workers: CodingWorker[];
  workersError?: string;
  queue: { name: string; state: "running" | "waiting"; position?: number; sameTask?: boolean; startedAt?: number; worker?: string }[];
  tasks: { key: string; title: string; repo: string; phase: CodingPhase; activityAt?: number; prs: Omit<CodingPr, "title" | "branch">[] }[];
  projects: (Pick<CodingProject, "id" | "title" | "due" | "totals" | "overdue"> & { current: ClusterItem[]; next?: ClusterItem })[];
}
/** `GET /api/cluster` of build-queue-web. Times in `self` and `request` are epoch seconds on the build machine. */
export interface ClusterInfo {
  self: { name: string; ack: string; busy: number; accepting: boolean; pausedAt?: number; pausedUntil?: number; hostAt: number } | null;
  board: ClusterBoard | null;
  request: { id: string; accepting: boolean; at: number } | null;
}

export interface MonitorInfo {
  now: number;
  host: string;
  cores: number;
  load: number;
  metrics?: HostMetricsInfo;
  bots: MonitorBot[];
  codingBoard?: CodingBoardInfo;
}

/** Owner user-identity auth status (for the "我的群" picker). */
export interface UserAuthStatus {
  loggedIn: boolean;
  userName?: string;
  openId?: string;
  scopes: string[];
}

/** OAuth device-flow start response. */
export interface DeviceLogin {
  verificationUrl: string;
  userCode?: string;
  deviceCode: string;
  expiresIn?: number;
}

/** A group the owner is in (for the "我的群" picker). */
export interface UserChat {
  id: string;
  name: string;
  botInIt: boolean;
}

// ── in-meeting agent ──────────────────────────────────────────────────────────

export type MeetingRespondIn = "meeting" | "im" | "both";
export type MeetingSummaryTarget = "origin" | "owner";

export interface MeetingConfig {
  enabled: boolean;
  autoJoinOnInvite: boolean;
  transcript: { keep: number; stabilizeMs: number };
  respondIn: MeetingRespondIn;
  trigger: string;
  pollIntervalMs: number;
  summaryOnEnd: boolean;
  summaryTarget: MeetingSummaryTarget;
}

export interface MeetingSessionInfo {
  meetingId: string;
  meetingNo: string;
  topic?: string;
  startedAt: string;
  source: "push" | "poll";
  transcriptLines: number;
  participants: number;
  ingested: number;
  /** Raw activity items per event type; `?`-prefixed keys were unparseable. */
  eventCounts: Record<string, number>;
  ended: boolean;
}

export interface MeetingsView {
  available: boolean;
  reason?: string;
  sessions: MeetingSessionInfo[];
  push: { hooked: boolean; reason?: string; received: number; lastAt?: string };
}

export interface MeetingPreflight {
  status: "ok" | "scope-missing" | "not-in-beta" | "unknown";
  message: string;
  missingScopes: string[];
  /** Feishu scope-apply URL — opaque, render as link/QR only. */
  consoleUrl?: string;
  requiredEvents: string[];
  /** Every app scope the feature needs, with what each unlocks. */
  requiredScopes: { scope: string; purpose: string }[];
  betaChatUrl?: string;
}

export interface OnboardState {
  hasConfig: boolean;
  activeProfile?: string;
  profiles: string[];
  detectedAgents: AgentKind[];
  agents: { kind: AgentKind; displayName: string }[];
}

/** One shared skill library (`/skills lib`). */
export interface SkillLibrary {
  name: string;
  /** `external`: a third party's library, pinned and updated by hand. */
  owner: "self" | "external";
  /** Credentials masked. */
  url: string;
  ref?: string;
  path?: string;
  include?: string[];
  exclude?: string[];
  /** A local mirror exists. */
  present: boolean;
  commit?: string;
  commitAt?: number;
  lastSyncAt?: number;
  lastError?: string;
  skills: { name: string; description: string }[];
  /** Not loaded: an earlier skill has the same name. */
  shadowed: string[];
  /** External libraries: the fetched upstream compared with the pin. */
  pending?: LibraryPending;
}

export interface LibraryPending {
  upstream: string;
  ahead?: number;
  added: string[];
  removed: string[];
  changed: string[];
}

export interface LibrarySyncResult {
  name: string;
  ok: boolean;
  commit?: string;
  changed?: boolean;
  pending?: LibraryPending;
  error?: string;
}

export interface SkillsView {
  /** True when this console's process runs the profile (settings apply at once). */
  live: boolean;
  syncIntervalMinutes: number;
  libraries: SkillLibrary[];
  results?: LibrarySyncResult[];
}

export interface KnowledgeSyncRecord {
  at: number;
  trigger: "auto" | "manual";
  ok: boolean;
  error?: string;
}

/** The profile's knowledge directory and its git remote (`/knowledge`). */
export interface KnowledgeView {
  live: boolean;
  dir: string;
  /** The directory is a git repository of its own. */
  repo: boolean;
  remote?: string;
  branch?: string;
  ahead?: number;
  behind?: number;
  dirty?: boolean;
  profileMemories: number;
  ownSkills: number;
  syncIntervalMinutes: number;
  autoSync?: { syncing: boolean; failures: number; last?: KnowledgeSyncRecord };
  outcome?: { committed: number; pulled: boolean; pushed: boolean; note?: string };
  note?: string;
}

export type DreamRunStatus = "queued" | "running" | "deferred" | "succeeded" | "failed" | "cancelled";

export interface DreamRun {
  id: string;
  status: DreamRunStatus;
  trigger: "manual" | "auto";
  startedAt: number;
  endedAt?: number;
  note?: string;
  sessions: number;
  memoryItems: number;
  skillItems: number;
  rejected: number;
  deferred: number;
  targets: { label: string; phase: string; items: number; prUrl?: string; prNumber?: number; error?: string; revertPrUrl?: string }[];
}

/** One look by 自动整理: what it started, or what held it back. */
export interface DreamAutoCheck {
  at: number;
  started?: string;
  block?: string;
  reason?: string;
  material?: { scopes: number; sessions: number; chars: number; tasks?: number; fallback?: boolean };
  openPrs?: number;
  quota?: { percent: number; label: string } | { unknown: true };
}

/** 梦境整理 (`/dream`): status, recent runs and their Draft PRs. */
export interface DreamView {
  /** True when this console's process runs the profile (run / cancel available). */
  live: boolean;
  enabled: boolean;
  agent: string;
  settings: { maxSessions: number; maxInputChars: number; maxRunMinutes: number; minIdleMinutes: number; skillLibrary?: string; scopes?: string[] };
  targets: { knowledge: { url?: string; problem?: string }; skills: { library?: string; problem?: string } };
  running?: DreamRun;
  runs: DreamRun[];
  lastSucceededAt?: number;
  openedPrs: number;
  pendingDrafts: number;
  trackedSessions: number;
  auto: {
    enabled: boolean;
    settings: {
      window: { start: number; end: number; text: string };
      timezone: string;
      minScopes: number;
      minInputChars: number;
      minIntervalDays: number;
      maxIntervalDays: number;
      maxOpenPrs: number;
      maxAutoFailures: number;
      maxQuotaPercent: number;
    };
    ledger: { consecutiveFailures: number; lastCompletedAt?: number; lastCheck?: DreamAutoCheck };
  };
  message?: string;
}
