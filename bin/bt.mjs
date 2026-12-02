#!/usr/bin/env node
// Client of lark-channel-bridge's tool broker. A guest run's shell commands
// run in an OS sandbox that cannot read the owner's credentials; tools that
// need them run outside it through the broker:
//
//   bt <tool> [args…]            run a registered tool
//   bt <path/to/script> [args…]  same, naming a registered script by path
//   bt python3 <script> [args…]  same, with its interpreter in front
//   bt --stdin <tool> [args…]    also forward this command's stdin
//   bt --list                    tools this run may call
//
// The bridge copies this file into the profile's broker-bin/ and puts that
// directory first on the sandbox PATH. Standalone on purpose: no imports
// from the bridge tree, which the sandbox cannot read.

import { connect } from 'node:net';

const sock = process.env.LARK_BROKER_SOCK;
const token = process.env.LARK_BROKER_TOKEN;
const callerRaw = process.env.LARK_BROKER_CALLER;

function fail(msg, code = 126) {
  process.stderr.write(`bt: ${msg}\n`);
  process.exit(code);
}

if (!sock || !token || !callerRaw) fail('当前任务没有工具代理（只在访客沙箱任务里可用）');

let caller;
try {
  caller = JSON.parse(callerRaw);
} catch {
  fail('工具代理配置无效');
}

let args = process.argv.slice(2);
let forwardStdin = false;
let list = false;
while (args[0]?.startsWith('--')) {
  const flag = args.shift();
  if (flag === '--stdin') forwardStdin = true;
  else if (flag === '--list') list = true;
  else if (flag === '--') break;
  else fail(`未知选项 ${flag}`, 2);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('base64');
}

const request = { token, caller, argv: args, cwd: process.cwd(), ...(list ? { list: true } : {}) };
if (forwardStdin) request.stdin = await readStdin();

const socket = connect(sock);
let buffered = '';
socket.setEncoding('utf8');
socket.on('error', (err) => fail(`连不上工具代理：${err.message}`, 125));
socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
socket.on('data', (chunk) => {
  buffered += chunk;
});
socket.on('end', () => {
  let res;
  try {
    res = JSON.parse(buffered);
  } catch {
    fail('工具代理返回无效', 125);
  }
  if (res.tools) {
    process.stdout.write(res.tools.length ? `${res.tools.join('\n')}\n` : '（没有可用的凭据工具）\n');
    process.exit(0);
  }
  if (res.error) fail(res.error, res.exitCode ?? 126);
  const write = (stream, b64) =>
    new Promise((done) => (b64 ? stream.write(Buffer.from(b64, 'base64'), done) : done()));
  Promise.all([write(process.stdout, res.stdout), write(process.stderr, res.stderr)]).then(() =>
    process.exit(typeof res.exitCode === 'number' ? res.exitCode : 1),
  );
});
