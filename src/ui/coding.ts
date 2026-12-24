import { resolveAppPaths } from '../config/app-paths';
import { isProjectMode, PROJECT_ID, ProjectNotFoundError, projectsDir, setProjectArchived, setProjectMode, summarizeProject, type BoardProject } from '../coding-board/projects';
import { setWorkerAccepting, WorkerSwitchError } from '../coding-board/workers';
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
