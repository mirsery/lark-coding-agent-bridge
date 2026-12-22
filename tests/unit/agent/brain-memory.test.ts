import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { brainMemberLookup, brainMemoryDirs, parseMemoryDirs } from '../../../src/agent/brain-memory';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('brain memory dirs', () => {
  it('reads dir and lessons of the [memory] table only, and only paths inside the repo', () => {
    const text = [
      'version = "1"',
      'dir = "outside-table"',
      '[memory]',
      'index = "notes/cc-memory/MEMORY.md"',
      'dir = "notes/cc-memory/"   # comment',
      'lessons = "notes/lessons"',
      '[bin]',
      'lessons = "nope"',
    ].join('\n');
    expect(parseMemoryDirs(text)).toEqual(['notes/cc-memory', 'notes/lessons']);
    expect(parseMemoryDirs('[memory]\ndir = "/etc"\nlessons = "../x"')).toEqual([]);
  });

  it('returns the ~/.brain and resolved spellings, or nothing without a brain', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'brain-home-')));
    dirs.push(home);
    expect(brainMemoryDirs(home)).toEqual([]);
    const repo = join(home, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'brain.toml'), '[memory]\ndir = "notes/cc-memory"\n');
    symlinkSync(repo, join(home, '.brain'));
    expect(brainMemoryDirs(home)).toEqual([join(home, '.brain/notes/cc-memory'), join(repo, 'notes/cc-memory')]);
  });
});

describe('brain member lookup', () => {
  it('names the command and the files it reads, or nothing without the script', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'brain-home-')));
    dirs.push(home);
    expect(brainMemberLookup(home)).toBeUndefined();
    const repo = join(home, 'repo');
    mkdirSync(join(repo, 'bin'), { recursive: true });
    symlinkSync(repo, join(home, '.brain'));
    expect(brainMemberLookup(home)).toBeUndefined();
    writeFileSync(join(repo, 'bin', 'brain'), '');
    const found = brainMemberLookup(home);
    expect(found?.command).toBe(join(home, '.brain', 'bin', 'brain'));
    expect(found?.reads).toEqual(
      ['bin/brain', 'notes/config/members.csv', 'notes/config/open-ids'].flatMap((rel) => [
        join(home, '.brain', rel),
        join(repo, rel),
      ]),
    );
  });
});
