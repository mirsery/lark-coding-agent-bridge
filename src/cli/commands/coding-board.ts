import type { Command } from 'commander';
import { join, resolve } from 'node:path';
import { resolveAppPaths } from '../../config/app-paths';
import type { WorktreeEntry } from '../../git/worktree';
import { addTask, readTasks, updateTask } from '../../coding-board/store';
import {
  isProjectMode, listProjects, projectsDir, readProject, registerProject, setProjectArchived, setProjectMode,
  summarizeProject, updateProjectItem, type BoardProject, type ItemState,
} from '../../coding-board/projects';

const file = () => join(resolveAppPaths().rootDir, 'coding-board', 'tasks.json');
export async function boardAdd(title: string, opts: { jira?: string; worktree?: string[] }): Promise<void> {
  const task = await addTask(file(), { title, jira: opts.jira, worktrees: opts.worktree?.map(p => resolve(p)) });
  console.log(JSON.stringify(task, null, 2));
}
export async function boardList(): Promise<void> { console.log(JSON.stringify(await readTasks(file()), null, 2)); }
export async function boardLink(id: string, opts: { worktree?: string; run?: string; pr?: string; archive?: boolean; unarchive?: boolean }): Promise<void> {
  if ([opts.worktree, opts.run, opts.pr, opts.archive, opts.unarchive].filter(Boolean).length !== 1) throw new Error('Specify exactly one association or archive option');
  const task = await updateTask(file(), id, t => {
    if (opts.worktree) { const p = resolve(opts.worktree); if (!t.worktrees.includes(p)) t.worktrees.push(p); }
    if (opts.run) { const i = opts.run.indexOf(':'); if (i < 1 || i === opts.run.length - 1) throw new Error('Run must be profile:scope'); const profile = opts.run.slice(0, i), scope = opts.run.slice(i + 1); if (!t.runs.some(r => r.profile === profile && r.scope === scope)) t.runs.push({ profile, scope }); }
    if (opts.pr) { const m = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(opts.pr); if (!m) throw new Error('PR must be owner/repository#number'); const repository = m[1]!, number = Number(m[2]); if (!t.prs.some(p => p.repository === repository && p.number === number)) t.prs.push({ repository, number }); }
    if (opts.archive) t.archived = true;
    if (opts.unarchive) t.archived = false;
  });
  console.log(JSON.stringify(task, null, 2));
}

/** Discovery is advisory: never silently bind a branch to a task. */
export async function boardDiscover(repository: string): Promise<void> {
  const { listWorktrees } = await import('../../git/worktree');
  const trees = await listWorktrees(resolve(repository));
  if ('error' in trees) throw new Error(trees.error);
  const registered = await readTasks(file());
  console.log(JSON.stringify(worktreeCandidates(trees, registered.flatMap(t => t.worktrees)), null, 2));
}

export function worktreeCandidates(trees: WorktreeEntry[], registered: string[]) {
  return trees.filter(tree => !registered.includes(tree.path)).map(tree => {
    const keys = [...new Set((`${tree.branch ?? ''} ${tree.path}`.toUpperCase().match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? []))];
    return { path: tree.path, branch: tree.branch, candidates: keys, source: 'worktree name', confidence: 'unconfirmed' };
  });
}

export async function boardGate(id: string, command: string[], opts: { worktree: string }): Promise<void> {
  const { runRecordedGate } = await import('../../coding-board/gate');
  process.exitCode = await runRecordedGate(file(), id, resolve(opts.worktree), normalizeGateCommand(command));
}

/** One settled board snapshot: JSON for cards and scripts, the TUI board as text otherwise. */
export async function boardStatus(opts: { json?: boolean; width?: string }): Promise<void> {
  const { createMonitorReader } = await import('../../terminal/snapshot');
  const { renderCodingBoard } = await import('../../terminal/coding-board');
  const snapshot = await createMonitorReader()(resolveAppPaths().rootDir, undefined, Date.now(), false, { subscriptions: false, waitForBoard: true });
  if (opts.json) { console.log(JSON.stringify(snapshot.codingBoard ?? null, null, 2)); return; }
  const width = Number(opts.width ?? process.stdout.columns ?? 120);
  console.log(renderCodingBoard(snapshot, Number.isFinite(width) && width > 40 ? width : 120, 1000, { cursor: -1, expanded: false }, false));
}

// ── plan projects (BOARD-02) ────────────────────────────────────────────────

const projects = () => projectsDir(resolveAppPaths().rootDir);
const GEAR = { auto: '自动挡', manual: '手动挡' } as const;
const STATE_LABEL: Record<ItemState, string> = { todo: '待做', doing: '进行中', waiting: '等确认', blocked: '阻塞', done: '完成', cut: '砍掉' };

/** `done/denominator` where cut items leave the denominator, matching the percent. */
export const progressLabel = (c: { done: number; total: number; cut: number; percent: number }) =>
  `${c.done}/${c.total - c.cut} (${c.percent}%)${c.cut ? ` 砍掉 ${c.cut}` : ''}`;

export function formatProject(s: BoardProject): string {
  const lines = [`${s.title} (${s.id})  [${GEAR[s.mode]}]  ${progressLabel(s.totals)}${s.due ? `  截止 ${s.due}` : ''}${s.overdue ? `  逾期 ${s.overdue}` : ''}`];
  for (const m of s.milestones) lines.push(`  ${m.id} ${m.title}  ${progressLabel(m)}${m.due ? `  截止 ${m.due}` : ''}`);
  for (const i of s.current) lines.push(`  ${STATE_LABEL[i.state]}  ${i.id} ${i.title}${i.note ? ` — ${i.note}` : ''}${i.pr ? `  ${i.pr}` : ''}`);
  lines.push(s.next ? `  下一项  ${s.next.id} ${s.next.title}` : '  下一项  —');
  return lines.join('\n');
}

export async function projectRegister(definitionFile: string): Promise<void> {
  const { readFile } = await import('node:fs/promises');
  let definition: unknown;
  try { definition = JSON.parse(await readFile(resolve(definitionFile), 'utf8')); }
  catch (error) { throw new Error(`Cannot read project definition ${definitionFile}: ${(error as Error).message}`); }
  console.log(JSON.stringify(await registerProject(projects(), definition), null, 2));
}

export async function projectList(opts: { json?: boolean; all?: boolean }): Promise<void> {
  const entries = (await listProjects(projects())).filter(e => opts.all || !e.project?.archived);
  if (opts.json) { console.log(JSON.stringify(entries.map(e => e.project ?? { id: e.id, error: e.error }), null, 2)); return; }
  if (!entries.length) { console.log('没有登记的项目'); return; }
  for (const e of entries) {
    if (!e.project) { console.log(`${e.id}  无法读取：${e.error}`); continue; }
    const s = summarizeProject(e.project);
    console.log(`${s.id}  ${s.title}  [${GEAR[s.mode]}]  ${progressLabel(s.totals)}${e.project.archived ? '  已归档' : ''}`);
  }
}

export async function projectShow(id: string, opts: { json?: boolean }): Promise<void> {
  const project = await readProject(projects(), id);
  console.log(opts.json ? JSON.stringify(project, null, 2) : formatProject(summarizeProject(project)));
}

export async function projectItem(id: string, itemId: string, opts: { state?: string; note?: string; pr?: string }): Promise<void> {
  const project = await updateProjectItem(projects(), id, itemId, { ...(opts.state !== undefined ? { state: opts.state as ItemState } : {}), ...(opts.note !== undefined ? { note: opts.note } : {}), ...(opts.pr !== undefined ? { pr: opts.pr } : {}) });
  const item = project.milestones.flatMap(m => m.items).find(i => i.id === itemId);
  console.log(JSON.stringify(item, null, 2));
}

/** Without a value prints exactly `auto` or `manual` (skills read it at each checkpoint). */
export async function projectMode(id: string, mode?: string): Promise<void> {
  if (mode === undefined) { console.log((await readProject(projects(), id)).mode); return; }
  if (!isProjectMode(mode)) throw new Error('Mode must be auto or manual');
  console.log((await setProjectMode(projects(), id, mode, 'cli')).mode);
}

export async function projectArchive(id: string, archived: boolean): Promise<void> {
  const project = await setProjectArchived(projects(), id, archived);
  console.log(`${project.id} ${archived ? '已归档' : '已恢复'}`);
}

function registerProjectCommands(board: Command): void {
  const project = board.command('project').description('Plan projects on the coding board: progress and auto/manual gear');
  project.command('register <definition>').description('Create or update a project from a definition JSON file (keeps gear and item states)').action(projectRegister);
  project.command('list').description('List projects (archived ones only with --all)').option('--json').option('--all').action(projectList);
  project.command('show <id>').description('Show progress, current and next items').option('--json').action(projectShow);
  project.command('item <id> <itemId>').description('Update one item: state todo|doing|waiting|blocked|done|cut, note, PR')
    .option('--state <state>').option('--note <text>').option('--pr <owner/repo#number>').action(projectItem);
  project.command('mode <id> [mode]').description('Print the gear (auto|manual), or set it').action(projectMode);
  project.command('archive <id>').description('Hide a project from the board').action((id: string) => projectArchive(id, true));
  project.command('unarchive <id>').description('Show an archived project again').action((id: string) => projectArchive(id, false));
}

export function registerCodingBoard(program: Command): void {
  const board = program.command('coding-board').description('Manage local coding task associations').enablePositionalOptions();
  board.command('add <title>').option('--jira <key>').option('--worktree <path...>').action(boardAdd);
  board.command('list').action(boardList);
  board.command('status').description('Print the auto-discovered coding board once').option('--json').option('--width <columns>').action(boardStatus);
  board.command('link <id>').option('--worktree <path>').option('--run <profile:scope>').option('--pr <owner/repo#number>').option('--archive').option('--unarchive').action(boardLink);
  board.command('gate <id> <command...>').requiredOption('--worktree <path>').passThroughOptions().description('Run and record a gate for an explicitly linked worktree').action(boardGate);
  board.command('discover <repository>').description('List unregistered worktrees as unconfirmed candidates').action(boardDiscover);
  registerProjectCommands(board);
}

export function normalizeGateCommand(command: string[]): string[] {
  return command[0] === '--' ? command.slice(1) : command;
}
