import { spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrokerTool } from '../config/profile-schema';
import { log } from '../core/logger';
import { WorklistError, type WorklistStore } from '../knowledge/worklist';
import { parseWorklistArgs, runWorklistArgs } from '../knowledge/worklist-command';
import type { AuditLog } from './audit-log';

/**
 * Who a broker call runs for. The run's environment carries it (signed with
 * `token`), so a guest run cannot claim to be an admin's.
 */
export interface BrokerCaller {
  role: 'guest' | 'admin';
  scopeId: string;
  chatId?: string;
  agent?: string;
  /**
   * The run's senders. Tools get them as `LARK_REQUESTER_ID` (with the role as
   * `LARK_REQUESTER_ROLE`), and a `--requester` naming anyone else is refused.
   */
  requesterIds?: string[];
  /** Skills the chat opens to everyone in it (`access.chatGrants`): tools get `LARK_REQUESTER_SKILLS`. */
  skillGrants?: string[];
}

/** The paths a sandboxed run may reach: tool arguments are held to the same. */
export interface PathFence {
  allow: readonly string[];
  /** Closed again inside `allow` (credentials, the bridge itself). */
  deny: readonly string[];
}

export interface BrokerRequest {
  token: string;
  caller: BrokerCaller;
  argv: string[];
  cwd?: string;
  /** Base64 stdin, only when the client was asked to forward it (`bt --stdin`). */
  stdin?: string;
  list?: boolean;
}

export interface BrokerResponse {
  exitCode: number;
  /** Base64. */
  stdout?: string;
  /** Base64. */
  stderr?: string;
  /** The broker refused the call; said on the client's stderr. */
  error?: string;
  tools?: string[];
}

/** The bridge's own CLI; a sandboxed run reaches only its `worklist` through the broker. */
const BRIDGE_CLI = 'lark-channel-bridge';
const INTERPRETERS = new Set(['python3', 'python', 'bash', 'sh', 'zsh', 'node']);
const OUTPUT_CAP = 32 * 1024 * 1024;
const MASK = '******';
const MIN_SECRET_LENGTH = 6;

/**
 * Runs the owner's credentialed tools for guest runs, outside their sandbox.
 * The sandboxed run never reads a credential: it names a registered tool,
 * the broker checks the caller's signed role, runs the reviewed script with
 * the owner's environment, masks credential values in the output, and
 * audits the call.
 */
export class ToolBroker {
  private readonly key: Buffer;
  private readonly tools: () => readonly BrokerTool[];
  private readonly audit: AuditLog | undefined;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  /**
   * The profile's 在办清单 (IM-05). A sandboxed run cannot write the profile
   * directory, so `lark-channel-bridge worklist …` comes here and is run in
   * process, always on the caller's own chat.
   */
  readonly worklists: WorklistStore | undefined;

  constructor(opts: {
    tools: () => readonly BrokerTool[];
    audit?: AuditLog;
    home?: string;
    env?: NodeJS.ProcessEnv;
    key?: Buffer;
    worklists?: WorklistStore;
  }) {
    this.key = opts.key ?? randomBytes(32);
    this.tools = opts.tools;
    this.audit = opts.audit;
    this.home = opts.home ?? homedir();
    this.env = opts.env ?? process.env;
    this.worklists = opts.worklists;
  }

  private readonly fences = new Map<string, PathFence>();

  /**
   * Hold this caller's tool arguments to what its sandbox may reach. Tools
   * run outside the sandbox, so without this a path argument
   * (`lark-cli … --file ~/.ssh/id_rsa`, an output file) would reach anything.
   */
  fence(caller: BrokerCaller, fence: PathFence): void {
    const real = (list: readonly string[]) => [...new Set(list.map((p) => realish(this.expand(p))))];
    this.fences.set(callerKey(caller), { allow: real(fence.allow), deny: real(fence.deny) });
  }

  /** The token a run with this caller presents. Same caller, same token: warm processes keep working. */
  tokenFor(caller: BrokerCaller): string {
    return createHmac('sha256', this.key).update(callerKey(caller)).digest('base64url');
  }

  verify(token: string, caller: BrokerCaller): boolean {
    const want = Buffer.from(this.tokenFor(caller));
    const got = Buffer.from(String(token));
    return want.length === got.length && timingSafeEqual(want, got);
  }

  /** Tools this caller may run. */
  available(caller: BrokerCaller): BrokerTool[] {
    return this.tools().filter((t) => !t.adminOnly || caller.role === 'admin');
  }

  /** Which registered tool `argv` names, and the arguments for it. */
  resolve(argv: readonly string[], cwd: string): { tool: BrokerTool; args: string[] } | { error: string } {
    const [first, ...rest] = argv;
    if (!first) return { error: '用法：bt <工具名或脚本路径> [参数…]；bt --list 列出可用工具' };
    const byName = this.tools().find((t) => t.name === first);
    if (byName) return { tool: byName, args: rest };
    // `bt python3 /path/script.py …` and `bt /path/script.sh …` name a copy by path.
    // Interpreter options (`python3 -I script`) come before the script path.
    let skip = 0;
    if (INTERPRETERS.has(first)) while (rest[skip]?.startsWith('-')) skip++;
    const [candidate, args] =
      INTERPRETERS.has(first) && rest[skip] ? [rest[skip]!, rest.slice(skip + 1)] : [first, rest];
    const real = this.realpath(candidate, cwd);
    if (real) {
      for (const tool of this.tools()) {
        if (commandsOf(tool).some((c) => this.realpath(c, cwd) === real)) return { tool, args };
      }
    }
    return { error: `「${first}」不是已登记的凭据工具；bt --list 列出可用工具` };
  }

  async handle(req: BrokerRequest): Promise<BrokerResponse> {
    const caller = req.caller;
    if (!isCaller(caller) || typeof req.token !== 'string' || !this.verify(req.token, caller)) {
      return { exitCode: 126, error: '工具代理拒绝：调用凭证无效' };
    }
    if (req.list) {
      const tools = this.available(caller).map((t) => t.name);
      return { exitCode: 0, tools: this.worklists ? [...tools, `${BRIDGE_CLI} worklist`] : tools };
    }
    const argv = Array.isArray(req.argv) ? req.argv.map(String) : [];
    if (this.worklists && (argv[0] === BRIDGE_CLI || argv[0] === 'worklist')) {
      return this.worklist(caller, argv, this.worklists);
    }
    const cwd = typeof req.cwd === 'string' && isAbsolute(req.cwd) && existsSync(req.cwd) ? req.cwd : this.home;
    const resolved = this.resolve(argv, cwd);
    if ('error' in resolved) {
      this.record(caller, argv, { blocked: resolved.error });
      return { exitCode: 127, error: resolved.error };
    }
    const { tool, args } = resolved;
    if (tool.adminOnly && caller.role !== 'admin') {
      const error = `工具「${tool.name}」只对管理员开放`;
      this.record(caller, argv, { blocked: error });
      return { exitCode: 126, error };
    }
    const spoofed = identityArgError(args, caller);
    if (spoofed) {
      const error = `工具「${tool.name}」${spoofed}`;
      this.record(caller, argv, { blocked: error });
      return { exitCode: 126, error };
    }
    const fence = this.fences.get(callerKey(caller));
    const outside = fence ? pathOutside([cwd, ...args], cwd, fence, (p) => this.expand(p)) : undefined;
    if (outside) {
      const error = `工具「${tool.name}」的参数指向本轮访问不到的位置 ${outside}`;
      this.record(caller, argv, { blocked: error });
      return { exitCode: 126, error };
    }
    const deniedArg = (tool.deniedArgs ?? []).find((re) => args.some((a) => new RegExp(re).test(a)));
    if (deniedArg) {
      const error = `工具「${tool.name}」不接受这个参数（${deniedArg}）`;
      this.record(caller, argv, { blocked: error });
      return { exitCode: 126, error };
    }
    const started = Date.now();
    const result = await this.run(tool, args, cwd, req.stdin, caller);
    const secrets = this.secretValues(tool);
    const stdout = mask(result.stdout, secrets);
    const stderr = mask(result.stderr, secrets);
    this.record(caller, argv, { exitCode: result.exitCode, ms: Date.now() - started, brokerTool: tool.name });
    return { exitCode: result.exitCode, stdout: stdout.toString('base64'), stderr: stderr.toString('base64') };
  }

  /**
   * `lark-channel-bridge worklist …` for a sandboxed run: only on the chat
   * the signed caller belongs to, whatever the arguments say.
   */
  private async worklist(caller: BrokerCaller, argv: string[], store: WorklistStore): Promise<BrokerResponse> {
    const refuse = (error: string): BrokerResponse => {
      this.record(caller, argv, { blocked: error });
      return { exitCode: 126, error };
    };
    const rest = argv[0] === 'worklist' ? argv.slice(1) : argv.slice(2);
    if (argv[0] === BRIDGE_CLI && argv[1] !== 'worklist') {
      return refuse(`工具代理只代跑 ${BRIDGE_CLI} worklist，其他 bridge 命令仅限主人`);
    }
    if (!caller.chatId) return refuse('这一轮没有所属会话，不能读写在办清单');
    const started = Date.now();
    try {
      const args = parseWorklistArgs(rest);
      if ((args.chat !== undefined && args.chat !== caller.chatId) || args.profile !== undefined) {
        return refuse('沙箱任务只能读写本会话的在办清单，不要加 --chat / --profile');
      }
      const out = await runWorklistArgs(store, caller.chatId, args);
      this.record(caller, argv, { exitCode: 0, ms: Date.now() - started, brokerTool: 'worklist' });
      return { exitCode: 0, stdout: Buffer.from(`${out}\n`).toString('base64') };
    } catch (err) {
      if (!(err instanceof WorklistError)) throw err;
      this.record(caller, argv, { exitCode: 1, ms: Date.now() - started, brokerTool: 'worklist' });
      return { exitCode: 1, stderr: Buffer.from(`${err.message}\n`).toString('base64') };
    }
  }

  private run(
    tool: BrokerTool,
    args: string[],
    cwd: string,
    stdin: string | undefined,
    caller: BrokerCaller,
  ): Promise<{ exitCode: number; stdout: Buffer; stderr: Buffer }> {
    const script = this.expand(commandsOf(tool)[0]!);
    const [bin, argv] = tool.interpreter ? [tool.interpreter, [script, ...args]] : [script, args];
    return new Promise((done) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outLen = 0;
      let errLen = 0;
      // The signed caller, not the run's own environment, says who asked.
      const env = {
        ...this.env,
        LARK_REQUESTER_ROLE: caller.role,
        LARK_REQUESTER_ID: (caller.requesterIds ?? []).join(','),
        LARK_REQUESTER_CHAT: caller.chatId ?? '',
        LARK_REQUESTER_SKILLS: (caller.skillGrants ?? []).join(','),
      };
      const child = spawn(bin, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      const timer = setTimeout(() => child.kill('SIGKILL'), (tool.timeoutSec ?? 600) * 1000);
      child.stdout.on('data', (b: Buffer) => {
        if (outLen < OUTPUT_CAP) out.push(b);
        outLen += b.length;
      });
      child.stderr.on('data', (b: Buffer) => {
        if (errLen < OUTPUT_CAP) err.push(b);
        errLen += b.length;
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        done({ exitCode: 127, stdout: Buffer.alloc(0), stderr: Buffer.from(`工具启动失败：${e.message}\n`) });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        const tail = signal ? Buffer.from(`\n[工具被终止：${signal}]\n`) : Buffer.alloc(0);
        done({ exitCode: code ?? 137, stdout: Buffer.concat(out), stderr: Buffer.concat([...err, tail]) });
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin ? Buffer.from(stdin, 'base64') : undefined);
    });
  }

  /** Values in the tool's credential files, longest first, so a prefix never masks half of one. */
  private secretValues(tool: BrokerTool): string[] {
    const values = new Set<string>();
    for (const file of tool.secretFiles ?? []) {
      let text = '';
      try {
        text = readFileSync(this.expand(file), 'utf8');
      } catch {
        continue;
      }
      for (const value of secretValuesIn(text)) values.add(value);
    }
    return [...values].sort((a, b) => b.length - a.length);
  }

  private record(caller: BrokerCaller, argv: readonly string[], extra: Record<string, unknown>): void {
    this.audit?.append({
      kind: 'tool',
      event: 'broker',
      actorId: caller.requesterIds?.[0] ?? `${caller.role}-run`,
      role: caller.role,
      source: 'broker',
      scopeId: caller.scopeId,
      ...(caller.chatId ? { chatId: caller.chatId } : {}),
      ...(caller.agent ? { agent: caller.agent } : {}),
      tool: 'bt',
      summary: argv.join(' ').slice(0, 500),
      ...extra,
    });
    if (extra.blocked) log.info('broker', 'refused', { scope: caller.scopeId, reason: String(extra.blocked) });
  }

  private expand(p: string): string {
    return p === '~' ? this.home : p.startsWith('~/') ? join(this.home, p.slice(2)) : p;
  }

  private realpath(p: string, cwd: string): string | undefined {
    try {
      return realpathSync(resolve(cwd, this.expand(p)));
    } catch {
      return undefined;
    }
  }
}

/**
 * The first argument that names a path outside the fence, if any. A path is
 * an argument (or an `--opt=` / `@` value) that starts with `/`, `~` or `.`,
 * or has a `/` and no whitespace (URLs aside); it is resolved against `cwd`
 * with symlinks followed as far as the path exists.
 */
export function pathOutside(
  args: readonly string[],
  cwd: string,
  fence: PathFence,
  expand: (p: string) => string = (p) => p,
): string | undefined {
  for (const arg of args) {
    const eq = arg.startsWith('-') ? arg.indexOf('=') : -1;
    let value = eq > 0 ? arg.slice(eq + 1) : arg;
    if (value.startsWith('@')) value = value.slice(1);
    if (!value || value.includes('://')) continue;
    const looksLikePath = /^[/~.]/.test(value) || (value.includes('/') && !/\s/.test(value));
    if (!looksLikePath || (eq < 0 && arg.startsWith('-') && !arg.includes('/'))) continue;
    const real = realish(resolve(cwd, expand(value)));
    const under = (root: string) => real === root || real.startsWith(root.endsWith('/') ? root : `${root}/`);
    if (!fence.allow.some(under) || fence.deny.some(under)) return value;
  }
  return undefined;
}

/** realpath of the longest existing prefix, with the rest appended. */
function realish(p: string): string {
  let head = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(p);
      tail.push(head.slice(parent.length + (parent.endsWith('/') ? 0 : 1)));
      head = parent;
    }
  }
}

function commandsOf(tool: BrokerTool): string[] {
  return Array.isArray(tool.command) ? tool.command : [tool.command];
}

function callerKey(c: BrokerCaller): string {
  return JSON.stringify([
    c.role,
    c.scopeId,
    c.chatId ?? null,
    c.agent ?? null,
    c.requesterIds ?? null,
    c.skillGrants ?? null,
  ]);
}

/**
 * Skill scripts used to take who is asking from `--owner` / `--requester`,
 * which the agent types itself. Through the broker nobody is the owner, and a
 * `--requester` must name one of the run's real senders.
 */
function identityArgError(args: readonly string[], caller: BrokerCaller): string | undefined {
  const ids = caller.requesterIds ?? [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--owner' || arg.startsWith('--owner=')) return '不接受 --owner：发起人身份由 bridge 提供';
    const named = arg === '--requester' ? args[i + 1] : arg.startsWith('--requester=') ? arg.slice(12) : undefined;
    if (named !== undefined && !ids.includes(named)) {
      return '的 --requester 必须是本轮真实发起人；身份由 bridge 通过 LARK_REQUESTER_ID 提供，可以不写';
    }
  }
  return undefined;
}

function isCaller(c: unknown): c is BrokerCaller {
  if (!c || typeof c !== 'object') return false;
  const v = c as Record<string, unknown>;
  return (
    (v.role === 'guest' || v.role === 'admin') &&
    typeof v.scopeId === 'string' &&
    (v.requesterIds === undefined || (Array.isArray(v.requesterIds) && v.requesterIds.every((id) => typeof id === 'string'))) &&
    (v.skillGrants === undefined || (Array.isArray(v.skillGrants) && v.skillGrants.every((s) => typeof s === 'string')))
  );
}

/**
 * Credential values in a `.cred` / `.env` style file: the value of each
 * `key=value` or `key: value` line, else the whole line. Short values are
 * left alone so masking never shreds ordinary output.
 */
export function secretValuesIn(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?[A-Za-z0-9_.-]+\s*[:=]\s*(.*)$/.exec(line);
    const value = (m ? m[1]! : line).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (value.length >= MIN_SECRET_LENGTH) out.push(value);
  }
  return out;
}

/** `buf` with every secret value replaced by a mask. */
export function mask(buf: Buffer, secrets: readonly string[]): Buffer {
  if (secrets.length === 0 || buf.length === 0) return buf;
  let text = buf.toString('utf8');
  let changed = false;
  for (const secret of secrets) {
    if (text.includes(secret)) {
      text = text.split(secret).join(MASK);
      changed = true;
    }
  }
  return changed ? Buffer.from(text, 'utf8') : buf;
}

/**
 * The broker's socket: one JSON line in (`BrokerRequest`), one JSON line out
 * (`BrokerResponse`). Guest runs reach it from inside the sandbox
 * (`sandbox.network.allowUnixSockets`).
 */
export class ToolBrokerServer {
  readonly path: string;
  /** Directory on the sandbox PATH: `bt` and one shim per tool name. */
  readonly binDir: string;
  private readonly server: Server;
  readonly broker: ToolBroker;

  private constructor(path: string, binDir: string, server: Server, broker: ToolBroker) {
    this.path = path;
    this.binDir = binDir;
    this.server = server;
    this.broker = broker;
  }

  static async listen(broker: ToolBroker, profileDir: string, name: string): Promise<ToolBrokerServer> {
    const path = brokerSocketPath(profileDir, name);
    if (existsSync(path)) unlinkSync(path);
    const server = createServer((socket) => {
      let buffered = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        const nl = buffered.indexOf('\n');
        if (nl === -1) return;
        const line = buffered.slice(0, nl);
        buffered = '';
        void (async () => {
          let answer: BrokerResponse;
          try {
            answer = await broker.handle(JSON.parse(line) as BrokerRequest);
          } catch (err) {
            log.warn('broker', 'request-failed', { err: err instanceof Error ? err.message : String(err) });
            answer = { exitCode: 125, error: '工具代理出错' };
          }
          if (!socket.destroyed) socket.end(`${JSON.stringify(answer)}\n`);
        })();
      });
      socket.on('error', () => socket.destroy());
    });
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen(path, () => {
        server.off('error', fail);
        done();
      });
    });
    chmodSync(path, 0o600);
    const binDir = join(profileDir, 'broker-bin');
    const srv = new ToolBrokerServer(path, binDir, server, broker);
    srv.writeShims();
    return srv;
  }

  /**
   * `bt` (the client, copied out of the bridge tree so the sandbox need not
   * read the bridge's source) and a shim per tool, so `lark-cli …` inside the
   * sandbox goes through the broker unchanged.
   */
  writeShims(nodeBinary: string = process.execPath): void {
    mkdirSync(this.binDir, { recursive: true, mode: 0o700 });
    const client = join(this.binDir, 'bt.mjs');
    copyFileSync(clientScriptPath(), client);
    const sh = (target: string) => `#!/bin/sh\nexec ${shellQuote(nodeBinary)} ${shellQuote(client)} ${target}"$@"\n`;
    writeFileSync(join(this.binDir, 'bt'), sh(''), { mode: 0o755 });
    for (const tool of this.broker.available({ role: 'admin', scopeId: '' })) {
      writeFileSync(join(this.binDir, tool.name), sh(`${shellQuote(tool.name)} `), { mode: 0o755 });
    }
    // `lark-channel-bridge worklist …` reads the same in a sandboxed run: the
    // shim on the sandbox PATH hands it to the broker.
    if (this.broker.worklists) {
      writeFileSync(join(this.binDir, BRIDGE_CLI), sh(`${BRIDGE_CLI} `), { mode: 0o755 });
    }
  }

  async close(): Promise<void> {
    await new Promise<void>((done) => this.server.close(() => done()));
    try {
      unlinkSync(this.path);
    } catch {
      // already gone
    }
  }
}

function brokerSocketPath(profileDir: string, name: string): string {
  const inProfile = join(profileDir, 'broker.sock');
  // Unix socket paths are capped near 104 bytes on macOS.
  return inProfile.length < 100 ? inProfile : join(tmpdir(), `lcb-broker-${name.replace(/[^A-Za-z0-9_-]/g, '_')}.sock`);
}

/** `bin/bt.mjs` next to this package's `dist/` (or `src/` under tests). */
export function clientScriptPath(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'bin', 'bt.mjs');
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  throw new Error('broker client (bin/bt.mjs) not found');
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_\-./:=@+]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
