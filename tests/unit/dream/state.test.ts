import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DreamStateStore, type DreamRun } from '../../../src/dream/state.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function file(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dream-state-'));
  dirs.push(dir);
  return join(dir, 'dream-state.json');
}

function run(id: string, status: DreamRun['status']): DreamRun {
  return { id, status, actorId: 'ou_a', startedAt: 1, sessions: 0, scopes: 0, exchanges: 0, memoryItems: 0, skillItems: 0, rejected: 0, deferred: [], targets: [] };
}

describe('DreamStateStore', () => {
  it('persists sessions, cursors, runs and published hashes with 0600', async () => {
    const path = await file();
    const store = new DreamStateStore(path);
    await store.load();
    store.noteSession({ agentId: 'claude', handle: 'h1', scopeId: 'oc_1', cwd: '/w', at: 10 });
    store.noteSession({ agentId: 'claude', handle: 'h1', scopeId: 'oc_1', cwd: '/w', at: 20 });
    store.advance('claude:h1', 3, 'abc', 30);
    store.addRun(run('r1', 'running'));
    store.saveTarget('r1', { repo: 'knowledge', label: '知识库', branch: 'dream/r1', phase: 'committed', items: 2 });
    store.saveTarget('r1', { repo: 'knowledge', label: '知识库', branch: 'dream/r1', phase: 'pr-created', items: 2, prUrl: 'u' });
    store.markPublished(['x', 'x', 'y']);
    await store.flush();

    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const again = new DreamStateStore(path);
    await again.load(99, { readOnly: true });
    expect(again.session('claude:h1')).toMatchObject({ firstSeenAt: 10, lastSeenAt: 20, consumed: 3, consumedHash: 'abc', consumedAt: 30 });
    expect(again.run('r1')).toMatchObject({ status: 'running', targets: [{ phase: 'pr-created', prUrl: 'u' }] });
    expect(again.isPublished('y')).toBe(true);
  });

  it('closes a run cut off by a restart as failed, unless loaded read-only', async () => {
    const path = await file();
    const store = new DreamStateStore(path);
    await store.load();
    store.addRun(run('r1', 'running'));
    store.addRun(run('r2', 'succeeded'));
    await store.flush();

    const viewer = new DreamStateStore(path);
    await viewer.load(50, { readOnly: true });
    await viewer.flush();
    expect(JSON.parse(await readFile(path, 'utf8')).runs[0].status).toBe('running');

    const restarted = new DreamStateStore(path);
    await restarted.load(50);
    await restarted.flush();
    expect(restarted.run('r1')).toMatchObject({ status: 'failed', endedAt: 50 });
    expect(restarted.run('r2')?.status).toBe('succeeded');
    expect(JSON.parse(await readFile(path, 'utf8')).runs[0].status).toBe('failed');
  });

  it('commits a checkpoint in one write and resumes a batch cut off after it instead of redoing it', async () => {
    const path = await file();
    const store = new DreamStateStore(path);
    await store.load();
    store.noteSession({ agentId: 'claude', handle: 'h1', scopeId: 'oc_1', cwd: '/w', at: 10 });
    store.addRun(run('before', 'running'));
    store.saveTarget('before', { repo: 'knowledge', label: '知识库', branch: 'dream/before', phase: 'committed', items: 1, commit: 'c1' });
    store.addRun({ ...run('after', 'running'), trigger: 'auto' });
    store.saveTarget('after', { repo: 'knowledge', label: '知识库', branch: 'dream/after', phase: 'committed', items: 1, commit: 'c2' });
    store.checkpoint('after', 40, [{ key: 'claude:h1', consumed: 2, hash: 'hh' }], ['p1', 'p1']);
    store.updateAuto({ consecutiveFailures: 1, lastWindowKey: '2026-10-13', lastCompletedAt: 5 });
    await store.flush();

    const restarted = new DreamStateStore(path);
    await restarted.load(60);
    await restarted.flush();
    // cut before the checkpoint: the draft is void, the input is read again
    expect(restarted.run('before')).toMatchObject({ status: 'failed', targets: [{ phase: 'failed', error: expect.stringContaining('草稿作废') }] });
    // cut after it: the draft stays for the next run to push
    expect(restarted.run('after')).toMatchObject({ status: 'succeeded', trigger: 'auto', checkpointAt: 40, targets: [{ phase: 'committed' }] });
    expect(restarted.session('claude:h1')).toMatchObject({ consumed: 2, consumedHash: 'hh', consumedAt: 40 });
    expect(restarted.isPublished('p1')).toBe(true);
    expect(restarted.autoLedger()).toMatchObject({ consecutiveFailures: 1, lastWindowKey: '2026-10-13', lastCompletedAt: 40 });

    restarted.updateAuto({ lastWindowKey: undefined, lastCheck: { at: 70, block: 'material', reason: '材料不足', material: { scopes: 1, sessions: 1, chars: 9 } } });
    await restarted.flush();
    const ledger = JSON.parse(await readFile(path, 'utf8')).auto;
    expect(ledger).not.toHaveProperty('lastWindowKey');
    expect(ledger.lastCheck).toMatchObject({ block: 'material', material: { scopes: 1 } });
  });

  it('drops malformed records and survives a corrupt file', async () => {
    const path = await file();
    await writeFile(path, JSON.stringify({
      sessions: {
        'claude:ok': { agentId: 'claude', handle: 'ok', scopeId: 'oc', consumed: 2 },
        'claude:wrong-key': { agentId: 'claude', handle: 'other', scopeId: 'oc' },
        'nope:x': { agentId: 'nope', handle: 'x', scopeId: 'oc' },
      },
      runs: [{ id: 'bad' }],
    }));
    const store = new DreamStateStore(path);
    await store.load();
    expect(store.sessions().map((s) => s.key)).toEqual(['claude:ok']);
    expect(store.runs()).toEqual([]);

    await writeFile(path, '{not json');
    const corrupt = new DreamStateStore(path);
    await corrupt.load();
    expect(corrupt.sessions()).toEqual([]);
  });
  it('reads an old state file without review marks, then keeps marks and cards across a reload', async () => {
    const path = await file();
    await writeFile(path, JSON.stringify({ version: 1, sessions: {}, runs: [], published: ['x'] }));
    const store = new DreamStateStore(path);
    await store.load();
    expect(store.reviews()).toEqual([]);
    expect(store.isPublished('x')).toBe(true);

    const mark = { hash: 'a1b2c3', batchId: 'b1', kind: 'stale' as const, scopeId: 'oc', files: ['notes/memory/a.md'], reason: 'r', status: 'pending' as const, createdAt: 5 };
    store.addReviews([mark]);
    store.decideReview('a1b2c3', 'dropped', 'ou_owner', 9);
    // a mark already known is not reset to pending by a second import
    store.addReviews([mark]);
    store.addReviewCard({ messageId: 'om_1', hashes: ['a1b2c3'], sentAt: 9 });
    await store.flush();

    const again = new DreamStateStore(path);
    await again.load();
    expect(again.review('a1b2c3')).toMatchObject({ status: 'dropped', decidedAt: 9, decidedBy: 'ou_owner', files: ['notes/memory/a.md'] });
    expect(again.reviewCard('om_1')).toMatchObject({ hashes: ['a1b2c3'] });

    await writeFile(path, JSON.stringify({ reviews: { bad: { hash: 'nothex', kind: 'stale', status: 'pending' }, ok: { ...mark, kind: 'weird' } }, reviewCards: [{ messageId: 1 }] }));
    const broken = new DreamStateStore(path);
    await broken.load();
    expect(broken.reviews()).toEqual([]);
    expect(broken.reviewCard('1')).toBeUndefined();
  });

  it('keeps a card\'s merge step across a reload and drops merge fields that do not read right', async () => {
    const path = await file();
    const store = new DreamStateStore(path);
    await store.load();
    const pr = { url: 'https://github.com/acme/k/pull/7', number: 7, repo: 'acme/k', branch: 'dream/b1' };
    store.addReviewCard({ messageId: 'om_1', hashes: ['a1b2c3'], sentAt: 9, pr, headAtSend: 'a'.repeat(40) });
    store.updateReviewCard('om_1', { ownCommits: ['b'.repeat(40)] });
    store.updateReviewCard('om_1', { merge: 'merged', mergeCommit: 'c'.repeat(40), mergedBy: 'ou_owner', mergedAt: 10 });
    // a patch field set to undefined is removed
    store.updateReviewCard('om_1', { mergedAt: undefined });
    expect(store.updateReviewCard('om_missing', { merge: 'held' })).toBeUndefined();
    await store.flush();

    const again = new DreamStateStore(path);
    await again.load();
    const card = again.reviewCard('om_1')!;
    expect(card).toMatchObject({ pr, headAtSend: 'a'.repeat(40), ownCommits: ['b'.repeat(40)], merge: 'merged', mergeCommit: 'c'.repeat(40) });
    expect(card).not.toHaveProperty('mergedAt');
    expect(again.reviewCards().map((item) => item.messageId)).toEqual(['om_1']);

    await writeFile(
      path,
      JSON.stringify({
        reviewCards: [
          { messageId: 'om_2', hashes: [], sentAt: 1, pr: { url: 'x', number: -1, repo: 'r' }, headAtSend: 'a'.repeat(40), ownCommits: ['zz'], merge: 'weird' },
        ],
      }),
    );
    const broken = new DreamStateStore(path);
    await broken.load();
    expect(broken.reviewCard('om_2')).toEqual({ messageId: 'om_2', hashes: [], sentAt: 1 });
  });

  it('keeps 合并后刷新 and the batch\'s ledgers across a reload; a step cut off by a restart reads as failed', async () => {
    const path = await file();
    const store = new DreamStateStore(path);
    await store.load();
    store.addRun({ ...run('b1', 'succeeded'), ledgers: ['~/.lark-channel/tasks/t1.md', 't2'] });
    const pr = { url: 'https://github.com/acme/k/pull/7', number: 7, repo: 'acme/k' };
    store.addReviewCard({ messageId: 'om_1', hashes: [], sentAt: 9, pr, merge: 'merged' });
    store.updateReviewCard('om_1', {
      refresh: {
        steps: [
          { id: 'knowledge', status: 'ok', detail: '已拉取' },
          { id: 'skills', status: 'running' },
          { id: 'plugins', status: 'pending' },
          { id: 'evals', status: 'pending' },
          { id: 'ledgers', status: 'pending' },
        ],
        startedAt: 10,
        attempts: 1,
        skills: [{ name: 'deploy', library: 'team' }],
        evalFailures: [{ skill: 'deploy', tail: 'bad' }],
      },
    });
    await store.flush();

    // a viewer in another process sees it as it is, and writes nothing
    const viewer = new DreamStateStore(path);
    await viewer.load(20, { readOnly: true });
    expect(viewer.reviewCard('om_1')!.refresh!.steps[1]).toEqual({ id: 'skills', status: 'running' });

    const again = new DreamStateStore(path);
    await again.load();
    expect(again.run('b1')!.ledgers).toEqual(['~/.lark-channel/tasks/t1.md', 't2']);
    const refresh = again.reviewCard('om_1')!.refresh!;
    expect(refresh.steps).toEqual([
      { id: 'knowledge', status: 'ok', detail: '已拉取' },
      { id: 'skills', status: 'failed', detail: 'bridge 重启时中断' },
      { id: 'plugins', status: 'pending' },
      { id: 'evals', status: 'pending' },
      { id: 'ledgers', status: 'pending' },
    ]);
    expect(refresh).toMatchObject({ startedAt: 10, attempts: 1, skills: [{ name: 'deploy', library: 'team' }], evalFailures: [{ skill: 'deploy', tail: 'bad' }] });
    await again.flush();
    expect(JSON.parse(await readFile(path, 'utf8')).reviewCards[0].refresh.steps[1].status).toBe('failed');

    await writeFile(
      path,
      JSON.stringify({
        runs: [{ ...run('b2', 'succeeded'), ledgers: 'nope' }],
        reviewCards: [
          { messageId: 'om_2', hashes: [], sentAt: 1, refresh: { steps: 'x', startedAt: 1 } },
          {
            messageId: 'om_3',
            hashes: [],
            sentAt: 1,
            refresh: { steps: [{ id: 'plugins', status: 'ok' }, { id: 'weird', status: 'ok' }, { id: 'skills', status: 'odd' }], startedAt: 2, skills: [{ name: '-rf' }, { name: 'ok' }] },
          },
        ],
      }),
    );
    const broken = new DreamStateStore(path);
    await broken.load();
    expect(broken.run('b2')).not.toHaveProperty('ledgers');
    expect(broken.reviewCard('om_2')).not.toHaveProperty('refresh');
    expect(broken.reviewCard('om_3')!.refresh).toEqual({
      steps: [
        { id: 'knowledge', status: 'pending' },
        { id: 'skills', status: 'pending' },
        { id: 'plugins', status: 'ok' },
        { id: 'evals', status: 'pending' },
        { id: 'ledgers', status: 'pending' },
      ],
      startedAt: 2,
      attempts: 1,
      skills: [{ name: 'ok' }],
    });
  });
});
