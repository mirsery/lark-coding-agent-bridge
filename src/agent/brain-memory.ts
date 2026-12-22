import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';

/**
 * Where an installed brain keeps the agent's long-term memory and cases.
 *
 * `brain install` links `~/.brain` to the brain repo and turns Claude Code's
 * own auto-memory off: the entry file (CLAUDE.md / AGENTS.md) loads the memory
 * index, and new memories are written straight into the repo's memory and
 * case directories (`[memory] dir` / `lessons` in `brain.toml`). The guard of
 * a non-owner run opens these the way it opens `~/.claude/projects/<p>/memory`:
 * readable by every run, writable by admin runs.
 *
 * Both spellings come back — `~/.brain/<dir>` (what the rules tell the agent)
 * and the resolved path (what the OS sandbox and symlink-resolving checks
 * see). No brain installed → an empty list.
 */
export function brainMemoryDirs(home: string = homedir()): string[] {
  const link = join(home, '.brain');
  let root: string;
  let text: string;
  try {
    root = realpathSync(link);
    text = readFileSync(join(root, 'brain.toml'), 'utf8');
  } catch {
    return [];
  }
  const out = new Set<string>();
  for (const rel of parseMemoryDirs(text)) {
    out.add(join(link, rel));
    out.add(join(root, rel));
  }
  return [...out];
}

/** The brain's member lookup (`~/.brain/bin/brain members`), opened to admin runs. */
export interface BrainMemberLookup {
  /** The script as the rules spell it. */
  command: string;
  /** What it reads, in both spellings (for the OS sandbox). */
  reads: string[];
}

/** The installed brain's member lookup; undefined without the script. */
export function brainMemberLookup(home: string = homedir()): BrainMemberLookup | undefined {
  const link = join(home, '.brain');
  const command = join(link, 'bin', 'brain');
  if (!existsSync(command)) return undefined;
  const root = realpathSync(link);
  const reads = [join('bin', 'brain'), join('notes', 'config', 'members.csv'), join('notes', 'config', 'open-ids')];
  return { command, reads: [...new Set(reads.flatMap((rel) => [join(link, rel), join(root, rel)]))] };
}

/**
 * `dir` and `lessons` of the `[memory]` table. A two-key lookup does not
 * justify a TOML dependency; anything that is not a plain relative path
 * inside the repo is ignored.
 */
export function parseMemoryDirs(text: string): string[] {
  const dirs: string[] = [];
  let inMemory = false;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (line.startsWith('[')) {
      inMemory = line === '[memory]';
      continue;
    }
    if (!inMemory) continue;
    const m = /^(dir|lessons)\s*=\s*"([^"]+)"$/.exec(line);
    if (!m) continue;
    const rel = normalize(m[2]!).replace(/\/+$/, '');
    if (!rel || rel === '.' || isAbsolute(rel) || rel === '..' || rel.startsWith('../')) continue;
    dirs.push(rel);
  }
  return dirs;
}
