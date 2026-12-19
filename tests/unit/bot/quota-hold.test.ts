import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types.js';
import { isQuotaRefusalMessage } from '../../../src/agent/quota-refusal.js';
import { RESUME_GRACE_MS } from '../../../src/bot/auto-resume.js';
import { holdReleaseAt, QuotaHold, quotaHoldNotice } from '../../../src/bot/quota-hold.js';
import { renderText } from '../../../src/card/text-renderer.js';
import { initialState, reduce } from '../../../src/card/run-state.js';

const NOW = Date.UTC(2026, 11, 19, 8, 12);

describe('QuotaHold', () => {
  it('holds after a paused run with a future reset, until that reset', () => {
    const hold = new QuotaHold();
    hold.observe('paused', { limitType: 'five_hour', resetsAt: NOW + 3_600_000, at: NOW }, NOW);
    expect(hold.active(NOW + 1000)).toEqual({ until: NOW + 3_600_000, limitType: 'five_hour' });
    expect(hold.active(NOW + 3_600_000)).toBeUndefined();
  });

  it('does not hold without a known reset, or with one already past', () => {
    const hold = new QuotaHold();
    hold.observe('paused', { at: NOW }, NOW);
    expect(hold.active(NOW)).toBeUndefined();
    hold.observe('paused', { resetsAt: NOW - 1, at: NOW }, NOW);
    expect(hold.active(NOW)).toBeUndefined();
    hold.observe('error', { resetsAt: NOW + 1000, at: NOW }, NOW);
    expect(hold.active(NOW)).toBeUndefined();
  });

  it('rebuilds the hold after a restart from pending quota resumes', () => {
    const base = { chatId: 'oc', chatType: 'p2p' as const, senderId: 'ou', originMessageId: 'om', attempt: 1, createdAt: NOW };
    const hold = new QuotaHold();
    hold.restore(
      [
        // saved before resetsAt was recorded: reset = resumeAt - grace
        { ...base, scope: 'a', kind: 'quota', limitType: 'five_hour', resumeAt: NOW + 3_600_000 + RESUME_GRACE_MS },
        // later reset wins
        { ...base, scope: 'b', kind: 'quota', limitType: 'five_hour', resetsAt: NOW + 7_200_000, resumeAt: NOW + 7_260_000 },
        // unknown reset, interrupted run, past reset: ignored
        { ...base, scope: 'c', kind: 'quota', resumeAt: NOW + 9_000_000 },
        { ...base, scope: 'd', kind: 'interrupted', resumeAt: NOW + 9_000_000 },
        { ...base, scope: 'e', kind: 'quota', limitType: 'five_hour', resetsAt: NOW - 1, resumeAt: NOW + 59_999 },
      ],
      NOW,
    );
    expect(hold.active(NOW)).toEqual({ until: NOW + 7_200_000, limitType: 'five_hour' });

    const empty = new QuotaHold();
    empty.restore([{ ...base, scope: 'c', kind: 'quota', resumeAt: NOW + 9_000_000 }], NOW);
    expect(empty.active(NOW)).toBeUndefined();
  });

  it('lifts the hold once a run gets through again', () => {
    const hold = new QuotaHold();
    hold.observe('paused', { resetsAt: NOW + 3_600_000, at: NOW }, NOW);
    hold.observe('done', undefined, NOW + 10);
    expect(hold.active(NOW + 20)).toBeUndefined();
  });

  it('releases held messages just past the reset and says so in plain words', () => {
    const state = { until: NOW + 3_600_000, limitType: 'five_hour' };
    expect(holdReleaseAt(state)).toBe(NOW + 3_600_000 + RESUME_GRACE_MS);
    const notice = quotaHoldNotice(state);
    expect(notice).toContain('5 小时额度已用完');
    expect(notice).toContain('不用重发');
    expect(notice).not.toMatch(/error|ERROR|失败/);
  });
});

describe('quota refusals reported only in words', () => {
  it.each([
    ['codex', 'You’ve hit your usage limit. Upgrade to Pro or try again at 7:18 PM.'],
    ['claude', "You've hit your limit · resets 11pm (Asia/Shanghai)"],
    ['claude (older)', 'Claude AI usage limit reached|1760000000'],
    ['agy', '429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric generate_content_requests'],
    ['agy', 'You have exceeded your current quota, please check your plan and billing details.'],
  ])('%s: %s', (_agent, message) => {
    expect(isQuotaRefusalMessage(message)).toBe(true);
  });

  it.each([
    'Rate limit reached, retrying in 2s',
    '429 Too Many Requests',
    'codex app-server start-up failed: thread x already has an active writer',
    undefined,
  ])('leaves other errors alone: %s', (message) => {
    expect(isQuotaRefusalMessage(message)).toBe(false);
  });

  it('pauses the run instead of failing it, whatever the agent', () => {
    const events: AgentEvent[] = [
      { type: 'text', delta: '开始查' },
      { type: 'error', message: 'RESOURCE_EXHAUSTED: Quota exceeded', terminationReason: 'failed' },
    ];
    const state = events.reduce(reduce, initialState);
    expect(state.terminal).toBe('paused');
    expect(state.limit?.message).toContain('RESOURCE_EXHAUSTED');
    expect(state.errorMsg).toBeUndefined();
    expect(renderText(state)).not.toContain('agent 失败');
  });

  it('keeps the reset time an earlier quota report gave', () => {
    const events: AgentEvent[] = [
      { type: 'rate_limit', blocked: false, limitType: 'five_hour', resetsAt: NOW + 60_000, at: NOW },
      { type: 'error', message: "You've hit your limit", terminationReason: 'failed' },
    ];
    const state = events.reduce(reduce, initialState);
    expect(state.terminal).toBe('paused');
    expect(state.limit).toMatchObject({ limitType: 'five_hour', resetsAt: NOW + 60_000 });
  });

  it('still fails a run on an ordinary error', () => {
    const state = reduce(initialState, { type: 'error', message: 'boom', terminationReason: 'failed' });
    expect(state.terminal).toBe('error');
    expect(state.limit).toBeUndefined();
  });
});
