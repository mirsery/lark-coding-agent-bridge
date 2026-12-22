import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { HostCard } from '../../../web/src/views/TasksView';

// The real client reads its token from `location` on import.
vi.mock('../../../web/src/lib/api', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }));

const G = 1024 ** 3;
const base = { cpuPercent: null, memoryTotal: 16 * G, memoryNonFree: 15 * G, uptimeSeconds: 1 };
const render = (metrics?: object) => renderToStaticMarkup(createElement(HostCard, {
  info: { now: 0, host: 'mac', cores: 8, load: 1, bots: [] },
  metrics: metrics && { ...base, ...metrics },
}));

describe('BOARD-04 console memory', () => {
  it('shows real usage with the file cache apart', () => {
    const html = render({ memoryUsed: 10 * G, memoryCached: 5 * G, memoryPressureLevel: 1 });
    expect(html).toContain('62.5%');
    expect(html).toContain('width:62.5%');
    expect(html).toContain('>10.0 / 16.0G<');
    expect(html).toContain('>文件缓存 5.0G<');
    expect(html).not.toContain('含文件缓存');
  });
  it.each([[1, 'bg-success'], [2, 'bg-amber-500'], [4, 'bg-destructive']])('colours pressure level %i as %s whatever the percentage', (level, tone) => {
    for (const memoryUsed of [2 * G, 15.5 * G]) {
      const html = render({ memoryUsed, memoryCached: 0, memoryPressureLevel: level });
      expect(html.match(/bg-(success|amber-500|destructive)/g)).toEqual([tone]);
    }
  });
  it('still renders data from an older backend', () => {
    const html = render({});
    expect(html).toContain('93.8%');
    expect(html).toContain('>15.0 / 16.0G<');
    expect(html).toContain('>可能含文件缓存<');
    expect(html).toContain('bg-destructive');
  });
  it('renders without metrics', () => { expect(render()).toContain('内存'); });
});
