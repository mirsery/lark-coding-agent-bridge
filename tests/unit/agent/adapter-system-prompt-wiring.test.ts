import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => ({
  spawnProcess: vi.fn(),
}));

vi.mock('../../../src/platform/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/spawn')>();
  return { ...actual, spawnProcess: spawnMock.spawnProcess };
});

import {
  buildBridgeSystemPrompt,
  prefixBridgeSystemPrompt,
} from '../../../src/agent/bridge-system-prompt';
import { ClaudeAdapter } from '../../../src/agent/claude/adapter';
import { CodexAdapter } from '../../../src/agent/codex/adapter';

interface FakeChild extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = 0;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

beforeEach(() => {
  spawnMock.spawnProcess.mockReset();
});

describe('ClaudeAdapter system prompt wiring', () => {
  it('appends the identity-aware bridge system prompt via a temp file after setBotIdentity', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    // The prompt goes via stdin (as a stream-json user message), never argv
    // (cmd.exe would mangle it on Windows).
    expect(await readFirstUserMessage(child.stdin)).toBe('hi');
    expect(systemPromptFileContent()).toBe(
      buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: 'Bridge' }),
    );
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(await readFirstUserMessage(child.stdin)).toBe('hi');
    expect(systemPromptFileContent()).toBe(buildBridgeSystemPrompt(undefined));
  });

  it('asks Claude Code to auto-compact against the 会话智能压缩 window only when one is given', () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp', compactWindowTokens: 300_000 });
    adapter.run({ runId: 'r2', prompt: 'hi', cwd: '/tmp' });

    const envOf = (call: number) =>
      (spawnMock.spawnProcess.mock.calls[call]?.[2] as { env: NodeJS.ProcessEnv }).env;
    expect(envOf(0).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('300000');
    expect(envOf(1).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  });

  // CFG-03
  describe('claude.ai Artifact tools and connectors', () => {
    beforeEach(() => {
      vi.stubEnv('CLAUDE_CODE_ARTIFACT', undefined);
      vi.stubEnv('ENABLE_CLAUDEAI_MCP_SERVERS', undefined);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const spawnedEnv = (prompt = 'hi') => {
      spawnMock.spawnProcess.mockReturnValue(fakeChild());
      new ClaudeAdapter().run({ runId: 'r1', prompt, cwd: '/tmp' });
      const { env } = spawnMock.spawnProcess.mock.lastCall?.[2] as { env: NodeJS.ProcessEnv };
      return { artifact: env.CLAUDE_CODE_ARTIFACT, connectors: env.ENABLE_CLAUDEAI_MCP_SERVERS };
    };

    it('leaves both out of an ordinary run', () => {
      expect(spawnedEnv()).toEqual({ artifact: '0', connectors: 'false' });
      expect(spawnedEnv('claude.ai 上的 artifact 是什么')).toEqual({ artifact: '0', connectors: 'false' });
    });

    // Without the tools a pasted link only gets the empty page shell.
    it.each([
      'https://claude.ai/artifact/BoRoDDBciD1jahRCRx86qs 看下这个',
      '<quoted_messages>[{"content":"https://claude.ai/code/artifact/0f6e8a0c-1234"}]</quoted_messages>\n怎么看',
    ])('turns the tools on for a run whose message carries an artifact link: %s', (prompt) => {
      expect(spawnedEnv(prompt)).toEqual({ artifact: '1', connectors: undefined });
    });

    it('ignores links in the knowledge block, which every run of the chat carries', () => {
      const knowledge = '<bridge_knowledge>\n{"chatMemory":["见 https://claude.ai/artifact/x"]}\n</bridge_knowledge>';
      expect(spawnedEnv(`${knowledge}\nhi`)).toEqual({ artifact: '0', connectors: 'false' });
      expect(spawnedEnv(`${knowledge}\nhttps://claude.ai/artifact/y`)).toEqual({ artifact: '1', connectors: undefined });
    });

    it("keeps the bridge environment's own settings either way", () => {
      vi.stubEnv('CLAUDE_CODE_ARTIFACT', '1');
      vi.stubEnv('ENABLE_CLAUDEAI_MCP_SERVERS', 'true');
      expect(spawnedEnv()).toEqual({ artifact: '1', connectors: 'true' });
      vi.stubEnv('CLAUDE_CODE_ARTIFACT', '0');
      expect(spawnedEnv('https://claude.ai/artifact/x').artifact).toBe('0');
    });
  });

  function systemPromptFileContent(): string {
    const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
    const flagIndex = args.indexOf('--append-system-prompt-file');
    expect(flagIndex).toBeGreaterThan(-1);
    expect(args).not.toContain('--append-system-prompt');
    return readFileSync(args[flagIndex + 1] as string, 'utf8');
  }
});

describe('CodexAdapter system prompt wiring', () => {
  function codexAdapter(): CodexAdapter {
    return new CodexAdapter({
      binary: '/usr/local/bin/codex',
      profileStateDir: '/tmp/codex-profile',
    });
  }

  it('prefixes stdin with the identity-aware bridge system prompt after setBotIdentity', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = codexAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    const stdin = await readAll(child.stdin);
    expect(stdin).toBe(
      prefixBridgeSystemPrompt('hi', { openId: 'ou_bot_self', name: 'Bridge' }),
    );
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = codexAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    const stdin = await readAll(child.stdin);
    expect(stdin).toBe(prefixBridgeSystemPrompt('hi', undefined));
  });
});

async function readAll(stream: PassThrough): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The text of the first stream-json user message written to a child's stdin. */
function readFirstUserMessage(stream: PassThrough): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffered = '';
    stream.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const nl = buffered.indexOf('\n');
      if (nl === -1) return;
      try {
        const msg = JSON.parse(buffered.slice(0, nl)) as {
          type: string;
          message: { role: string; content: Array<{ type: string; text: string }> };
        };
        expect(msg.type).toBe('user');
        expect(msg.message.role).toBe('user');
        resolve(msg.message.content.map((c) => c.text).join(''));
      } catch (err) {
        reject(err);
      }
    });
  });
}
