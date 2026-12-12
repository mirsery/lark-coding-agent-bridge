import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SkillAccessLevel } from '../../config/profile-schema';
import { skillVisible } from '../../knowledge/inject';
import { parseSkillHeader } from '../../knowledge/store';
import type { RequesterRole } from '../types';

/**
 * Keeps a bridge run's skills to what the bridge itself serves.
 *
 * The same skill library can also be installed on this machine as a Claude
 * plugin, for terminal use (`brain install`). A bridge run would then see each
 * skill twice — once through the plugin, once through the bridge's mirror and
 * index — and the plugin copy skips the bridge's role filtering. So every
 * plugin that comes from a configured library's marketplace is switched off for
 * the run (matched by marketplace name or repository URL).
 *
 * The user's own skills (`<config dir>/skills/`) load in every run too. For a
 * run the owner didn't start, the ones whose `access:` is above the run's role
 * are denied, like the library skills the bridge leaves out of the index.
 */
export interface ClaudeSkillIsolation {
  /** The profile's skill libraries: their names and URLs pick the plugin marketplaces to switch off. */
  libraries: readonly { name: string; url: string }[];
  /** `access.skillAccess`: per-skill overrides of the frontmatter level. */
  skillAccess?: Readonly<Record<string, SkillAccessLevel>>;
}

export interface ClaudeIsolationSettings {
  enabledPlugins?: Record<string, false>;
  permissions?: { deny: string[] };
}

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

/** Settings that switch off library plugins and, below owner, deny user skills above the run's role. */
export function claudeIsolationSettings(
  isolation: ClaudeSkillIsolation | undefined,
  role: RequesterRole | undefined,
  configDir: string = claudeConfigDir(),
): ClaudeIsolationSettings | undefined {
  if (!isolation) return undefined;
  const plugins = libraryPlugins(configDir, isolation.libraries);
  const deny = role && role !== 'owner' ? hiddenUserSkills(configDir, role, isolation.skillAccess) : [];
  if (plugins.length === 0 && deny.length === 0) return undefined;
  return {
    ...(plugins.length > 0 ? { enabledPlugins: Object.fromEntries(plugins.map((id) => [id, false as const])) } : {}),
    ...(deny.length > 0 ? { permissions: { deny: deny.map((name) => `Skill(${name})`) } } : {}),
  };
}

/** Installed plugin ids (`plugin@marketplace`) whose marketplace is one of the libraries. */
export function libraryPlugins(configDir: string, libraries: readonly { name: string; url: string }[]): string[] {
  if (libraries.length === 0) return [];
  const installed = readJson(join(configDir, 'plugins', 'installed_plugins.json')) as
    | { plugins?: Record<string, unknown> }
    | undefined;
  const ids = Object.keys(installed?.plugins ?? {});
  if (ids.length === 0) return [];
  const names = new Set(libraries.map((l) => l.name));
  const urls = new Set(libraries.map((l) => repoKey(l.url)).filter(Boolean));
  const known = (readJson(join(configDir, 'plugins', 'known_marketplaces.json')) ?? {}) as Record<
    string,
    { source?: { source?: string; repo?: string; url?: string } }
  >;
  const matches = (marketplace: string): boolean => {
    if (names.has(marketplace)) return true;
    const source = known[marketplace]?.source;
    const key = source?.repo ? repoKey(`github.com/${source.repo}`) : source?.url ? repoKey(source.url) : '';
    return Boolean(key) && urls.has(key);
  };
  return ids.filter((id) => {
    const at = id.lastIndexOf('@');
    return at > 0 && matches(id.slice(at + 1));
  });
}

/** Names of the user skills a run with `role` must not invoke. */
export function hiddenUserSkills(
  configDir: string,
  role: RequesterRole,
  overrides?: Readonly<Record<string, SkillAccessLevel>>,
): string[] {
  const root = join(configDir, 'skills');
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return [];
  }
  const hidden = new Set<string>();
  for (const dir of dirs.sort()) {
    let raw: string;
    try {
      raw = readFileSync(join(root, dir, 'SKILL.md'), 'utf8');
    } catch {
      continue;
    }
    const header = parseSkillHeader(dir, raw);
    // A config override may name the skill by either its folder or its frontmatter name.
    const level = overrides?.[dir] ?? overrides?.[header.name] ?? header.access;
    if (skillVisible({ name: header.name, ...(level ? { access: level } : {}) }, role)) continue;
    hidden.add(dir);
    hidden.add(header.name);
  }
  return [...hidden];
}

/** `host/owner/repo`, lower-cased, from https, ssh and scp-style git URLs. */
export function repoKey(url: string): string {
  const trimmed = url.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(trimmed);
  if (scp) return `${scp[1]}/${scp[2]}`.toLowerCase();
  const withScheme = /^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(trimmed);
  if (withScheme) return `${withScheme[1]}/${withScheme[2]}`.toLowerCase();
  return /^[^/]+\/[^/]+\/[^/]+$/.test(trimmed) ? trimmed.toLowerCase() : '';
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}
