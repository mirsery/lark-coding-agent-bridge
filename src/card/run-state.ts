import { isQuotaRefusalMessage } from '../agent/quota-refusal';
import type { AgentEvent } from '../agent/types';
import { stripEffortMarker } from '../session/effort-marker';
import { stripNewSessionMarker } from '../session/smart-session';
import { readCardTitle } from './task-title';

export type ToolStatus = 'running' | 'done' | 'error';

export interface ToolEntry {
  id: string;
  name: string;
  input: unknown;
  status: ToolStatus;
  output?: string;
}

export type Block =
  | { kind: 'text'; content: string; streaming: boolean }
  | { kind: 'tool'; tool: ToolEntry };

export type FooterStatus = 'thinking' | 'tool_running' | 'streaming' | null;
/** `paused`: the plan's quota ran out mid-task (see {@link RunLimit}). */
export type Terminal = 'running' | 'done' | 'interrupted' | 'error' | 'idle_timeout' | 'paused';

/** Why and until when a run was stopped by the subscription quota. */
export interface RunLimit {
  limitType?: string;
  /** Epoch ms the quota window resets, when known. */
  resetsAt?: number;
  message?: string;
  /** Epoch ms the refusal was seen. */
  at: number;
  /** Set by the bridge when it will resume the task on its own at this time. */
  autoResumeAt?: number;
}

export interface RunState {
  blocks: Block[];
  subagent?: { parentToolUseId: string; tool?: string; description?: string; at: number };
  finalText?: string;
  /** Topic supplied by the agent, projected out of the reply text. */
  title?: string;
  reasoning: { content: string; active: boolean };
  footer: FooterStatus;
  terminal: Terminal;
  errorMsg?: string;
  /** Why the run failed, when the agent said (`network`: the API was unreachable). */
  errorCause?: 'auth' | 'network';
  /** Set when terminal === 'idle_timeout' — how long claude was idle before
   * the watchdog gave up (so the message can say "N 分钟无响应"). */
  idleTimeoutMinutes?: number;
  /** Latest quota window the agent reported, blocking or not. */
  quota?: { limitType?: string; resetsAt?: number };
  /** Set once a request was refused for quota; the run ends `paused`. */
  limit?: RunLimit;
  /** Set when terminal === 'interrupted' because the message that started
   * the run was recalled — the card says so instead of a plain "stopped". */
  interruptReason?: 'recalled';
  /** The account the agent reported paying for the run (last one after a failover). */
  sponsor?: string;
}

export const initialState: RunState = {
  blocks: [],
  reasoning: { content: '', active: false },
  footer: 'thinking',
  terminal: 'running',
};

function closeStreamingText(blocks: Block[]): Block[] {
  return blocks.map((b) =>
    b.kind === 'text' && b.streaming ? { ...b, streaming: false } : b,
  );
}

export function reduce(state: RunState, evt: AgentEvent): RunState {
  switch (evt.type) {
    case 'text': {
      if (state.limit) state = { ...state, limit: undefined };
      const last = state.blocks[state.blocks.length - 1];
      if (last && last.kind === 'text' && last.streaming) {
        const next: Block = { ...last, content: last.content + evt.delta };
        return {
          ...state,
          blocks: [...state.blocks.slice(0, -1), next],
          reasoning: { ...state.reasoning, active: false },
          footer: 'streaming',
        };
      }
      return {
        ...state,
        blocks: [...state.blocks, { kind: 'text', content: evt.delta, streaming: true }],
        reasoning: { ...state.reasoning, active: false },
        footer: 'streaming',
      };
    }

    case 'final_text':
      return { ...state, finalText: evt.content };

    case 'thinking': {
      return {
        ...state,
        reasoning: { content: state.reasoning.content + evt.delta, active: true },
        footer: 'thinking',
      };
    }

    case 'tool_use': {
      if (state.limit) state = { ...state, limit: undefined };
      const tool: ToolEntry = {
        id: evt.id,
        name: evt.name,
        input: evt.input,
        status: 'running',
      };
      return {
        ...state,
        blocks: [...closeStreamingText(state.blocks), { kind: 'tool', tool }],
        reasoning: { ...state.reasoning, active: false },
        footer: 'tool_running',
      };
    }

    case 'tool_result': {
      const blocks = state.blocks.map((b) => {
        if (b.kind !== 'tool' || b.tool.id !== evt.id) return b;
        return {
          ...b,
          tool: {
            ...b.tool,
            status: evt.isError ? ('error' as const) : ('done' as const),
            output: evt.output,
          },
        };
      });
      return { ...state, blocks };
    }

    case 'rate_limit': {
      const quota = {
        limitType: evt.limitType ?? state.quota?.limitType,
        resetsAt: evt.resetsAt ?? state.quota?.resetsAt,
      };
      if (!evt.blocked) return { ...state, quota };
      // A refusal. If the agent still gets work done afterwards (a fallback
      // model, a retry), the text/tool_use cases above clear it again.
      const message = evt.message ?? state.limit?.message;
      const limit: RunLimit = {
        ...(quota.limitType ? { limitType: quota.limitType } : {}),
        ...(quota.resetsAt ? { resetsAt: quota.resetsAt } : {}),
        ...(message ? { message } : {}),
        at: evt.at,
      };
      return { ...state, quota, limit };
    }

    case 'account': {
      if (!evt.switchedFrom) return { ...state, sponsor: evt.label };
      // Moved to another account mid-task: say so where it happened, and drop
      // the refusal that caused it — the task goes on, it is not paused.
      const note: Block = {
        kind: 'text',
        content: `🔄 **账户 ${evt.switchedFrom} ${evt.reason ?? '额度用尽'}，已切换到 ${evt.label} 继续**\n\n`,
        streaming: false,
      };
      const { limit: _limit, ...rest } = state;
      return {
        ...rest,
        sponsor: evt.label,
        blocks: [...closeStreamingText(state.blocks), note],
        footer: 'thinking',
      };
    }

    case 'subagent_activity':
      return { ...state, subagent: evt };

    case 'supplement': {
      // Mark where the user's mid-run supplement was read, so the reply shows
      // which part of the answer already accounts for it.
      const note: Block = { kind: 'text', content: `➕ **收到补充**：${evt.preview}`, streaming: false };
      return {
        ...state,
        blocks: [...closeStreamingText(state.blocks), note],
        reasoning: { ...state.reasoning, active: false },
        footer: 'thinking',
      };
    }

    case 'error': {
      // An agent that reports a spent quota only in words (Antigravity, or a
      // refusal that came back as a plain error) pauses like one that sent
      // a `rate_limit` event, instead of showing the raw error.
      const wordedLimit: RunLimit | undefined =
        !state.limit &&
        evt.terminationReason !== 'interrupted' &&
        evt.terminationReason !== 'timeout' &&
        isQuotaRefusalMessage(evt.message)
          ? {
              ...(state.quota?.limitType ? { limitType: state.quota.limitType } : {}),
              ...(state.quota?.resetsAt ? { resetsAt: state.quota.resetsAt } : {}),
              message: evt.message,
              at: Date.now(),
            }
          : undefined;
      const limit = state.limit ?? wordedLimit;
      const terminal =
        evt.terminationReason === 'interrupted'
          ? 'interrupted'
          : evt.terminationReason === 'timeout'
            ? 'idle_timeout'
            : limit
              ? 'paused'
              : 'error';
      return {
        ...state,
        ...(limit ? { limit } : {}),
        terminal,
        errorMsg: terminal === 'error' ? evt.message : state.errorMsg,
        ...(terminal === 'error' && evt.cause ? { errorCause: evt.cause } : {}),
        footer: null,
      };
    }

    case 'done': {
      const terminal =
        evt.terminationReason === 'interrupted'
          ? 'interrupted'
          : evt.terminationReason === 'timeout'
            ? 'idle_timeout'
            : state.limit
              ? 'paused'
              : 'done';
      return {
        ...state,
        blocks: closeStreamingText(state.blocks),
        reasoning: { ...state.reasoning, active: false },
        terminal,
        footer: null,
      };
    }

    default:
      return state;
  }
}

export function markInterrupted(state: RunState): RunState {
  return {
    ...state,
    blocks: closeStreamingText(state.blocks),
    reasoning: { ...state.reasoning, active: false },
    terminal: 'interrupted',
    footer: null,
  };
}

export function markIdleTimeout(state: RunState, minutes: number): RunState {
  return {
    ...state,
    blocks: closeStreamingText(state.blocks),
    reasoning: { ...state.reasoning, active: false },
    terminal: 'idle_timeout',
    footer: null,
    idleTimeoutMinutes: minutes,
  };
}

export function finalizeIfRunning(state: RunState): RunState {
  if (state.terminal !== 'running') return state;
  return {
    ...state,
    blocks: closeStreamingText(state.blocks),
    reasoning: { ...state.reasoning, active: false },
    terminal: 'done',
    footer: null,
  };
}

/**
 * Agent-side opt-out of the final reply. A run whose whole visible answer is
 * this marker has already delivered its result some other way — typically a
 * skill that posted its own interactive card via `lark-cli` (`/show-status`,
 * `/show-tasks`, …). Replying on top of that card only adds a second, empty
 * "card sent" message. The agent host insists on *some* final text, so the
 * skill ends with the marker and the bridge treats it as "nothing to send".
 */
export const NO_REPLY_MARKER = '[[NO_REPLY]]';

/**
 * True when `text` is the marker, or a still-streaming prefix of it. The prefix
 * case keeps a half-arrived `[[NO_` from opening a progress card that would
 * then have to be recalled.
 */
export function isNoReplyText(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return t === NO_REPLY_MARKER || (t.startsWith('[[') && NO_REPLY_MARKER.startsWith(t));
}

/**
 * True when a run finished normally on the marker: its last text is exactly
 * `[[NO_REPLY]]`. Earlier text is progress notes on the way to "nothing to
 * say". A run that failed or was cut short is never silent.
 */
export function endsInNoReply(state: RunState): boolean {
  if (state.terminal !== 'done') return false;
  const texts = state.blocks.flatMap((b) => (b.kind === 'text' ? [b.content] : []));
  const answer = state.finalText ?? texts.at(-1);
  return answer?.trim() === NO_REPLY_MARKER;
}

/** Drop marker-only text (blocks and final text) so every reply path sees an empty answer. */
export function stripNoReply(state: RunState): RunState {
  const blocks = state.blocks.filter((b) => !(b.kind === 'text' && isNoReplyText(b.content)));
  const finalText =
    state.finalText !== undefined && isNoReplyText(state.finalText) ? undefined : state.finalText;
  if (blocks.length === state.blocks.length && finalText === state.finalText) return state;
  return { ...state, blocks, finalText };
}

/**
 * Drop a trailing `[[NEW_SESSION…]]` marker (会话智能压缩) and `[[EFFORT: …]]`
 * lines (自动切档) from the answer the user sees — complete, or still
 * streaming in on a live text block. The requests themselves are read from the
 * raw state by the channel.
 */
export function stripSessionMarker(state: RunState): RunState {
  let changed = false;
  const blocks = state.blocks.map((b) => {
    if (b.kind !== 'text') return b;
    const content = stripNewSessionMarker(stripEffortMarker(b.content, b.streaming), b.streaming);
    if (content === b.content) return b;
    changed = true;
    return { ...b, content };
  });
  const finalText =
    state.finalText !== undefined ? stripNewSessionMarker(stripEffortMarker(state.finalText)) : undefined;
  if (finalText !== state.finalText) changed = true;
  if (!changed) return state;
  return {
    ...state,
    blocks: blocks.filter((b) => !(b.kind === 'text' && b.content.trim() === '')),
    finalText: finalText?.trim() ? finalText : undefined,
  };
}

function projectCardTitle(state: RunState): RunState {
  let title = state.title;
  let changed = false;
  const blocks = state.blocks.flatMap((block): Block[] => {
    if (block.kind !== 'text') return [block];
    const parsed = readCardTitle(block.content, block.streaming);
    title = parsed.title ?? title;
    if (parsed.text === block.content) return [block];
    changed = true;
    return parsed.text.trim() ? [{ ...block, content: parsed.text }] : [];
  });
  const final = state.finalText === undefined ? undefined : readCardTitle(state.finalText);
  title = final?.title ?? title;
  if (!changed && final?.text === state.finalText && title === state.title) return state;
  return { ...state, blocks, title, finalText: final?.text.trim() ? final.text : undefined };
}

/** Remove agent control markers before sending the reply to the user. */
export function stripControlMarkers(state: RunState): RunState {
  return stripNoReply(stripSessionMarker(projectCardTitle(state)));
}
