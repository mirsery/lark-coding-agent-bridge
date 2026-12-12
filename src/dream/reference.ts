import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { isSafeReferenceNote } from '../config/schema';
import type { ReferenceNote } from './prompt';
import { maskSecrets } from './secrets';

/** Per file and all files together: an index, not a library. */
export const REFERENCE_FILE_CHARS = 12_000;
export const REFERENCE_TOTAL_CHARS = 40_000;

/**
 * The `dreamTuning.referenceNotes` files from the local knowledge directory,
 * in configured order. A path that is unsafe, missing, a symlink or resolves
 * outside the directory is skipped; text is masked and capped, and once the
 * total budget is spent the rest are left out.
 */
export async function loadReferenceNotes(dir: string, paths: readonly string[]): Promise<ReferenceNote[]> {
  const out: ReferenceNote[] = [];
  let budget = REFERENCE_TOTAL_CHARS;
  for (const path of paths) {
    if (budget <= 0) break;
    if (!isSafeReferenceNote(path)) continue;
    const raw = maskSecrets((await readKnowledgeFile(dir, path)) ?? '').trim();
    if (!raw) continue;
    const limit = Math.min(REFERENCE_FILE_CHARS, budget);
    const text = raw.length > limit ? `${raw.slice(0, limit)}…` : raw;
    out.push({ path, text });
    budget -= text.length;
  }
  return out;
}

/**
 * A file under the local knowledge directory by its already-validated relative
 * path, or `undefined` when it is missing, unreadable, a symlink or resolves
 * outside the directory.
 */
export async function readKnowledgeFile(dir: string, path: string): Promise<string | undefined> {
  try {
    const root = await realpath(dir);
    const file = join(dir, ...path.split('/'));
    if ((await lstat(file)).isSymbolicLink()) return undefined;
    const real = await realpath(file);
    const rel = relative(root, real);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
    return await readFile(real, 'utf8');
  } catch {
    return undefined;
  }
}
