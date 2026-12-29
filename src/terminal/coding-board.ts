import type { BoardJob, BoardProject, BoardWorker, BoardWorktree, CodingBoardSnapshot, CodingBoardTask, Phase } from '../coding-board/snapshot';
import { clean, fit, width } from './text';
import { foreground, type MonitorTheme } from './theme';

/** `cursor: -1` renders a static board (no selection, no key footer) for one-shot output. `project` selects the project `m` acts on. */
export interface BoardView { cursor: number; expanded: boolean; offset?: number; project?: number; notice?: string }

export const GEAR_LABEL = { auto: '自动挡', manual: '手动挡' } as const;
/** The project `m` / `p` act on: the selected one, clamped; undefined without projects. */
export function selectedProject(board: CodingBoardSnapshot | undefined, view: Pick<BoardView, 'project'>): number | undefined {
  const n = board?.projects?.filter(p => !p.error).length ?? 0;
  return n ? Math.min(Math.max(0, view.project ?? 0), n - 1) : undefined;
}
const MD = (date: string) => date.slice(5);

/** Theme colour per phase: cyan running, yellow waiting, red failing, magenta waiting on people, gray done. */
const PHASE_COLOR: Record<Phase, number> = {
  构建中: 36, 构建排队: 93, 门禁失败: 91, 'CI 失败': 91, 编码中: 92, 'CI 中': 36, 待合并: 92, '等 review': 35, 门禁通过: 92, 闲置: 90, 已关闭: 90, 已合并: 92,
};
const PHASE_ICON: Record<Phase, string> = {
  构建中: '▶', 构建排队: '◌', 门禁失败: '✗', 'CI 失败': '✗', 编码中: '●', 'CI 中': '◐', 待合并: '✓', '等 review': '◷', 门禁通过: '✓', 闲置: '·', 已关闭: '·', 已合并: '✓',
};
const JOB_ICON: Record<BoardJob['state'], [string, number]> = { running: ['▶', 36], waiting: ['◌', 93], passed: ['✓', 92], failed: ['✗', 91], interrupted: ['!', 91] };

function clock(ts: number, now: number): string {
  const d = new Date(ts), n = new Date(now);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === n.toDateString() ? hm : `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}
export function ago(ts: number | undefined, now: number): string {
  if (!ts) return '—';
  const m = Math.max(0, Math.floor((now - ts) / 60_000));
  return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟` : m < 1440 ? `${Math.floor(m / 60)} 小时` : `${Math.floor(m / 1440)} 天`;
}
function elapsed(ms: number): string { const s = Math.max(0, Math.floor(ms / 1000)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }

/** Short PR summary: `#5629 已合并 5/5`, `#5559 开着`, CI counts when known. */
export function prLabel(w: BoardWorktree): string {
  const pr = w.pr;
  if (!pr) return '—';
  const state = pr.state === 'merged' ? '已合并' : pr.state === 'closed' ? '已关闭' : pr.review === 'APPROVED' ? '已批准' : pr.review === 'CHANGES_REQUESTED' ? '要修改' : '开着';
  const c = pr.state === 'open' ? pr.checks : undefined;
  const ci = c ? c.failed ? ` ✗${c.failed}` : c.pending ? ` ${c.passed}/${c.passed + c.pending}` : ` ${c.passed}/${c.passed + c.skipped}` : '';
  return `#${pr.number} ${state}${ci}`;
}

/** `离线` with why and since when, `在线` with slot use and load; `检测中` until a fresh probe is back. */
export function workerLabel(w: BoardWorker, now: number): { state: string; detail: string; tone: 'on' | 'off' | 'unknown' } {
  const parts: string[] = [];
  if (w.online === false) {
    parts.push(w.reason ?? '连不上', w.lastSeenAt ? `最后在线 ${clock(w.lastSeenAt, now)}` : '还没连上过');
  } else {
    if (w.online) parts.push(w.busy ? `构建中 ${w.busy}/${w.slots}` : `空闲 ${w.slots} 槽位`);
    if (w.load !== undefined && w.cores) parts.push(`负载 ${w.load.toFixed(1)}/${w.cores} 核`);
    if (w.memoryGb) parts.push(`内存 ${w.memoryGb}G`);
  }
  if (w.accepting === false) parts.push(`拒绝接单${w.pausedUntil ? `到 ${clock(w.pausedUntil, now)}` : ''}${w.busy ? '，跑完不再派' : ''}`);
  else if (w.downUntil) parts.push(`${clock(w.downUntil, now)} 前不派活`);
  if (w.network) parts.push(`网络${w.network.state === 'fast' ? '正常' : '太慢'}（${clock(w.network.checkedAt, now)} 测）`);
  return { state: w.online === null ? '检测中' : w.online ? '在线' : '离线', detail: parts.join(' · '), tone: w.online === null ? 'unknown' : w.online ? 'on' : 'off' };
}
export const workerName = (w: BoardWorker) => w.type === 'local' ? '本机' : w.name;

export function renderCodingBoard(s: { now: number; codingBoard?: CodingBoardSnapshot }, columns = 110, rows = 36, view: BoardView = { cursor: 0, expanded: false }, color = true, theme: MonitorTheme = 'terminal'): string {
  const usable = Math.max(1, columns - 1);
  const indent = columns >= 40 ? '  ' : '';
  const w = Math.max(1, usable - indent.length);
  const height = Math.max(1, rows - 1);
  const paint = (text: string, code: number) => color && code !== 37 ? `\x1b[${foreground(code, theme)}m${text}\x1b[0m` : text;
  const cell = (text: string, size: number, code = 37) => paint(fit(text, size), code);
  const heading = (label: string) => paint(fit(`${label}  ${'─'.repeat(Math.max(0, w))}`, w), 35);
  const board = s.codingBoard;
  const now = s.now;
  const out: string[] = [];
  const counts = board ? Object.entries(board.counts).map(([k, v]) => `${k} ${v}`).join(' · ') : '';
  const projects = board?.projects ?? [];
  if (projects.length) {
    out.push(heading('项目进度'));
    const selected = view.cursor < 0 ? undefined : selectedProject(board, view);
    const many = projects.filter(p => !p.error).length > 1;
    const choosing = many && selected !== undefined;
    projects.forEach(p => out.push(...projectLines(p, choosing && projects.filter(x => !x.error)[selected!] === p, choosing)));
  }
  if (board?.workers?.length) {
    const online = board.workers.filter(x => x.online).length;
    out.push(heading(`编译机  ${online}/${board.workers.length} 在线`));
    for (const m of board.workers) {
      const l = workerLabel(m, now);
      const code = l.tone === 'on' ? 92 : l.tone === 'off' ? 91 : 90;
      out.push(`${paint(l.tone === 'on' ? '●' : l.tone === 'off' ? '✗' : '◌', code)} ${cell(workerName(m), 16)}  ${cell(l.state, 6, code)}  ${cell(l.detail, Math.max(0, w - 28), 90)}`);
    }
    if (board.workersError) out.push(cell(board.workersError, w, 91));
  }
  out.push(heading(`编码任务  ${counts || '无进行中任务'}`));
  if (!board) { out.push(cell('读取中…', w, 90)); }
  else {
    if (board.error) out.push(cell(board.error, w, 91));
    if (board.loading) out.push(cell('首次扫描仓库中，稍后自动刷新…', w, 90));
    if (board.queue.length) {
      for (const q of board.queue) {
        const tag = q.state === 'running' ? paint('▶ 持锁', 36) : paint('◌ 排队', 93);
        const where = q.worker && q.worker !== 'local' ? `[${q.worker}] ` : '';
        const tail = q.state === 'running' ? (q.startedAt ? elapsed(now - q.startedAt) : '') : q.sameTask ? '等同任务' : `第 ${q.position ?? '?'} 位`;
        out.push(`${tag}  ${cell(q.name, 22)}  ${cell(`${where}${q.label && q.label !== q.name ? `${q.label}  ` : ''}${q.cmd ?? ''}`, Math.max(0, w - 46))}  ${cell(tail, 10, q.state === 'running' ? 36 : 90)}`);
      }
    }
    // Column widths: name, branch, gates, PR, session; the branch column absorbs the slack.
    const nameW = w >= 140 ? 28 : 22, gateW = 14, prW = 16, sessW = 8;
    const branchW = Math.max(10, w - 4 - nameW - gateW - prW - sessW - 8);
    out.push(paint(fit(`  ${fit('JIRA / WORKTREE', nameW + 2)}  ${fit('阶段 · 分支', branchW)}  ${fit('门禁', gateW)}  ${fit('PR', prW)}  ${fit('会话', sessW)}`, w), 90));
    const cursor = view.cursor < 0 ? -1 : Math.min(Math.max(0, view.cursor), Math.max(0, board.tasks.length - 1));
    board.tasks.forEach((task, i) => {
      const sel = i === cursor;
      const mark = sel ? paint('›', 36) : ' ';
      const right = ago(task.activityAt, now);
      out.push(`${mark} ${cell(task.key, nameW + 2, sel ? 36 : 37)}  ${paint(PHASE_ICON[task.phase] + ' ', PHASE_COLOR[task.phase])}${cell(task.phase, 9, PHASE_COLOR[task.phase])} ${cell(task.jira ? `${task.repo} · ${task.title}` : task.title, Math.max(0, w - nameW - 30 - 10))} ${cell(right, 10, 90)}`);
      task.worktrees.forEach((wt, j) => {
        const branch = `${wt.branch ?? '(detached)'}${wt.dirty ? ` ±${wt.dirty}` : ''}`;
        const jobs = wt.jobs.slice(-3);
        const gate = jobs.map(job => paint(JOB_ICON[job.state][0], JOB_ICON[job.state][1])).join('');
        const lastJob = jobs.at(-1);
        const gateText = lastJob ? lastJob.state === 'waiting' ? ` 第 ${lastJob.position ?? '?'} 位` : ` ${clock(lastJob.startedAt, now)}` : '—';
        const gateCells = jobs.length + [...gateText].reduce((n, ch) => n + width(ch), 0);
        const sess = wt.sessions.some(x => x.running) ? paint(fit('● 运行', sessW), 92) : cell(wt.sessions.length ? '已结束' : '—', sessW, 90);
        const tree = j === task.worktrees.length - 1 ? '└' : '├';
        out.push(`    ${cell(`${tree} ${wt.name}`, nameW)}  ${cell(branch, branchW, 37)}  ${gate}${paint(gateText, 90)}${' '.repeat(Math.max(0, gateW - gateCells))}  ${cell(prLabel(wt), prW, wt.pr?.state === 'merged' ? 92 : wt.pr?.state === 'open' ? 35 : 90)}  ${sess}`);
      });
      if (sel && view.expanded) out.push(...detail(task));
    });
    if (!board.tasks.length && !board.loading) out.push(cell('没有进行中的编码任务', w, 90));
    if (board.merged.length) out.push(cell(`▸ 已合并待清理 ${board.merged.length}：${board.merged.map(m => m.key.replace(/^[A-Z][A-Z0-9]+-(\d+)$/, '$1').replace(/^.*\//, '')).join(' · ')}   （worktree-clean 可清理）`, w, 90));
    if (board.idle) out.push(cell(`另有 ${board.idle} 个闲置 worktree 未显示`, w, 90));
  }

  function projectLines(p: BoardProject, selected: boolean, choosing: boolean): string[] {
    const mark = selected ? paint('◆', 36) : choosing ? paint('◇', 90) : paint('◆', 35);
    if (p.error) return [`${mark} ${cell(`${p.id}  ${p.error}`, w - 2, 91)}`];
    const t = p.totals;
    const gear = `[${GEAR_LABEL[p.mode]}]`;
    const count = `${t.done}/${t.total - t.cut}  ${t.percent}%`;
    const tail = `${p.due ? `截止 ${MD(p.due)}` : ''}`;
    const late = p.overdue ? `逾期 ${p.overdue}` : '';
    const titleW = Math.max(8, Math.min(30, w - 60));
    const barW = Math.max(6, Math.min(20, w - titleW - 50));
    const filled = Math.round(Math.max(0, Math.min(100, t.percent)) / 100 * barW);
    const bar = paint('▓'.repeat(filled), 92) + paint('░'.repeat(barW - filled), 90);
    const head = w < 66 ? `${mark} ${cell(`${p.title} ${gear} ${count} ${tail} ${late}`, w - 2, late ? 91 : 37)}`
      : `${mark} ${cell(p.title, titleW, selected ? 36 : 37)}  ${paint(gear, p.mode === 'manual' ? 93 : 92)}  ${cell(count, 11)}  ${bar}  ${paint(tail, 90)}${late ? `  ${paint(late, 91)}` : ''}`;
    const milestones = p.milestones.map(m => `${m.id} ${m.done}/${m.total - m.cut}`).join(' · ');
    const label = { waiting: '等确认', blocked: '阻塞', doing: '进行中' } as const;
    const current = p.current.map(i => `${label[i.state as keyof typeof label] ?? i.state} ${i.id} ${i.title}`).join(' · ');
    const waiting = p.current.some(i => i.state === 'waiting');
    const now3 = current ? cell(current, w - 4, waiting ? 35 : p.current.some(i => i.state === 'blocked') ? 91 : 36)
      : cell(p.next ? `下一项 ${p.next.id} ${p.next.title}` : t.total && t.done + t.cut === t.total ? '全部完成' : '没有待做项', w - 4, 90);
    return [head, `    ${cell(milestones || '没有里程碑', w - 4, 90)}`, `    ${now3}`];
  }

  function detail(task: CodingBoardTask): string[] {
    const lines: string[] = [];
    if (task.nextStep) lines.push(`      ${paint('下一步', 35)}  ${cell(task.nextStep, Math.max(0, w - 14))}`);
    for (const wt of task.worktrees) {
      const job = wt.jobs.find(j => j.logTail?.length);
      if (!job) continue;
      lines.push(`      ${paint(`${wt.name} 构建日志`, 35)}  ${cell(job.cmd, Math.max(0, w - wt.name.length - 20), 90)}`);
      for (const row of job.logTail!.slice(-8)) lines.push(`        ${cell(row, Math.max(0, w - 8), /ERROR|FAIL/.test(row) ? 91 : /WARN/.test(row) ? 93 : 90)}`);
    }
    const chat = task.worktrees.flatMap(x => x.sessions).find(x => x.running) ?? task.worktrees.flatMap(x => x.sessions)[0];
    if (chat) lines.push(`      ${paint('会话', 35)}  ${cell(`${chat.profile} · ${chat.chatName ?? (chat.chatType === 'p2p' ? '私聊' : chat.chatId)}${chat.threadId ? ' · 话题' : ''} · ${chat.running ? '运行中' : '已结束'}${chat.chatUrl ? ' · o 打开' : ''}`, Math.max(0, w - 10))}`);
    if (!lines.length) lines.push(cell('      暂无构建日志或会话记录', w, 90));
    return lines;
  }

  const projectKeys = projects.some(p => !p.error) ? `${projects.filter(p => !p.error).length > 1 ? ' · p 切换项目' : ''} · m 切换挡位` : '';
  const footer = view.notice ? paint(fit(view.notice, w), 91) : paint(fit(`↑↓/jk 选择 · ⏎ 展开 · o 打开话题${projectKeys} · b 返回 · r 刷新 · q 退出`, w), 90);
  // Keep the selected task visible: scroll so its first line sits inside the window.
  const body = height - 1;
  let start = 0;
  if (board && out.length > body) {
    const marker = out.findIndex(l => clean(l).startsWith('› '));
    start = Math.max(0, Math.min(out.length - body, marker - Math.floor(body / 3)));
  }
  return [...out.slice(start, start + body), ...(view.cursor < 0 ? [] : [footer])].map(l => indent + l).join('\n');
}
