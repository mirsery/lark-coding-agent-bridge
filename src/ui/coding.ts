import { resolveAppPaths } from '../config/app-paths';
import { isProjectMode, PROJECT_ID, ProjectNotFoundError, projectsDir, setProjectArchived, setProjectMode, summarizeProject, type BoardProject } from '../coding-board/projects';
import { addPoolWorker, checkPoolWorker, listPoolWorkers, poolConfig, removePoolWorker, setWorkerAccepting, updatePoolWorker, WorkerPoolError, WorkerSwitchError, type PoolWorker } from '../coding-board/workers';
import { HttpError } from './http';

/** `POST /api/coding/projects/:id/mode` — the console's 自动挡 / 手动挡 toggle (BOARD-02). */
export async function setProjectModeView(rootDir: string | undefined, id: string, body: unknown): Promise<BoardProject> {
  if (!PROJECT_ID.test(id)) throw new HttpError(404, 'project not found');
  const mode = (body as { mode?: unknown } | null)?.mode;
  if (!isProjectMode(mode)) throw new HttpError(400, 'mode must be auto or manual');
  try {
    return summarizeProject(await setProjectMode(projectsDir(resolveAppPaths({ rootDir }).rootDir), id, mode, 'web'));
  } catch (err) {
    if (err instanceof ProjectNotFoundError) throw new HttpError(404, 'project not found');
    throw new HttpError(409, err instanceof Error ? err.message : String(err));
  }
}

/** `POST /api/coding/workers/:name/accepting` — the console's 接单 switch on a build machine (BOARD-05). */
export async function setWorkerAcceptingView(name: string, body: unknown): Promise<{ name: string; accepting: boolean }> {
  if (!/^[\w.][\w.-]*$/.test(name)) throw new HttpError(404, 'build machine not found');
  const accepting = (body as { accepting?: unknown } | null)?.accepting;
  if (typeof accepting !== 'boolean') throw new HttpError(400, 'accepting must be true or false');
  try { await setWorkerAccepting(name, accepting); }
  catch (err) { throw new HttpError(409, err instanceof WorkerSwitchError ? err.message : String(err)); }
  return { name, accepting };
}

const machineName = (name: string) => { if (!/^[\w.][\w.-]*$/.test(name)) throw new HttpError(404, 'build machine not found'); return name; };
const refusal = (err: unknown) => new HttpError(409, err instanceof WorkerPoolError ? err.message : '编译机配置操作失败');
const poolBody = (body: unknown) => {
  const config = body && typeof body === 'object' && !Array.isArray(body) ? poolConfig(body as Record<string, unknown>) : undefined;
  if (!config || !Object.keys(config).length) throw new HttpError(400, 'unknown or missing build machine fields');
  return config;
};

/** `GET /api/coding/workers` — the machines the console can edit (BOARD-07). Addresses are here and not on the board. */
export async function poolWorkersView(): Promise<{ supported: boolean; workers: PoolWorker[] }> {
  try { const workers = await listPoolWorkers(); return { supported: Boolean(workers), workers: workers ?? [] }; }
  catch (err) { throw refusal(err); }
}
/** `POST /api/coding/workers` */
export async function addPoolWorkerView(body: unknown): Promise<{ name: string }> {
  const config = poolBody(body);
  if (typeof config.name !== 'string') throw new HttpError(400, 'name is required');
  try { await addPoolWorker(config); } catch (err) { throw refusal(err); }
  return { name: config.name };
}
/** `POST /api/coding/workers/:name` — only the fields to change; null goes back to the default. */
export async function updatePoolWorkerView(name: string, body: unknown): Promise<{ name: string }> {
  const config = poolBody(body);
  try { await updatePoolWorker(machineName(name), config); } catch (err) { throw err instanceof HttpError ? err : refusal(err); }
  return { name };
}
/** `POST /api/coding/workers/:name/remove` */
export async function removePoolWorkerView(name: string): Promise<{ name: string }> {
  try { await removePoolWorker(machineName(name)); } catch (err) { throw err instanceof HttpError ? err : refusal(err); }
  return { name };
}
/** `POST /api/coding/workers/:name/check` */
export async function checkPoolWorkerView(name: string): Promise<{ ok: boolean; output: string }> {
  try { return await checkPoolWorker(machineName(name)); } catch (err) { throw err instanceof HttpError ? err : refusal(err); }
}

/** `POST /api/coding/projects/:id/archive` — the console's 归档 button; `{ archived: false }` restores. */
export async function setProjectArchivedView(rootDir: string | undefined, id: string, body: unknown): Promise<{ id: string; archived: boolean }> {
  if (!PROJECT_ID.test(id)) throw new HttpError(404, 'project not found');
  const archived = (body as { archived?: unknown } | null)?.archived;
  if (typeof archived !== 'boolean') throw new HttpError(400, 'archived must be true or false');
  try {
    const p = await setProjectArchived(projectsDir(resolveAppPaths({ rootDir }).rootDir), id, archived);
    return { id: p.id, archived: p.archived };
  } catch (err) {
    if (err instanceof ProjectNotFoundError) throw new HttpError(404, 'project not found');
    throw new HttpError(409, err instanceof Error ? err.message : String(err));
  }
}
