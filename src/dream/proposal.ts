import { createHash } from 'node:crypto';
import { isSafeSkillName, parseSkillHeader, type MemoryEntry, type SkillSummary } from '../knowledge/store';
import type { DreamSourceRef } from './prompt';
import { BRAIN_FILE_RE, BRAIN_SLUG_RE, brainMemoryPath, lineOfIndex, PRINCIPLE_RE } from './brain-layout';
import { findSecret } from './secrets';

/**
 * The deterministic gate between the agent's text and anything written to a
 * repository. The agent only suggests; every field is checked here against
 * what the run actually gave it — its scope, its source references, the
 * memory ids that exist — and anything that does not fit is dropped with a
 * reason. Nothing in a proposal can name a path, a repository or a command:
 * paths are derived from the scope and a slug, never taken verbatim.
 */

/**
 * `chat` / `profile` / `note`: the bridge layout. `memory` / `fact` / `lesson`:
 * the brain layout (`dreamTuning.layout: "brain"`), see `brain-layout.ts`.
 */
export type MemoryTarget = 'chat' | 'profile' | 'note' | 'memory' | 'fact' | 'lesson';

/** A case write-up (`lesson`): the fields beyond text (the rule) and reason (the point). */
export interface LessonFields {
  title: string;
  kind: '正例' | '反例';
  domain: string;
  story: string;
  /** When the rule does not hold; the reviewer fills it in when the run left it out. */
  boundary?: string;
  /** `YYYY-MM-DD`, the run's local date; part of the file name. */
  date: string;
}

export interface MemoryAddition {
  kind: 'add';
  scopeId: string;
  target: MemoryTarget;
  /** Topic slug, for `note`. */
  note?: string;
  /** File slug, for `memory` / `fact` / `lesson`. */
  name?: string;
  /** One line for the index page, for `memory` / `fact`. */
  description?: string;
  /** Method principle (`P1`–`P5`), for `memory` / `lesson`. */
  principle?: string;
  /** Index page the line goes into, for `memory`, and for a `fact` of one business line. */
  index?: string;
  /** Business line whose directory holds the file, for `memory` / `fact`; absent: the shared directory. */
  line?: string;
  /** TOPICS section the line goes under, for `fact`. */
  section?: string;
  lesson?: LessonFields;
  /** Set by the service for review marks in the brain layout, never by a proposal: write to the review file. */
  reviewFile?: boolean;
  text: string;
  reason: string;
  sources: DreamSourceRef[];
  /** Asked for `profile` without an admin's own words behind it: kept for the chat only. */
  downgraded?: boolean;
  hash: string;
}

/** Merge / conflict / stale: listed in the PR for a human, never applied to a file. */
export interface MemoryFlag {
  kind: 'merge' | 'conflict' | 'stale';
  scopeId: string;
  ids: Array<{ id: string; where: 'profile' | 'chat'; text: string }>;
  /** Brain layout: memory / lesson files the mark is about (stale / conflict only; never applied automatically). */
  files?: string[];
  text?: string;
  reason: string;
  sources: DreamSourceRef[];
  hash: string;
}

export interface SkillProposal {
  scopeId: string;
  action: 'create' | 'update';
  name: string;
  description: string;
  body: string;
  reason: string;
  sources: DreamSourceRef[];
  /** For `update`: the library the existing skill comes from. */
  source?: string;
  hash: string;
}

export interface DreamRejection {
  scopeId: string;
  kind: 'memory' | 'skill' | 'output';
  reason: string;
}

export interface ValidatedProposals {
  additions: MemoryAddition[];
  flags: MemoryFlag[];
  skills: SkillProposal[];
  rejected: DreamRejection[];
}

export const MAX_MEMORY_PER_SCOPE = 20;
/** Brain layout: the injected lists stay short — the rest belongs in memory files. */
export const BRAIN_MAX_PROFILE_ENTRIES = 15;
export const BRAIN_MAX_CHAT_ENTRIES = 8;
export const MAX_SKILLS_PER_SCOPE = 3;
const MAX_TEXT = 500;
const MAX_DESCRIPTION_LINE = 160;
const MAX_STORY = 1_500;
const MAX_REASON = 300;
const MAX_BOUNDARY = 400;
const MAX_SKILL_BODY = 20_000;
const MAX_DESCRIPTION = 300;
const NOTE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MEMORY_ID_RE = /^[0-9a-f]{6}$/;

/**
 * The JSON object in an agent's answer. Tolerates a Markdown code fence or a
 * sentence around it; anything that is not one object with array fields is an
 * error.
 */
export function parseDreamOutput(text: string): { memory: unknown[]; skills: unknown[] } | { error: string } {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { error: '输出里没有 JSON 对象' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return { error: '输出的 JSON 无法解析' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: '输出不是 JSON 对象' };
  const { memory, skills } = parsed as { memory?: unknown; skills?: unknown };
  if ((memory !== undefined && !Array.isArray(memory)) || (skills !== undefined && !Array.isArray(skills))) {
    return { error: 'memory / skills 不是数组' };
  }
  return { memory: memory ?? [], skills: skills ?? [] };
}

export interface ValidateContext {
  scopeId: string;
  refs: ReadonlyMap<string, DreamSourceRef>;
  profileMemory: readonly MemoryEntry[];
  chatMemory: readonly MemoryEntry[];
  skills: readonly SkillSummary[];
  /** Already proposed in an earlier batch (merged, open or rejected). */
  isPublished: (hash: string) => boolean;
  /**
   * The input was listed tasks of no conversation: notes somebody wrote, with
   * no admin's words behind them. They may become pages read on demand and
   * marks on such pages — never memory every turn is given, nor skills.
   */
  standalone?: boolean;
  /** `dreamTuning.layout`; absent: `bridge`. */
  layout?: 'bridge' | 'brain';
  /** Brain layout only: what a proposal may point at. */
  brain?: BrainContext;
}

export interface BrainContext {
  /** Index pages a `memory` line may go into (`notes/memory/playbook-*.md`, TOPICS). */
  indexes: readonly string[];
  /** Entry pages of the business lines (`notes/memory/<line>/README.md`). */
  lines?: readonly string[];
  /** `## ` headings of TOPICS a `fact` line may go under. */
  sections: readonly string[];
  /** Existing memory / lesson files a stale / conflict mark may name. */
  files: ReadonlySet<string>;
  /** The run's local date, `YYYY-MM-DD`. */
  today: string;
}

export function validateDreamProposals(
  raw: { memory: unknown[]; skills: unknown[] },
  ctx: ValidateContext,
): ValidatedProposals {
  const out: ValidatedProposals = { additions: [], flags: [], skills: [], rejected: [] };
  const reject = (kind: DreamRejection['kind'], reason: string) => out.rejected.push({ scopeId: ctx.scopeId, kind, reason });
  const seen = new Set<string>();
  const existingText = {
    profile: new Set(ctx.profileMemory.map((entry) => normalizeText(entry.text))),
    chat: new Set(ctx.chatMemory.map((entry) => normalizeText(entry.text))),
  };

  for (const item of raw.memory) {
    if (out.additions.length + out.flags.length >= MAX_MEMORY_PER_SCOPE) {
      reject('memory', `超过每个会话范围 ${MAX_MEMORY_PER_SCOPE} 条的上限`);
      continue;
    }
    const result = validateMemoryItem(item, ctx, existingText);
    if ('error' in result) {
      reject('memory', result.error);
      continue;
    }
    if (seen.has(result.hash) || ctx.isPublished(result.hash)) {
      reject('memory', '与已提交过的条目重复');
      continue;
    }
    if (result.kind === 'add' && ctx.layout === 'brain' && (result.target === 'chat' || result.target === 'profile')) {
      const cap = result.target === 'profile' ? BRAIN_MAX_PROFILE_ENTRIES : BRAIN_MAX_CHAT_ENTRIES;
      const have =
        (result.target === 'profile' ? ctx.profileMemory.length : ctx.chatMemory.length) +
        out.additions.filter((added) => added.target === result.target).length;
      if (have >= cap) {
        reject('memory', `${result.target === 'profile' ? '全局' : '本会话'}记忆已有 ${cap} 条，先用 merge 合并或改写成 memory`);
        continue;
      }
    }
    seen.add(result.hash);
    if (result.kind === 'add') out.additions.push(result);
    else out.flags.push(result);
  }

  for (const item of raw.skills) {
    if (ctx.standalone) {
      reject('skill', '没有会话的任务不产出 skill');
      continue;
    }
    if (out.skills.length >= MAX_SKILLS_PER_SCOPE) {
      reject('skill', `超过每个会话范围 ${MAX_SKILLS_PER_SCOPE} 个的上限`);
      continue;
    }
    const result = validateSkillItem(item, ctx);
    if ('error' in result) {
      reject('skill', result.error);
      continue;
    }
    if (seen.has(result.hash) || ctx.isPublished(result.hash)) {
      reject('skill', '与已提交过的 skill 提案重复');
      continue;
    }
    seen.add(result.hash);
    out.skills.push(result);
  }
  return out;
}

function validateMemoryItem(
  raw: unknown,
  ctx: ValidateContext,
  existingText: { profile: Set<string>; chat: Set<string> },
): MemoryAddition | MemoryFlag | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '条目不是对象' };
  const item = raw as Record<string, unknown>;
  const sources = resolveSources(item.sources, ctx.refs);
  if ('error' in sources) return sources;
  const reason = cleanLine(item.reason, MAX_REASON);
  if (!reason) return { error: '缺少整理理由' };
  const text = item.text === undefined ? undefined : cleanLine(item.text, MAX_TEXT);
  if (text === '') return { error: '条目内容为空或过长' };
  const secret = findSecret(`${text ?? ''}\n${reason}`);
  if (secret) return { error: `疑似包含凭证（${secret}）` };

  const action = item.action;
  if (ctx.standalone && (item.target === 'chat' || item.target === 'profile' || item.ids !== undefined)) {
    return { error: '没有会话的任务不能新增或改动每轮常驻的记忆' };
  }
  if (action === 'add') {
    if (!text) return { error: '新增条目缺少内容' };
    let target = item.target;
    const brain = ctx.layout === 'brain' ? ctx.brain : undefined;
    if (brain && target === 'note') {
      // The brain layout has no per-scope notes: a topic note is a fact page.
      target = 'fact';
      if (item.name === undefined) item.name = item.note;
    }
    if (target === 'memory' || target === 'fact' || target === 'lesson') {
      if (!brain) return { error: `当前布局不支持 target ${target}` };
      return validateBrainAddition(target, item, text, reason, sources, ctx.scopeId, brain);
    }
    if (target !== 'chat' && target !== 'profile' && target !== 'note') return { error: '未知的 target' };
    let note: string | undefined;
    if (target === 'note') {
      note = typeof item.note === 'string' ? item.note.trim() : '';
      if (!NOTE_SLUG_RE.test(note)) return { error: 'note 名称不合法' };
    }
    let downgraded = false;
    if (target === 'profile' && !sources.some((source) => source.admin)) {
      // Only an admin's own words can change what every chat is told; anything
      // else stays with the chat it came from.
      target = 'chat';
      downgraded = true;
    }
    const key = normalizeText(text);
    if (target !== 'note' && (existingText.chat.has(key) || existingText.profile.has(key))) {
      return { error: '与已有记忆重复' };
    }
    return {
      kind: 'add',
      scopeId: ctx.scopeId,
      target: target as MemoryTarget,
      ...(note ? { note } : {}),
      text,
      reason,
      sources,
      ...(downgraded ? { downgraded } : {}),
      hash: hashOf(['add', target as string, target === 'profile' ? '' : ctx.scopeId, note ?? '', key]),
    };
  }
  if ((action === 'conflict' || action === 'stale') && item.files !== undefined && item.ids === undefined) {
    const brain = ctx.layout === 'brain' ? ctx.brain : undefined;
    if (!brain) return { error: '当前布局不能按文件标记' };
    if (!Array.isArray(item.files) || item.files.length === 0 || item.files.length > 5) return { error: 'files 缺失或过多' };
    const files: string[] = [];
    for (const file of item.files) {
      const path = typeof file === 'string' ? file.trim() : '';
      if (!BRAIN_FILE_RE.test(path) || !brain.files.has(path)) return { error: `引用了不存在的记忆文件 ${String(file).slice(0, 80)}` };
      if (!files.includes(path)) files.push(path);
    }
    if (action === 'conflict' && !text) return { error: '冲突标记需要写出新的说法' };
    return {
      kind: action,
      scopeId: ctx.scopeId,
      ids: [],
      files,
      ...(text ? { text } : {}),
      reason,
      sources,
      hash: hashOf([action, 'files', ...[...files].sort(), text ? normalizeText(text) : '']),
    };
  }
  if (action === 'merge' || action === 'conflict' || action === 'stale') {
    if (!Array.isArray(item.ids) || item.ids.length === 0 || item.ids.length > 10) return { error: 'ids 缺失或过多' };
    const ids: MemoryFlag['ids'] = [];
    for (const id of item.ids) {
      if (typeof id !== 'string' || !MEMORY_ID_RE.test(id)) return { error: 'id 格式不对' };
      const profile = ctx.profileMemory.find((entry) => entry.id === id);
      const chat = ctx.chatMemory.find((entry) => entry.id === id);
      const found = chat ? { id, where: 'chat' as const, text: chat.text } : profile ? { id, where: 'profile' as const, text: profile.text } : undefined;
      if (!found) return { error: `引用了不存在的记忆 id ${id}` };
      ids.push(found);
    }
    if (action === 'merge' && (ids.length < 2 || !text)) return { error: '合并建议需要至少两个 id 和合并后的写法' };
    if (action === 'conflict' && !text) return { error: '冲突标记需要写出新的说法' };
    return {
      kind: action,
      scopeId: ctx.scopeId,
      ids,
      ...(text ? { text } : {}),
      reason,
      sources,
      hash: hashOf([action, ctx.scopeId, ...ids.map((entry) => entry.id).sort(), text ? normalizeText(text) : '']),
    };
  }
  return { error: '未知的 action' };
}

function validateBrainAddition(
  target: 'memory' | 'fact' | 'lesson',
  item: Record<string, unknown>,
  text: string,
  reason: string,
  sources: DreamSourceRef[],
  scopeId: string,
  brain: BrainContext,
): MemoryAddition | { error: string } {
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  if (!BRAIN_SLUG_RE.test(name)) return { error: 'name 不合法（小写字母、数字、连字符）' };
  const principle = typeof item.principle === 'string' ? item.principle.trim().toUpperCase() : '';
  if (principle && !PRINCIPLE_RE.test(principle)) return { error: 'principle 不合法（P1–P5）' };
  const key = normalizeText(text);
  const base = { kind: 'add' as const, scopeId, target, name, text, reason, sources };
  if (target === 'lesson') {
    if (!principle) return { error: '案例要写归属原则' };
    const title = cleanLine(item.title, 80);
    const domain = cleanLine(item.domain, 40);
    const story = cleanLine(item.story, MAX_STORY);
    const kind = item.kind === '正例' || item.kind === '反例' ? item.kind : undefined;
    if (!title || !domain || !story || !kind) return { error: '案例缺少标题、领域、经过或类型' };
    const boundary = cleanLine(item.boundary, MAX_BOUNDARY);
    const secret = findSecret(`${title}
${story}
${typeof item.boundary === 'string' ? item.boundary : ''}`);
    if (secret) return { error: `疑似包含凭证（${secret}）` };
    return {
      ...base,
      principle,
      lesson: { title, kind, domain, story, ...(boundary ? { boundary } : {}), date: brain.today },
      hash: hashOf(['add', target, name, key]),
    };
  }
  const description = cleanLine(item.description, MAX_DESCRIPTION_LINE);
  if (!description) return { error: '缺少写进索引的一句话说明' };
  const secret = findSecret(description);
  if (secret) return { error: `疑似包含凭证（${secret}）` };
  const index = typeof item.index === 'string' ? item.index.trim() : '';
  const lines = brain.lines ?? [];
  const line = homeLine(name, lines.includes(index) ? lineOfIndex(index) : undefined, brain);
  if (target === 'memory') {
    if (!brain.indexes.includes(index) && !lines.includes(index)) return { error: `index 不在可选的索引页里：${index.slice(0, 80)}` };
    return {
      ...base,
      description,
      ...(principle ? { principle } : {}),
      index,
      ...(line ? { line } : {}),
      hash: hashOf(['add', target, name, key]),
    };
  }
  if (lines.includes(index)) {
    return { ...base, description, index, ...(line ? { line } : {}), hash: hashOf(['add', target, name, key]) };
  }
  const section = typeof item.section === 'string' ? item.section.trim() : '';
  if (section && !brain.sections.includes(section)) return { error: `section 不在 TOPICS 的分节里：${section.slice(0, 80)}` };
  return {
    ...base,
    description,
    ...(section ? { section } : {}),
    ...(line ? { line } : {}),
    hash: hashOf(['add', target, name, key]),
  };
}

/**
 * Where a memory or fact of this name goes: a file that already exists keeps
 * its place whatever index was asked for, so one topic never ends up in two
 * directories; a new one follows the index.
 */
function homeLine(name: string, asked: string | undefined, brain: BrainContext): string | undefined {
  const known = (brain.lines ?? []).map(lineOfIndex);
  const places = [asked, undefined, ...known];
  const at = places.findIndex((line) => brain.files.has(brainMemoryPath(name, line)));
  return at < 0 ? asked : places[at];
}

function validateSkillItem(raw: unknown, ctx: ValidateContext): SkillProposal | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'skill 提案不是对象' };
  const item = raw as Record<string, unknown>;
  const sources = resolveSources(item.sources, ctx.refs);
  if ('error' in sources) return sources;
  const action = item.action;
  if (action !== 'create' && action !== 'update') return { error: '未知的 skill action' };
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  if (!isSafeSkillName(name) || !/^[a-z0-9][a-z0-9-]*$/.test(name)) return { error: 'skill 名称不合法' };
  const reason = cleanLine(item.reason, MAX_REASON);
  if (!reason) return { error: '缺少整理理由' };
  const description = cleanLine(item.description, MAX_DESCRIPTION);
  if (!description) return { error: 'skill 缺少说明' };
  let body = typeof item.body === 'string' ? item.body.replace(/\r\n/g, '\n').trim() : '';
  if (!body || body.length > MAX_SKILL_BODY) return { error: 'skill 正文为空或过长' };
  if (!body.startsWith('---')) {
    body = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}`;
  }
  if (parseSkillHeader(name, body).name !== name) return { error: 'skill 正文的 name 与提案不一致' };
  const secret = findSecret(`${body}\n${description}\n${reason}`);
  if (secret) return { error: `skill 疑似包含凭证（${secret}）` };
  const existing = ctx.skills.find((skill) => skill.name === name);
  if (action === 'create' && existing) return { error: `已有同名 skill ${name}，应作为更新提出` };
  if (action === 'update') {
    if (!existing) return { error: `没有名为 ${name} 的 skill 可更新` };
    if (!existing.source) return { error: `${name} 是本 profile 自带的 skill，不在共享库里，梦境整理不改它` };
    if (existing.external) return { error: `${name} 来自第三方库 ${existing.source}，梦境整理不往别人的库提交` };
  }
  return {
    scopeId: ctx.scopeId,
    action,
    name,
    description,
    body: `${body}\n`,
    reason,
    sources,
    ...(action === 'update' && existing?.source ? { source: existing.source } : {}),
    hash: hashOf(['skill', action, name, createHash('sha256').update(body).digest('hex')]),
  };
}

function resolveSources(
  raw: unknown,
  refs: ReadonlyMap<string, DreamSourceRef>,
): DreamSourceRef[] | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: '缺少来源' };
  if (raw.length > 20) return { error: '来源过多' };
  const out: DreamSourceRef[] = [];
  for (const ref of raw) {
    const source = typeof ref === 'string' ? refs.get(ref.trim()) : undefined;
    if (!source) return { error: `来源 ${String(ref).slice(0, 20)} 不在本次输入里` };
    if (!out.includes(source)) out.push(source);
  }
  return out;
}

/** One line, trimmed and length-capped; '' for anything unusable. */
function cleanLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? '' : clean;
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function hashOf(parts: string[]): string {
  return createHash('sha256').update(parts.join('\u001f')).digest('hex').slice(0, 20);
}
