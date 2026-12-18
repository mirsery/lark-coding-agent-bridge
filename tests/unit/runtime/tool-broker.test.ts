import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { BrokerTool } from '../../../src/config/profile-schema';
import { normalizeGuestSandbox } from '../../../src/config/profile-schema';
import { WorklistStore } from '../../../src/knowledge/worklist';
import {
  ToolBroker,
  ToolBrokerServer,
  mask,
  pathOutside,
  secretValuesIn,
  type BrokerCaller,
} from '../../../src/runtime/tool-broker';

const dir = mkdtempSync(join(tmpdir(), 'lcb-broker-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const cred = join(dir, 'db.cred');
writeFileSync(cred, 'url: https://db.example\nuser: reader\npassword: "s3cr3t-pass"\n');
// A tool that prints its args and, like a careless script, the credential.
const script = join(dir, 'q.sh');
writeFileSync(script, `#!/bin/sh\necho "args:$*"\ngrep password ${cred}\ncat >/dev/null\n`);
chmodSync(script, 0o755);
const who = join(dir, 'who.sh');
writeFileSync(who, '#!/bin/sh\necho "$LARK_REQUESTER_ROLE|$LARK_REQUESTER_ID|$LARK_REQUESTER_CHAT${LARK_REQUESTER_SKILLS:+|$LARK_REQUESTER_SKILLS}"\n');
chmodSync(who, 0o755);
const py = join(dir, 'p.py');
writeFileSync(py, 'import sys\nprint("py:" + " ".join(sys.argv[1:]))\n');

const tools: BrokerTool[] = [
  { name: 'q', command: script, secretFiles: [cred], deniedArgs: ['^--as=?user$'] },
  { name: 'p', command: py, interpreter: 'python3' },
  { name: 'unbind', command: script, adminOnly: true },
  { name: 'who', command: who },
];
const audit: Record<string, unknown>[] = [];
const broker = new ToolBroker({
  tools: () => tools,
  audit: { append: (e: Record<string, unknown>) => audit.push(e) } as never,
  home: dir,
});
const guest: BrokerCaller = { role: 'guest', scopeId: 'oc_a', chatId: 'oc_a', agent: 'claude' };
const admin: BrokerCaller = { ...guest, role: 'admin' };
const call = (caller: BrokerCaller, argv: string[], extra: Partial<{ token: string; list: boolean; stdin: string }> = {}) =>
  broker.handle({ token: broker.tokenFor(caller), caller, argv, cwd: dir, ...extra });
const text = (b64?: string) => Buffer.from(b64 ?? '', 'base64').toString('utf8');

describe('ToolBroker', () => {
  it('runs a registered tool and masks credential values in its output', async () => {
    const res = await call(guest, ['q', 'logs', '--region', 'eur']);
    expect(res.exitCode).toBe(0);
    expect(text(res.stdout)).toContain('args:logs --region eur');
    expect(text(res.stdout)).not.toContain('s3cr3t-pass');
    expect(text(res.stdout)).toContain('password: "******"');
    expect(audit.at(-1)).toMatchObject({ event: 'broker', tool: 'bt', scopeId: 'oc_a', exitCode: 0 });
  });

  it('finds a tool by its script path, with or without the interpreter', async () => {
    expect(text((await call(guest, [script, 'x'])).stdout)).toContain('args:x');
    expect(text((await call(guest, ['python3', py, 'a', 'b'])).stdout)).toBe('py:a b\n');
    expect(text((await call(guest, ['python3', '-I', '-u', py, 'z'])).stdout)).toBe('py:z\n');
    expect(text((await call(guest, ['./p.py', 'c'])).stdout)).toBe('py:c\n');
  });

  it('refuses unregistered commands', async () => {
    const res = await call(guest, ['cat', cred]);
    expect(res.exitCode).toBe(127);
    expect(res.error).toContain('不是已登记的凭据工具');
    expect((await call(guest, ['bash', '-c', `cat ${cred}`])).error).toContain('不是已登记');
    expect(audit.at(-1)).toHaveProperty('blocked');
  });

  it('keeps admin-only tools to admin runs', async () => {
    expect((await call(guest, ['unbind', 'SN1'])).error).toContain('只对管理员开放');
    expect((await call(admin, ['unbind', 'SN1'])).exitCode).toBe(0);
    expect((await call(guest, [], { list: true })).tools).toEqual(['q', 'p', 'who']);
    expect((await call(admin, [], { list: true })).tools).toEqual(['q', 'p', 'unbind', 'who']);
  });

  it('hands tools the signed senders, not anything the run says', async () => {
    const asker: BrokerCaller = { ...guest, requesterIds: ['ou_guest'] };
    expect(text((await call(asker, ['who'])).stdout)).toBe('guest|ou_guest|oc_a\n');
    expect(text((await call({ ...asker, role: 'admin' }, ['who'])).stdout)).toBe('admin|ou_guest|oc_a\n');
    expect(audit.at(-1)).toMatchObject({ actorId: 'ou_guest', role: 'admin' });
    // Claiming other senders breaks the signature.
    const forged = await broker.handle({
      token: broker.tokenFor(asker),
      caller: { ...asker, requesterIds: ['ou_owner'] },
      argv: ['who'],
      cwd: dir,
    });
    expect(forged.error).toContain('调用凭证无效');
  });

  it("hands tools the chat's skill grants, signed like the senders (AUTH-03)", async () => {
    const asker: BrokerCaller = { ...guest, requesterIds: ['ou_guest'], skillGrants: ['ems-firmware-kb'] };
    expect(text((await call(asker, ['who'])).stdout)).toBe('guest|ou_guest|oc_a|ems-firmware-kb\n');
    const forged = await broker.handle({
      token: broker.tokenFor({ ...guest, requesterIds: ['ou_guest'] }),
      caller: asker,
      argv: ['who'],
      cwd: dir,
    });
    expect(forged.error).toContain('调用凭证无效');
  });

  it('refuses --owner and a --requester naming someone else', async () => {
    const asker: BrokerCaller = { ...admin, requesterIds: ['ou_admin'] };
    expect((await call(asker, ['q', 'x', '--owner'])).error).toContain('不接受 --owner');
    expect((await call(asker, ['q', '--owner=1'])).error).toContain('不接受 --owner');
    expect((await call(asker, ['q', '--requester', 'ou_owner'])).error).toContain('必须是本轮真实发起人');
    expect((await call(asker, ['q', '--requester=ou_owner'])).error).toContain('必须是本轮真实发起人');
    expect((await call(asker, ['q', '--requester', 'ou_admin'])).exitCode).toBe(0);
    expect((await call(asker, ['q', '--requester=ou_admin'])).exitCode).toBe(0);
    expect(audit.at(-1)).toMatchObject({ actorId: 'ou_admin' });
  });

  it('holds path arguments of a fenced caller to its sandbox', async () => {
    const work = join(dir, 'work');
    mkdirSync(join(work, 'out'), { recursive: true });
    const fenced: BrokerCaller = { ...guest, scopeId: 'oc_fenced', requesterIds: ['ou_g'] };
    broker.fence(fenced, { allow: [work, '/tmp'], deny: [join(work, '.secrets')] });
    const at = (argv: string[], cwd = work) =>
      broker.handle({ token: broker.tokenFor(fenced), caller: fenced, argv, cwd });
    expect((await at(['q', '--file', join(work, 'a.txt'), 'out/x.pcap', '--sql', 'select a/b from t'])).exitCode).toBe(0);
    expect((await at(['q', 'https://x.example/a/b', '--as', 'bot'])).exitCode).toBe(0);
    expect((await at(['q', '--file', cred])).error).toContain('访问不到的位置');
    expect((await at(['q', `--file=${cred}`])).error).toContain('访问不到的位置');
    expect((await at(['q', `@${cred}`])).error).toContain('访问不到的位置');
    expect((await at(['q', '../db.cred'])).error).toContain('访问不到的位置');
    expect((await at(['q', '.secrets/k'])).error).toContain('访问不到的位置');
    expect((await at(['q', '~/x'])).error).toContain('访问不到的位置');
    // A symlink inside the fence pointing out of it does not get through.
    symlinkSync(cred, join(work, 'link.cred'));
    expect((await at(['q', 'link.cred/..', './link.cred'])).error).toContain('访问不到的位置');
    // The working directory itself must be inside.
    expect((await at(['q', 'x'], dir)).error).toContain('访问不到的位置');
    // Unfenced callers (no sandbox registered) are unaffected.
    expect((await call(guest, ['q', '--file', cred])).exitCode).toBe(0);
    expect(pathOutside(['plain', '--flag', 'a b/c'], work, { allow: [work], deny: [] })).toBeUndefined();
  });

  it('refuses denied arguments', async () => {
    expect((await call(guest, ['q', '--as', 'bot'])).exitCode).toBe(0);
    expect((await call(guest, ['q', '--as=user'])).error).toContain('不接受这个参数');
  });

  it('rejects a caller whose token does not match (a guest claiming admin)', async () => {
    const res = await broker.handle({ token: broker.tokenFor(guest), caller: admin, argv: ['unbind'], cwd: dir });
    expect(res).toEqual({ exitCode: 126, error: '工具代理拒绝：调用凭证无效' });
    expect(broker.tokenFor(guest)).toBe(broker.tokenFor({ ...guest }));
    expect(broker.tokenFor(guest)).not.toBe(broker.tokenFor({ ...guest, scopeId: 'oc_b' }));
  });

  it('forwards stdin when asked', async () => {
    const echo = join(dir, 'cat.sh');
    writeFileSync(echo, '#!/bin/sh\ncat\n');
    chmodSync(echo, 0o755);
    tools.push({ name: 'cat', command: echo });
    const res = await call(guest, ['cat'], { stdin: Buffer.from('hello').toString('base64') });
    expect(text(res.stdout)).toBe('hello');
    tools.pop();
  });
});

describe('ToolBroker: the chat worklist (IM-05)', () => {
  const worklists = new WorklistStore(join(dir, 'worklists'));
  const wl = new ToolBroker({
    tools: () => tools,
    audit: { append: (e: Record<string, unknown>) => audit.push(e) } as never,
    home: dir,
    worklists,
  });
  const wlCall = (caller: BrokerCaller, argv: string[], extra: Partial<{ list: boolean }> = {}) =>
    wl.handle({ token: wl.tokenFor(caller), caller, argv, cwd: dir, ...extra });

  it("runs lark-channel-bridge worklist on the signed caller's own chat", async () => {
    const added = await wlCall(guest, ['lark-channel-bridge', 'worklist', 'add', '迁移 EU 日报 — 等确认', '--owner', '张三']);
    expect(added.exitCode).toBe(0);
    expect(text(added.stdout)).toMatch(/^已添加 \[[0-9a-f]{4}\] 迁移 EU 日报 — 等确认（张三/);
    expect((await worklists.list('oc_a')).map((i) => i.text)).toEqual(['迁移 EU 日报 — 等确认']);
    expect(audit.at(-1)).toMatchObject({ event: 'broker', scopeId: 'oc_a', exitCode: 0, brokerTool: 'worklist' });

    const other: BrokerCaller = { role: 'guest', scopeId: 'oc_b', chatId: 'oc_b', agent: 'claude' };
    expect(text((await wlCall(other, ['worklist', 'show'])).stdout)).toBe('在办清单是空的（oc_b）\n');
    expect(text((await wlCall(guest, ['lark-channel-bridge', 'worklist', 'show', '--chat', 'oc_a'])).stdout)).toContain('迁移 EU 日报');
    expect((await wlCall(guest, [], { list: true })).tools).toEqual(['q', 'p', 'who', 'lark-channel-bridge worklist']);
  });

  it('refuses another chat, another profile and every other bridge command', async () => {
    for (const argv of [
      ['lark-channel-bridge', 'worklist', 'add', 'x', '--chat', 'oc_b'],
      ['lark-channel-bridge', 'worklist', 'show', '--profile=codex'],
    ]) {
      const res = await wlCall(guest, argv);
      expect(res.exitCode).toBe(126);
      expect(res.error).toContain('不要加 --chat / --profile');
    }
    const restart = await wlCall(admin, ['lark-channel-bridge', 'restart']);
    expect(restart.exitCode).toBe(126);
    expect(restart.error).toContain('其他 bridge 命令仅限主人');
    expect(audit.at(-1)).toHaveProperty('blocked');
    const noChat = await wlCall({ role: 'guest', scopeId: 'cron:x', agent: 'claude' }, ['worklist', 'show']);
    expect(noChat.error).toContain('没有所属会话');
    expect(await worklists.list('oc_b')).toEqual([]);
  });

  it('reports a refused change on stderr with exit 1', async () => {
    const res = await wlCall(guest, ['lark-channel-bridge', 'worklist', 'done', 'beef']);
    expect(res.exitCode).toBe(1);
    expect(text(res.stderr)).toContain('没有 beef');
    expect((await wlCall(guest, ['worklist', 'rm', 'x'])).exitCode).toBe(1);
  });

  it('leaves the bridge CLI unregistered without a worklist store', async () => {
    expect((await call(guest, ['lark-channel-bridge', 'worklist', 'show'])).exitCode).toBe(127);
    expect((await call(guest, [], { list: true })).tools).not.toContain('lark-channel-bridge worklist');
  });

  it('serves it through a lark-channel-bridge shim on the sandbox PATH', async () => {
    const profileDir = mkdtempSync(join('/tmp', 'lcb-wl-'));
    const server = await ToolBrokerServer.listen(wl, profileDir, 'test');
    try {
      expect(readFileSync(join(server.binDir, 'lark-channel-bridge'), 'utf8')).toContain('bt.mjs');
      const env = {
        ...process.env,
        LARK_BROKER_SOCK: server.path,
        LARK_BROKER_TOKEN: wl.tokenFor(guest),
        LARK_BROKER_CALLER: JSON.stringify(guest),
        PATH: `${server.binDir}:${process.env.PATH}`,
      };
      const res = await new Promise<{ status: number; stdout: string }>((done) => {
        execFile('/bin/sh', ['-c', 'lark-channel-bridge worklist add "经 shim 加的"'], { env, cwd: dir }, (err, stdout) =>
          done({ status: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout }),
        );
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('已添加');
      expect((await worklists.list('oc_a')).map((i) => i.text)).toContain('经 shim 加的');
    } finally {
      await server.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });
});

describe('secretValuesIn / mask', () => {
  it('takes values of key lines and bare lines, skipping short ones and comments', () => {
    expect(secretValuesIn('# c\nuser=ab\nTOKEN="abcdefgh"\nexport K=xyz12345\nrawsecretline\n')).toEqual([
      'abcdefgh',
      'xyz12345',
      'rawsecretline',
    ]);
  });

  it('masks every occurrence', () => {
    expect(mask(Buffer.from('a abcdefgh b abcdefgh'), ['abcdefgh']).toString()).toBe('a ****** b ******');
  });
});

describe('ToolBrokerServer + bt', () => {
  it('serves bt over the socket and writes a shim per tool', async () => {
    const profileDir = mkdtempSync(join('/tmp', 'lcb-p-'));
    const server = await ToolBrokerServer.listen(broker, profileDir, 'test');
    try {
      expect(readFileSync(join(server.binDir, 'q'), 'utf8')).toContain('bt.mjs');
      const env = {
        ...process.env,
        LARK_BROKER_SOCK: server.path,
        LARK_BROKER_TOKEN: broker.tokenFor(guest),
        LARK_BROKER_CALLER: JSON.stringify(guest),
        PATH: `${server.binDir}:${process.env.PATH}`,
      };
      // The broker serves from this process: the clients must not block its event loop.
      const run = (cmd: string, extraEnv: Record<string, string> = {}) =>
        new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
          execFile('/bin/sh', ['-c', cmd], { env: { ...env, ...extraEnv }, cwd: dir }, (err, stdout, stderr) =>
            done({ status: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
          );
        });
      const viaShim = await run('q hello');
      expect(viaShim.status).toBe(0);
      expect(viaShim.stdout).toContain('args:hello');
      expect(viaShim.stdout).not.toContain('s3cr3t');
      expect((await run('bt --list')).stdout).toBe('q\np\nwho\n');
      const refused = await run('bt unbind x');
      expect(refused.status).toBe(126);
      expect(refused.stderr).toContain('只对管理员开放');
      expect((await run(`bt cat ${cred}`)).status).toBe(127);
      const forged = await run('bt unbind x', { LARK_BROKER_CALLER: JSON.stringify(admin) });
      expect(forged.stderr).toContain('调用凭证无效');
    } finally {
      await server.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
  });
});

describe('normalizeGuestSandbox', () => {
  it('keeps usable tools and drops malformed ones', () => {
    const out = normalizeGuestSandbox({
      enabled: true,
      tools: [
        { name: 'efk-query', command: '~/x/efk-query.sh', secretFiles: ['~/s/a.cred'], timeoutSec: 120 },
        { name: 'bad name', command: '/x' },
        { name: 'nocmd' },
        { name: 'efk-query', command: '/dup' },
        { name: 'lark-cli', command: ['/a/lark-cli', '/b/lark-cli'], deniedArgs: ['^--as=?user$', '('] },
      ],
    });
    expect(out).toEqual({
      enabled: true,
      tools: [
        { name: 'efk-query', command: '~/x/efk-query.sh', secretFiles: ['~/s/a.cred'], timeoutSec: 120 },
        { name: 'lark-cli', command: ['/a/lark-cli', '/b/lark-cli'], deniedArgs: ['^--as=?user$'] },
      ],
    });
    expect(normalizeGuestSandbox({ enabled: true, chats: ['oc_a', 1] })).toEqual({ enabled: true, chats: ['oc_a'] });
    expect(normalizeGuestSandbox({ enabled: false })).toBeUndefined();
    expect(normalizeGuestSandbox('x')).toBeUndefined();
  });
});
