import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ClusterInfo, CodingWorker } from '../../../web/src/lib/types';
import { ClusterPage } from '../../../web/src/views/ClusterView';

vi.mock('../../../web/src/lib/api', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }));

const now = new Date(2026, 11, 25, 9, 0).getTime();
const worker = (name: string, x: Partial<CodingWorker> = {}): CodingWorker => ({ name, type: 'ssh', online: true, slots: 1, busy: 0, accepting: true, ...x });
const info = (x: Partial<ClusterInfo> = {}, self = {}): ClusterInfo => ({
  self: { name: 'mac', ack: 'r1', busy: 0, accepting: true, hostAt: now / 1000 - 10, ...self }, request: null,
  board: { version: 1, observedAt: now, host: { name: 'nora', cores: 8, load: 1 }, workers: [worker('mac'), worker('linux'), worker('local', { type: 'local', accepting: undefined })],
    queue: [{ name: 'antelope-1', state: 'running', worker: 'local', startedAt: now - 65_000 }], tasks: [], projects: [] },
  ...x,
});
const render = (i: ClusterInfo) => renderToStaticMarkup(createElement(ClusterPage, { info: i, now, reload: async () => {} }));

describe('BOARD-06 build machine page', () => {
  it('names the host and every machine, and only its own switch can be flipped', () => {
    const html = render(info());
    expect(html).toContain('主机 nora');
    expect(html).toContain('mac（这台）');
    expect(html).toContain('linux');
    expect(html.match(/role="switch"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="mac 接单"');
    expect(html).toContain('1 分 5 秒');
    expect(html).not.toContain('没更新');
  });
  it('shows a flipped switch as waiting until the host has carried it out', () => {
    const request = { id: 'r2', accepting: false, at: now / 1000 };
    expect(render(info({ request }))).toContain('拒绝接单：已记下，等主机确认');
    const done = render(info({ request }, { ack: 'r2', accepting: false }));
    expect(done).toContain('aria-checked="false"');
    expect(done).toContain('已排空');
    expect(done).not.toContain('等主机确认');
    // `busy` is counted at the last contact; the board's own number can be older.
    expect(render(info({ request }, { ack: 'r2', accepting: false, busy: 1 }))).toContain('还有 1 个在跑');
  });
  it('says a build is waiting for its own task instead of giving it a place in line', () => {
    const i = info();
    i.board!.queue.push({ name: 'antelope-1', state: 'waiting', sameTask: true }, { name: 'antelope-2', state: 'waiting', position: 1 });
    const html = render(i);
    expect(html).toContain('◌ 等同任务');
    expect(html).toContain('◌ 排队第 1 位');
    expect(html).not.toContain('第 ? 位');
  });
  it('names the project of each task, since one Jira space covers several repositories', () => {
    const i = info();
    i.board!.tasks = [{ key: 'ANTELOPE-1', title: '改邮箱', repo: 'alphaq', phase: '等 review', prs: [] }];
    expect(render(i)).toContain('>alphaq</span>');
  });
  it('says so when the host has gone quiet and stops vouching for the other machines', () => {
    const html = render(info({}, { hostAt: now / 1000 - 600 }));
    expect(html).toContain('10 分 0 秒没更新');
    expect(html).toContain('检测中');
  });
  it('waits for the first state', () => {
    expect(render({ self: null, board: null, request: null })).toContain('主机还没把状态传过来');
  });
});
