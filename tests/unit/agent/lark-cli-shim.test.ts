import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { larkCliShimDir, withLarkCliShim } from '../../../src/agent/lark-cli-shim.js';
// @ts-expect-error -- plain .mjs shipped in bin/, no type declarations
import * as shim from '../../../bin/lark-cli-shim/shim.mjs';

const { planInvocation, idempotencyKey, sendKind, findRealLarkCli } = shim as {
  planInvocation: (args: string[], env?: NodeJS.ProcessEnv, readFile?: (p: string) => Buffer) => { args: string[]; key?: string };
  idempotencyKey: (args: string[], env?: NodeJS.ProcessEnv, readFile?: (p: string) => Buffer) => string;
  sendKind: (args: string[]) => string | undefined;
  findRealLarkCli: (path: string, shimDir?: string) => string | undefined;
};

const ENV = { LARK_CHANNEL_PROFILE: 'claude' } as NodeJS.ProcessEnv;
const CARD = ['im', '+messages-reply', '--message-id', 'om_1', '--msg-type', 'interactive', '--content', '{"a":1}', '--reply-in-thread'];

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('IM-04 lark-cli shim: idempotent message sends', () => {
  it('adds one key to a shortcut send and the same key when the send is repeated', () => {
    const first = planInvocation(CARD, ENV);
    const again = planInvocation([...CARD], ENV);
    expect(first.key).toMatch(/^lcb-[0-9a-f]{40}$/);
    expect(first.key!.length).toBeLessThanOrEqual(50);
    expect(first.args).toEqual([...CARD, '--idempotency-key', first.key]);
    expect(again.key).toBe(first.key);
  });

  it('ignores output-only flags, so re-running a send to read its output keeps the key', () => {
    const plain = idempotencyKey(CARD, ENV);
    expect(idempotencyKey([...CARD, '--format', 'json'], ENV)).toBe(plain);
    expect(idempotencyKey([...CARD, '--jq', '.data'], ENV)).toBe(plain);
    expect(idempotencyKey([...CARD, '-q', '.ok', '--json'], ENV)).toBe(plain);
    expect(idempotencyKey([...CARD, '--dry-run'], ENV)).toBe(plain);
  });

  it('gives a different key for a different target, content, identity or profile', () => {
    const plain = idempotencyKey(CARD, ENV);
    expect(idempotencyKey(CARD.map((a) => (a === 'om_1' ? 'om_2' : a)), ENV)).not.toBe(plain);
    expect(idempotencyKey(CARD.map((a) => (a === '{"a":1}' ? '{"a":2}' : a)), ENV)).not.toBe(plain);
    expect(idempotencyKey(['--as', 'user', ...CARD], ENV)).not.toBe(plain);
    expect(idempotencyKey(CARD, { LARK_CHANNEL_PROFILE: 'codex' })).not.toBe(plain);
  });

  it('keys local files by their bytes', () => {
    const args = ['im', '+messages-send', '--chat-id', 'oc_1', '--image', './a.png'];
    const v1 = idempotencyKey(args, ENV, () => Buffer.from('one'));
    const v2 = idempotencyKey(args, ENV, () => Buffer.from('two'));
    expect(v1).not.toBe(v2);
    const inline = ['im', '+messages-send', '--chat-id', 'oc_1', '--image=./a.png'];
    expect(idempotencyKey(inline, ENV, () => Buffer.from('one'))).not.toBe(idempotencyKey(inline, ENV, () => Buffer.from('two')));
  });

  it('finds the send after global flags', () => {
    expect(sendKind(['--as', 'bot', 'im', '+messages-send', '--chat-id', 'oc_1', '--text', 'hi'])).toBe('shortcut');
    expect(sendKind(['im', 'messages', 'create', '--data', '{}'])).toBe('raw');
    expect(sendKind(['im', '+chat-messages-list', '--chat-id', 'oc_1'])).toBeUndefined();
    expect(sendKind(['im', 'messages', 'delete', '--params', '{}'])).toBeUndefined();
    expect(sendKind(['docs', '+fetch', 'im'])).toBeUndefined();
  });

  it('leaves a send that already carries a key untouched (deliberate resend)', () => {
    for (const args of [
      [...CARD, '--idempotency-key', 'mine'],
      [...CARD, '--idempotency-key=mine'],
    ]) {
      expect(planInvocation(args, ENV)).toEqual({ args });
    }
  });

  it('puts the key into --data as uuid for raw API sends', () => {
    const args = ['im', 'messages', 'create', '--params', '{"receive_id_type":"chat_id"}', '--data', '{"receive_id":"oc_1","msg_type":"text","content":"{}"}'];
    const plan = planInvocation(args, ENV);
    expect(plan.key).toMatch(/^lcb-/);
    expect(JSON.parse(plan.args[6]!)).toEqual({ receive_id: 'oc_1', msg_type: 'text', content: '{}', uuid: plan.key });

    const inline = ['im', 'messages', 'reply', '--data={"msg_type":"text","content":"{}"}'];
    const inlinePlan = planInvocation(inline, ENV);
    expect(inlinePlan.args[3]).toBe(`--data=${JSON.stringify({ msg_type: 'text', content: '{}', uuid: inlinePlan.key })}`);

    const withUuid = ['im', 'messages', 'create', '--data', '{"uuid":"mine"}'];
    expect(planInvocation(withUuid, ENV)).toEqual({ args: withUuid });
    const unparsable = ['im', 'messages', 'create', '--data', '@body.json'];
    expect(planInvocation(unparsable, ENV)).toEqual({ args: unparsable });
  });

  it('passes everything else, and everything when LARK_CHANNEL_SEND_DEDUP=0, through as is', () => {
    const list = ['im', '+chat-messages-list', '--chat-id', 'oc_1'];
    expect(planInvocation(list, ENV)).toEqual({ args: list });
    expect(planInvocation(CARD, { ...ENV, LARK_CHANNEL_SEND_DEDUP: '0' })).toEqual({ args: CARD });
  });
});

describe('IM-04 lark-cli shim: process', () => {
  function fakeLarkCli(exitCode = 0): string {
    const dir = mkdtempSync(join(tmpdir(), 'fake-lark-cli-'));
    cleanup.push(dir);
    const bin = join(dir, 'lark-cli');
    writeFileSync(bin, `#!/bin/sh\nnode -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"\nexit ${exitCode}\n`);
    chmodSync(bin, 0o755);
    return dir;
  }

  function runShim(args: string[], fakeDir: string, env: NodeJS.ProcessEnv = {}) {
    const path = [larkCliShimDir(), fakeDir, process.env.PATH].join(delimiter);
    return spawnSync('lark-cli', args, {
      encoding: 'utf8',
      env: { ...process.env, PATH: path, LARK_CHANNEL_PROFILE: `shim-test-${process.pid}`, ...env },
    });
  }

  it('resolves to the shim on PATH and hands the real lark-cli the keyed argv', () => {
    const fake = fakeLarkCli();
    const res = runShim(['im', '+messages-send', '--chat-id', 'oc_1', '--text', 'hi', '--dry-run'], fake);
    expect(res.status).toBe(0);
    const argv = JSON.parse(res.stdout) as string[];
    expect(argv.slice(0, 7)).toEqual(['im', '+messages-send', '--chat-id', 'oc_1', '--text', 'hi', '--dry-run']);
    expect(argv[7]).toBe('--idempotency-key');
    expect(argv[8]).toMatch(/^lcb-/);
  });

  it('warns on a repeated send and keeps the real exit code', () => {
    const fake = fakeLarkCli(3);
    const args = ['im', '+messages-reply', '--message-id', `om_${Date.now()}`, '--text', 'once'];
    const first = runShim(args, fake);
    const second = runShim(args, fake);
    expect(first.status).toBe(3);
    expect(first.stderr).not.toContain('已经发过');
    expect(second.status).toBe(3);
    expect(second.stderr).toContain('已经发过');
    expect(JSON.parse(second.stdout)).toEqual(JSON.parse(first.stdout));
  });

  it('runs on LARK_CHANNEL_NODE when PATH has no node (sandboxed guest run)', () => {
    const fake = mkdtempSync(join(tmpdir(), 'fake-lark-cli-'));
    cleanup.push(fake);
    writeFileSync(join(fake, 'lark-cli'), '#!/bin/sh\necho "real:$*"\n');
    chmodSync(join(fake, 'lark-cli'), 0o755);
    const res = spawnSync(join(larkCliShimDir(), 'lark-cli'), ['im', '+messages-send', '--chat-id', 'oc_1', '--text', 'x', '--dry-run'], {
      encoding: 'utf8',
      env: { PATH: [larkCliShimDir(), fake, '/usr/bin', '/bin'].join(delimiter), LARK_CHANNEL_NODE: process.execPath },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/^real:im \+messages-send --chat-id oc_1 --text x --dry-run --idempotency-key lcb-[0-9a-f]{40}\n$/);
  });

  it('skips its own directory when looking for the real lark-cli', () => {
    const fake = fakeLarkCli();
    expect(findRealLarkCli([larkCliShimDir(), fake].join(delimiter))).toBe(join(fake, 'lark-cli'));
    expect(findRealLarkCli(larkCliShimDir())).toBeUndefined();
  });
});

describe('IM-04 agent env: shim first on PATH', () => {
  it('prepends the shim once and keeps the rest of PATH in order', () => {
    const dir = larkCliShimDir();
    const env = withLarkCliShim({ PATH: ['/a', '/b'].join(delimiter), HOME: '/h' });
    expect(env.PATH).toBe([dir, '/a', '/b'].join(delimiter));
    expect(env.HOME).toBe('/h');
    expect(env.LARK_CHANNEL_NODE).toBe(process.execPath);
    expect(withLarkCliShim(env).PATH).toBe(env.PATH);
  });

  it('leaves env alone when the shim is not installed', () => {
    const env = { PATH: '/a' };
    expect(withLarkCliShim(env, '/nonexistent/shim')).toBe(env);
  });
});
