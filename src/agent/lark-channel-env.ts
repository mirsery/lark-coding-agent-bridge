import { join } from 'node:path';
import type { RunRequester } from './types';

/**
 * The run's real senders for skill scripts: `LARK_REQUESTER_ROLE`
 * (owner | admin | guest), `LARK_REQUESTER_ID` (comma-separated open_ids),
 * `LARK_REQUESTER_CHAT`, and `LARK_REQUESTER_SKILLS` (comma-separated) when
 * the chat opens skills to everyone in it. Scripts trust these over
 * `--requester` / `--owner` flags, which the agent fills in itself.
 */
export function requesterEnv(requester: RunRequester | undefined): Record<string, string> {
  if (!requester) return {};
  return {
    LARK_REQUESTER_ROLE: requester.role,
    LARK_REQUESTER_ID: requester.ids.join(','),
    LARK_REQUESTER_CHAT: requester.chatId ?? '',
    ...(requester.skillGrants?.length ? { LARK_REQUESTER_SKILLS: requester.skillGrants.join(',') } : {}),
  };
}

export interface LarkChannelEnvContext {
  profile?: string;
  rootDir?: string;
  configPath?: string;
  larkCliConfigDir?: string;
  larkCliSourceConfigFile?: string;
}

export function buildLarkChannelEnv(context?: LarkChannelEnvContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    LARK_CHANNEL: '1',
  };
  const profile = nonEmpty(context?.profile);
  if (profile) env.LARK_CHANNEL_PROFILE = profile;

  const rootDir = nonEmpty(context?.rootDir);
  if (rootDir) env.LARK_CHANNEL_HOME = rootDir;

  const bridgeConfigPath = nonEmpty(context?.configPath);
  if (bridgeConfigPath) env.LARK_CHANNEL_BRIDGE_CONFIG = bridgeConfigPath;

  const configPath =
    nonEmpty(context?.larkCliSourceConfigFile) ??
    bridgeConfigPath ??
    (rootDir ? join(rootDir, 'config.json') : undefined);
  if (configPath) env.LARK_CHANNEL_CONFIG = configPath;

  const larkCliConfigDir = nonEmpty(context?.larkCliConfigDir);
  if (larkCliConfigDir) env.LARKSUITE_CLI_CONFIG_DIR = larkCliConfigDir;

  return env;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? value : undefined;
}
