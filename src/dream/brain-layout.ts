/**
 * 梦境整理 in the brain layout (`dreamTuning.layout: "brain"`): proposals land
 * where the agent already looks — one-file memories with frontmatter under
 * `notes/memory/`, a line in the index page the agent opens for that kind of
 * task, case write-ups under `notes/lessons/` — instead of per-scope notes no
 * turn ever reads.
 *
 * Everything here is pure text in, text out; the publisher does the I/O and
 * the path checks. Paths are built from validated slugs only.
 */

import { posix } from 'node:path';

export const BRAIN_MEMORY_DIR = 'notes/memory';
/** The index every turn is given; a business line counts once this page links to its README. */
export const BRAIN_MEMORY_INDEX = 'notes/memory/MEMORY.md';
export const BRAIN_TOPICS = 'notes/memory/TOPICS.md';
export const BRAIN_LESSONS_DIR = 'notes/lessons';
export const BRAIN_LESSONS_INDEX = 'notes/lessons/README.md';
/** Review marks the owner settles on the confirmation card; one file for the whole profile. */
export const BRAIN_REVIEW_FILE = 'notes/dream-review.md';

/** Index pages a memory line may go into: the playbook pages and TOPICS. */
const INDEX_RE = /^notes\/memory\/(?:playbook-[a-z0-9-]+|TOPICS)\.md$/;
/** Entry page of one long-running business line: its memories sit next to it. */
const LINE_INDEX_RE = /^notes\/memory\/([a-z0-9][a-z0-9-]{0,47})\/README\.md$/;
export const BRAIN_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const PRINCIPLE_RE = /^P[1-9](?:[、,，]\s*P[1-9])*$/;
export const LESSON_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A memory or lesson file a stale / conflict mark may name. */
export const BRAIN_FILE_RE = /^notes\/(?:memory\/(?:[a-z0-9][a-z0-9-]*\/)?[A-Za-z0-9][\w-]*|lessons\/\d{4}-\d{2}-\d{2}-[\w-]+)\.md$/;

export function isBrainIndexPath(path: string): boolean {
  return INDEX_RE.test(path);
}

/** The line an entry page belongs to; undefined for every other page. */
export function lineOfIndex(path: string): string | undefined {
  return LINE_INDEX_RE.exec(path)?.[1];
}

export function lineIndexPath(line: string): string {
  return `${BRAIN_MEMORY_DIR}/${line}/README.md`;
}

/** Line entry pages the always-loaded index links to, in page order. */
export function linkedLineIndexes(memoryIndex: string): string[] {
  const out = new Set<string>();
  for (const href of markdownLinks(memoryIndex)) {
    const path = resolveLink(BRAIN_MEMORY_INDEX, href);
    if (lineOfIndex(path)) out.add(path);
  }
  return [...out];
}

/** `(href)` targets of the Markdown links in `text`. */
export function markdownLinks(text: string): string[] {
  return [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!);
}

/** The repo-relative path a link on `page` points at, without its `#anchor`. */
export function resolveLink(page: string, href: string): string {
  return posix.normalize(posix.join(posix.dirname(page), href.replace(/#.*$/, '')));
}

/** `line`: the business line the file belongs to; absent: the shared directory. */
export function brainMemoryPath(name: string, line?: string): string {
  return line ? `${BRAIN_MEMORY_DIR}/${line}/${name}.md` : `${BRAIN_MEMORY_DIR}/${name}.md`;
}

export function brainLessonPath(date: string, name: string): string {
  return `${BRAIN_LESSONS_DIR}/${date}-${name}.md`;
}

/** `## ` headings of a page, in order — the sections a TOPICS line may go under. */
export function sectionHeadings(text: string): string[] {
  return text
    .split('\n')
    .map((line) => /^##\s+(.+?)\s*$/.exec(line)?.[1])
    .filter((heading): heading is string => Boolean(heading));
}

/**
 * Insert `line` at the end of the `## ` section whose heading matches, before
 * the blank lines that close it. No matching section: append at the end of
 * the page. Returns the new text.
 */
export function insertInSection(text: string, matches: (heading: string) => boolean, line: string): string {
  const lines = text.replace(/\s*$/, '').split('\n');
  const start = lines.findIndex((row) => {
    const heading = /^##\s+(.+?)\s*$/.exec(row)?.[1];
    return heading !== undefined && matches(heading);
  });
  if (start < 0) return `${lines.join('\n')}\n${line}\n`;
  let end = lines.findIndex((row, index) => index > start && /^#{1,2}\s/.test(row));
  if (end < 0) end = lines.length;
  let at = end;
  while (at > start + 1 && lines[at - 1]!.trim() === '') at--;
  lines.splice(at, 0, line);
  return `${lines.join('\n')}\n`;
}

/**
 * Insert a table row right under the header separator of the first Markdown
 * table after `## 索引` (newest first). No such table: append at the end.
 */
export function insertIndexRow(text: string, row: string): string {
  const lines = text.replace(/\s*$/, '').split('\n');
  const section = lines.findIndex((line) => /^##\s+索引\s*$/.test(line));
  const from = section < 0 ? 0 : section;
  const separator = lines.findIndex((line, index) => index > from && /^\|(?:\s*:?-+:?\s*\|)+\s*$/.test(line));
  if (separator < 0) return `${lines.join('\n')}\n${row}\n`;
  lines.splice(separator + 1, 0, row);
  return `${lines.join('\n')}\n`;
}

/** The heading under which a playbook page lists its items. */
export function isPlaybookSection(heading: string): boolean {
  return /做法|打法|playbook/i.test(heading);
}

/** The heading under which a line's entry page lists its facts. */
export function isReferenceSection(heading: string): boolean {
  return /参考|knowledge/i.test(heading);
}

export interface BrainMemoryFile {
  name: string;
  description: string;
  type: 'feedback' | 'reference';
  layer: 'playbook' | 'reference';
  principle?: string;
  batchId: string;
  /** Body text below the frontmatter. */
  body: string;
}

export function renderMemoryFile(file: BrainMemoryFile): string {
  const meta = [
    '---',
    `name: ${file.name}`,
    `description: ${yamlLine(file.description)}`,
    'metadata:',
    `  type: ${file.type}`,
    `  layer: ${file.layer}`,
    ...(file.principle ? [`  principle: ${file.principle}`] : []),
    `  source: dream ${file.batchId}`,
    '---',
  ];
  return `${meta.join('\n')}\n\n${file.body.replace(/\s*$/, '')}\n`;
}

export interface BrainLesson {
  title: string;
  date: string;
  domain: string;
  kind: '正例' | '反例';
  principle: string;
  story: string;
  rule: string;
  point: string;
  /** When the rule does not hold. */
  boundary?: string;
  batchId: string;
  sources: string;
}

export function renderLesson(lesson: BrainLesson): string {
  return [
    `# ${lesson.title}`,
    '',
    `- 日期：${lesson.date}`,
    `- 领域：${lesson.domain}`,
    `- 类型：${lesson.kind}`,
    `- 原则：${lesson.principle}`,
    `- 来源：梦境整理批次 ${lesson.batchId}（${lesson.sources}）`,
    '',
    '## 经过',
    '',
    lesson.story,
    '',
    '## 关键点',
    '',
    lesson.point,
    '',
    '## 以后怎么做',
    '',
    lesson.rule,
    '',
    '## 什么时候不适用',
    '',
    lesson.boundary ?? '（整理时没写，合并前补上）',
    '',
    '## 防法',
    '',
    '- 待定：靠文字还是改程序、配哪道回归题，方法论复盘时定',
    '',
  ].join('\n');
}

/** One line of a link list: `- [title](file) — note`. */
export function indexLine(title: string, href: string, note: string): string {
  return `- [${escapeLinkText(title)}](${href}) — ${note}`;
}

/** One row of the lessons index table. */
export function lessonIndexRow(lesson: BrainLesson, href: string): string {
  const cell = (value: string) => value.replace(/\|/g, '／').replace(/\s+/g, ' ').trim();
  return `| ${lesson.date} | ${cell(lesson.principle)} | ${lesson.kind} | ${cell(lesson.domain)} | [${escapeLinkText(cell(lesson.title))}](${href.split('/').pop()}) | ${cell(lesson.rule)} |`;
}

/** Link href from an index page to another file of the repository. */
export function hrefFromIndex(indexPath: string, target: string): string {
  return posix.relative(posix.dirname(indexPath), target);
}

function escapeLinkText(text: string): string {
  return text.replace(/[[\]]/g, '');
}

function yamlLine(text: string): string {
  return /^[\w一-鿿（）、，。：；「」 -]+$/.test(text) && !/^[-?:]/.test(text) ? text : JSON.stringify(text);
}
