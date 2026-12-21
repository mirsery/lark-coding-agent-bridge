import { describe, expect, it } from 'vitest';
import { isoWithOffset, mergeBlocker, prRefFromUrl, type MergeView } from '../../../src/dream/merge.js';

function view(patch: Partial<MergeView> = {}): MergeView {
  return {
    state: 'OPEN',
    isDraft: false,
    headRefOid: 'a'.repeat(40),
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    statusCheckRollup: [],
    title: 't',
    url: 'https://github.com/acme/k/pull/7',
    baseRefName: 'main',
    ...patch,
  };
}

describe('prRefFromUrl', () => {
  it('reads the gh -R repository and number of a PR URL', () => {
    expect(prRefFromUrl('https://github.com/acme/k/pull/7')).toEqual({ repo: 'acme/k', number: 7 });
    expect(prRefFromUrl('https://GHE.example.com/team/brain/pull/12/')).toEqual({ repo: 'ghe.example.com/team/brain', number: 12 });
  });

  it('rejects anything else', () => {
    for (const url of ['', 'not a url', 'https://github.com/acme/k/issues/7', 'https://github.com/acme/k/pull/0', 'file:///acme/k/pull/7', 'https://github.com/a/b/c/pull/7']) {
      expect(prRefFromUrl(url)).toBeUndefined();
    }
  });
});

describe('mergeBlocker', () => {
  it('lets an open, conflict-free PR with passing or no checks through', () => {
    expect(mergeBlocker(view())).toBeUndefined();
    expect(mergeBlocker(view({ statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }] }))).toBeUndefined();
    expect(mergeBlocker(view({ mergeable: 'UNKNOWN' }))).toBeUndefined();
  });

  it('names what stands in the way', () => {
    expect(mergeBlocker(view({ state: 'MERGED' }))).toContain('已合并');
    expect(mergeBlocker(view({ state: 'CLOSED' }))).toContain('已关闭');
    expect(mergeBlocker(view({ mergeable: 'CONFLICTING' }))).toContain('冲突');
    expect(mergeBlocker(view({ statusCheckRollup: [{ context: 'lint', state: 'FAILURE' }] }))).toContain('没通过（lint）');
    expect(mergeBlocker(view({ statusCheckRollup: [{ name: 'ci', status: 'QUEUED' }] }))).toContain('没跑完');
  });
});

describe('isoWithOffset', () => {
  it('writes local time with its offset, to the second', () => {
    const text = isoWithOffset(Date.parse('2026-12-19T06:45:06.789Z'));
    expect(text).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    expect(Date.parse(text)).toBe(Date.parse('2026-12-19T06:45:06Z'));
  });
});
