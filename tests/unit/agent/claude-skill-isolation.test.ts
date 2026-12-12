import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claudeIsolationSettings,
  hiddenUserSkills,
  libraryPlugins,
  repoKey,
} from '../../../src/agent/claude/skill-isolation.js';

describe('claude skill isolation', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function configDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'claude-iso-'));
    dirs.push(dir);
    await mkdir(join(dir, 'plugins'), { recursive: true });
    await writeFile(
      join(dir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        plugins: { 'cc@lark-bot-skills': [], 'cc-ops@lark-bot-skills': [], 'x@renamed': [], 'eli5@claude-community': [] },
      }),
    );
    await writeFile(
      join(dir, 'plugins', 'known_marketplaces.json'),
      JSON.stringify({
        renamed: { source: { source: 'github', repo: 'Owner/Diagram-Design' } },
        'claude-community': { source: { source: 'github', repo: 'anthropics/claude-plugins-community' } },
      }),
    );
    for (const [dir2, fm] of [
      ['feature-flow', 'name: feature-flow\naccess: owner'],
      ['ops-tool', 'name: "ops-tool-x"\naccess: admin'],
      ['open', 'name: open'],
    ] as const) {
      await mkdir(join(dir, 'skills', dir2), { recursive: true });
      await writeFile(join(dir, 'skills', dir2, 'SKILL.md'), `---\n${fm}\ndescription: d\n---\nbody\n`);
    }
    return dir;
  }

  it('normalizes git URLs', () => {
    expect(repoKey('git@github.com:Owner/Repo.git')).toBe('github.com/owner/repo');
    expect(repoKey('https://github.com/owner/repo/')).toBe('github.com/owner/repo');
    expect(repoKey('ssh://git@github.com:22/owner/repo.git')).toBe('github.com/owner/repo');
    expect(repoKey('not a url')).toBe('');
  });

  it('picks plugins by marketplace name or repository URL', async () => {
    const dir = await configDir();
    expect(
      libraryPlugins(dir, [
        { name: 'lark-bot-skills', url: 'git@github.com:o/lark-bot-skills.git' },
        { name: 'diagram-design', url: 'https://github.com/owner/diagram-design.git' },
      ]).sort(),
    ).toEqual(['cc-ops@lark-bot-skills', 'cc@lark-bot-skills', 'x@renamed']);
    expect(libraryPlugins(dir, [])).toEqual([]);
  });

  it('hides user skills above the role, by folder and frontmatter name', async () => {
    const dir = await configDir();
    expect(hiddenUserSkills(dir, 'guest')).toEqual(['feature-flow', 'ops-tool', 'ops-tool-x']);
    expect(hiddenUserSkills(dir, 'admin')).toEqual(['feature-flow']);
    expect(hiddenUserSkills(dir, 'owner')).toEqual([]);
    expect(hiddenUserSkills(dir, 'admin', { 'ops-tool': 'owner', 'feature-flow': 'admin' })).toEqual([
      'ops-tool',
      'ops-tool-x',
    ]);
  });

  it('builds nothing without isolation config or matches', async () => {
    const dir = await configDir();
    expect(claudeIsolationSettings(undefined, 'guest', dir)).toBeUndefined();
    expect(claudeIsolationSettings({ libraries: [] }, 'owner', dir)).toBeUndefined();
    expect(claudeIsolationSettings({ libraries: [] }, undefined, dir)).toBeUndefined();
    expect(claudeIsolationSettings({ libraries: [] }, 'admin', join(dir, 'missing'))).toBeUndefined();
  });
});
