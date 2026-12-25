import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CodingWorker, PoolWorker } from '../../../web/src/lib/types';
import { WorkersSection } from '../../../web/src/views/CodingView';
import { formChanges, shownWorkers, toForm, WorkerFields, type WorkerManager } from '../../../web/src/views/WorkerManage';

// The real client reads its token from `location` on import.
vi.mock('../../../web/src/lib/api', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }));

const local: CodingWorker = { name: 'local', type: 'local', online: true, slots: 1, busy: 0 };
const mac: CodingWorker = { name: 'mac', type: 'ssh', online: true, slots: 1, busy: 0, accepting: true };
const macPool: PoolWorker = { name: 'mac', host: 'me@box', slots: 1, paths: ['~/a', '~/b'], envFile: '~/env' };
const manage = (pool: PoolWorker[]): WorkerManager => ({ pool, onAdd: vi.fn(), onEdit: vi.fn(), onCheck: vi.fn(), onRemove: vi.fn() });
const render = (workers: CodingWorker[], m?: WorkerManager) => renderToStaticMarkup(createElement(WorkersSection, { workers, queue: [], now: 0, reload: async () => {}, ...(m ? { manage: m } : {}) }));

describe('BOARD-07 build machine management', () => {
  it('offers add, check, edit and remove for remote machines only', () => {
    const html = render([mac, local], manage([macPool]));
    for (const label of ['新增编译机', 'aria-label="检查 mac"', 'aria-label="编辑 mac"', 'aria-label="删除 mac"']) expect(html).toContain(label);
    expect(html).not.toContain('删除 local');
    expect(html).not.toContain('me@box');
  });
  it('offers nothing when the script cannot, or on a build machine\'s own page', () => {
    const html = render([mac, local]);
    expect(html).not.toContain('新增编译机');
    expect(html).not.toContain('删除 mac');
  });
  it('follows the config before the next probe: new ones appear, removed ones go, disabled ones stay reachable', () => {
    const pool: PoolWorker[] = [{ name: 'new', host: 'x', slots: 2 }, { name: 'off', host: 'y', enabled: false }];
    expect(shownWorkers([mac, local], pool)).toEqual({ workers: [{ name: 'new', type: 'ssh', online: null, slots: 2, busy: 0 }, local], disabled: [pool[1]] });
    const html = render([mac, local], manage(pool));
    expect(html).toContain('已停用');
    expect(html).toContain('aria-label="编辑 off"');
    expect(html).toContain('1/2 在线');
  });
  it('sends only what changed, with null for a cleared field', () => {
    const form = toForm(macPool);
    expect(formChanges(form, macPool)).toEqual({});
    expect(formChanges({ ...form, slots: '2', paths: '~/a\n\n', envFile: ' ', enabled: false }, macPool)).toEqual({ slots: 2, paths: ['~/a'], envFile: null, enabled: false });
    expect(formChanges({ ...toForm({ ...macPool, enabled: false }), enabled: true }, { ...macPool, enabled: false })).toEqual({ enabled: null });
    expect(formChanges({ ...form, slots: '1.5' }, macPool)).toEqual({ slots: '1.5' });
  });
  it('adds with only the filled fields', () => {
    expect(formChanges({ ...toForm(), name: ' linux ', host: 'b@box' })).toEqual({ name: 'linux', host: 'b@box' });
    expect(formChanges({ ...toForm(), name: 'linux', host: 'b', web: false, webPort: '', paths: '~/a' })).toEqual({ name: 'linux', host: 'b', web: false, paths: ['~/a'] });
  });
  it('locks the name when editing and says which settings live only in the file', () => {
    const html = renderToStaticMarkup(createElement(WorkerFields, { form: toForm(macPool), set: () => {}, original: { ...macPool, custom: ['ssh'] } }));
    expect(html).toMatch(/id="worker-name"[^>]*disabled/);
    expect(html).toContain('手写了 ssh');
    expect(renderToStaticMarkup(createElement(WorkerFields, { form: toForm(), set: () => {} }))).not.toContain('aria-label="启用"');
  });
});
