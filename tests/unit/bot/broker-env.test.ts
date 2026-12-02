import { describe, expect, it } from 'vitest';
import { brokerLarkChannelEnv } from '../../../src/bot/channel';

describe('brokerLarkChannelEnv', () => {
  it('gives broker-run tools the profile lark-cli env', () => {
    const env = brokerLarkChannelEnv({
      rootDir: '/home/x/.lark-channel',
      profile: 'claude',
      configFile: '/home/x/.lark-channel/config.json',
      larkCliConfigDir: '/home/x/.lark-channel/profiles/claude/lark-cli',
      larkCliSourceConfigFile: '/home/x/.lark-channel/profiles/claude/lark-cli-source/config.json',
    } as never);
    expect(env).toMatchObject({
      LARK_CHANNEL: '1',
      LARK_CHANNEL_PROFILE: 'claude',
      LARK_CHANNEL_HOME: '/home/x/.lark-channel',
      LARKSUITE_CLI_CONFIG_DIR: '/home/x/.lark-channel/profiles/claude/lark-cli',
    });
  });

  it('is empty without a profile', () => {
    expect(brokerLarkChannelEnv(undefined)).toEqual({});
  });
});
