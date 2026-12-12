import { normalizeModelSelection, DEFAULT_MODEL } from '../agent/models';
import type { AgentKind } from '../config/profile-schema';
import { ALL_EFFORT_LEVELS, type AppPreferences, type EffortLevel } from '../config/schema';

/**
 * 按阶段切模型 — a turn of a multi-turn workflow (e.g. jira-dev: plan →
 * build → housekeeping) runs on the model its stage names instead of the
 * profile's, picked from deterministic signals rather than the model's own
 * judgement:
 *
 *   - a card button's value carries `bridge_stage` (the click starts the turn);
 *   - a kickoff file carries `stage`;
 *   - the message's first word is one of `preferences.stageCommands`;
 *   - the last answer ended with a `[[STAGE: <name>]]` line.
 *
 * One turn only, like 自动切档: the next message without a signal goes back to
 * the profile model. A stage whose model the agent cannot run (a Claude alias
 * on a Codex profile) is ignored, so other agents keep their defaults.
 */

/** One stage of `preferences.stages`. */
export interface StageSpec {
  /** The agent's `--model` value, e.g. `fable[1m]`. */
  model: string;
  /** The stage's effort; `/effort`, a job's level and light turns still win. */
  effort?: EffortLevel;
  /** Claude Code `--fallback-model`: tried in order when `model` is busy or unavailable. */
  fallbackModels?: string[];
}

export type StageSource = 'card' | 'kickoff' | 'command' | 'marker' | 'background' | 'resume';

/** The stage a turn runs in, resolved against the profile. */
export interface TurnStage {
  name: string;
  source: StageSource;
  model: string;
  effort?: EffortLevel;
  fallbackModels?: string[];
}

/** Per scope: the stage the last answer asked for, and the one the last turn ran in. */
export interface StageState {
  next?: string;
  ran?: string;
}

/** Where a message asks for a stage on its own (card click, kickoff). */
export interface StagedMessage {
  bridgeStage?: { name: string; source: 'card' | 'kickoff' };
}

const STAGE_NAME = /^[A-Za-z][\w-]{0,31}$/;

/** True for a string usable as a stage name. */
export function isStageName(value: unknown): value is string {
  return typeof value === 'string' && STAGE_NAME.test(value);
}

/** The stage spec `name` configures, when it is a usable one for `agentKind`. */
export function stageSpec(
  prefs: Pick<AppPreferences, 'stages'> | undefined,
  agentKind: AgentKind,
  name: string,
  modelHome?: string | null,
): StageSpec | undefined {
  const raw = prefs?.stages?.[name] as Partial<StageSpec> | undefined;
  if (!raw || typeof raw !== 'object' || typeof raw.model !== 'string') return undefined;
  const model = raw.model.trim();
  if (!model || normalizeModelSelection(agentKind, model, modelHome) === DEFAULT_MODEL) return undefined;
  const effort = ALL_EFFORT_LEVELS.includes(raw.effort as EffortLevel) ? raw.effort : undefined;
  const fallbackModels = Array.isArray(raw.fallbackModels)
    ? raw.fallbackModels
        .filter((m): m is string => typeof m === 'string' && m.trim() !== '')
        .map((m) => m.trim())
        .filter((m) => m !== model && normalizeModelSelection(agentKind, m, modelHome) !== DEFAULT_MODEL)
    : [];
  return {
    model,
    ...(effort ? { effort } : {}),
    ...(fallbackModels.length > 0 ? { fallbackModels } : {}),
  };
}

/** The stage a message's first word maps to through `preferences.stageCommands`. */
export function commandStage(
  prefs: Pick<AppPreferences, 'stageCommands'> | undefined,
  text: string | undefined,
): string | undefined {
  const commands = prefs?.stageCommands;
  if (!commands || typeof commands !== 'object' || !text) return undefined;
  const first = text.trim().split(/\s+/)[0] ?? '';
  const name = Object.prototype.hasOwnProperty.call(commands, first) ? commands[first] : undefined;
  return isStageName(name) ? name : undefined;
}

/**
 * The stage this turn runs in. Signals carried by the messages themselves
 * (card click, kickoff, then a command; the last message wins among equals)
 * come before the stage the last answer asked for. While the conversation's
 * process still runs background work, the stage it was started in is kept: a
 * different model would retire that process, background tasks included.
 */
export function pickTurnStage(input: {
  prefs: Pick<AppPreferences, 'stages' | 'stageCommands'> | undefined;
  agentKind: AgentKind;
  modelHome?: string | null;
  messages: readonly (StagedMessage & { content?: string })[];
  state: StageState | undefined;
  backgroundWork: boolean;
  /** The turn re-runs one the quota stopped (auto-resume): it continues in that turn's stage. */
  resumed?: boolean;
}): TurnStage | undefined {
  const resolve = (name: string | undefined, source: StageSource): TurnStage | undefined => {
    if (!name) return undefined;
    const spec = stageSpec(input.prefs, input.agentKind, name, input.modelHome);
    return spec ? { name, source, ...spec } : undefined;
  };
  if (input.backgroundWork) return resolve(input.state?.ran, 'background');
  const resumed = input.resumed ? resolve(input.state?.ran, 'resume') : undefined;
  if (resumed) return resumed;
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const own = input.messages[i]?.bridgeStage;
    const stage = own && resolve(own.name, own.source);
    if (stage) return stage;
  }
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const stage = resolve(commandStage(input.prefs, input.messages[i]?.content), 'command');
    if (stage) return stage;
  }
  return resolve(input.state?.next, 'marker');
}

/** The marker on a line of its own. */
const MARKER_LINE = /^[ \t]*\[\[STAGE[:：][ \t]*([A-Za-z][\w-]*)[ \t]*\]\][ \t]*(?:\r?\n|$)/gm;

/** The stage the agent asked for in `text` (the last marker wins). */
export function stageRequest(text: string | undefined): string | undefined {
  if (!text) return undefined;
  let name: string | undefined;
  for (const m of text.matchAll(MARKER_LINE)) name = m[1];
  return isStageName(name) ? name : undefined;
}

/** A card button value's `bridge_stage`, when it names a stage. */
export function cardStage(payload: Record<string, unknown>): string | undefined {
  return isStageName(payload.bridge_stage) ? payload.bridge_stage : undefined;
}
