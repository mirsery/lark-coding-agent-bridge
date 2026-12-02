import { describe, expect, it } from 'vitest';
import type { AppPreferences } from '../../../src/config/schema';
import { stripEffortMarker } from '../../../src/session/effort-marker';
import {
  cardStage,
  commandStage,
  pickTurnStage,
  stageRequest,
  stageSpec,
} from '../../../src/session/stage-model';

const prefs: AppPreferences = {
  stages: {
    plan: { model: 'fable[1m]', effort: 'high', fallbackModels: ['opus[1m]', 'fable[1m]', 'bogus'] },
    build: { model: 'opus[1m]', effort: 'high' },
    light: { model: 'sonnet[1m]', effort: 'medium' },
    broken: { model: 'gpt-6-sol' },
  },
  stageCommands: { '/jira-dev': 'plan', '/jira-plan': 'plan' },
};

const pick = (over: Partial<Parameters<typeof pickTurnStage>[0]>) =>
  pickTurnStage({ prefs, agentKind: 'claude', messages: [], state: undefined, backgroundWork: false, ...over });

describe('stageSpec', () => {
  it('keeps the model, effort and the usable fallbacks', () => {
    expect(stageSpec(prefs, 'claude', 'plan')).toEqual({
      model: 'fable[1m]',
      effort: 'high',
      fallbackModels: ['opus[1m]'],
    });
    expect(stageSpec(prefs, 'claude', 'build')).toEqual({ model: 'opus[1m]', effort: 'high' });
  });

  it('ignores unknown stages and models the agent cannot run', () => {
    expect(stageSpec(prefs, 'claude', 'nope')).toBeUndefined();
    expect(stageSpec(prefs, 'claude', 'broken')).toBeUndefined();
    // A Claude alias on a Codex profile: Codex keeps its default.
    expect(stageSpec(prefs, 'codex', 'plan')).toBeUndefined();
    expect(stageSpec(undefined, 'claude', 'plan')).toBeUndefined();
  });
});

describe('commandStage', () => {
  it('maps the first word only', () => {
    expect(commandStage(prefs, '  /jira-dev ANTELOPE-1234')).toBe('plan');
    expect(commandStage(prefs, '看下 /jira-dev')).toBeUndefined();
    expect(commandStage(prefs, '/jira-develop')).toBeUndefined();
    expect(commandStage(prefs, '/toString')).toBeUndefined();
    expect(commandStage({}, '/jira-dev')).toBeUndefined();
  });
});

describe('pickTurnStage', () => {
  it('runs a command message in its stage', () => {
    expect(pick({ messages: [{ content: '/jira-dev ANTELOPE-1' }] })).toMatchObject({
      name: 'plan',
      source: 'command',
      model: 'fable[1m]',
      effort: 'high',
    });
  });

  it('prefers a card click or kickoff over a command, the last message winning', () => {
    const stage = pick({
      messages: [
        { content: '/jira-dev ANTELOPE-1' },
        { content: '[card-click] {}', bridgeStage: { name: 'build', source: 'card' } },
      ],
      state: { next: 'light' },
    });
    expect(stage).toMatchObject({ name: 'build', source: 'card', model: 'opus[1m]' });
    expect(pick({ messages: [{ content: 'go', bridgeStage: { name: 'light', source: 'kickoff' } }] })).toMatchObject({
      name: 'light',
      source: 'kickoff',
    });
  });

  it('falls back to the stage the last answer asked for, then to none', () => {
    expect(pick({ messages: [{ content: '继续' }], state: { next: 'light' } })).toMatchObject({
      name: 'light',
      source: 'marker',
    });
    expect(pick({ messages: [{ content: '继续' }], state: { ran: 'plan' } })).toBeUndefined();
  });

  it('keeps the stage that ran while background work goes on, whatever the messages ask', () => {
    const state = { ran: 'build' };
    expect(pick({ messages: [{ content: '/jira-dev X' }], state, backgroundWork: true })).toMatchObject({
      name: 'build',
      source: 'background',
    });
    expect(pick({ messages: [{ content: '/jira-dev X' }], backgroundWork: true })).toBeUndefined();
  });

  it('continues an auto-resumed turn in the stage it ran in', () => {
    expect(pick({ messages: [{ content: '继续' }], state: { ran: 'plan' }, resumed: true })).toMatchObject({
      name: 'plan',
      source: 'resume',
    });
  });

  it('ignores stages that do not resolve', () => {
    expect(pick({ messages: [{ content: 'x', bridgeStage: { name: 'nope', source: 'card' } }] })).toBeUndefined();
    expect(pick({ agentKind: 'codex', messages: [{ content: '/jira-dev X' }] })).toBeUndefined();
  });
});

describe('stage marker', () => {
  it('reads a marker on its own line, the last one winning', () => {
    expect(stageRequest('方案发出去了。\n[[STAGE: light]]')).toBe('light');
    expect(stageRequest('[[STAGE：plan]]\n[[STAGE: build]]\n[[EFFORT: high]]')).toBe('build');
    expect(stageRequest('写 [[STAGE: build]] 就行')).toBeUndefined();
    expect(stageRequest(undefined)).toBeUndefined();
  });

  it('is hidden from the user like the effort marker, also mid-stream', () => {
    expect(stripEffortMarker('结论。\n[[STAGE: build]]\n[[EFFORT: high]]')).toBe('结论。');
    expect(stripEffortMarker('结论。\n[[STA', true)).toBe('结论。');
    expect(stripEffortMarker('结论。\n[[STAGE: bu', true)).toBe('结论。');
    expect(stripEffortMarker('结论。\n[[S', true)).toBe('结论。');
  });
});

describe('cardStage', () => {
  it('reads bridge_stage when it is a stage name', () => {
    expect(cardStage({ bridge_stage: 'build' })).toBe('build');
    expect(cardStage({ bridge_stage: 'rm -rf' })).toBeUndefined();
    expect(cardStage({})).toBeUndefined();
  });
});
