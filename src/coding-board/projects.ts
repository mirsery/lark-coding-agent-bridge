import { mkdir, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import * as lockfile from 'proper-lockfile';
import { writeFileAtomic } from '../platform/atomic-write';

/**
 * Plan-driven projects on the coding board (BOARD-02): one file per project
 * under `<root>/coding-board/projects/<id>.json`. A dev skill registers the
 * plan's milestones and items, moves item states, and reads the gear
 * (`auto` / `manual`) at each checkpoint; the owner flips the gear from the
 * TUI or the web console.
 */
export const ITEM_STATES = ['todo', 'doing', 'waiting', 'blocked', 'done', 'cut'] as const;
export type ItemState = typeof ITEM_STATES[number];
export const PROJECT_MODES = ['auto', 'manual'] as const;
export type ProjectMode = typeof PROJECT_MODES[number];
export type ModeSource = 'cli' | 'web' | 'tui';

export const PROJECT_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PR_REF = /^[\w.-]+\/[\w.-]+#[1-9]\d*$/;

export interface ProjectItem {
  id: string; title: string; track?: string; due?: string; state: ItemState;
  note?: string; pr?: string; updatedAt?: number;
}
export interface ProjectMilestone { id: string; title: string; due?: string; items: ProjectItem[] }
export interface Project {
  version: 1; id: string; title: string; repo: string; plan?: string; ledger?: string; due?: string;
  mode: ProjectMode; modeChangedAt?: number; modeChangedBy?: ModeSource;
  milestones: ProjectMilestone[];
  createdAt: number; updatedAt: number; archived: boolean;
}
export interface ProjectDefinition {
  id: string; title: string; repo: string; plan?: string; ledger?: string; due?: string; mode?: ProjectMode;
  milestones: Array<{ id: string; title: string; due?: string; items: Array<{ id: string; title: string; track?: string; due?: string; state?: ItemState; note?: string; pr?: string }> }>;
}

export class ProjectNotFoundError extends Error {}

export const projectsDir = (rootDir: string) => join(rootDir, 'coding-board', 'projects');
const fileOf = (dir: string, id: string) => join(dir, `${id}.json`);
const expandHome = (p: string) => p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;

const isStr = (v: unknown): v is string => typeof v === 'string';
const optStr = (v: unknown) => v === undefined || isStr(v);
const optDate = (v: unknown) => v === undefined || (isStr(v) && validDate(v));
const optNum = (v: unknown) => v === undefined || typeof v === 'number';
function validDate(v: string): boolean {
  if (!DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}
export const isItemState = (v: unknown): v is ItemState => (ITEM_STATES as readonly unknown[]).includes(v);
export const isProjectMode = (v: unknown): v is ProjectMode => (PROJECT_MODES as readonly unknown[]).includes(v);

function validItem(v: unknown): v is ProjectItem {
  const i = v as ProjectItem;
  return Boolean(i) && typeof i === 'object' && isStr(i.id) && i.id.length > 0 && isStr(i.title) && isItemState(i.state)
    && optStr(i.track) && optDate(i.due) && optStr(i.note) && (i.pr === undefined || (isStr(i.pr) && PR_REF.test(i.pr))) && optNum(i.updatedAt);
}
function validProject(v: unknown, id: string): v is Project {
  const p = v as Project;
  if (!p || typeof p !== 'object' || p.version !== 1 || p.id !== id || !isStr(p.title) || !isStr(p.repo)) return false;
  if (!optStr(p.plan) || !optStr(p.ledger) || !optDate(p.due) || !isProjectMode(p.mode) || !optNum(p.modeChangedAt)) return false;
  if (p.modeChangedBy !== undefined && !['cli', 'web', 'tui'].includes(p.modeChangedBy)) return false;
  if (typeof p.createdAt !== 'number' || typeof p.updatedAt !== 'number' || typeof p.archived !== 'boolean' || !Array.isArray(p.milestones)) return false;
  const ids = new Set<string>();
  for (const m of p.milestones) {
    if (!m || typeof m !== 'object' || !isStr(m.id) || !isStr(m.title) || !optDate(m.due) || !Array.isArray(m.items)) return false;
    for (const i of m.items) { if (!validItem(i) || ids.has(i.id)) return false; ids.add(i.id); }
  }
  return true;
}

/** Throws ProjectNotFoundError when absent; a malformed file is an error, never replaced. */
export async function readProject(dir: string, id: string): Promise<Project> {
  if (!PROJECT_ID.test(id)) throw new ProjectNotFoundError(`Project not found: ${id}`);
  let raw: unknown;
  try { raw = JSON.parse(await readFile(fileOf(dir, id), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ProjectNotFoundError(`Project not found: ${id}`);
    throw new Error(`Invalid project file: ${id}`);
  }
  if (!validProject(raw, id)) throw new Error(`Invalid project file: ${id}`);
  return raw;
}

/** Every project file, archived included; a broken file is listed with its error. */
export async function listProjects(dir: string): Promise<Array<{ id: string; project?: Project; error?: string }>> {
  let names: string[];
  try { names = await readdir(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const ids = names.filter(n => n.endsWith('.json')).map(n => n.slice(0, -5)).filter(id => PROJECT_ID.test(id)).sort();
  return Promise.all(ids.map(async id => {
    try { return { id, project: await readProject(dir, id) }; }
    catch (error) { return { id, error: (error as Error).message }; }
  }));
}

async function withLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true });
  // Lock the stable directory, because atomic replacement changes the file inode.
  const release = await lockfile.lock(dir, { retries: { retries: 20, minTimeout: 25, maxTimeout: 250 } });
  try { return await fn(); } finally { await release(); }
}
const write = (dir: string, p: Project) => writeFileAtomic(fileOf(dir, p.id), `${JSON.stringify(p, null, 2)}\n`, { mode: 0o600 });

function checkPr(pr: string): void { if (!PR_REF.test(pr)) throw new Error('PR must be owner/repository#number'); }

function parseDefinition(input: unknown): ProjectDefinition {
  const d = input as ProjectDefinition;
  if (!d || typeof d !== 'object') throw new Error('Project definition must be a JSON object');
  if (!isStr(d.id) || !PROJECT_ID.test(d.id)) throw new Error('Project id must match ^[a-z0-9][a-z0-9.-]{0,63}$');
  if (!isStr(d.title) || !d.title.trim()) throw new Error('Project title is required');
  if (!isStr(d.repo) || !d.repo.trim()) throw new Error('Project repo is required');
  if (!optStr(d.plan) || !optStr(d.ledger)) throw new Error('plan and ledger must be strings');
  if (!optDate(d.due)) throw new Error('Project due must be YYYY-MM-DD');
  if (d.mode !== undefined && !isProjectMode(d.mode)) throw new Error('Project mode must be auto or manual');
  if (!Array.isArray(d.milestones)) throw new Error('Project milestones must be an array');
  const ids = new Set<string>();
  const milestoneIds = new Set<string>();
  for (const m of d.milestones) {
    if (!m || !isStr(m.id) || !m.id || !isStr(m.title)) throw new Error('Each milestone needs id and title');
    if (milestoneIds.has(m.id)) throw new Error(`Duplicate milestone id: ${m.id}`);
    milestoneIds.add(m.id);
    if (!optDate(m.due)) throw new Error(`Milestone ${m.id} due must be YYYY-MM-DD`);
    if (!Array.isArray(m.items)) throw new Error(`Milestone ${m.id} items must be an array`);
    for (const i of m.items) {
      if (!i || !isStr(i.id) || !i.id || !isStr(i.title)) throw new Error(`Each item in ${m.id} needs id and title`);
      if (ids.has(i.id)) throw new Error(`Duplicate item id: ${i.id}`);
      ids.add(i.id);
      if (!optStr(i.track) || !optStr(i.note)) throw new Error(`Item ${i.id} track and note must be strings`);
      if (!optDate(i.due)) throw new Error(`Item ${i.id} due must be YYYY-MM-DD`);
      if (i.state !== undefined && !isItemState(i.state)) throw new Error(`Item ${i.id} state must be one of ${ITEM_STATES.join(', ')}`);
      if (i.pr !== undefined) { if (!isStr(i.pr)) throw new Error(`Item ${i.id} PR must be owner/repository#number`); checkPr(i.pr); }
    }
  }
  return d;
}

/**
 * Create, or re-register to update the plan structure. On re-register the
 * definition supplies structure, titles, dues and tracks; the stored gear and
 * each surviving item's state / note / PR / updatedAt are kept.
 */
export async function registerProject(dir: string, input: unknown, now = Date.now()): Promise<Project> {
  const d = parseDefinition(input);
  return withLock(dir, async () => {
    let old: Project | undefined;
    try { old = await readProject(dir, d.id); } catch (error) { if (!(error instanceof ProjectNotFoundError)) throw error; }
    const kept = new Map(old?.milestones.flatMap(m => m.items).map(i => [i.id, i]) ?? []);
    const project: Project = {
      version: 1, id: d.id, title: d.title.trim(), repo: resolve(expandHome(d.repo.trim())),
      ...(d.plan !== undefined ? { plan: d.plan } : {}), ...(d.ledger !== undefined ? { ledger: d.ledger } : {}), ...(d.due !== undefined ? { due: d.due } : {}),
      mode: old?.mode ?? d.mode ?? 'auto',
      ...(old?.modeChangedAt !== undefined ? { modeChangedAt: old.modeChangedAt } : {}), ...(old?.modeChangedBy ? { modeChangedBy: old.modeChangedBy } : {}),
      milestones: d.milestones.map(m => ({
        id: m.id, title: m.title, ...(m.due !== undefined ? { due: m.due } : {}),
        items: m.items.map((i): ProjectItem => {
          const prev = kept.get(i.id);
          const progress = prev
            ? { state: prev.state, ...(prev.note !== undefined ? { note: prev.note } : {}), ...(prev.pr !== undefined ? { pr: prev.pr } : {}), ...(prev.updatedAt !== undefined ? { updatedAt: prev.updatedAt } : {}) }
            : { state: i.state ?? 'todo', ...(i.note !== undefined ? { note: i.note } : {}), ...(i.pr !== undefined ? { pr: i.pr } : {}) };
          return { id: i.id, title: i.title, ...(i.track !== undefined ? { track: i.track } : {}), ...(i.due !== undefined ? { due: i.due } : {}), ...progress };
        }),
      })),
      createdAt: old?.createdAt ?? now, updatedAt: now, archived: false,
    };
    await write(dir, project);
    return project;
  });
}

async function updateProject(dir: string, id: string, change: (p: Project) => void, now: number): Promise<Project> {
  return withLock(dir, async () => {
    const project = await readProject(dir, id);
    change(project);
    project.updatedAt = now;
    if (!validProject(project, id)) throw new Error('Invalid project update');
    await write(dir, project);
    return project;
  });
}

/** An empty note or PR clears it. */
export async function updateProjectItem(dir: string, id: string, itemId: string, change: { state?: ItemState; note?: string; pr?: string }, now = Date.now()): Promise<Project> {
  if (change.state === undefined && change.note === undefined && change.pr === undefined) throw new Error('Specify at least one of --state, --note, --pr');
  if (change.state !== undefined && !isItemState(change.state)) throw new Error(`State must be one of ${ITEM_STATES.join(', ')}`);
  if (change.pr) checkPr(change.pr);
  return updateProject(dir, id, p => {
    const item = p.milestones.flatMap(m => m.items).find(i => i.id === itemId);
    if (!item) throw new Error(`Item not found: ${itemId}`);
    if (change.state !== undefined) item.state = change.state;
    if (change.note !== undefined) { if (change.note) item.note = change.note; else delete item.note; }
    if (change.pr !== undefined) { if (change.pr) item.pr = change.pr; else delete item.pr; }
    item.updatedAt = now;
  }, now);
}

export async function setProjectMode(dir: string, id: string, mode: ProjectMode, by: ModeSource, now = Date.now()): Promise<Project> {
  if (!isProjectMode(mode)) throw new Error('Mode must be auto or manual');
  return updateProject(dir, id, p => { p.mode = mode; p.modeChangedAt = now; p.modeChangedBy = by; }, now);
}

export async function setProjectArchived(dir: string, id: string, archived: boolean, now = Date.now()): Promise<Project> {
  return updateProject(dir, id, p => { p.archived = archived; }, now);
}

// ── board view ──────────────────────────────────────────────────────────────

export interface BoardProjectItem extends ProjectItem { milestone: string }
export interface ProjectCounts { total: number; done: number; cut: number; doing: number; waiting: number; blocked: number; todo: number; percent: number }
export interface BoardProjectMilestone { id: string; title: string; due?: string; total: number; done: number; cut: number; percent: number; items: BoardProjectItem[] }
export interface BoardProject {
  id: string; title: string; mode: ProjectMode; due?: string; plan?: string; ledger?: string; repo: string; updatedAt: number;
  /** The project file could not be read; the rest is empty. */
  error?: string;
  totals: ProjectCounts;
  milestones: BoardProjectMilestone[];
  /** Items in flight, waiting on the owner first, then blocked, then doing. */
  current: BoardProjectItem[];
  next?: BoardProjectItem;
  /** Unfinished, uncut items whose due date is before today (local). */
  overdue: number;
  /** Every uncut item is done: when the last item changed (the project time if no item carries one). */
  completedAt?: number;
}

/** A completed project leaves the board this long after completion; it is hidden, not archived. */
export const COMPLETED_HIDE_AFTER_MS = 24 * 60 * 60 * 1000;

const percent = (done: number, total: number, cut: number) => total - cut > 0 ? Math.round(done / (total - cut) * 100) : 0;
function localDate(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const CURRENT_ORDER: ItemState[] = ['waiting', 'blocked', 'doing'];

export function summarizeProject(p: Project, now = Date.now()): BoardProject {
  const today = localDate(now);
  const milestones = p.milestones.map((m): BoardProjectMilestone => {
    const items = m.items.map(i => ({ ...i, milestone: m.id }));
    const done = items.filter(i => i.state === 'done').length, cut = items.filter(i => i.state === 'cut').length;
    return { id: m.id, title: m.title, ...(m.due ? { due: m.due } : {}), total: items.length, done, cut, percent: percent(done, items.length, cut), items };
  });
  const all = milestones.flatMap(m => m.items);
  const count = (s: ItemState) => all.filter(i => i.state === s).length;
  const totals: ProjectCounts = { total: all.length, done: count('done'), cut: count('cut'), doing: count('doing'), waiting: count('waiting'), blocked: count('blocked'), todo: count('todo'), percent: 0 };
  totals.percent = percent(totals.done, totals.total, totals.cut);
  const next = all.find(i => i.state === 'todo');
  const complete = totals.total - totals.cut > 0 && totals.done === totals.total - totals.cut;
  const stamps = all.flatMap(i => i.updatedAt !== undefined ? [i.updatedAt] : []);
  const completedAt = complete ? (stamps.length ? Math.max(...stamps) : p.updatedAt) : undefined;
  return {
    id: p.id, title: p.title, mode: p.mode, ...(p.due ? { due: p.due } : {}), ...(p.plan ? { plan: p.plan } : {}), ...(p.ledger ? { ledger: p.ledger } : {}),
    repo: p.repo, updatedAt: p.updatedAt, totals, milestones,
    current: CURRENT_ORDER.flatMap(s => all.filter(i => i.state === s)),
    ...(next ? { next } : {}),
    overdue: all.filter(i => i.state !== 'done' && i.state !== 'cut' && i.due && i.due < today).length,
    ...(completedAt !== undefined ? { completedAt } : {}),
  };
}

function brokenProject(id: string): BoardProject {
  return { id, title: id, mode: 'auto', repo: '', updatedAt: 0, error: '项目文件无法读取，已跳过',
    totals: { total: 0, done: 0, cut: 0, doing: 0, waiting: 0, blocked: 0, todo: 0, percent: 0 }, milestones: [], current: [], overdue: 0 };
}

/**
 * Non-archived projects for the board, newest first; broken files last with an error. A project
 * completed at least `COMPLETED_HIDE_AFTER_MS` ago is left out. Never throws.
 */
export async function readBoardProjects(rootDir: string, now = Date.now()): Promise<BoardProject[]> {
  try {
    const entries = await listProjects(projectsDir(rootDir));
    const ok = entries.flatMap(e => e.project && !e.project.archived ? [summarizeProject(e.project, now)] : [])
      .filter(p => p.completedAt === undefined || now - p.completedAt < COMPLETED_HIDE_AFTER_MS)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return [...ok, ...entries.filter(e => e.error).map(e => brokenProject(e.id))];
  } catch { return []; }
}
