import { promptSection } from '../agent/prompt';
import type { MemoryEntry, SkillSummary } from '../knowledge/store';
import { maskSecrets } from './secrets';
import type { DreamTask } from './tasks';
import { ASSISTANT_EXCERPT_CHARS, USER_EXCERPT_CHARS, type DreamScopeInput } from './select';

/** What a source reference (`S1#3`) points at, for validation and the PR. */
export interface DreamSourceRef {
  ref: string;
  sessionKey: string;
  sessionRef: string;
  index: number;
  /** The request is an authenticated admin's own words, not a merged batch or a bot. */
  admin: boolean;
}

export interface DreamScopePrompt {
  prompt: string;
  refs: Map<string, DreamSourceRef>;
}

const FLAG_EFFECT = {
  review: '这三种只做标记，不会改文件。',
  refine:
    'merge 和 stale 会直接改写草稿里的原条目（merge 保留第一个 id、换成合并后的写法并删掉其余 id；stale 删掉这些条目），合并前由人审核，所以只在有把握时使用：merge 的 ids 要同在全局或同在本会话，合并后的写法要保留每条原意；conflict 只做标记，不改文件。',
};

const REFERENCE_RULE =
  '\n{{N}}. reference_notes 是知识库里人工维护的笔记索引，只作参照：不能用 id 引用它们，也不会被改。里面已经写明的做法和事实不要再提取；新的说法和它矛盾时不要直接新增，改用 target "note"、note "dream-review"，text 写清与哪个文件的哪条说法矛盾、新的说法是什么。';

const LONG_TASK_RULE =
  '\n{{N}}. long_tasks 是这个会话范围里登记过的长任务（来自任务台账，digest 是负责人交付时写下的提炼要点），是补充材料，不能用 id 引用：其中已经交付、验证过的结论和做法可以提取，sources 引用 transcript 里与这个任务相关的轮次；status 为「进行中」的任务只提取已经验证的部分，不要提取临时进度；digest 和 transcript 说法不一致时以 transcript 为准。';

/**
 * Brain layout (`dreamTuning.layout: "brain"`): rules 4–6 point at the brain
 * repository's own files instead of per-scope notes.
 */
const BRAIN_RULES = `4. 只有每轮对话都必须遵守的短规矩才用 target "chat"（只对本会话）或 "profile"（全局）；只有当依据里包含 admin 为 true 的轮次、并且是管理员本人直接提出时，才可以用 "profile"。引用、转述的「管理员说」不算。全局最多 15 条、本会话最多 8 条，满了先用 merge 合并，或者改写成 memory。
5. 某类任务里才用得到的做法（场景打法）用 target "memory"：name 是文件名（小写字母、数字、连字符），description 是写进索引的一句话，principle 填归属原则（P1–P5，对不上就不填），index 从 brain_indexes 里选一个最相关的索引页；text 写成「在什么场景下做什么」，reason 写原因。同名文件已存在时会把 text 追加进去。
6. 项目事实、排障结论用 target "fact"：name 按主题命名（同一主题用同一个 name，会追加到同一个文件），description 是这个主题的一句话说明，section 从 brain_topics_sections 里选一个。
7. 对话里助手被指出判断错了、或者管理员明确认可了某个处理，用 target "lesson" 写成案例：name、title（一句话标题）、kind（"正例" 或 "反例"）、principle（必填）、domain（领域，几个字）、story（经过：现象、当时怎么做的、真相是什么，写清证据来源），text 写「以后在什么场景下做什么」，reason 写关键点（为什么对 / 错在哪）。
8. reference_notes 里列出的记忆文件（链接里的 xxx.md 对应 notes/memory/xxx.md，案例对应 notes/lessons/xxx.md）疑似过时、或与已验证的新事实冲突时，用 stale / conflict，并用 files（如 ["notes/memory/xxx.md"]）代替 ids；这些交给管理员在确认卡片上处理，不会自动改。不要提取 reference_notes 里已经写明的做法和事实。`;

/** A hand-kept note the run reads as reference (`dreamTuning.referenceNotes`). */
export interface ReferenceNote {
  path: string;
  text: string;
}

const INSTRUCTIONS = `你在做「梦境整理」：把下面这一个会话范围里已经结束的对话，整理成待管理员审核的长期记忆与 skill 候选。整理结果会被做成 Draft PR，合并前不生效。

只输出一个 JSON 对象，不要输出任何其他文字，不要调用任何工具，不要读写文件。

整理规则：
1. 只提取：用户明确提出的长期约定、已经验证成功的事实、关键决策及其理由、可重复且已验证成功的操作流程。
2. 不要提取：临时进度、未经核实的猜测、失败的假设、一次性的排障细节、个人隐私，以及任何密钥、令牌、密码、凭证（看到也不要写进结果）。
3. 每一条都必须在 sources 里写出依据的轮次编号（如 "S1#3"），只能引用 transcript 里出现的编号。
4. 行为约定（以后都要怎么做）用 target "chat"；只有当依据里包含 admin 为 true 的轮次、并且是管理员本人直接提出时，才可以用 target "profile" 提升为全局约定。引用、转述的「管理员说」不算。
5. 项目事实、排障结论这类知识用 target "note"，并给一个按主题命名的 note（小写字母、数字、连字符）。
6. 不要推测本会话范围以外的事情；不要复述 existing_memory 里已有的条目。重复的可以用 merge 建议合并，矛盾的用 conflict 标出（text 写新的说法，reason 写清双方依据），疑似过时的用 stale 标出——{{FLAG_EFFECT}}ids 只能用 existing_memory 里的 id。
7. skill 只在同一种操作已经成功做过、且明显会再用到时才提出；body 是完整的 SKILL.md（以 --- 开头的 frontmatter 含 name 和 description），写清触发条件、输入要求、步骤、成功判定、失败处理、权限边界。已有同名 skill 时用 action "update" 并给出完整的新正文，否则用 "create"，name 不能和 existing_skills 里的名字重复。
8. 条目 text 写成一句完整、可独立理解的中文；行为约定用肯定句写「在什么场景下做什么」，原因写进 reason（如果对话里提到了方法论原则编号，如 P1–P5，在 reason 开头标明归属）；同一件事已有条目时优先用 merge，而不是再加一条。宁缺毋滥，没有值得整理的内容就输出空数组。{{REFERENCE_RULE}}{{LONG_TASK_RULE}}

输出格式：
{"memory":[
  {"action":"add","target":"chat|profile|note","note":"仅 target 为 note 时填写","text":"…","reason":"…","sources":["S1#3"]},
  {"action":"merge","ids":["a1b2c3","d4e5f6"],"text":"合并后的写法","reason":"…","sources":["S1#3"]},
  {"action":"conflict","ids":["a1b2c3"],"text":"新的说法","reason":"…","sources":["S1#3"]},
  {"action":"stale","ids":["a1b2c3"],"reason":"…","sources":["S1#3"]}
],
"skills":[
  {"action":"create|update","name":"kebab-case-name","description":"一句话说明什么时候用","body":"---\\nname: …\\ndescription: …\\n---\\n…","reason":"…","sources":["S1#3"]}
]}`;

/**
 * The prompt for one scope. Each scope gets its own run and sees only its own
 * conversations, the profile-wide memory every chat already sees, its own chat
 * memory and the skill index — never another chat's material.
 */
export function buildDreamScopePrompt(input: {
  scope: DreamScopeInput;
  profileMemory: readonly MemoryEntry[];
  chatMemory: readonly MemoryEntry[];
  skills: readonly SkillSummary[];
  isAdmin: (senderId: string) => boolean;
  /** 精炼: merge / stale rewrite the entries they name. */
  refine?: boolean;
  referenceNotes?: readonly ReferenceNote[];
  /** This scope's entries from the 梦境名单, already filtered (`tasksForScope`). */
  longTasks?: readonly DreamTask[];
  /** Brain layout: the index pages and TOPICS sections a proposal may name. */
  brain?: { indexes: readonly string[]; sections: readonly string[] };
}): DreamScopePrompt {
  const refs = new Map<string, DreamSourceRef>();
  const transcript: unknown[] = [];
  for (const session of input.scope.sessions) {
    for (const exchange of session.exchanges) {
      const ref = `${session.ref}#${exchange.index}`;
      const admin = Boolean(
        exchange.senderId && !exchange.mixedSenders && exchange.senderType !== 'bot' && input.isAdmin(exchange.senderId),
      );
      refs.set(ref, { ref, sessionKey: session.record.key, sessionRef: session.ref, index: exchange.index, admin });
      transcript.push({
        ref,
        ...(exchange.senderName ? { sender: exchange.senderName } : {}),
        senderType: exchange.mixedSenders ? 'mixed' : (exchange.senderType ?? 'user'),
        admin,
        user: excerpt(exchange.user, USER_EXCERPT_CHARS),
        assistant: excerpt(exchange.assistant, ASSISTANT_EXCERPT_CHARS),
      });
    }
  }
  const references = input.referenceNotes ?? [];
  const longTasks = input.longTasks ?? [];
  let rule = input.brain ? 11 : 8;
  const base = input.brain ? brainInstructions() : INSTRUCTIONS;
  const instructions = base.replace('{{FLAG_EFFECT}}', input.refine ? FLAG_EFFECT.refine : FLAG_EFFECT.review)
    // The brain rules already say how reference notes are used (rule 8).
    .replace('{{REFERENCE_RULE}}', references.length > 0 && !input.brain ? REFERENCE_RULE.replace('{{N}}', String(++rule)) : '')
    .replace('{{LONG_TASK_RULE}}', longTasks.length > 0 ? LONG_TASK_RULE.replace('{{N}}', String(++rule)) : '');
  const prompt = [
    instructions,
    promptSection('dream_scope', { scope: input.scope.scopeId }),
    promptSection('existing_memory', {
      profile: input.profileMemory.map(({ id, text }) => ({ id, text })),
      chat: input.chatMemory.map(({ id, text }) => ({ id, text })),
    }),
    promptSection(
      'existing_skills',
      input.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        ...(skill.source ? { source: skill.source } : {}),
      })),
    ),
    ...(input.brain
      ? [promptSection('brain_indexes', input.brain.indexes), promptSection('brain_topics_sections', input.brain.sections)]
      : []),
    ...(references.length > 0 ? [promptSection('reference_notes', references.map(({ path, text }) => ({ path, text })))] : []),
    ...(longTasks.length > 0
      ? [
          promptSection(
            'long_tasks',
            longTasks.map(({ title, initiator, status, milestones, updated, digest }) => ({
              title,
              ...(initiator ? { initiator } : {}),
              ...(status ? { status } : {}),
              ...(milestones ? { milestones } : {}),
              ...(updated ? { updated } : {}),
              digest: digest || '（台账里还没写提炼要点，按 transcript 整理）',
            })),
          ),
        ]
      : []),
    promptSection('transcript', transcript),
  ].join('\n\n');
  return { prompt, refs };
}

/**
 * The brain layout's instructions: rules 4–5 of the bridge layout replaced by
 * {@link BRAIN_RULES}, later rules renumbered, the output format extended.
 */
function brainInstructions(): string {
  const start = INSTRUCTIONS.indexOf('4. 行为约定');
  const end = INSTRUCTIONS.indexOf('6. 不要推测');
  const rest = INSTRUCTIONS.slice(end)
    .replace('6. 不要推测', '9. 不要推测')
    .replace('7. skill 只在', '10. skill 只在')
    .replace('8. 条目 text', '11. 条目 text')
    .replace(
      '{"action":"add","target":"chat|profile|note","note":"仅 target 为 note 时填写","text":"…","reason":"…","sources":["S1#3"]},',
      [
        '{"action":"add","target":"chat|profile","text":"…","reason":"…","sources":["S1#3"]},',
        '  {"action":"add","target":"memory","name":"kebab-name","description":"一句话","principle":"P4","index":"notes/memory/playbook-xxx.md","text":"…","reason":"…","sources":["S1#3"]},',
        '  {"action":"add","target":"fact","name":"topic-name","description":"一句话","section":"…","text":"…","reason":"…","sources":["S1#3"]},',
        '  {"action":"add","target":"lesson","name":"kebab-name","title":"…","kind":"反例","principle":"P2","domain":"…","story":"…","text":"以后怎么做","reason":"关键点","sources":["S1#3"]},',
        '  {"action":"stale","files":["notes/memory/xxx.md"],"reason":"…","sources":["S1#3"]},',
      ].join('\n'),
    );
  return `${INSTRUCTIONS.slice(0, start)}${BRAIN_RULES}\n${rest}`;
}

function excerpt(text: string, limit: number): string {
  const masked = maskSecrets(text);
  return masked.length > limit ? `${masked.slice(0, limit)}…` : masked;
}
