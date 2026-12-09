import { readFileSync } from 'node:fs';
import { themeConfirmationCard } from '../../card/confirmation-theme';
import { resolveAppPaths } from '../../config/app-paths';
import { readProfileCardTheme } from '../../config/profile-store';

export async function runThemeConfirmation(opts: { profile?: string; config?: string }): Promise<void> {
  const profile = opts.profile ?? process.env.LARK_CHANNEL_PROFILE;
  if (!profile) throw new Error('需要指定 --profile 或在 bridge 会话中运行');
  if (process.stdin.isTTY) throw new Error('请通过 stdin 传入确认卡 JSON');

  const config = opts.config ?? process.env.LARK_CHANNEL_BRIDGE_CONFIG ?? resolveAppPaths().configFile;
  const theme = await readProfileCardTheme(config, profile).catch(() => undefined);
  if (!theme) throw new Error('找不到指定 bot 的主题配置');

  let card: unknown;
  try {
    card = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    throw new Error('无法读取确认卡 JSON');
  }
  process.stdout.write(JSON.stringify(themeConfirmationCard(card, theme)) + '\n');
}
