import { describe, expect, it } from 'vitest';
import {
  THREAD_LOOKUP_TIMEOUT,
  ackThenRun,
  callbackClickToast,
  cardActionLagMs,
  isAgentCallbackClick,
  withLookupTimeout,
} from '../../../src/card/ack.js';

describe('ackThenRun', () => {
  it('returns before slow work finishes so the Feishu callback is answered at once', async () => {
    let release!: () => void;
    let done = false;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const result = ackThenRun(async () => { await gate; done = true; }, () => {});
    expect(result).toBeUndefined();
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(done).toBe(true);
  });

  it('routes sync throws and rejections to onError instead of the caller', async () => {
    const errors: unknown[] = [];
    expect(() => ackThenRun(() => { throw new Error('sync'); }, (e) => errors.push(e))).not.toThrow();
    ackThenRun(async () => { throw new Error('async'); }, (e) => errors.push(e));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors.map((e) => (e as Error).message).sort()).toEqual(['async', 'sync']);
  });
});

describe('cardActionLagMs', () => {
  it('reads millisecond and microsecond create_time', () => {
    expect(cardActionLagMs({ create_time: '1764570000000' }, 1764570004500)).toBe(4500);
    expect(cardActionLagMs({ create_time: '1764570000000000' }, 1764570001000)).toBe(1000);
  });

  it('returns undefined when the timestamp is missing or junk', () => {
    expect(cardActionLagMs(undefined)).toBeUndefined();
    expect(cardActionLagMs({ create_time: 'x' })).toBeUndefined();
  });
});

describe('isAgentCallbackClick', () => {
  it('flags skill and bridge callbacks only', () => {
    expect(isAgentCallbackClick({ __skill_cb: 'antelope:jira-dev', action: 'confirm' })).toBe(true);
    expect(isAgentCallbackClick({ __bridge_cb: true, bridge_token: 't' })).toBe(true);
    expect(isAgentCallbackClick({ cmd: 'stop' })).toBe(false);
    expect(isAgentCallbackClick(undefined)).toBe(false);
    expect(isAgentCallbackClick('x')).toBe(false);
  });
});

describe('callbackClickToast', () => {
  const busy = new Set(['oc_a:omt_1', 'oc_p2p']);
  const isBusy = (scope: string) => busy.has(scope);

  it('says the click is queued when the card\'s topic has a run going', () => {
    expect(callbackClickToast('oc_a', 'omt_1', isBusy).toast).toEqual({
      type: 'info',
      content: '已收到，等当前任务结束后接着处理',
    });
  });

  it('uses the chat scope when the card is not in a topic', () => {
    expect(callbackClickToast('oc_p2p', undefined, isBusy).toast.type).toBe('info');
  });

  it('says it is being handled when the topic is idle', () => {
    expect(callbackClickToast('oc_a', 'omt_2', isBusy).toast).toEqual({
      type: 'success',
      content: '已收到，正在处理',
    });
  });

  it('does not guess about the queue when the topic lookup timed out', () => {
    expect(callbackClickToast('oc_p2p', THREAD_LOOKUP_TIMEOUT, isBusy).toast.type).toBe('success');
  });
});

describe('withLookupTimeout', () => {
  it('passes the value through when it arrives in time', async () => {
    await expect(withLookupTimeout(Promise.resolve('omt_1'), 50)).resolves.toBe('omt_1');
  });

  it('gives up after the limit', async () => {
    const never = new Promise<string>(() => {});
    await expect(withLookupTimeout(never, 5)).resolves.toBe(THREAD_LOOKUP_TIMEOUT);
  });
});
