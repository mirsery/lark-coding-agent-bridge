import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  hrefFromIndex,
  insertIndexRow,
  insertInSection,
  renderLesson,
  linkedLineIndexes,
  resolveLink,
  sectionHeadings,
} from '../../../src/dream/brain-layout.js';
import { buildDreamScopePrompt } from '../../../src/dream/prompt.js';
import { validateDreamProposals, type BrainContext, type ValidateContext } from '../../../src/dream/proposal.js';
import { knowledgePath, writeKnowledgeDraft } from '../../../src/dream/publish.js';
import { knowledgePrBody } from '../../../src/dream/report.js';
import { LINE_PAGE_CHARS, LINE_PAGES_TOTAL_CHARS, loadBrainContext, loadLinePages } from '../../../src/dream/reference.js';
import type { DreamScopeInput } from '../../../src/dream/select.js';

const scope: DreamScopeInput = {
  scopeId: 'oc_team',
  sessions: [
    {
      record: { key: 'claude:s1', agentId: 'claude', handle: 's1', scopeId: 'oc_team', cwd: '/tmp', firstSeenAt: 0, lastSeenAt: 0, consumed: 0 },
      ref: 'S1',
      nextConsumed: 2,
      nextHash: 'h',
      restarted: false,
      exchanges: [
        { index: 1, senderId: 'ou_admin', senderType: 'user', mixedSenders: false, user: '你又没查 6.1，以后装机报 SN 不存在两边都查', assistant: '好的' },
        { index: 2, senderId: 'ou_member', senderType: 'user', mixedSenders: false, user: 'TD 留 10 天', assistant: '收到' },
      ],
    },
  ],
};

const brain: BrainContext = {
  indexes: ['notes/memory/playbook-ops-triage.md', 'notes/memory/TOPICS.md'],
  sections: ['排障参考（任务相关时再开）', '事件与项目记录'],
  files: new Set(['notes/memory/old-rule.md', 'notes/lessons/2026-12-01-old-case.md']),
  today: '2026-12-19',
};

const built = buildDreamScopePrompt({
  scope,
  profileMemory: [],
  chatMemory: [],
  skills: [],
  isAdmin: (id) => id === 'ou_admin',
  referenceNotes: [{ path: 'notes/memory/TOPICS.md', text: '# 索引' }],
  brain: { indexes: brain.indexes, sections: brain.sections },
});

function ctx(patch: Partial<ValidateContext> = {}): ValidateContext {
  return {
    scopeId: 'oc_team',
    refs: built.refs,
    profileMemory: [],
    chatMemory: [],
    skills: [],
    isPublished: () => false,
    layout: 'brain',
    brain,
    ...patch,
  };
}

describe('brain layout prompt', () => {
  it('asks for memory / fact / lesson and file marks instead of per-scope notes', () => {
    expect(built.prompt).toContain('target "memory"');
    expect(built.prompt).toContain('target "lesson"');
    // KNOW-09: a lesson says when it does not apply
    expect(built.prompt).toContain('boundary（什么时候不适用');
    expect(built.prompt).toContain('"boundary":"什么时候不适用"');
    expect(built.prompt).toContain('<brain_indexes>');
    expect(built.prompt).toContain('notes/memory/playbook-ops-triage.md');
    expect(built.prompt).toContain('9. 不要推测');
    expect(built.prompt).not.toContain('5. 项目事实、排障结论这类知识用 target "note"');
    // the bridge layout's reference rule (route conflicts into a note) is not added
    expect(built.prompt).not.toContain('note "dream-review"');
  });
});

describe('brain layout validation', () => {
  it('accepts memory, fact and lesson with their fields and maps a note to a fact', () => {
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'add', target: 'memory', name: 'sn-check-both-platforms', description: '装机报 SN 不存在两边都查', principle: 'p3', index: 'notes/memory/playbook-ops-triage.md', text: '在装机报 SN 不存在时新旧平台都查', reason: '只查新平台漏过', sources: ['S1#1'] },
          { action: 'add', target: 'fact', name: 'td-retention', description: 'TD 保留期', section: '排障参考（任务相关时再开）', text: '0x1E 留 10 天', reason: '实测', sources: ['S1#2'] },
          { action: 'add', target: 'lesson', name: 'sn-only-new-platform', title: '只查了新平台', kind: '反例', principle: 'P3', domain: '装机', story: '报 SN 不存在，只查了新平台，6.1 有', text: '在装机报 SN 不存在时两边都查', reason: '漏了老平台', sources: ['S1#1'] },
          { action: 'add', target: 'note', note: 'deploy', description: '发布流程', text: '发布走 ship.md', reason: 'r', sources: ['S1#2'] },
        ],
        skills: [],
      },
      ctx(),
    );
    expect(out.rejected).toEqual([]);
    expect(out.additions.map((a) => [a.target, a.name])).toEqual([
      ['memory', 'sn-check-both-platforms'],
      ['fact', 'td-retention'],
      ['lesson', 'sn-only-new-platform'],
      ['fact', 'deploy'],
    ]);
    expect(out.additions[0]!.principle).toBe('P3');
    expect(out.additions[2]!.lesson).toMatchObject({ kind: '反例', date: '2026-12-19' });
    expect(out.additions.map((a) => knowledgePath(a))).toEqual([
      'notes/memory/sn-check-both-platforms.md',
      'notes/memory/td-retention.md',
      'notes/lessons/2026-12-19-sn-only-new-platform.md',
      'notes/memory/deploy.md',
    ]);
  });

  it('KNOW-09: keeps a lesson without a boundary and marks the gap; rejects a secret in the boundary', async () => {
    const lesson = { action: 'add', target: 'lesson', title: 't', kind: '反例', principle: 'P3', domain: 'd', story: 's', text: 'x', reason: 'r', sources: ['S1#1'] };
    const out = validateDreamProposals(
      { memory: [{ ...lesson, name: 'no-boundary' }, { ...lesson, name: 'leaky', text: 'y', boundary: `用 ${'ghp_'}${'a'.repeat(36)} 时` }], skills: [] },
      ctx(),
    );
    expect(out.additions.map((a) => a.name)).toEqual(['no-boundary']);
    expect(out.rejected).toHaveLength(1);
    const text = renderLesson({ title: 't', date: '2026-12-22', domain: 'd', kind: '反例', principle: 'P3', story: 's', rule: 'x', point: 'r', batchId: 'b', sources: 'S1#1' });
    expect(text).toContain('## 什么时候不适用\n\n（整理时没写，合并前补上）');
    const report = knowledgePrBody({ batchId: 'b', profile: 'claude', written: out.additions, flags: [], duplicates: 0, rejected: [], legend: [], brain: true });
    expect(report).toContain('不适用：没写，合并前补上');
  });

  it('rejects unknown index pages, sections, bad names and lessons without a principle', () => {
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'add', target: 'memory', name: 'x', description: 'd', index: '../../etc/passwd', text: 't', reason: 'r', sources: ['S1#1'] },
          { action: 'add', target: 'fact', name: 'x', description: 'd', section: '不存在', text: 't', reason: 'r', sources: ['S1#1'] },
          { action: 'add', target: 'fact', name: '../x', description: 'd', text: 't', reason: 'r', sources: ['S1#1'] },
          { action: 'add', target: 'lesson', name: 'y', title: 't', kind: '反例', domain: 'd', story: 's', text: 't', reason: 'r', sources: ['S1#1'] },
        ],
        skills: [],
      },
      ctx(),
    );
    expect(out.additions).toEqual([]);
    expect(out.rejected).toHaveLength(4);
  });

  it('refuses brain targets in the bridge layout', () => {
    const out = validateDreamProposals(
      { memory: [{ action: 'add', target: 'fact', name: 'x', description: 'd', text: 't', reason: 'r', sources: ['S1#1'] }], skills: [] },
      ctx({ layout: undefined, brain: undefined }),
    );
    expect(out.rejected[0]?.reason).toContain('当前布局不支持');
  });

  it('marks existing memory files stale by path, never ones that do not exist', () => {
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'stale', files: ['notes/memory/old-rule.md'], reason: '已被新规则取代', sources: ['S1#1'] },
          { action: 'conflict', files: ['notes/lessons/2026-12-01-old-case.md'], text: '新说法', reason: 'r', sources: ['S1#1'] },
          { action: 'stale', files: ['notes/memory/missing.md'], reason: 'r', sources: ['S1#1'] },
          { action: 'merge', files: ['notes/memory/old-rule.md'], reason: 'r', sources: ['S1#1'] },
        ],
        skills: [],
      },
      ctx(),
    );
    expect(out.flags.map((f) => [f.kind, f.files])).toEqual([
      ['stale', ['notes/memory/old-rule.md']],
      ['conflict', ['notes/lessons/2026-12-01-old-case.md']],
    ]);
    expect(out.rejected).toHaveLength(2);
  });
});

describe('brain layout text helpers', () => {
  it('inserts a line at the end of a section and a row under the table header', () => {
    const page = '# T\n\n## 做法（playbook）\n- a\n- b\n\n## 其他\n- c\n';
    expect(insertInSection(page, (h) => h.startsWith('做法'), '- new')).toBe('# T\n\n## 做法（playbook）\n- a\n- b\n- new\n\n## 其他\n- c\n');
    expect(insertInSection(page, () => false, '- new')).toBe(`${page}- new\n`);
    const readme = '# 案例库\n\n## 索引\n\n| 日期 | 原则 |\n|---|---|\n| 2026-12-01 | P1 |\n';
    expect(insertIndexRow(readme, '| 2026-12-19 | P3 |')).toBe('# 案例库\n\n## 索引\n\n| 日期 | 原则 |\n|---|---|\n| 2026-12-19 | P3 |\n| 2026-12-01 | P1 |\n');
    expect(sectionHeadings(page)).toEqual(['做法（playbook）', '其他']);
    expect(hrefFromIndex('notes/memory/TOPICS.md', 'notes/memory/x.md')).toBe('x.md');
    expect(hrefFromIndex('notes/memory/TOPICS.md', 'notes/lessons/2026-12-19-x.md')).toBe('../lessons/2026-12-19-x.md');
  });
});

describe('brain layout files', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lcb-dream-brain-'));
    await mkdir(join(dir, 'notes', 'memory'), { recursive: true });
    await mkdir(join(dir, 'notes', 'lessons'), { recursive: true });
    await writeFile(join(dir, 'notes/memory/playbook-ops-triage.md'), '# 场景打法\n\n## 做法（playbook）\n- [旧](old-rule.md) — P2\n\n## 附\n- x\n');
    await writeFile(join(dir, 'notes/memory/TOPICS.md'), '# 索引\n\n## 排障参考（任务相关时再开）\n\n- [a](a.md) — a\n\n## 事件与项目记录\n\n- [b](b.md) — b\n');
    await writeFile(join(dir, 'notes/memory/old-rule.md'), '---\nname: old-rule\n---\n\n旧规则\n');
    await writeFile(join(dir, 'notes/lessons/README.md'), '# 案例库\n\n## 索引\n\n| 日期 | 原则 | 类型 | 领域 | 案例 | 一句话 |\n|---|---|---|---|---|---|\n| 2026-12-01 | P1 | 反例 | x | [y](2026-12-01-old-case.md) | z |\n');
    await writeFile(join(dir, 'notes/lessons/2026-12-01-old-case.md'), '# old\n');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('loads the brain context from the knowledge directory', async () => {
    const loaded = await loadBrainContext(dir, ['notes/memory/MEMORY.md', 'notes/memory/playbook-ops-triage.md', 'notes/memory/TOPICS.md'], 'Asia/Shanghai', Date.UTC(2026, 11, 18, 17, 0));
    expect(loaded.indexes).toEqual(['notes/memory/playbook-ops-triage.md', 'notes/memory/TOPICS.md']);
    expect(loaded.sections).toEqual(['排障参考（任务相关时再开）', '事件与项目记录']);
    expect(loaded.files.has('notes/memory/old-rule.md')).toBe(true);
    expect(loaded.files.has('notes/lessons/2026-12-01-old-case.md')).toBe(true);
    expect(loaded.today).toBe('2026-12-19');
  });

  it('writes memory, fact and lesson files with their index lines, and appends to an existing file', async () => {
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'add', target: 'memory', name: 'sn-check-both', description: '装机报 SN 不存在两边都查', principle: 'P3', index: 'notes/memory/playbook-ops-triage.md', text: '在装机报 SN 不存在时新旧平台都查', reason: '只查新平台漏过', sources: ['S1#1'] },
          { action: 'add', target: 'fact', name: 'td-retention', description: 'TD 保留期', section: '事件与项目记录', text: '0x1E 留 10 天', reason: '实测', sources: ['S1#2'] },
          { action: 'add', target: 'lesson', name: 'sn-only-new', title: '只查了新平台', kind: '反例', principle: 'P3', domain: '装机', story: '经过', text: '两边都查', reason: '漏了老平台', boundary: '日志已经能看出请求打到哪个平台时，只查那一个', sources: ['S1#1'] },
          { action: 'add', target: 'memory', name: 'old-rule', description: 'd', index: 'notes/memory/playbook-ops-triage.md', text: '补充一句', reason: '新情况', sources: ['S1#1'] },
        ],
        skills: [],
      },
      ctx(),
    );
    expect(out.rejected).toEqual([]);
    const draft = await writeKnowledgeDraft(dir, out.additions, { batchId: 'b1' });
    expect(draft.errors).toEqual([]);
    expect(draft.files.sort()).toEqual([
      'notes/lessons/2026-12-19-sn-only-new.md',
      'notes/lessons/README.md',
      'notes/memory/TOPICS.md',
      'notes/memory/old-rule.md',
      'notes/memory/playbook-ops-triage.md',
      'notes/memory/sn-check-both.md',
      'notes/memory/td-retention.md',
    ]);
    const memory = await readFile(join(dir, 'notes/memory/sn-check-both.md'), 'utf8');
    expect(memory).toMatch(/^---\nname: sn-check-both\ndescription: 装机报 SN 不存在两边都查\nmetadata:\n  type: feedback\n  layer: playbook\n  principle: P3\n  source: dream b1\n---\n/);
    expect(memory).toContain('**Why:** 只查新平台漏过');
    const playbook = await readFile(join(dir, 'notes/memory/playbook-ops-triage.md'), 'utf8');
    expect(playbook).toBe('# 场景打法\n\n## 做法（playbook）\n- [旧](old-rule.md) — P2\n- [装机报 SN 不存在两边都查](sn-check-both.md) — P3；梦境整理 b1\n\n## 附\n- x\n');
    const topics = await readFile(join(dir, 'notes/memory/TOPICS.md'), 'utf8');
    expect(topics).toContain('- [b](b.md) — b\n- [TD 保留期](td-retention.md) — 梦境整理 b1\n');
    const readme = await readFile(join(dir, 'notes/lessons/README.md'), 'utf8');
    expect(readme).toContain('|---|---|---|---|---|---|\n| 2026-12-19 | P3 | 反例 | 装机 | [只查了新平台](2026-12-19-sn-only-new.md) | 两边都查 |\n| 2026-12-01');
    const lesson = await readFile(join(dir, 'notes/lessons/2026-12-19-sn-only-new.md'), 'utf8');
    expect(lesson).toContain('- 类型：反例');
    expect(lesson).toContain('## 以后怎么做\n\n两边都查');
    // KNOW-09
    expect(lesson).toContain('## 什么时候不适用\n\n日志已经能看出请求打到哪个平台时，只查那一个');
    expect(lesson).toMatch(/## 防法\n\n- 待定/);
    expect(await readFile(join(dir, 'notes/memory/old-rule.md'), 'utf8')).toMatch(/旧规则\n- \[[0-9a-f]{6}\] 补充一句（Why: 新情况）\n$/);

    // the same proposals again: nothing new is written
    const again = await writeKnowledgeDraft(dir, out.additions, { batchId: 'b2' });
    expect(again.files).toEqual([]);
    expect(again.duplicates).toHaveLength(4);
  });

  it('writes review marks to the single review file', async () => {
    const draft = await writeKnowledgeDraft(
      dir,
      [{ kind: 'add', scopeId: 'oc_team', target: 'note', note: 'dream-review', reviewFile: true, text: '疑似过时 `notes/memory/old-rule.md`', reason: 'r', sources: [], hash: 'h1' }],
      { batchId: 'b1' },
    );
    expect(draft.files).toEqual(['notes/dream-review.md']);
    expect(await readFile(join(dir, 'notes/dream-review.md'), 'utf8')).toMatch(/^# 梦境整理待确认\n[\s\S]*- \[[0-9a-f]{6}\] 疑似过时/);
  });
});

describe('brain layout caps', () => {
  it('keeps the injected chat list at 8 entries', () => {
    const chatMemory = Array.from({ length: 7 }, (_, i) => ({ id: `a0000${i}`, text: `规矩 ${i}` }));
    const out = validateDreamProposals(
      {
        memory: [
          { action: 'add', target: 'chat', text: '第八条', reason: 'r', sources: ['S1#1'] },
          { action: 'add', target: 'chat', text: '第九条', reason: 'r', sources: ['S1#1'] },
        ],
        skills: [],
      },
      ctx({ chatMemory }),
    );
    expect(out.additions.map((a) => a.text)).toEqual(['第八条']);
    expect(out.rejected[0]?.reason).toContain('本会话记忆已有 8 条');
  });
});

describe('business lines', () => {
  const EMS = 'notes/memory/ems-sim/README.md';
  const lineBrain: BrainContext = {
    ...brain,
    lines: [EMS],
    files: new Set([...brain.files, EMS, 'notes/memory/ems-sim/ems-sim-deploy.md']),
  };
  const README = '# ems-sim\n\n## 做法（playbook）\n- [部署](ems-sim-deploy.md) — P4\n\n## 参考（knowledge）\n- [仓库](repo.md)\n\n## 案例\n- x\n';

  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'lcb-dream-lines-'));
    await mkdir(join(dir, 'notes/memory/ems-sim'), { recursive: true });
    await mkdir(join(dir, 'notes/memory/antelope-terminal'), { recursive: true });
    await writeFile(join(dir, 'notes/memory/MEMORY.md'), '# 记忆索引\n\n## 长期业务线\n- [ems-sim](ems-sim/README.md) — 边界\n- [没建目录的](gone/README.md)\n- [案例库](../lessons/README.md)\n');
    await writeFile(join(dir, 'notes/memory/TOPICS.md'), '# 索引\n\n## 事件与项目记录\n- [终端](antelope-terminal/README.md)\n');
    await writeFile(join(dir, EMS), README);
    await writeFile(join(dir, 'notes/memory/ems-sim/ems-sim-deploy.md'), '---\nname: ems-sim-deploy\n---\n\n先测再部署\n');
    await writeFile(join(dir, 'notes/memory/antelope-terminal/README.md'), '# 终端\n');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const add = (patch: Record<string, unknown>) => ({ action: 'add', target: 'memory', description: 'd', text: 't', reason: 'r', sources: ['S1#1'], ...patch });
  const validate = (memory: unknown[]) => validateDreamProposals({ memory, skills: [] }, ctx({ brain: lineBrain }));

  it('resolves links from the page they are on', () => {
    expect(resolveLink(EMS, '../../lessons/a.md#why')).toBe('notes/lessons/a.md');
    expect(resolveLink('notes/memory/MEMORY.md', './ems-sim/README.md')).toBe(EMS);
    expect(hrefFromIndex(EMS, 'notes/memory/ems-sim/x.md')).toBe('x.md');
    expect(hrefFromIndex(EMS, 'notes/memory/x.md')).toBe('../x.md');
    expect(linkedLineIndexes('[a](ems-sim/README.md) [b](ems-sim/README.md) [c](../lessons/README.md) [d](x.md)')).toEqual([EMS]);
  });

  it('counts a directory as a line only when the always-loaded index links its README', async () => {
    const loaded = await loadBrainContext(dir, ['notes/memory/TOPICS.md'], 'Asia/Shanghai', Date.UTC(2026, 11, 22));
    expect(loaded.lines).toEqual([EMS]);
    expect(loaded.files.has('notes/memory/ems-sim/ems-sim-deploy.md')).toBe(true);
    expect(loaded.files.has('notes/memory/antelope-terminal/README.md')).toBe(false);
  });

  it('reads the entry pages with their own budget', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      await mkdir(join(dir, `notes/memory/l${i}`), { recursive: true });
      await writeFile(join(dir, `notes/memory/l${i}/README.md`), 'x'.repeat(LINE_PAGE_CHARS * 2));
      lines.push(`notes/memory/l${i}/README.md`);
    }
    const notes = await loadLinePages(dir, lines);
    expect(notes.length).toBeGreaterThan(1);
    expect(notes.every((note) => note.text.length <= LINE_PAGE_CHARS + 100)).toBe(true);
    expect(notes.reduce((sum, note) => sum + note.text.length, 0)).toBeLessThanOrEqual(LINE_PAGES_TOTAL_CHARS + 100 * notes.length);
  });

  it('mentions the lines in the prompt only when there are some', () => {
    const base = { scope, profileMemory: [], chatMemory: [], skills: [], isAdmin: () => true, referenceNotes: [] };
    const withLines = buildDreamScopePrompt({ ...base, brain: { indexes: brain.indexes, lines: [EMS], sections: brain.sections } }).prompt;
    expect(withLines).toContain('<brain_lines>');
    expect(withLines).toContain(EMS);
    expect(withLines).toContain('只对某一条线成立');
    expect(withLines).not.toContain('{{');
    expect(built.prompt).not.toContain('brain_lines');
    expect(built.prompt).not.toContain('{{');
  });

  it('files a memory or fact of one line in its directory and lists it on its entry page', async () => {
    const out = validate([
      add({ name: 'ems-sim-restart', description: '重启前先看在跑设备', principle: 'P5', index: EMS }),
      add({ target: 'fact', name: 'ems-sim-ports', description: '端口', index: EMS }),
      add({ name: 'shared-rule', index: 'notes/memory/playbook-ops-triage.md' }),
    ]);
    expect(out.rejected).toEqual([]);
    expect(out.additions.map((a) => knowledgePath(a))).toEqual([
      'notes/memory/ems-sim/ems-sim-restart.md',
      'notes/memory/ems-sim/ems-sim-ports.md',
      'notes/memory/shared-rule.md',
    ]);
    const draft = await writeKnowledgeDraft(dir, out.additions.slice(0, 2), { batchId: 'b1' });
    expect(draft.errors).toEqual([]);
    expect(await readFile(join(dir, EMS), 'utf8')).toBe(
      '# ems-sim\n\n## 做法（playbook）\n- [部署](ems-sim-deploy.md) — P4\n- [重启前先看在跑设备](ems-sim-restart.md) — P5；梦境整理 b1\n\n## 参考（knowledge）\n- [仓库](repo.md)\n- [端口](ems-sim-ports.md) — 梦境整理 b1\n\n## 案例\n- x\n',
    );
    expect(await readFile(join(dir, 'notes/memory/TOPICS.md'), 'utf8')).not.toContain('ems-sim-ports');
  });

  it('keeps one file per topic: an existing file stays where it is', () => {
    const out = validate([
      add({ name: 'ems-sim-deploy', index: 'notes/memory/playbook-ops-triage.md' }),
      add({ name: 'old-rule', index: EMS }),
    ]);
    expect(out.additions.map((a) => knowledgePath(a))).toEqual(['notes/memory/ems-sim/ems-sim-deploy.md', 'notes/memory/old-rule.md']);
  });

  it('refuses a line nobody listed, and one whose entry page is gone', async () => {
    const out = validate([add({ name: 'x', index: 'notes/memory/antelope-terminal/README.md' })]);
    expect(out.additions).toEqual([]);
    expect(out.rejected).toHaveLength(1);

    const ok = validate([add({ name: 'ems-sim-new', index: EMS })]);
    await rm(join(dir, EMS));
    const draft = await writeKnowledgeDraft(dir, ok.additions, { batchId: 'b1' });
    expect(draft.errors.join()).toContain('没有业务线入口页');
    expect(draft.files).toEqual([]);
  });

  it('marks a file inside a line stale by its full path', () => {
    const out = validate([{ action: 'stale', files: ['notes/memory/ems-sim/ems-sim-deploy.md'], reason: 'r', sources: ['S1#1'] }]);
    expect(out.flags[0]?.files).toEqual(['notes/memory/ems-sim/ems-sim-deploy.md']);
  });
});
