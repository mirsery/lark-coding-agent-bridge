#!/usr/bin/env node
// lark-cli shim for agent runs (IM-04). The bridge puts this directory first on
// PATH for every agent it spawns (Claude, Codex, Antigravity), so `lark-cli`
// in the agent's shell — and in skill scripts it runs — lands here.
//
// A message send without an idempotency key gets one derived from what is
// sent: target, message type, content (local files by their bytes), identity
// and profile. Feishu keeps one message per key for an hour and answers a
// repeat with the original message_id, so an agent re-running the same send
// (to "see the output" or after a lost result) no longer posts it twice.
//   - `im +messages-send` / `im +messages-reply`: `--idempotency-key <key>`
//   - `im messages create` / `im messages reply`: `uuid` inside `--data`
// A call that already carries a key is passed on untouched — that is how a
// deliberate resend of the same content goes out. Everything else is passed
// on as is. LARK_CHANNEL_SEND_DEDUP=0 turns the shim into a plain pass-through.
//
// Self-contained (node builtins only): sandboxed guest runs can read this
// directory but not the rest of the bridge.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, appendFileSync, constants, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHIM_DIR = dirname(fileURLToPath(import.meta.url));
/** Feishu keeps one message per key for this long. */
export const WINDOW_MS = 60 * 60 * 1000;
const KEY_PREFIX = 'lcb-';

const SHORTCUT_SENDS = new Set(['+messages-send', '+messages-reply']);
const RAW_SENDS = new Set(['create', 'reply']);
/** Flags that only shape local output; they never change what is sent. */
const OUTPUT_FLAGS = new Set(['--format', '--jq', '-q']);
const OUTPUT_SWITCHES = new Set(['--json', '--dry-run']);
/** Flags whose value may be a local file; its bytes are what gets sent. */
const FILE_FLAGS = new Set(['--image', '--file', '--video', '--audio', '--video-cover']);

function splitFlag(token) {
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    if (eq > 0) return [token.slice(0, eq), token.slice(eq + 1)];
  }
  return [token, undefined];
}

function flagValue(args, name) {
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = splitFlag(args[i]);
    if (flag === name) return { index: i, inline: inline !== undefined, value: inline ?? args[i + 1] };
  }
  return undefined;
}

/** Which send this is, if any. Global flags (`--as bot`) may precede `im`. */
export function sendKind(args) {
  for (let i = 0; i < Math.min(args.length, 6); i++) {
    if (args[i] !== 'im') continue;
    if (SHORTCUT_SENDS.has(args[i + 1])) return 'shortcut';
    if (args[i + 1] === 'messages' && RAW_SENDS.has(args[i + 2])) return 'raw';
    return undefined;
  }
  return undefined;
}

function fileDigest(path, readFile) {
  try {
    return createHash('sha256').update(readFile(path)).digest('hex');
  } catch {
    return '';
  }
}

/** The key for a send: same message to the same place → same key. */
export function idempotencyKey(args, env = process.env, readFile = (p) => readFileSync(p)) {
  const parts = [env.LARK_CHANNEL_PROFILE ?? ''];
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = splitFlag(args[i]);
    if (OUTPUT_SWITCHES.has(flag)) continue;
    if (OUTPUT_FLAGS.has(flag)) {
      if (inline === undefined) i++;
      continue;
    }
    parts.push(args[i]);
    if (FILE_FLAGS.has(flag)) {
      const value = inline ?? args[i + 1] ?? '';
      if (inline === undefined) {
        parts.push(value);
        i++;
      }
      parts.push(fileDigest(value, readFile));
    }
  }
  return KEY_PREFIX + createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 40);
}

/**
 * The argv to hand the real lark-cli, and the key added (if any).
 * Never throws: anything it does not understand goes through unchanged.
 */
export function planInvocation(args, env = process.env, readFile) {
  if (env.LARK_CHANNEL_SEND_DEDUP === '0') return { args };
  const kind = sendKind(args);
  if (kind === 'shortcut') {
    if (flagValue(args, '--idempotency-key')) return { args };
    const key = idempotencyKey(args, env, readFile);
    return { args: [...args, '--idempotency-key', key], key };
  }
  if (kind === 'raw') {
    const data = flagValue(args, '--data');
    if (!data || typeof data.value !== 'string') return { args };
    let body;
    try {
      body = JSON.parse(data.value);
    } catch {
      return { args };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.uuid) return { args };
    const key = idempotencyKey(args, env, readFile);
    const json = JSON.stringify({ ...body, uuid: key });
    const out = [...args];
    if (data.inline) out[data.index] = `--data=${json}`;
    else out[data.index + 1] = json;
    return { args: out, key };
  }
  return { args };
}

function sameDir(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** The real lark-cli: the first one on PATH outside this directory. */
export function findRealLarkCli(path = process.env.PATH ?? '', shimDir = SHIM_DIR) {
  for (const dir of path.split(delimiter)) {
    if (!dir || sameDir(dir, shimDir)) continue;
    const candidate = join(dir, 'lark-cli');
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

function ledgerPath(env) {
  return join(tmpdir(), `lark-channel-send-dedup-${env.LARK_CHANNEL_PROFILE || 'default'}.jsonl`);
}

/** When this key was last sent within the window (best effort, never throws). */
export function previousSend(key, env = process.env, now = Date.now()) {
  try {
    const lines = readFileSync(ledgerPath(env), 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      const rec = JSON.parse(lines[i]);
      if (rec.key === key && now - rec.at < WINDOW_MS) return rec.at;
    }
  } catch {
    /* no ledger, unreadable or sandboxed */
  }
  return undefined;
}

function recordSend(key, env, now = Date.now()) {
  const file = ledgerPath(env);
  try {
    if (statSync(file).size > 256 * 1024) {
      const fresh = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => {
          try {
            return line && now - JSON.parse(line).at < WINDOW_MS;
          } catch {
            return false;
          }
        });
      writeFileSync(file, fresh.length ? `${fresh.join('\n')}\n` : '');
    }
  } catch {
    /* first write */
  }
  try {
    appendFileSync(file, `${JSON.stringify({ key, at: now })}\n`);
  } catch {
    /* sandboxed: dedup still happens on Feishu's side */
  }
}

function main() {
  const args = process.argv.slice(2);
  const real = findRealLarkCli();
  if (!real) {
    process.stderr.write('lark-cli: not found on PATH (lark-channel-bridge shim)\n');
    process.exit(127);
  }
  const plan = planInvocation(args);
  if (plan.key && !args.includes('--dry-run')) {
    const at = previousSend(plan.key);
    if (at !== undefined) {
      const time = new Date(at).toTimeString().slice(0, 8);
      process.stderr.write(
        `lark-channel-bridge: 同样的消息 ${time} 已经发过（幂等 key ${plan.key}），飞书不会再发一条，返回的是原消息。` +
          '要确认结果请查看会话里的消息，不要再次执行发送命令。\n',
      );
    }
    recordSend(plan.key, process.env);
  }
  const result = spawnSync(real, plan.args, { stdio: 'inherit' });
  if (result.error) {
    process.stderr.write(`lark-cli: ${result.error.message}\n`);
    process.exit(127);
  }
  if (result.signal) process.kill(process.pid, result.signal);
  process.exit(result.status ?? 1);
}

const invoked = process.argv[1] ? (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})() : false;
if (invoked) main();
