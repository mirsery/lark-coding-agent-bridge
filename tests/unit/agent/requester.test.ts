import { describe, expect, it } from 'vitest';
import { requesterEnv } from '../../../src/agent/lark-channel-env';
import { runRequester } from '../../../src/bot/channel';
import { normalizeProfileConfig } from '../../../src/config/profile-schema';
import { chatGrantedReadOnlyRoots, chatGrantedSkills, chatSkillAccess } from '../../../src/policy/access';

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

  it("carries the chat's skill grants as LARK_REQUESTER_SKILLS (AUTH-03)", () => {
    expect(runRequester([msg('ou_a')], false, false, 'oc_1', ['ems-firmware-kb'])).toEqual({
      role: 'guest',
      ids: ['ou_a'],
      chatId: 'oc_1',
      skillGrants: ['ems-firmware-kb'],
    });
    expect(runRequester([msg('ou_a')], false, false, 'oc_1', []).skillGrants).toBeUndefined();
    expect(requesterEnv({ role: 'guest', ids: ['ou_a'], chatId: 'oc_1', skillGrants: ['a', 'b'] })).toEqual({
      LARK_REQUESTER_ROLE: 'guest',
      LARK_REQUESTER_ID: 'ou_a',
      LARK_REQUESTER_CHAT: 'oc_1',
      LARK_REQUESTER_SKILLS: 'a,b',
    });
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

describe('access.chatGrants (AUTH-03)', () => {
  const base = {
    schemaVersion: 2,
    agentKind: 'claude',
    accounts: { app: { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' } },
  };

  it('keeps chats with skills or read-only roots and drops malformed entries', () => {
    const cfg = normalizeProfileConfig({
      ...base,
      access: {
        chatGrants: {
          oc_1: { skills: [' ems-firmware-kb ', '', 3], readOnlyRoots: ['~/.brain/firmware'] },
          oc_2: { skills: [] },
          oc_3: 'nope',
          ' ': { skills: ['x'] },
        },
      },
    });
    expect(cfg.access.chatGrants).toEqual({
      oc_1: { skills: ['ems-firmware-kb'], readOnlyRoots: ['~/.brain/firmware'] },
    });
    expect(normalizeProfileConfig(base).access).not.toHaveProperty('chatGrants');
  });

  it("opens a chat's granted skills to everyone there and nowhere else", () => {
    const access = {
      skillAccess: { 'cilab-jira': 'admin' as const, 'ems-firmware-kb': 'owner' as const },
      chatGrants: { oc_1: { skills: ['ems-firmware-kb'], readOnlyRoots: ['~/.brain/firmware'] } },
    };
    expect(chatGrantedSkills(access, 'oc_1')).toEqual(['ems-firmware-kb']);
    expect(chatGrantedSkills(access, 'oc_2')).toEqual([]);
    expect(chatSkillAccess(access, 'oc_1')).toEqual({ 'cilab-jira': 'admin', 'ems-firmware-kb': 'guest' });
    expect(chatSkillAccess(access, 'oc_2')).toEqual(access.skillAccess);
    expect(chatSkillAccess({}, 'oc_2')).toBeUndefined();
    expect(chatGrantedReadOnlyRoots(access, 'oc_1')).toEqual(['~/.brain/firmware']);
    expect(chatGrantedReadOnlyRoots(access, 'oc_2')).toEqual([]);
  });
});
