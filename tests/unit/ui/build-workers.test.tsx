import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CodingWorker } from '../../../web/src/lib/types';
import { WorkersSection } from '../../../web/src/views/CodingView';

// The real client reads its token from `location` on import.
vi.mock('../../../web/src/lib/api', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }));

const now = new Date(2026, 11, 24, 19, 0).getTime();
const mac: CodingWorker = { name: 'mac', type: 'ssh', online: true, slots: 1, busy: 0, accepting: true };
const render = (w: Partial<CodingWorker>) => renderToStaticMarkup(createElement(WorkersSection, { workers: [{ ...mac, ...w }], queue: [], now, reload: async () => {} }));

describe('BOARD-05 console build machine card', () => {
  it('shows the switch on by default and the last speed test with its time', () => {
    const html = render({ network: { state: 'fast', detail: '2MB 用了 2.7 秒', checkedAt: now - 600_000 } });
    expect(html).toContain('aria-label="mac 接单"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('2MB 用了 2.7 秒');
    expect(html).toContain('18:50 测');
    expect(render({ network: { state: 'slow', detail: 'x', checkedAt: now } })).toContain('太慢');
  });
  it('says whether a refusing machine is empty yet', () => {
    expect(render({ accepting: false, busy: 1 })).toContain('还有 1 个在跑');
    const html = render({ accepting: false, pausedUntil: now + 60_000, downUntil: now + 60_000 });
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain('拒绝接单，到 19:01 · 已排空');
    expect(html).not.toContain('前不派活');
  });
  it('says where the machine shows its own page, or why that page is behind (BOARD-06)', () => {
    expect(render({ web: { ok: true, port: 27483 } })).toContain('localhost:27483');
    expect(render({ web: { ok: false, port: 27483, reason: '编译机上没有 python3' } })).toContain('它的集群页没更新：编译机上没有 python3');
    expect(render({})).not.toContain('localhost:');
  });
  it('has no switch on this host or with an older script', () => {
    expect(render({ accepting: undefined })).not.toContain('role="switch"');
  });
});
