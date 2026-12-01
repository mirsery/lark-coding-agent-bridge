import { describe, expect, it } from 'vitest';
import { ackThenRun, cardActionLagMs } from '../../../src/card/ack.js';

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
