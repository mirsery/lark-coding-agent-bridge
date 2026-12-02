import type { RequesterRole } from '../agent/types';
import type { SkillAccessLevel } from '../config/profile-schema';
import { createHash } from 'node:crypto';
import { dirname, relative } from 'node:path';
import type { LibraryEntry, LibraryWriteTarget } from './knowledge-libraries';
import type { KnowledgeStore, MemoryEntry, SkillSummary } from './store';

export interface KnowledgeContext {
  /**
   * Hash of everything below (see {@link withKnowledgeVersion}). A resumed
   * conversation that still holds the block of this version gets a short stub
   * instead (see {@link knowledgeStub}).
   */
  version?: string;
  /** Notes that apply to every chat in this profile. */
  profileMemory?: string[];
  /** Notes recorded for this chat / topic only (a topic also gets its group's). */
  chatMemory?: string[];
  /**
   * Index only — the agent reads a skill's body itself when it needs it. One
   * group per skills directory, so the long shared prefix is written once.
   */
  skills?: SkillGroupRef[];
  /**
   * Index of the subscribed knowledge libraries (a department's shared
   * repository…), one group per library: paths relative to its `root`, and
   * whatever did not fit is in its `index` file.
   */
  libraryKnowledge?: LibraryGroupRef[];
  /** Libraries the agent may commit to right now — only while a write window is open. */
  libraryWrite?: LibraryWriteRef[];
  /** Libraries whose window opens by itself once the agent reads one of `skills`. */
  libraryWriteOnSkill?: LibrarySkillWriteRef[];
  /** Sections that left something out to stay inside their budget. */
  truncated?: TruncatedSection[];
}

export interface BuildKnowledgeContextInput {
  store: KnowledgeStore;
  scopeId: string;
  /** Character budget for the memory notes. Skills are just an index. */
  maxChars?: number;
  /**
   * The run's role. Skills whose access level is above it are left out of
   * the index; omitted means everything is listed (the owner's runs, jobs).
   */
  role?: RequesterRole;
  /** `access.skillAccess`: per-skill overrides of the frontmatter level. */
  skillAccess?: Readonly<Record<string, SkillAccessLevel>>;
}

export interface SkillGroupRef {
  /** Directory the skills' paths are relative to. */
  root: string;
  /** Shared library the group comes from; absent for the profile's own skills. */
  source?: string;
  /** From a third party's library: read-only here, changes go to that repository's maintainers. */
  external?: true;
  skills: SkillRef[];
}

export interface SkillRef {
  name: string;
  description: string;
  /** Relative to the group's `root`. */
  path: string;
}

export type TruncatedSection = 'profileMemory' | 'chatMemory' | 'skills' | 'libraryKnowledge';

export interface LibraryGroupRef {
  library: string;
  /** Mirror root; entry paths are relative to it. */
  root: string;
  /** Every indexed entry, full summaries included — grep it for what is not listed here. */
  index: string;
  /** Entries listed below / entries in the library. */
  shown: number;
  total: number;
  entries: LibraryEntryRef[];
}

export interface LibraryEntryRef {
  /** Relative to the group's `root`. */
  path: string;
  title: string;
  summary: string;
  /** Under `shared/`: the library's reviewed conclusions. */
  authoritative?: true;
  /** Another bot's notes: for reference only. */
  personal?: true;
}

export interface LibraryWriteRef {
  library: string;
  /** Clone to commit and push in. */
  work: string;
  /** Directory the default branch accepts changes in. */
  self: string;
  branch: string;
  /** When the window closes, ISO 8601. */
  until: string;
}

export interface LibrarySkillWriteRef {
  library: string;
  work: string;
  self: string;
  skills: string[];
}

const DEFAULT_MAX_CHARS = 6000;
/** Summaries are a hint for whether to open the file; the index file keeps them whole. */
const LIBRARY_SUMMARY_MAX_CHARS = 60;
const MAX_SKILLS = 80;
/**
 * The index rides along on every message, and shared libraries can bring dozens
 * of skills with paragraph-long descriptions. One sentence is enough to decide
 * whether to open the body, and the whole index gets its own budget.
 */
const MAX_DESCRIPTION_CHARS = 160;
const SKILL_INDEX_MAX_CHARS = 16_000;
/**
 * Entries arrive shared first, other bots' notes last, so those are what the
 * budget drops. The bot's own notes are never listed: it keeps them in its
 * own memory too, and they stay findable in the index file.
 */
const MAX_LIBRARY_ENTRIES = 120;
const LIBRARY_INDEX_MAX_CHARS = 8000;

/**
 * Assemble what the agent should know before answering, or `undefined` when
 * there is nothing to inject.
 *
 * Only the skill *index* goes into the prompt. Bodies stay on disk and are read
 * on demand: a dozen skills would otherwise cost thousands of tokens on every
 * single turn, most of them irrelevant to the message at hand.
 */
/**
 * The group a topic scope (`<chatId>:<threadId>`) belongs to; undefined for a
 * plain chat scope and for bridge-internal scopes such as `cron:<id>`.
 */
export function topicGroupScope(scopeId: string): string | undefined {
  const colon = scopeId.indexOf(':');
  if (colon <= 0) return undefined;
  const chatId = scopeId.slice(0, colon);
  return chatId.startsWith('oc_') ? chatId : undefined;
}

export async function buildKnowledgeContext(
  input: BuildKnowledgeContextInput,
): Promise<KnowledgeContext | undefined> {
  // A topic (`oc_xxx:omt_yyy`) also sees its group's notes (`oc_xxx`), so a
  // topic group keeps one shared set of rules instead of one per topic.
  const groupScope = topicGroupScope(input.scopeId);
  const [profile, group, topic, skills, entries, targets] = await Promise.all([
    input.store.listMemories({ kind: 'profile' }),
    groupScope ? input.store.listMemories({ kind: 'chat', scopeId: groupScope }) : Promise.resolve([]),
    input.store.listMemories({ kind: 'chat', scopeId: input.scopeId }),
    input.store.listSkills(),
    // A library that cannot be read must not cost the run its own memory.
    input.store.listLibraryEntries().catch((): LibraryEntry[] => []),
    input.store.libraryWriteTargets().catch((): LibraryWriteTarget[] => []),
  ]);

  const chat = [...group, ...topic];
  const budgeted = applyBudget(profile, chat, input.maxChars ?? DEFAULT_MAX_CHARS);
  const visibleSkills = input.role ? skills.filter((s) => skillVisible(s, input.role!, input.skillAccess)) : skills;
  const skillIndex = budgetSkills(visibleSkills.slice(0, MAX_SKILLS));
  const library = budgetLibraryEntries(entries.filter((entry) => entry.inject !== false));
  const libraryKnowledge = library.groups;
  const libraryWrite = targets.map(toLibraryWriteRef);
  // A library whose window is already open needs no "it will open" note.
  const libraryWriteOnSkill = (input.store.librarySkillBindings?.() ?? [])
    .filter((binding) => !targets.some((target) => target.library === binding.library))
    .map((binding) => ({ ...binding, self: `${binding.self}/` }));
  if (
    budgeted.profile.length === 0 &&
    budgeted.chat.length === 0 &&
    skillIndex.groups.length === 0 &&
    libraryKnowledge.length === 0 &&
    libraryWrite.length === 0 &&
    libraryWriteOnSkill.length === 0
  ) {
    return undefined;
  }

  return {
    ...(budgeted.profile.length > 0 ? { profileMemory: budgeted.profile } : {}),
    ...(budgeted.chat.length > 0 ? { chatMemory: budgeted.chat } : {}),
    ...(skillIndex.groups.length > 0 ? { skills: skillIndex.groups } : {}),
    ...(libraryKnowledge.length > 0 ? { libraryKnowledge } : {}),
    ...(libraryWrite.length > 0 ? { libraryWrite } : {}),
    ...(libraryWriteOnSkill.length > 0 ? { libraryWriteOnSkill } : {}),
    ...(truncatedSections(budgeted, visibleSkills.length > skillIndex.listed, library.truncated)),
  };
}

function truncatedSections(
  memory: { profileTruncated: boolean; chatTruncated: boolean },
  skills: boolean,
  library: boolean,
): { truncated?: TruncatedSection[] } {
  const sections: TruncatedSection[] = [];
  if (memory.profileTruncated) sections.push('profileMemory');
  if (memory.chatTruncated) sections.push('chatMemory');
  if (skills) sections.push('skills');
  if (library) sections.push('libraryKnowledge');
  return sections.length > 0 ? { truncated: sections } : {};
}

function toLibraryEntryRef(entry: LibraryEntry): LibraryEntryRef {
  const summary =
    entry.summary.length > LIBRARY_SUMMARY_MAX_CHARS
      ? `${entry.summary.slice(0, LIBRARY_SUMMARY_MAX_CHARS - 1)}…`
      : entry.summary;
  return {
    path: entry.rel,
    title: entry.title,
    summary,
    ...(entry.kind === 'shared' ? { authoritative: true as const } : {}),
    ...(entry.kind === 'personal' ? { personal: true as const } : {}),
  };
}

function toLibraryWriteRef(target: LibraryWriteTarget): LibraryWriteRef {
  return {
    library: target.library,
    work: target.work,
    self: `${target.self}/`,
    branch: target.defaultBranch,
    until: new Date(target.until).toISOString(),
  };
}

/**
 * Fill the library budget in the order the entries come (shared first) and
 * group what fits by library. A library is listed even when none of its
 * entries fit, so the agent still learns where its index file is.
 */
function budgetLibraryEntries(entries: LibraryEntry[]): { groups: LibraryGroupRef[]; truncated: boolean } {
  const groups = new Map<string, LibraryGroupRef>();
  let used = 0;
  let listed = 0;
  let full = false;
  let truncated = false;
  for (const entry of entries) {
    let group = groups.get(entry.library);
    if (!group) {
      group = { library: entry.library, root: entry.root, index: entry.index, shown: 0, total: 0, entries: [] };
      groups.set(entry.library, group);
      used += entry.library.length + entry.root.length + entry.index.length;
    }
    group.total += 1;
    if (entry.kind === 'own') continue;
    const ref = toLibraryEntryRef(entry);
    const size = ref.path.length + ref.title.length + ref.summary.length;
    if (full || listed >= MAX_LIBRARY_ENTRIES || used + size > LIBRARY_INDEX_MAX_CHARS) {
      full = true;
      truncated = true;
      continue;
    }
    group.entries.push(ref);
    group.shown += 1;
    listed += 1;
    used += size;
  }
  return { groups: [...groups.values()], truncated };
}

const ROLE_RANK: Record<RequesterRole, number> = { guest: 0, admin: 1, owner: 2 };

/** A skill shows to runs whose role is at least its level (config override first, then its frontmatter). */
export function skillVisible(
  skill: Pick<SkillSummary, 'name' | 'access'>,
  role: RequesterRole,
  overrides?: Readonly<Record<string, SkillAccessLevel>>,
): boolean {
  const level = overrides?.[skill.name] ?? skill.access ?? 'guest';
  return ROLE_RANK[role] >= ROLE_RANK[level];
}

function shortDescription(description: string): string {
  return description.length > MAX_DESCRIPTION_CHARS
    ? `${description.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`
    : description;
}

/**
 * Keep skills in order until the index budget runs out (own skills come
 * first), grouped by the directory that holds their folders: `root` and
 * `source` are written once per group, each skill only its relative path.
 */
function budgetSkills(skills: SkillSummary[]): { groups: SkillGroupRef[]; listed: number } {
  const groups = new Map<string, SkillGroupRef>();
  let used = 0;
  let listed = 0;
  for (const skill of skills) {
    const root = dirname(dirname(skill.path));
    const key = `${skill.source ?? ''}\u0000${root}`;
    const ref: SkillRef = { name: skill.name, description: shortDescription(skill.description), path: relative(root, skill.path) };
    let group = groups.get(key);
    const groupCost = group ? 0 : root.length + (skill.source?.length ?? 0);
    const size = groupCost + ref.name.length + ref.description.length + ref.path.length;
    if (used + size > SKILL_INDEX_MAX_CHARS) break;
    if (!group) {
      group = {
        root,
        ...(skill.source ? { source: skill.source } : {}),
        ...(skill.external ? { external: true as const } : {}),
        skills: [],
      };
      groups.set(key, group);
    }
    group.skills.push(ref);
    used += size;
    listed += 1;
  }
  return { groups: [...groups.values()], listed };
}

/**
 * Keep the newest notes when the budget is tight, and give chat notes priority
 * over profile ones: the local context is what the current message is about.
 */
function applyBudget(
  profile: MemoryEntry[],
  chat: MemoryEntry[],
  maxChars: number,
): { profile: string[]; chat: string[]; profileTruncated: boolean; chatTruncated: boolean } {
  const keptChat: string[] = [];
  const keptProfile: string[] = [];
  let used = 0;
  let chatTruncated = false;
  let profileTruncated = false;

  for (const entry of [...chat].reverse()) {
    if (used + entry.text.length > maxChars) {
      chatTruncated = true;
      break;
    }
    keptChat.unshift(entry.text);
    used += entry.text.length;
  }
  for (const entry of [...profile].reverse()) {
    if (used + entry.text.length > maxChars) {
      profileTruncated = true;
      break;
    }
    keptProfile.unshift(entry.text);
    used += entry.text.length;
  }

  return { profile: keptProfile, chat: keptChat, profileTruncated, chatTruncated };
}

/** Without the Read hook nothing opens the window, so the prompt must not promise it. */
export function withoutSkillWrite(context: KnowledgeContext | undefined): KnowledgeContext | undefined {
  if (!context?.libraryWriteOnSkill) return context;
  const { libraryWriteOnSkill: _dropped, ...rest } = context;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/** `context` stamped with a short hash of its content, as the prompt will carry it. */
export function withKnowledgeVersion(context: KnowledgeContext | undefined): KnowledgeContext | undefined {
  if (!context) return undefined;
  const { version: _old, ...body } = context;
  const version = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
  return { version, ...body };
}

/**
 * What a resumed conversation gets instead of the block when it still holds
 * this version in full (after its last compaction): the version it should
 * look back to, and a file with the same content in case it cannot find it.
 */
export function knowledgeStub(version: string, snapshot?: string): { unchangedSince: string; snapshot?: string } {
  return { unchangedSince: version, ...(snapshot ? { snapshot } : {}) };
}
