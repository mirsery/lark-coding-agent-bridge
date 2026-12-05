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
  let root: string;
  try {
    root = await realpath(dir);
  } catch {
    return out;
  }
  for (const path of paths) {
    if (budget <= 0) break;
    if (!isSafeReferenceNote(path)) continue;
    const file = join(dir, ...path.split('/'));
    try {
      if ((await lstat(file)).isSymbolicLink()) continue;
      const real = await realpath(file);
      const rel = relative(root, real);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
      const raw = maskSecrets(await readFile(real, 'utf8')).trim();
      if (!raw) continue;
      const limit = Math.min(REFERENCE_FILE_CHARS, budget);
      const text = raw.length > limit ? `${raw.slice(0, limit)}…` : raw;
      out.push({ path, text });
      budget -= text.length;
    } catch {
      // missing or unreadable: nothing to refer to
    }
  }
  return out;
}
