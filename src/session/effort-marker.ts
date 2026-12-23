import type { EffortLevel } from '../config/schema';

/**
 * 自动切档 — the agent picks the effort of the conversation's next turn.
 *
 * It ends an answer with a line `[[EFFORT: xhigh]]`; the bridge strips the
 * line from what the user sees and runs the next turn of the same
 * conversation at that level. Every answer is asked for the line, the default
 * level included: told to leave it out when the default fits, the model all but
 * stopped writing it. One turn only: an answer without the marker still sends
 * the conversation back to its default, so a forgotten downgrade never leaves
 * a chat stuck on an expensive level. The judgement is made after
 * reading the conversation, which a classifier in front of every message
 * could not do ("继续", "按刚才的改").
 */

/** Per scope: the level the last answer asked for, and the level the last turn ran at when it was one. */
export interface AutoEffortState {
  next?: EffortLevel;
  ran?: EffortLevel;
  /** Actual level of the last ordinary turn, for explicit continuations. */
  previous?: EffortLevel;
}

/** The marker on a line of its own, anywhere — it may sit before or after `[[NEW_SESSION…]]`. */
const MARKER_LINE = /^[ \t]*\[\[EFFORT[:：][ \t]*([A-Za-z]+)[ \t]*\]\][ \t]*(?:\r?\n|$)/gm;
/**
 * Lines the bridge strips from what the user sees: this marker and
 * 按阶段切模型's `[[STAGE: …]]` (stage-model.ts).
 */
const HIDDEN_LINE = /^[ \t]*\[\[(?:EFFORT|STAGE)[:：][ \t]*[A-Za-z][\w-]*[ \t]*\]\][ \t]*(?:\r?\n|$)/gm;
/** A marker still arriving at the end of a stream: `[[E`, `[[EFFORT: xh`, `[[STA`… */
const TRAILING_PARTIAL =
  /\s*\[\[(?:E(?:F(?:F(?:O(?:R(?:T(?:[:：][^\]\n]*)?)?)?)?)?)?|S(?:T(?:A(?:G(?:E(?:[:：][^\]\n]*)?)?)?)?)?)?$/;

/**
 * The level the agent asked for in `text` (the last marker wins), if it is
 * one `levels` accepts. `default` asks for nothing.
 */
export function effortRequest(text: string | undefined, levels: readonly EffortLevel[]): EffortLevel | undefined {
  if (!text) return undefined;
  let level: string | undefined;
  for (const m of text.matchAll(MARKER_LINE)) level = m[1]?.toLowerCase();
  return levels.includes(level as EffortLevel) ? (level as EffortLevel) : undefined;
}

/** `text` without effort / stage markers — complete, or still streaming in when `streaming`. */
export function stripEffortMarker(text: string, streaming = false): string {
  const done = text.replace(HIDDEN_LINE, '');
  const stripped = done !== text ? done.trimEnd() : text;
  if (!streaming) return stripped;
  const m = TRAILING_PARTIAL.exec(stripped);
  return m ? stripped.slice(0, m.index) : stripped;
}

/** Standing instruction for the agent while 自动切档 is on. */
export function autoEffortInstruction(input: {
  levels: readonly EffortLevel[];
  current?: EffortLevel;
  base: EffortLevel | undefined;
  chooseCurrentTurn?: boolean;
}): string {
  const base = input.base ?? 'CLI 默认';
  const effort = input.chooseCurrentTurn
    ? `默认推理强度（effort）是 ${base}。`
    : `本轮推理强度（effort）是 ${input.current ?? base}，默认是 ${base}。`;
  // `default` is no level: `effortRequest` drops it and the next turn runs at the CLI default.
  const fallback = `[[EFFORT: ${input.base ?? 'default'}]]`;
  return (
    effort +
    '每次最终回复的最后都单独写一行 ' +
    `\`[[EFFORT: ${input.levels.join('|')}]]\`，` +
    '给这个会话的下一条消息选档位；默认档合适也要写出来，不要省略。按对方最可能发来的下一条消息选：' +
    '跨模块排查、方案设计、难定位的 bug 用更高档；接着追问一个状态或概念、改几句话用中档；只有几乎确定下一条是确认或闲聊时才用低档。' +
    `事情刚做完、对方可能提新要求，你正等对方同意才动手（改代码、写数据、操作设备、对外发送），或者拿不准时，写 \`${fallback}\`。` +
    '最高档只留给极难的问题。该建议只对下一轮生效' +
    (input.chooseCurrentTurn ? '，bridge 会结合新消息判断' : '') +
    '。整轮只输出 `[[NO_REPLY]]` 时不写。这个标记对用户不可见，不要在正文里提到它。'
  );
}
