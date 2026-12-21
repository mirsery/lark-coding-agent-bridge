import { describe, expect, it } from 'vitest';
import { resumePromptFor, type PendingResume } from '../../../src/bot/auto-resume.js';
import { isAgentApiReachable, probeUrlFor } from '../../../src/runtime/network-probe.js';

describe('network probe', () => {
  it("probes the provider's API, honouring a base URL override", () => {
    expect(probeUrlFor('anthropic', {})).toBe('https://api.anthropic.com');
    expect(probeUrlFor('anthropic', { ANTHROPIC_BASE_URL: 'https://gw.example' })).toBe('https://gw.example');
    expect(probeUrlFor('openai', {})).toBe('https://api.openai.com');
    expect(probeUrlFor('someone-else', {})).toBeUndefined();
  });

  it('asks the runner for known providers and lets unknown ones through', async () => {
    const asked: string[] = [];
    const run = async (url: string) => {
      asked.push(url);
      return false;
    };
    await expect(isAgentApiReachable('anthropic', { run, env: {} })).resolves.toBe(false);
    await expect(isAgentApiReachable('someone-else', { run, env: {} })).resolves.toBe(true);
    expect(asked).toEqual(['https://api.anthropic.com']);
  });
});

describe('network resume prompt', () => {
  const base: PendingResume = {
    scope: 'oc_dm', chatId: 'oc_dm', chatType: 'p2p', senderId: 'ou_a', originMessageId: 'om_1',
    resumeAt: 0, attempt: 1, createdAt: 0, kind: 'network',
  };

  it('says the network dropped and points at the ledger when there is one', () => {
    expect(resumePromptFor(base)).toContain('网络断开');
    expect(resumePromptFor({ ...base, ledger: '~/.lark-channel/tasks/x.md' })).toContain('~/.lark-channel/tasks/x.md');
  });
});
