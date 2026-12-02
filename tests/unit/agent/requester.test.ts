import { describe, expect, it } from 'vitest';
import { requesterEnv } from '../../../src/agent/lark-channel-env';
import { runRequester } from '../../../src/bot/channel';
import { normalizeProfileConfig } from '../../../src/config/profile-schema';

const msg = (senderId: string) => ({ senderId }) as Parameters<typeof runRequester>[0][number];

describe('run requester', () => {
  it('names the role and every distinct sender', () => {
    expect(runRequester([msg('ou_a'), msg('ou_b'), msg('ou_a')], false, false, 'oc_1')).toEqual({
      role: 'guest',
      ids: ['ou_a', 'ou_b'],
      chatId: 'oc_1',
    });
    expect(runRequester([msg('ou_boss')], true, true, 'oc_1').role).toBe('owner');
    expect(runRequester([msg('ou_ops')], false, true, 'oc_1').role).toBe('admin');
  });

  it('rides on the environment as LARK_REQUESTER_*', () => {
    expect(requesterEnv({ role: 'admin', ids: ['ou_a', 'ou_b'], chatId: 'oc_1' })).toEqual({
      LARK_REQUESTER_ROLE: 'admin',
      LARK_REQUESTER_ID: 'ou_a,ou_b',
      LARK_REQUESTER_CHAT: 'oc_1',
    });
    expect(requesterEnv(undefined)).toEqual({});
  });
});

describe('access.skillAccess', () => {
  it('keeps known levels and drops the rest', () => {
    const base = {
      schemaVersion: 2,
      agentKind: 'claude',
      accounts: { app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' } },
    };
    const cfg = normalizeProfileConfig({
      ...base,
      access: { skillAccess: { 'cilab-jira': 'admin', x: 'root', ' y ': 'owner', z: 1 } },
    });
    expect(cfg.access.skillAccess).toEqual({ 'cilab-jira': 'admin', y: 'owner' });
    expect(normalizeProfileConfig(base).access).not.toHaveProperty('skillAccess');
  });
});
