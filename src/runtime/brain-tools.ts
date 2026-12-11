import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parse } from 'yaml';
import { log } from '../core/logger';
import { normalizeBrokerTools, type BrokerTool } from '../config/profile-schema';
import { matchesBot, type BotMatch } from '../scheduler/brain-jobs';

/**
 * Credentialed tools declared in the brain repo (the profile's knowledge
 * clone) as `tools.yaml`, so every machine that loads the brain gets the same
 * `bt` tools. Same fields as `access.guestSandbox.tools`, plus an optional
 * `runOn` (as in `jobs.yaml`; omitted means every bot).
 *
 * The repo is the owner's alone, so its entries are taken as they are and win
 * over a same-named entry in the profile config; the config keeps tools only
 * one machine has. Whether guest runs are sandboxed at all stays a profile
 * switch (`access.guestSandbox.enabled`). Credentials are never in the repo:
 * `secretFiles` names files on this machine.
 */
export const BRAIN_TOOLS_FILE = 'tools.yaml';

export interface BrainToolsResult {
  tools: BrokerTool[];
  errors: string[];
  otherBots: number;
}

/**
 * Parse `tools.yaml`. A relative `command` is a script in the repo: it is
 * made absolute against `root`, since the broker resolves paths from the
 * caller's working directory.
 */
export function parseBrainTools(text: string, bot: BotMatch, root: string): BrainToolsResult {
  const result: BrainToolsResult = { tools: [], errors: [], otherBots: 0 };
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (err) {
    result.errors.push(`${BRAIN_TOOLS_FILE} 不是合法的 YAML：${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    return result;
  }
  if (doc === null || doc === undefined) return result;
  const list = (doc as { tools?: unknown }).tools;
  if (!Array.isArray(list)) {
    result.errors.push(`${BRAIN_TOOLS_FILE} 顶层要有 tools 列表`);
    return result;
  }
  const seen = new Set<string>();
  list.forEach((raw, index) => {
    const entry = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
    const label = typeof entry?.name === 'string' ? entry.name : `第 ${index + 1} 条`;
    const [tool] = normalizeBrokerTools(entry ? [entry] : []);
    if (!tool) {
      result.errors.push(`${label}：name 只能用字母、数字、. _ -，command 必填`);
      return;
    }
    if (seen.has(tool.name)) {
      result.errors.push(`${label}：name 重复`);
      return;
    }
    seen.add(tool.name);
    const runOn = entry?.runOn === undefined ? undefined : typeof entry.runOn === 'string' ? [entry.runOn] : entry.runOn;
    if (runOn !== undefined) {
      if (!Array.isArray(runOn) || !runOn.every((r) => typeof r === 'string' && r.trim())) {
        result.errors.push(`${label}：runOn 写 bot 的飞书应用 id、bot 名字或 profile 名，可写多个`);
        return;
      }
      if (!matchesBot(runOn.map((r: string) => r.trim()), bot)) {
        result.otherBots++;
        return;
      }
    }
    const abs = (p: string) => (p.startsWith('~') || isAbsolute(p) ? p : join(root, p));
    const commands = (Array.isArray(tool.command) ? tool.command : [tool.command]).map(abs);
    result.tools.push({ ...tool, command: commands.length === 1 ? commands[0]! : commands });
  });
  return result;
}

/** The profile's tools with the brain's on top: a brain tool replaces a same-named one. */
export function mergeBrokerTools(local: readonly BrokerTool[], brain: readonly BrokerTool[]): BrokerTool[] {
  const names = new Set(brain.map((t) => t.name));
  return [...local.filter((t) => !names.has(t.name)), ...brain];
}

/**
 * `tools.yaml` as of now. The broker asks for its tools on every call, so this
 * re-reads only when the file, or the names this bot goes by, changed.
 */
export class BrainTools {
  private key: string | undefined;
  private result: BrainToolsResult = { tools: [], errors: [], otherBots: 0 };

  constructor(
    private readonly root: string,
    private readonly bot: () => BotMatch,
  ) {}

  get errors(): readonly string[] {
    return this.result.errors;
  }

  current(): BrokerTool[] {
    const file = join(this.root, BRAIN_TOOLS_FILE);
    let mtime = -1;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {
      // no file: no brain tools
    }
    const bot = this.bot();
    const key = JSON.stringify([mtime, bot]);
    if (key === this.key) return this.result.tools;
    this.key = key;
    try {
      this.result = mtime < 0 ? { tools: [], errors: [], otherBots: 0 } : parseBrainTools(readFileSync(file, 'utf8'), bot, this.root);
    } catch (err) {
      this.result = { tools: [], errors: [`${BRAIN_TOOLS_FILE} 读取失败：${String(err)}`], otherBots: 0 };
    }
    for (const error of this.result.errors) log.warn('broker', 'brain-tool-skipped', { error });
    if (mtime >= 0) {
      log.info('broker', 'brain-tools-loaded', {
        tools: this.result.tools.length,
        otherBots: this.result.otherBots,
        skipped: this.result.errors.length,
      });
    }
    return this.result.tools;
  }
}
