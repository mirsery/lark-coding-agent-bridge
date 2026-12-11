import { parse } from 'yaml';
import type { EffortLevel } from '../config/schema';
import { CronParseError, parseCron } from './cron';
import type { ScheduledJob } from './types';

/**
 * Scheduled jobs declared in the brain repo (the profile's knowledge clone)
 * as `jobs.yaml`, so every bot that loads the same brain also gets the same
 * schedule — each job pinned to the bot(s) that should run it with `runOn`.
 *
 * The file holds declarations only. Run state (next fire, last run, failure
 * streak, a local pause) stays in the profile's own `jobs.json`, so pulling
 * the repo never rewinds a schedule and two machines never fight over it.
 */
export const BRAIN_JOBS_FILE = 'jobs.yaml';

/** What a `runOn` entry is matched against: any of the three names a bot goes by. */
export interface BotMatch {
  /** Bridge profile name, e.g. `claude`. */
  profile: string;
  /** Feishu app id, e.g. `cli_a1b2…` — the one name that is unique across machines. */
  appId?: string;
  /** The bot's IM display name, e.g. `CC`. */
  botName?: string;
}

export interface BrainJobsResult {
  /** Jobs whose `runOn` names this bot, ready for the store. */
  jobs: ScheduledJob[];
  /** Declarations that were skipped, one line each, for the log and `/cron list`. */
  errors: string[];
  /** How many declarations named other bots. */
  otherBots: number;
}

const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export function matchesBot(runOn: readonly string[], bot: BotMatch): boolean {
  const names = [bot.profile, bot.appId, bot.botName].filter((n): n is string => Boolean(n));
  return runOn.some((r) => names.includes(r));
}

/**
 * Parse `jobs.yaml`. `ownerId` becomes every job's creator: a brain job runs
 * with the bot owner's access, the same as a job the owner added with `/cron`.
 */
export function parseBrainJobs(text: string, bot: BotMatch, ownerId: string): BrainJobsResult {
  const result: BrainJobsResult = { jobs: [], errors: [], otherBots: 0 };
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (err) {
    result.errors.push(`${BRAIN_JOBS_FILE} 不是合法的 YAML：${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    return result;
  }
  if (doc === null || doc === undefined) return result;
  const list = (doc as { jobs?: unknown }).jobs;
  if (!Array.isArray(list)) {
    result.errors.push(`${BRAIN_JOBS_FILE} 顶层要有 jobs 列表`);
    return result;
  }
  const seen = new Set<string>();
  list.forEach((raw, index) => {
    const label = typeof (raw as { id?: unknown })?.id === 'string' ? (raw as { id: string }).id : `第 ${index + 1} 条`;
    const checked = checkJob(raw);
    if (typeof checked === 'string') {
      result.errors.push(`${label}：${checked}`);
      return;
    }
    if (seen.has(checked.id)) {
      result.errors.push(`${label}：id 重复`);
      return;
    }
    seen.add(checked.id);
    if (!matchesBot(checked.runOn, bot)) {
      result.otherBots++;
      return;
    }
    result.jobs.push({
      id: checked.id,
      ...(checked.name ? { name: checked.name } : {}),
      prompt: checked.prompt,
      schedule: { kind: 'cron', expr: checked.cron },
      chatId: checked.chat,
      chatType: checked.chatType,
      ...(checked.thread ? { threadId: checked.thread } : {}),
      ...(checked.anchor ? { anchorMessageId: checked.anchor } : {}),
      creatorId: ownerId,
      ...(checked.cwd ? { cwd: checked.cwd } : {}),
      session: checked.session,
      ...(checked.effort ? { effort: checked.effort } : {}),
      enabled: checked.enabled,
      createdAt: index,
      source: 'brain',
      runOn: checked.runOn,
    });
  });
  return result;
}

interface CheckedJob {
  id: string;
  name?: string;
  runOn: string[];
  cron: string;
  chat: string;
  chatType: ScheduledJob['chatType'];
  thread?: string;
  anchor?: string;
  cwd?: string;
  session: ScheduledJob['session'];
  effort?: EffortLevel;
  enabled: boolean;
  prompt: string;
}

/** One declaration, or why it is skipped (in Chinese: the reason surfaces in chat). */
function checkJob(raw: unknown): CheckedJob | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '不是一个对象';
  const j = raw as Record<string, unknown>;
  const str = (key: string): string | undefined =>
    typeof j[key] === 'string' && (j[key] as string).trim() ? (j[key] as string).trim() : undefined;

  const id = str('id');
  if (!id || !ID.test(id)) return 'id 必填，只能用字母、数字、- 和 _，最长 40 个字符';
  const runOn = typeof j.runOn === 'string' ? [j.runOn] : j.runOn;
  if (!Array.isArray(runOn) || runOn.length === 0 || !runOn.every((r) => typeof r === 'string' && r.trim())) {
    return 'runOn 必填：写 bot 的飞书应用 id、bot 名字或 profile 名，可写多个';
  }
  const cron = str('cron');
  if (!cron) return 'cron 必填（五段 cron 表达式）';
  try {
    parseCron(cron);
  } catch (err) {
    if (err instanceof CronParseError) return `cron 表达式无效：${cron}`;
    throw err;
  }
  const chat = str('chat');
  if (!chat) return 'chat 必填（结果发到哪个会话的 chat_id）';
  const chatType = str('chatType') ?? 'group';
  if (chatType !== 'p2p' && chatType !== 'group' && chatType !== 'topic') return 'chatType 只能是 p2p、group 或 topic';
  const session = str('session') ?? 'fresh';
  if (session !== 'fresh' && session !== 'continue') return 'session 只能是 fresh 或 continue';
  const effort = str('effort');
  if (effort && !EFFORTS.includes(effort)) return `effort 只能是 ${EFFORTS.join('、')}`;
  if (j.enabled !== undefined && typeof j.enabled !== 'boolean') return 'enabled 只能是 true 或 false';
  const prompt = str('prompt');
  if (!prompt) return 'prompt 必填';
  const name = str('name');
  const thread = str('thread');
  const anchor = str('anchor');
  const cwd = str('cwd');
  return {
    id,
    ...(name ? { name } : {}),
    runOn: runOn.map((r: string) => r.trim()),
    cron,
    chat,
    chatType,
    ...(thread ? { thread } : {}),
    ...(anchor ? { anchor } : {}),
    ...(cwd ? { cwd } : {}),
    session,
    ...(effort ? { effort: effort as EffortLevel } : {}),
    enabled: j.enabled !== false,
    prompt,
  };
}
