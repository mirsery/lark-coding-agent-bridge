import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeAdapter } from '../../src/agent/claude/adapter.js';
import { larkCliShimDir } from '../../src/agent/lark-cli-shim.js';
import type { AgentEvent } from '../../src/agent/types.js';
import { ownerOnlyGuard } from '../../src/policy/owner-guard.js';

interface FakeBinary {
  path: string;
  dir: string;
  recordPath: string;
}

describe('ClaudeAdapter process contract', () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanup.splice(0).map((dir) =>
        rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }),
      ),
    );
  });

  it('spawns a fresh run with stream-json, verbose, permission mode, and bridge prompt args', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'result', session_id: 'sess-fresh' }],
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-fresh',
      prompt: 'hello',
      cwd: fake.dir,
      permissionMode: 'acceptEdits',
    });

    expect(run.runId).toBe('run-fresh');
    expect(await collect(run.events)).toEqual([
      { type: 'done', sessionId: 'sess-fresh', terminationReason: 'normal' },
    ]);
    const record = await readRecord(fake.recordPath);

    expect(await realpath(record.cwd)).toBe(await realpath(fake.dir));
    expect(record.env.LARK_CHANNEL).toBe('1');
    // The prompt goes via stdin (a stream-json user message), and the bridge
    // system prompt via a temp file, so neither ever touches argv (which
    // cmd.exe would mangle on Windows).
    expect(JSON.parse(record.stdin)).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    });
    expect(record.argv.slice(0, 10)).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--replay-user-messages',
      '--verbose',
      '--permission-mode',
      'acceptEdits',
      '--append-system-prompt-file',
    ]);
    expect(record.argv).not.toContain('hello');
    expect(record.systemPrompt).toContain('lark-channel-bridge 运行约定');
    expect(record.systemPrompt).toContain('__bridge_cb');
    expect(record.systemPrompt).toContain('LARK_CHANNEL_PROFILE');
    expect(record.systemPrompt).toContain('LARKSUITE_CLI_CONFIG_DIR');
    expect(record.systemPrompt).not.toContain('lark-cli config bind --source lark-channel');
    expect(record.systemPrompt).not.toContain('__claude_cb');
    expect(record.argv).not.toContain('--resume');
    expect(record.argv).not.toContain('--model');
  });

  it('keeps output when the child exits before the consumer starts reading events', async () => {
    const fake = await createFakeClaude({ lines: [{ type: 'result', session_id: 'sess-delayed' }], exitAfterAnswer: true });
    cleanup.push(fake.dir);
    const run = new ClaudeAdapter({ binary: fake.path }).run({ runId: 'delayed', prompt: 'hello', cwd: fake.dir });
    expect(await run.waitForExit(2000)).toBe(true);
    expect(await collect(run.events)).toEqual([{ type: 'done', sessionId: 'sess-delayed', terminationReason: 'normal' }]);
  });

  it('injects the active bridge profile env into spawned runs', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'result', session_id: 'sess-profile' }],
    });
    cleanup.push(fake.dir);
    const rootDir = join(fake.dir, 'channel-home');
    const configPath = join(rootDir, 'config.custom.json');
    const larkCliConfigDir = join(rootDir, 'profiles', 'codex-dev', 'lark-cli');
    const larkCliSourceConfigFile = join(rootDir, 'profiles', 'codex-dev', 'lark-cli-source', 'config.json');

    const run = new ClaudeAdapter({
      binary: fake.path,
      larkChannel: {
        profile: 'codex-dev',
        rootDir,
        configPath,
        larkCliConfigDir,
        larkCliSourceConfigFile,
      },
    }).run({
      runId: 'run-profile-env',
      prompt: 'profile',
      cwd: fake.dir,
    });

    await collect(run.events);
    const record = await readRecord(fake.recordPath);

    expect(record.env).toMatchObject({
      LARK_CHANNEL: '1',
      LARK_CHANNEL_PROFILE: 'codex-dev',
      LARK_CHANNEL_HOME: rootDir,
      LARK_CHANNEL_CONFIG: larkCliSourceConfigFile,
      LARKSUITE_CLI_CONFIG_DIR: larkCliConfigDir,
    });
    // IM-04: agent shells resolve `lark-cli` to the bridge's shim first.
    expect(record.env.PATH?.split(delimiter)[0]).toBe(larkCliShimDir());
  });

  it('passes resume and model after the base CLI contract', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'result', session_id: 'sess-resumed' }],
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-resume',
      prompt: 'continue',
      cwd: fake.dir,
      sessionId: 'sess-old',
      model: 'sonnet',
    });

    expect(await collect(run.events)).toEqual([
      { type: 'done', sessionId: 'sess-resumed', terminationReason: 'normal' },
    ]);
    const record = await readRecord(fake.recordPath);

    expect(record.argv.slice(-4)).toEqual(['--resume', 'sess-old', '--model', 'sonnet']);
    expect(record.argv[8]).toBe('bypassPermissions');
  });

  it('passes a stage fallback chain right after the model', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'result', session_id: 'sess-staged' }],
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-staged',
      prompt: 'plan',
      cwd: fake.dir,
      model: 'fable[1m]',
      fallbackModels: ['opus[1m]', 'sonnet[1m]'],
    });
    await collect(run.events);
    const record = await readRecord(fake.recordPath);

    expect(record.argv.slice(-4)).toEqual(['--model', 'fable[1m]', '--fallback-model', 'opus[1m],sonnet[1m]']);
  });

  it('includes stderr when the process exits non-zero', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'assistant', message: { content: [{ type: 'text', text: 'before failure' }] } }],
      stderr: 'boom\n',
      exitCode: 42,
      // A crash ends the process by itself, with stdin still open.
      exitAfterAnswer: true,
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-fail',
      prompt: 'fail',
      cwd: fake.dir,
    });

    expect(await collect(run.events)).toEqual([
      { type: 'text', delta: 'before failure' },
      {
        type: 'error',
        message: 'claude exited with code 42: boom',
        terminationReason: 'failed',
      },
    ]);
  });

  it('does not report the exit that follows a quota refusal as a failure', async () => {
    // Claude ends a refused turn with an error result, then exits 1. The turn
    // already ended (the run pauses); the exit is not a second failure.
    const refusal = "You've hit your session limit · resets 7:50pm";
    const fake = await createFakeClaude({
      lines: [
        { type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: refusal }] } },
        { type: 'result', subtype: 'success', is_error: true, result: refusal, session_id: 'sess-quota' },
      ],
      exitCode: 1,
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-quota',
      prompt: 'go on',
      cwd: fake.dir,
    });

    const events = await collect(run.events);
    expect(events).toContainEqual(expect.objectContaining({ type: 'rate_limit', blocked: true, message: refusal }));
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 'sess-quota', terminationReason: 'normal' });
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('surfaces spawn errors as stream error events', async () => {
    let run: ReturnType<ClaudeAdapter['run']>;
    if (process.platform === 'win32') {
      const fake = await createFakeClaude({
        lines: [],
        stderr: 'missing command\n',
        exitCode: 1,
      });
      cleanup.push(fake.dir);
      run = new ClaudeAdapter({ binary: fake.path }).run({
        runId: 'run-missing',
        prompt: 'hi',
        cwd: fake.dir,
      });
    } else {
      const missing = join(tmpdir(), `missing-claude-${Date.now()}`);
      run = new ClaudeAdapter({ binary: missing }).run({
        runId: 'run-missing',
        prompt: 'hi',
        cwd: tmpdir(),
      });
    }

    const events = await collect(run.events);

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect((events[0] as { message?: string }).message).toMatch(
      /failed to spawn claude|spawn returned no pid|claude exited with code/,
    );
  });

  it('waits for post-done process exit before stop fallback is needed', async () => {
    const fake = await createFakeClaude({
      lines: [{ type: 'result', session_id: 'sess-tail' }],
      exitDelayMs: 150,
    });
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({
      runId: 'run-tail',
      prompt: 'tail',
      cwd: fake.dir,
    });
    const iterator = run.events[Symbol.asyncIterator]();

    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'done', sessionId: 'sess-tail', terminationReason: 'normal' },
    });
    expect(await run.waitForExit(10)).toBe(false);
    expect(await run.waitForExit(1_000)).toBe(true);
    await iterator.return?.();
  });

  it('folds a supplement written mid-turn into the running turn', async () => {
    const fake = await createMultiTurnClaude([
      [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }],
      [
        { type: 'user', isReplay: true, uuid: '$IN', message: { role: 'user', content: [] } },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'adjusted answer' }] } },
        { type: 'result', num_turns: 2, session_id: 'sess-sup' },
      ],
    ]);
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({ runId: 'run-sup', prompt: 'first', cwd: fake.dir });
    const iterator = run.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: 'tool_use', id: 't1' });

    expect(run.inject?.('also do X', 'also do X')).toBe(true);
    const rest: AgentEvent[] = [];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value);
    expect(rest).toEqual([
      { type: 'supplement', preview: 'also do X' },
      { type: 'text', delta: 'adjusted answer' },
      { type: 'done', sessionId: 'sess-sup', terminationReason: 'normal' },
    ]);
    const written = (await readFile(fake.recordPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(written[1]).toMatchObject({ type: 'user', uuid: expect.any(String) });
    expect(written[1].message.content[0].text).toBe('also do X');
    // The turn ended with no background tasks: input closed, the process exited.
    expect(await run.waitForExit(1_000)).toBe(true);
    // A finished turn takes no more supplements.
    expect(run.inject?.('too late', 'too late')).toBe(false);
  });

  it('does not end the run on a result that leaves a supplement unread', async () => {
    // Written as the turn wraps up, the supplement gets a turn of its own: the
    // first result arrives before the CLI reads it.
    const fake = await createMultiTurnClaude([
      [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }],
      [
        { type: 'assistant', message: { content: [{ type: 'text', text: 'first answer' }] } },
        { type: 'result', num_turns: 1, session_id: 'sess-late' },
        { type: 'user', isReplay: true, uuid: '$IN', message: { role: 'user', content: [] } },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'second answer' }] } },
        { type: 'result', num_turns: 1, session_id: 'sess-late' },
      ],
    ]);
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({ runId: 'run-late', prompt: 'first', cwd: fake.dir });
    const iterator = run.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: 'tool_use' });
    expect(run.inject?.('late add', 'late add')).toBe(true);
    const rest: AgentEvent[] = [];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value);
    expect(rest).toEqual([
      { type: 'text', delta: 'first answer' },
      { type: 'supplement', preview: 'late add' },
      { type: 'text', delta: 'second answer' },
      { type: 'done', sessionId: 'sess-late', terminationReason: 'normal' },
    ]);
    expect(await run.waitForExit(1_000)).toBe(true);
  });

  it('keeps a queued turn running through silence longer than the next-turn guard', async () => {
    // The supplement is read after the first result; the turn it starts then
    // goes quiet (a long tool input being generated) for longer than the guard.
    // That turn has started, so the guard must not end the run with the first result.
    const fake = await createMultiTurnClaude([
      [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }],
      [
        { type: 'assistant', message: { content: [{ type: 'text', text: 'first answer' }] } },
        { type: 'result', num_turns: 1, session_id: 'sess-quiet' },
        { type: 'user', isReplay: true, uuid: '$IN', message: { role: 'user', content: [] } },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } },
        { $sleep: 600 },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'second answer' }] } },
        { type: 'result', num_turns: 1, session_id: 'sess-quiet' },
      ],
    ]);
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path, nextTurnGuardMs: 200 })
      .run({ runId: 'run-quiet', prompt: 'first', cwd: fake.dir });
    const iterator = run.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: 'tool_use' });
    expect(run.inject?.('late add', 'late add')).toBe(true);
    const rest: AgentEvent[] = [];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value);
    expect(rest).toEqual([
      { type: 'text', delta: 'first answer' },
      { type: 'supplement', preview: 'late add' },
      { type: 'text', delta: 'working' },
      { type: 'text', delta: 'second answer' },
      { type: 'done', sessionId: 'sess-quiet', terminationReason: 'normal' },
    ]);
    expect(await run.waitForExit(1_000)).toBe(true);
  });

  it('still ends the run when the queued turn never starts', async () => {
    const fake = await createMultiTurnClaude([
      [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }],
      [
        { type: 'assistant', message: { content: [{ type: 'text', text: 'first answer' }] } },
        { type: 'result', num_turns: 1, session_id: 'sess-stuck' },
      ],
    ]);
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path, nextTurnGuardMs: 200 })
      .run({ runId: 'run-stuck', prompt: 'first', cwd: fake.dir });
    const iterator = run.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: 'tool_use' });
    expect(run.inject?.('late add', 'late add')).toBe(true);
    expect((await iterator.next()).value).toEqual({ type: 'text', delta: 'first answer' });
    expect((await iterator.next()).value).toEqual({ type: 'done', sessionId: 'sess-stuck', terminationReason: 'normal' });
    await run.stop();
  });

  it('keeps input open while background tasks run, takes the next message, and closes after the turn that leaves none', async () => {
    const fake = await createMultiTurnClaude([
      [
        { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1' }] },
        { type: 'result', num_turns: 1, session_id: 'sess-live' },
      ],
      [
        { type: 'system', subtype: 'background_tasks_changed', tasks: [] },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'second answer' }] } },
        { type: 'result', num_turns: 1, session_id: 'sess-live' },
      ],
    ]);
    cleanup.push(fake.dir);

    const run = new ClaudeAdapter({ binary: fake.path }).run({ runId: 'run-live', prompt: 'first', cwd: fake.dir });
    const iterator = run.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ type: 'background', count: 1 });
    expect((await iterator.next()).value).toEqual({ type: 'done', sessionId: 'sess-live', terminationReason: 'normal' });

    // A background task is still running, so the process still takes input.
    expect(run.send?.('second')).toBe(true);
    const rest: AgentEvent[] = [];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value);
    expect(rest).toEqual([
      { type: 'background', count: 0 },
      { type: 'text', delta: 'second answer' },
      { type: 'done', sessionId: 'sess-live', terminationReason: 'normal' },
    ]);
    // That turn left no background tasks: input was closed and the process exited.
    expect(await run.waitForExit(1_000)).toBe(true);
    expect(run.send?.('third')).toBe(false);
    const received = (await readFile(fake.recordPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(received.map((m) => m.message.content[0].text)).toEqual(['first', 'second']);
  });

  it('routes every tool call of a gated run through the approval hook', async () => {
    const fake = await createFakeClaude({ lines: [{ type: 'result', session_id: 'sess-gated' }] });
    cleanup.push(fake.dir);
    const decide = async () => ({ decision: 'deny' as const, reason: 'n/a' });

    await collect(
      new ClaudeAdapter({ binary: fake.path }).run({
        runId: 'run-gated',
        prompt: 'x',
        cwd: fake.dir,
        approvals: { hookCommand: "node /opt/hook.mjs '/tmp/s.sock' tok", hookTimeoutSec: 330, decide },
      }).events,
    );
    const gated = await readRecord(fake.recordPath);
    expect(gated.settings).toEqual({
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: "node /opt/hook.mjs '/tmp/s.sock' tok", timeout: 330 }] }] },
    });
    expect(gated.argv[gated.argv.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
  });

  it('puts the owner guard and the approval hook in one settings file', async () => {
    const fake = await createFakeClaude({ lines: [{ type: 'result', session_id: 'sess-both' }] });
    cleanup.push(fake.dir);
    const guard = ownerOnlyGuard({
      larkChannelHome: join(fake.dir, '.lark-channel'),
      guestRoots: [],
      workspace: fake.dir,
      home: fake.dir,
    });

    await collect(
      new ClaudeAdapter({ binary: fake.path }).run({
        runId: 'run-both',
        prompt: 'x',
        cwd: fake.dir,
        guard,
        approvals: { hookCommand: 'node /opt/hook.mjs tok', hookTimeoutSec: 330, decide: async () => ({ decision: 'deny', reason: 'n/a' }) },
      }).events,
    );
    const record = await readRecord(fake.recordPath);
    // Claude takes a single `--settings`: both hooks must live in it.
    expect(record.argv.filter((a) => a === '--settings')).toHaveLength(1);
    const hooks = (record.settings as { hooks: { PreToolUse: Array<{ matcher: string }> } }).hooks.PreToolUse;
    expect(hooks.map((h) => h.matcher)).toEqual(['Bash|Read|Edit|MultiEdit|Write|NotebookEdit|Glob|Grep|Artifact|ArtifactData|ArtifactComments', '*']);
    // The guard's other flags still reach argv.
    expect(record.argv).toContain('--disallowedTools');
  });

  it('adds the knowledge Read hook to the settings file', async () => {
    const fake = await createFakeClaude({ lines: [{ type: 'result', session_id: 'sess-read' }] });
    cleanup.push(fake.dir);

    await collect(
      new ClaudeAdapter({ binary: fake.path }).run({
        runId: 'run-read',
        prompt: 'x',
        cwd: fake.dir,
        readHook: "node /opt/knowledge-hook.mjs skill-read '/p/skill-windows.json'",
      }).events,
    );
    const record = await readRecord(fake.recordPath);
    expect(record.settings).toEqual({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Read',
            hooks: [{ type: 'command', command: "node /opt/knowledge-hook.mjs skill-read '/p/skill-windows.json'", timeout: 120 }],
          },
        ],
      },
    });
  });

  it('switches off library plugins and, below owner, denies user skills above the role', async () => {
    const fake = await createFakeClaude({ lines: [{ type: 'result', session_id: 'sess-iso' }] });
    cleanup.push(fake.dir);
    const config = join(fake.dir, 'claude-config');
    await mkdir(join(config, 'plugins'), { recursive: true });
    await writeFile(
      join(config, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'cc@lark-bot-skills': [], 'eli5@claude-community': [] } }),
    );
    await mkdir(join(config, 'skills', 'mine'), { recursive: true });
    await writeFile(join(config, 'skills', 'mine', 'SKILL.md'), '---\nname: mine\naccess: owner\ndescription: d\n---\n');
    const adapter = new ClaudeAdapter({
      binary: fake.path,
      claudeConfigDir: config,
      skillIsolation: { libraries: [{ name: 'lark-bot-skills', url: 'git@github.com:o/lark-bot-skills.git' }] },
    });

    await collect(
      adapter.run({ runId: 'run-iso', prompt: 'x', cwd: fake.dir, requester: { role: 'guest', ids: [] } }).events,
    );
    expect((await readRecord(fake.recordPath)).settings).toEqual({
      enabledPlugins: { 'cc@lark-bot-skills': false },
      permissions: { deny: ['Skill(mine)'] },
    });

    await collect(
      adapter.run({ runId: 'run-iso-owner', prompt: 'x', cwd: fake.dir, requester: { role: 'owner', ids: [] } }).events,
    );
    expect((await readRecord(fake.recordPath)).settings).toEqual({ enabledPlugins: { 'cc@lark-bot-skills': false } });
  });

  it('keeps a gated run read-only when no approval hook could be set up', async () => {
    const fake = await createFakeClaude({ lines: [{ type: 'result', session_id: 'sess-ro' }] });
    cleanup.push(fake.dir);
    await collect(
      new ClaudeAdapter({ binary: fake.path }).run({
        runId: 'run-ro',
        prompt: 'x',
        cwd: fake.dir,
        approvals: { decide: async () => ({ decision: 'deny', reason: 'n/a' }) },
      }).events,
    );
    const record = await readRecord(fake.recordPath);
    expect(record.argv[record.argv.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(record.settings).toBeNull();
  });

  it('requires cwd to be resolved by policy before spawning', () => {
    expect(() =>
      new ClaudeAdapter({ binary: 'unused' }).run({ runId: 'run-no-cwd', prompt: 'hi' }),
    ).toThrow(/cwd is required/);
  });
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

async function createFakeClaude(options: {
  lines: unknown[];
  stderr?: string;
  exitCode?: number;
  exitDelayMs?: number;
  exitAfterAnswer?: boolean;
}): Promise<FakeBinary> {
  const dir = await mkdtemp(join(tmpdir(), 'claude-adapter-test-'));
  const path = join(dir, 'fake-claude.mjs');
  const recordPath = join(dir, 'argv.json');
  await writeFile(
    path,
    [
      '#!/usr/bin/env node',
      'import { writeFileSync, readFileSync } from "node:fs";',
      'const argv = process.argv.slice(2);',
      'const spIdx = argv.indexOf("--append-system-prompt-file");',
      'const systemPrompt = spIdx !== -1 ? readFileSync(argv[spIdx + 1], "utf8") : null;',
      'const setIdx = argv.indexOf("--settings");',
      'const settings = setIdx !== -1 ? JSON.parse(readFileSync(argv[setIdx + 1], "utf8")) : null;',
      // Like `claude --input-format stream-json`: answer the first message,
      // then stay alive until stdin closes (the adapter closes it after a
      // turn that leaves no background tasks).
      'let stdin = "";',
      'let answered = false;',
      'process.stdin.on("data", (c) => {',
      '  stdin += c;',
      '  if (answered || !stdin.includes("\\n")) return;',
      '  answered = true;',
      `  writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({`,
      '    argv,',
      '    stdin: stdin.slice(0, stdin.indexOf("\\n")),',
      '    systemPrompt,',
      '    settings,',
      '    cwd: process.cwd(),',
      '    env: {',
      '      LARK_CHANNEL: process.env.LARK_CHANNEL,',
      '      LARK_CHANNEL_PROFILE: process.env.LARK_CHANNEL_PROFILE,',
      '      LARK_CHANNEL_HOME: process.env.LARK_CHANNEL_HOME,',
      '      LARK_CHANNEL_CONFIG: process.env.LARK_CHANNEL_CONFIG,',
      '      LARKSUITE_CLI_CONFIG_DIR: process.env.LARKSUITE_CLI_CONFIG_DIR,',
      '      PATH: process.env.PATH,',
      '    },',
      '  }));',
      `  const lines = ${JSON.stringify(options.lines)};`,
      '  for (const line of lines) console.log(JSON.stringify(line));',
      options.stderr ? `  process.stderr.write(${JSON.stringify(options.stderr)});` : '',
      options.exitAfterAnswer
        ? `  setTimeout(() => process.exit(${options.exitCode ?? 0}), ${options.exitDelayMs ?? 0});`
        : '',
      '});',
      'process.stdin.on("end", () => {',
      `  setTimeout(() => process.exit(${options.exitCode ?? 0}), ${options.exitDelayMs ?? 0});`,
      '});',
    ].filter(Boolean).join('\n'),
    'utf8',
  );
  await chmod(path, 0o755);
  return { path, dir, recordPath };
}

async function readRecord(path: string): Promise<{
  argv: string[];
  stdin: string;
  systemPrompt: string | null;
  settings: unknown;
  cwd: string;
  env: {
    LARK_CHANNEL?: string;
    LARK_CHANNEL_PROFILE?: string;
    LARK_CHANNEL_HOME?: string;
    LARK_CHANNEL_CONFIG?: string;
    LARKSUITE_CLI_CONFIG_DIR?: string;
    PATH?: string;
  };
}> {
  return JSON.parse(await readFile(path, 'utf8')) as {
    argv: string[];
    stdin: string;
    systemPrompt: string | null;
    settings: unknown;
    cwd: string;
    env: {
      LARK_CHANNEL?: string;
      LARK_CHANNEL_PROFILE?: string;
      LARK_CHANNEL_HOME?: string;
      LARK_CHANNEL_CONFIG?: string;
      LARKSUITE_CLI_CONFIG_DIR?: string;
      PATH?: string;
    };
  };
}

/** A fake `claude --input-format stream-json` that answers message N with `turns[N]` and exits when stdin closes. */
async function createMultiTurnClaude(turns: unknown[][]): Promise<FakeBinary> {
  const dir = await mkdtemp(join(tmpdir(), 'claude-adapter-live-'));
  const path = join(dir, 'fake-claude.mjs');
  const recordPath = join(dir, 'messages.jsonl');
  await writeFile(
    path,
    [
      '#!/usr/bin/env node',
      'import { appendFileSync } from "node:fs";',
      `const turns = ${JSON.stringify(turns)};`,
      'let buffered = "";',
      'let turn = 0;',
      'process.stdin.on("data", (c) => {',
      '  buffered += c;',
      '  let nl;',
      '  while ((nl = buffered.indexOf("\\n")) !== -1) {',
      '    const line = buffered.slice(0, nl);',
      '    buffered = buffered.slice(nl + 1);',
      `    appendFileSync(${JSON.stringify(recordPath)}, line + "\\n");`,
      // "$IN" stands for the uuid of the message being answered, so a turn can
      // replay it the way `--replay-user-messages` does.
      '    const uuid = JSON.parse(line).uuid;',
      // { $sleep: ms } pauses the output: a silent stretch inside a turn.
      '    const outs = turns[turn++] ?? [];',
      '    const emit = (i) => {',
      '      for (; i < outs.length; i++) {',
      '        const out = outs[i];',
      '        if (out.$sleep) { setTimeout(() => emit(i + 1), out.$sleep); return; }',
      '        console.log(JSON.stringify(out.uuid === "$IN" ? { ...out, uuid } : out));',
      '      }',
      '    };',
      '    emit(0);',
      '  }',
      '});',
      'process.stdin.on("end", () => process.exit(0));',
    ].join('\n'),
    'utf8',
  );
  await chmod(path, 0o755);
  return { path, dir, recordPath };
}
