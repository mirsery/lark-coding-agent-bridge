import { describe, expect, it } from 'vitest';
import { recommendCurrentTurnEffort } from '../../../src/session/current-turn-effort';

describe('IM-06 current turn effort', () => {
  it.each([
    [['谢谢'], false, 'low'],
    [['什么是消息去重？'], false, 'medium'],
    [['帮我查一下 PR 状态'], false, 'medium'],
    [['中文回复'], false, 'medium'],
    [['给我个和售后的英文回复'], false, 'medium'],
    [['用中文回复并修复超时故障'], false, 'high'],
    [['请排查这个超时'], false, 'high'],
    [['什么是消息去重？', '继续排查这个故障'], false, 'high'],
    [['继续'], true, 'follow-up'],
    [['什么是这个？'], true, undefined],
    [['谢谢'], true, undefined],
    [['看看这个'], false, undefined],
    [['查一下这个澳洲设备'], false, undefined],
    [['解释一下这个'], false, undefined],
    [['幂等是什么意思？'], false, 'medium'],
    [['工作模式0 是什么意思？'], false, undefined],
    [['谢谢', '看看这个'], false, undefined],
    [['什么是 A\n然后解释 B'], false, undefined],
  ] as const)('classifies %j with context=%s as %s', (messages, context, level) => {
    expect(recommendCurrentTurnEffort(messages, context)).toBe(level);
  });
});
