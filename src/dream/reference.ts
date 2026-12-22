import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { isSafeReferenceNote } from '../config/schema';
import {
  BRAIN_FILE_RE,
  BRAIN_LESSONS_DIR,
  BRAIN_MEMORY_DIR,
  BRAIN_MEMORY_INDEX,
  BRAIN_TOPICS,
  isBrainIndexPath,
  lineOfIndex,
  linkedLineIndexes,
  sectionHeadings,
} from './brain-layout';
import type { BrainContext } from './proposal';
import type { ReferenceNote } from './prompt';
import { maskSecrets } from './secrets';

/** Per file and all files together: an index, not a library. */
export const REFERENCE_FILE_CHARS = 12_000;
export const REFERENCE_TOTAL_CHARS = 40_000;
/** Entry pages of the business lines, on top of the configured notes. */
export const LINE_PAGE_CHARS = 6_000;
export const LINE_PAGES_TOTAL_CHARS = 24_000;

/**
 * The `dreamTuning.referenceNotes` files from the local knowledge directory,
 * in configured order. A path that is unsafe, missing, a symlink or resolves
 * outside the directory is skipped; text is masked and capped, and once the
 * total budget is spent the rest are left out.
 */
export async function loadReferenceNotes(dir: string, paths: readonly string[]): Promise<ReferenceNote[]> {
  return loadNotes(dir, paths, REFERENCE_FILE_CHARS, REFERENCE_TOTAL_CHARS);
}

/** Brain layout: the entry pages of the business lines a proposal may point at. */
export async function loadLinePages(dir: string, lines: readonly string[]): Promise<ReferenceNote[]> {
  return loadNotes(dir, lines, LINE_PAGE_CHARS, LINE_PAGES_TOTAL_CHARS);
}

async function loadNotes(
  dir: string,
  paths: readonly string[],
  fileChars: number,
  totalChars: number,
): Promise<ReferenceNote[]> {
  const out: ReferenceNote[] = [];
  let budget = totalChars;
  for (const path of paths) {
    if (budget <= 0) break;
    if (!isSafeReferenceNote(path)) continue;
    const raw = maskSecrets((await readKnowledgeFile(dir, path)) ?? '').trim();
    if (!raw) continue;
    const limit = Math.min(fileChars, budget);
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

/**
 * Brain layout: what a proposal may point at — the index pages among the
 * reference notes (TOPICS when none is configured), the entry pages of the
 * business lines the always-loaded index links to, the TOPICS sections, the
 * memory and lesson files that exist, and the run's local date.
 */
export async function loadBrainContext(
  dir: string,
  referenceNotes: readonly string[],
  timezone: string,
  now: number,
): Promise<BrainContext> {
  const indexes = referenceNotes.filter(isBrainIndexPath);
  const topics = await readKnowledgeFile(dir, BRAIN_TOPICS);
  if (indexes.length === 0 && topics !== undefined) indexes.push(BRAIN_TOPICS);
  const lines: string[] = [];
  for (const path of linkedLineIndexes((await readKnowledgeFile(dir, BRAIN_MEMORY_INDEX)) ?? '')) {
    if ((await readKnowledgeFile(dir, path)) !== undefined) lines.push(path);
  }
  const files = new Set<string>();
  const lineDirs = lines.map((path) => `${BRAIN_MEMORY_DIR}/${lineOfIndex(path)}`);
  for (const sub of [BRAIN_MEMORY_DIR, ...lineDirs, BRAIN_LESSONS_DIR]) {
    const names = await readdir(join(dir, ...sub.split('/'))).catch(() => [] as string[]);
    for (const name of names) {
      const path = `${sub}/${name}`;
      if (BRAIN_FILE_RE.test(path)) files.add(path);
    }
  }
  return { indexes, lines, sections: topics ? sectionHeadings(topics) : [], files, today: localDate(now, timezone) };
}

export function localDate(now: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return new Date(now).toISOString().slice(0, 10);
  }
}
