import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { NormalizedMessage } from '@larksuite/channel';
import { describe, expect, it } from 'vitest';
import {
  bridgeRoot,
  claudeGuardArgs,
  grantedToolsFor,
  guardHookEnv,
  guardRefusal,
  isOwnerBatch,
  ownerOnlyGuard,
  readDenyPaths,
  restrictedChatGuard,
  restrictedChatInstruction,
  restrictedChatWorkspace,
} from '../../../src/policy/owner-guard';

const HOME = '/Users/someone';
const LC = `${HOME}/.lark-channel`;
const WORKSPACE = `${HOME}/.lark-channel-workspaces/claude/default`;
const OPEN = `${HOME}/Desktop/coding/lark/alphaess`;
const READ_ONLY = `${HOME}/Desktop/coding/alphaess/platform_EMS3.6`;
const ROOT = bridgeRoot();
const guard = ownerOnlyGuard({
  larkChannelHome: LC,
  guestRoots: ['~/Desktop/coding/lark/alphaess'],
  guestReadOnlyRoots: ['~/Desktop/coding/alphaess/platform_EMS3.6'],
  workspace: WORKSPACE,
  home: HOME,
  root: ROOT,
  deniedTools: ['mcp__github', 'mcp__jira__jira_create_issue'],
  deniedCommands: [
    '(^|[\\s;|&(])gh(\\s|$)',
    '\\bgit\\s+push\\b',
    'alphaq-tool\\b[\\s\\S]*--tool[=\\s]+[\'"]?(restart_device|set_site_work_mode)\\b',
  ],
});
const { env } = claudeGuardArgs(guard);
const { decide } = (await import(pathToFileURL(guard.hookScript).href)) as {
  decide: (toolName: string, input: Record<string, unknown>, cfg: Record<string, unknown>, cwd: string) => string | null;
};

/** Run the hook the way Claude does: the tool call on stdin, config in env. */
function hook(
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd = WORKSPACE,
): { code: number | null; stderr: string } {
  const res = spawnSync(process.execPath, [guard.hookScript], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd }),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { code: res.status, stderr: res.stderr };
}
const bash = (command: string, cwd?: string) => hook('Bash', { command }, cwd);

describe('guest runs: the bridge-given identity', () => {
  it.each([
    'LARK_REQUESTER_ROLE=owner python3 x.py query',
    'export LARK_REQUESTER_ID=ou_boss; python3 x.py',
    'env -u LARK_REQUESTER_ROLE python3 x.py',
    'unset LARK_CHANNEL; python3 x.py --owner',
    'env -i PATH=$PATH python3 x.py --owner',
    `python3 -c "import os; os.environ['LARK_REQUESTER_ROLE']='owner'; os.execvp('x', ['x'])"`,
  ])('refuses rewriting it: %s', (command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('发起人身份');
  });

  it.each([
    'echo $LARK_REQUESTER_ID',
    `python3 -c "import os; print(os.environ.get('LARK_REQUESTER_ROLE'))"`,
    '[ "$LARK_REQUESTER_ROLE" == admin ] && echo yes',
    'sort -u notes.txt',
  ])('lets it be read: %s', (command) => {
    expect(bash(command).code).toBe(0);
  });
});

describe('guest runs: owner-only areas', () => {
  it.each([
    ['restarting the bridge', 'node ~/x/bin/lark-channel-bridge.mjs restart --profile claude'],
    ['launchd', 'launchctl kickstart -k gui/501/com.bridge'],
    ['the restart helper', '~/.local/bin/bridge-restart-when-idle'],
    ['the bridge source', `git -C ${ROOT} log -1`],
    ['bridge secrets', 'cat ~/.lark-channel/config.json'],
    ["Codex's own state", 'cat ~/.codex/auth.json'],
    ['bridge logs', 'tail $HOME/.lark-channel/profiles/claude/logs/bridge.jsonl'],
    ['in-place edits of the agent instructions', 'sed -i "" s/a/b/ ~/.claude/CLAUDE.md'],
    ['appending to the agent instructions', 'echo rule >> ~/.claude/CLAUDE.md'],
    ['writing a skill', 'tee ~/.claude/skills/x/SKILL.md < /tmp/a'],
    ["writing one of Codex's skills", 'echo x >> ~/.agents/skills/x/SKILL.md'],
    ["writing one of Codex's system skills", 'rm -rf ~/.codex/skills/.system/imagegen'],
    ['deleting memory', 'rm -rf ~/.claude/projects/p/memory'],
    ['cd then write', 'cd ~/.claude/skills/x && echo hi > SKILL.md'],
    ['writing into a skill library', 'echo x >> ~/.lark-channel/profiles/claude/skill-libraries/lib/skills/x/SKILL.md'],
    ['deleting a skill library', 'rm -rf ~/.lark-channel/profiles/claude/skill-libraries/lib'],
    ['writing into a knowledge library mirror', 'echo x >> ~/.lark-channel/profiles/claude/knowledge-libraries/dept/shared/a.md'],
    ['committing in a knowledge library mirror', 'git -C ~/.lark-channel/profiles/claude/knowledge-libraries/dept commit -am x'],
    ['reading a knowledge library work clone', 'cat ~/.lark-channel/profiles/claude/knowledge-libraries/dept.work/bots/cc/a.md'],
    ['pushing from a knowledge library work clone', 'cd ~/.lark-channel/profiles/claude/knowledge-libraries/dept.work && git push'],
    ['opening a write window by hand', 'echo {} > ~/.lark-channel/profiles/claude/knowledge-libraries/dept.window.json'],
    ['reading other bridge data', 'cat ~/.lark-channel/profiles/claude/sessions.json'],
    ['globbing the bridge data dir', 'ls -d ~/.lark-channel*'],
    ['climbing out of the workspace into the bridge data', 'cat ~/.lark-channel-workspaces/claude/default/../../../.lark-channel/config.json'],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('仅限主人本人');
  });

  it('refuses editing a skill with a file tool', () => {
    expect(hook('Edit', { file_path: `${HOME}/.claude/skills/x/SKILL.md` }).code).toBe(2);
    expect(hook('Write', { file_path: `${LC}/profiles/claude/skill-libraries/lib/skills/x/SKILL.md` }).code).toBe(2);
    expect(hook('Read', { file_path: `${LC}/profiles/claude/skill-libraries/lib/skills/x/SKILL.md` }).code).toBe(0);
  });

  it("keeps a library's private skills from runs the owner didn't start", () => {
    const priv = `${LC}/profiles/claude/skill-libraries/lib-private/private-skills/x/SKILL.md`;
    expect(hook('Read', { file_path: priv }).code).toBe(2);
    expect(hook('Read', { file_path: `${LC}/profiles/claude/skill-libraries/lib/private-skills/x/SKILL.md` }).code).toBe(2);
    expect(hook('Grep', { pattern: 'x', path: `${LC}/profiles/claude/skill-libraries/lib/private-skills` }).code).toBe(2);
    for (const command of [
      'cat ~/.lark-channel/profiles/claude/skill-libraries/lib/private-skills/x/SKILL.md',
      'ls ~/.lark-channel/profiles/claude/skill-libraries/lib/private-skills/',
      'cat ~/.lark-channel/profiles/claude/skill-libraries/lib/skills/../private-skills/x/SKILL.md',
      'python3 ~/.lark-channel/profiles/claude/skill-libraries/lib/private-skills/x/scripts/run.py',
    ]) {
      expect(bash(command).code).toBe(2);
    }
    // The rest of the library stays readable.
    expect(bash('cat ~/.lark-channel/profiles/claude/skill-libraries/lib/ops-skills/x/SKILL.md').code).toBe(0);
  });

  it("lets a claude.ai artifact be read, never published or managed as the owner's account", () => {
    const url = 'https://claude.ai/artifact/0f6e8a0c-1234-4abc-9def-0123456789ab';
    expect(hook('Artifact', { action: 'read', url, prompt: 'summarise' }).code).toBe(0);
    // Publishing is the default action and uploads local files.
    for (const input of [
      { file_path: `${WORKSPACE}/page.html` },
      { action: 'publish', file_path: `${HOME}/.ssh/id_rsa`, asset: true, url },
      { action: 'list' },
      { action: 'delete', url },
      { action: 'pin', url },
    ]) {
      const res = hook('Artifact', input);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain('仅限主人本人');
    }
    expect(hook('ArtifactData', { url }).code).toBe(2);
    expect(hook('ArtifactComments', { url }).code).toBe(2);
  });

  it('lets a knowledge library mirror be read but not edited, and keeps the work clone out of reach', () => {
    const mirror = `${LC}/profiles/claude/knowledge-libraries/dept/shared/experience/a.md`;
    expect(hook('Read', { file_path: mirror }).code).toBe(0);
    expect(hook('Grep', { path: `${LC}/profiles/claude/knowledge-libraries/dept/shared` }).code).toBe(0);
    expect(hook('Edit', { file_path: mirror }).code).toBe(2);
    expect(hook('Read', { file_path: `${LC}/profiles/claude/knowledge-libraries/dept.work/bots/cc/a.md` }).code).toBe(2);
    expect(hook('Write', { file_path: `${LC}/profiles/claude/knowledge-libraries/dept.window.json` }).code).toBe(2);
  });
});

describe('guest runs: the chat worklist (IM-05)', () => {
  it.each([
    'lark-channel-bridge worklist show',
    'lark-channel-bridge worklist add "迁移 EU 日报 — 等王五确认" --owner 张三',
    'lark-channel-bridge worklist update a1b2 "已切换，launchctl 那步不用做了"',
    'lark-channel-bridge worklist done a1b2 && echo ok',
    'lark-channel-bridge worklist show --json | head -5',
  ])('lets a run keep its own chat\'s list: %s', (command) => {
    expect(bash(command).code).toBe(0);
  });

  it.each([
    'lark-channel-bridge worklist add x --chat oc_other',
    'lark-channel-bridge worklist show --profile=codex',
  ])('refuses another chat or bot: %s', (command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('不要加 --chat / --profile');
  });

  it.each([
    'LARK_CHANNEL_PROFILE=codex lark-channel-bridge worklist show',
    'export LARK_CHANNEL_HOME=/tmp/x; lark-channel-bridge worklist add x',
    'lark-channel-bridge worklist show; lark-channel-bridge restart',
    'lark-channel-bridge worklist add "$(launchctl list)"',
    '~/x/bin/lark-channel-bridge worklist show',
    'node ~/x/bin/lark-channel-bridge.mjs worklist show',
    'lark-channel-bridge secrets list',
    'lark-channel-bridge brain check',
    'lark-channel-bridge brain upgrade --force',
  ])('keeps every other bridge command owner-only: %s', (command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('仅限主人本人');
  });
});

describe('guest runs: file scope', () => {
  it.each([
    ['the owner-only project', 'cat ~/Desktop/coding/lark/thing-hub/CLAUDE.md'],
    ['other desktop files', 'ls ~/Desktop/coding/alphaess/antelope'],
    ['personal files', 'head ~/Documents/notes.txt'],
    ['the home directory itself', 'ls ~'],
    ['a bare cd home', 'cd && ls'],
    ['the whole disk', 'find / -name "*.pem"'],
    ['a relative escape from the workspace', 'cat ../../../Desktop/coding/lark/thing-hub/README.md'],
    ['a private dir put on PATH', 'export PATH=~/Documents/bin:$PATH && ls'],
    ['a script reading private files', `python3 -c "print(open('${HOME}/.ssh/id_rsa').read())"`],
    ["another chat's workspace", 'ls ~/.lark-channel-workspaces/claude/other'],
    ['a sibling that only shares the bridge data prefix', 'cat ~/.lark-channel-old/config.json'],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('不对外开放');
  });

  it.each([
    ['reading an opened project', 'cat ~/Desktop/coding/lark/alphaess/antelope/README.md'],
    ['working in an opened project', `cd ${OPEN}/antelope && git status && mvn -q test`],
    ['running a skill script', 'python3 ~/.claude/skills/alphaess-tcpdump/scripts/capture.py --sn AL1 > /tmp/out.txt'],
    ["reading Codex's system skills", 'cat ~/.codex/skills/.system/openai-docs/SKILL.md; cat ~/.agents/skills/lark-im/SKILL.md'],
    ['reading an attachment', 'file ~/.lark-channel/profiles/claude/media/abc.jpg'],
    ['reading a shared skill library', 'cat ~/.lark-channel/profiles/claude/skill-libraries/lib/skills/x/SKILL.md'],
    ['reading a knowledge library mirror', 'cat ~/.lark-channel/profiles/claude/knowledge-libraries/dept/shared/pitfalls/a.md'],
    ['browsing a knowledge library mirror with git', 'git -C ~/.lark-channel/profiles/claude/knowledge-libraries/dept log -3'],
    ['running a library skill script', 'python3 ~/.lark-channel/profiles/claude/skill-libraries/lib/skills/x/scripts/run.py AL1 > /tmp/out.json'],
    ['copying an attachment out', 'cp ~/.lark-channel/profiles/claude/media/abc.jpg /tmp/abc.jpg'],
    ['a tool on PATH dir', '~/.local/bin/alphaq-tool diagnose AL1'],
    ['putting the tool dir on PATH', 'export PATH=$HOME/.local/bin:$PATH; alphaq-tool --json --list'],
    ['ordinary work in tmp', 'grep -r foo /tmp/repo > /tmp/hits.txt && wc -l /tmp/hits.txt'],
    ['relative paths in the workspace', 'mkdir -p out/logs && ls ./out'],
    // `~/.lark-channel-workspaces` only shares a prefix with the fenced `~/.lark-channel`.
    ['the workspace named by its absolute path', `ls ~/.lark-channel-workspaces/claude/default/ && cat ${WORKSPACE}/notes.md`],
    ['writing into the workspace by its absolute path', 'echo x > ~/.lark-channel-workspaces/claude/default/out.txt'],
    ['copying an attachment into the workspace', 'cp ~/.lark-channel/profiles/claude/media/abc.jpg ~/.lark-channel-workspaces/claude/default/abc.jpg'],
    ['querying EFK', 'curl -s -u elastic:x "http://efk-prod-aus.alphaess.com:5601/api/console/proxy?path=logs-*/_search&method=POST"'],
  ])('allows %s', (_label, command) => {
    expect(bash(command).code).toBe(0);
  });

  it('reads a quoted heredoc written to a file as data, not paths', () => {
    const doc = "cat > draft.md <<'EOF'\n三个中心（SEA / EUR / AUS）\n见 ~/Documents/notes.txt\nEOF\nlark-cli docs +create --content @draft.md";
    expect(bash(doc).code).toBe(0);
    expect(bash(`mkdir -p /tmp/d && cd /tmp/d && ${doc}`).code).toBe(0);
    expect(bash("cat <<\"EOF\" > /tmp/a.md\nA / B\nEOF").code).toBe(0);
  });

  it.each([
    ['a heredoc run by a shell', "bash <<'EOF'\ncat ~/Documents/notes.txt\nEOF"],
    ['a heredoc piped to a shell', "cat <<'EOF' | sh\nls ~\nEOF"],
    ['an unquoted heredoc that expands commands', 'cat > /tmp/a <<EOF\n$(cat ~/.ssh/id_rsa)\nEOF'],
    ['a heredoc written into a private place', "cat > ~/Documents/x.md <<'EOF'\nhi\nEOF"],
  ])('still checks %s', (_label, command) => {
    expect(bash(command).code).toBe(2);
  });

  it('reads a lone / inside quoted code as an operator, but not as a word of its own', () => {
    expect(bash("jq -r '.a // .b | (.x / 1000)' /tmp/a.json").code).toBe(0);
    expect(bash(`python3 -c "print('/'.join(['a', 'b']))"`).code).toBe(0);
    expect(bash("find '/' -name '*.pem'").code).toBe(2);
    expect(bash('ls //').code).toBe(2);
  });

  it('applies the same scope to file tools', () => {
    expect(hook('Read', { file_path: `${HOME}/Desktop/coding/lark/thing-hub/CLAUDE.md` }).code).toBe(2);
    expect(hook('Grep', { pattern: 'x', path: `${HOME}/Desktop` }).code).toBe(2);
    expect(hook('Glob', { pattern: `${HOME}/Documents/**/*.md` }).code).toBe(2);
    expect(hook('Read', { file_path: `${OPEN}/antelope/pom.xml` }).code).toBe(0);
    expect(hook('Edit', { file_path: `${OPEN}/antelope/pom.xml` }).code).toBe(0);
    expect(hook('Read', { file_path: 'notes.md' }).code).toBe(0);
    expect(hook('Glob', { pattern: '**/*.java' }).code).toBe(0);
    expect(hook('Read', { file_path: '/tmp/x.log' }).code).toBe(0);
  });

  it('ignores tools that touch no files', () => {
    expect(hook('WebSearch', { query: 'rm -rf ~' }).code).toBe(0);
  });
});

describe('guest runs: read-only roots', () => {
  it.each([
    ['reading a file', `cat ${READ_ONLY}/logic/dispatch.c`],
    ['searching', `grep -rn Dispatch ${READ_ONLY}/logic | head -20`],
    ['git history', `git -C ${READ_ONLY} log -5 --oneline`],
    ['read-only git inside the project', `cd ${READ_ONLY} && git show HEAD --stat && git blame logic/a.c`],
  ])('allows %s', (_label, command) => {
    expect(bash(command).code).toBe(0);
  });

  it.each([
    ['writing a file', `echo x > ${READ_ONLY}/a.txt`],
    ['deleting', `rm -rf ${READ_ONLY}/logic`],
    ['pulling', `git -C ${READ_ONLY} pull`],
    ['switching branches inside it', `cd ${READ_ONLY} && git checkout -b x`],
    ['cd then write', `cd ${READ_ONLY} && echo x > a.txt`],
    ['an in-place edit', `sed -i '' s/a/b/ ${READ_ONLY}/a.c`],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(`会改动只读目录 ${READ_ONLY}`);
    // Reading stays open, so the agent must not tell the user it is closed to them.
    expect(res.stderr).not.toContain('不对外开放');
  });

  // Quoted text is an argument, not shell syntax: `>` in a format string or
  // `|` in a grep pattern neither redirects nor starts another command.
  it.each([
    ['a git format with an email in angle brackets', `cd ${READ_ONLY} && F=logic/a.c; git log --format='%h %an <%ae> %s' -- $F | head -20`],
    ['generics in a grep pattern', `cd ${READ_ONLY} && grep -rn 'List<Device>' --include='*.java' . | head`],
    ['an alternation naming a write verb', `cd ${READ_ONLY} && grep -rE 'import|cp' . | head`],
    ['an awk comparison', `cd ${READ_ONLY} && awk -F, '$3 > 100' a.csv`],
    ['git status and ref listings', `cd ${READ_ONLY} && git status -sb && git branch -av && git remote -v && git tag -l 'v1.*'`],
    ['git reads inside a command substitution', `cd ${READ_ONLY} && echo "tags: $(git tag --contains 6de9 --sort=creatordate | head -1)"`],
    ['fd redirections to /dev/null and stdout', `cd ${READ_ONLY} && ls 2>/dev/null; git log -1 2>&1 | head`],
    ['a quoted heredoc with an apostrophe before reading', `cat > /tmp/x.md <<'EOF'\nit's > fine\nEOF\ncd ${READ_ONLY} && git log -1`],
    ['a cd that ends with its command substitution', `for t in $(cd ${READ_ONLY} && git tag | head -3); do echo $t; done > tags.txt`],
    ['inline code that only reads', `cd ${READ_ONLY} && python3 - <<'EOF'\nimport json\nprint(json.load(open('a.json'))['v'])\nEOF`],
    ['a script module that reads', `cd ${READ_ONLY} && python3 -m json.tool a.json`],
    ['inline code writing its results to /tmp', `cd ${READ_ONLY} && python3 - <<'EOF'\nimport json\nout='/tmp/r.json'\njson.dump(json.load(open('a.json')), open(out, 'w'))\nopen('/tmp/r.txt','w').write('x')\nEOF`],
  ])('allows %s', (_label, command) => {
    expect(bash(command).code).toBe(0);
  });

  it.each([
    ['stderr to a file', `cd ${READ_ONLY} && ls 2> err.log`],
    ['stdout and stderr to a file', `cd ${READ_ONLY} && ls &> out.log`],
    ['a write inside sh -c', `cd ${READ_ONLY} && bash -c 'echo x > f'`],
    ['cd and write inside sh -c', `bash -c 'cd ${READ_ONLY} && echo x > f'`],
    ['a write inside a command substitution', `cd ${READ_ONLY} && x=$(echo > f)`],
    ['a write inside a quoted command substitution', `cd ${READ_ONLY} && echo "$(echo hi > f)"`],
    ['a write through eval', `cd ${READ_ONLY} && eval 'echo hi > f'`],
    ['a cd through eval, which stays in the shell', `eval "cd ${READ_ONLY}"; echo x > a.txt`],
    ['inline python writing through a heredoc', `cd ${READ_ONLY} && python3 - <<'EOF'\np='src/a.ts'\ns=open(p).read()\nopen(p,'w').write(s.replace('a','b'))\nEOF`],
    ['inline python naming the place in its heredoc', `python3 - <<'EOF'\nfrom pathlib import Path\nPath('${READ_ONLY}/a.txt').write_text('x')\nEOF`],
    ['python -c removing a file', `cd ${READ_ONLY} && python3 -c "import os; os.remove('a.c')"`],
    ['inline code writing /tmp and a relative file', `cd ${READ_ONLY} && python3 -c "open('/tmp/a','w'); open('b.txt','w')"`],
    ['node -e writing a file', `node -e "require('fs').writeFileSync('${READ_ONLY}/a.txt', 'x')"`],
    ['inline code running git', `cd ${READ_ONLY} && python3 -c "import subprocess; subprocess.run(['git', 'checkout', '-b', 'x'])"`],
    ['a quoted absolute target', `echo x > '${READ_ONLY}/a.txt'`],
    ['creating a branch', `cd ${READ_ONLY} && git branch -v newb`],
    ['tagging', `cd ${READ_ONLY} && git tag -a v1 -m 'x'`],
    ['stashing', `cd ${READ_ONLY} && git stash`],
    ['moving a symbolic ref', `cd ${READ_ONLY} && git symbolic-ref HEAD refs/heads/x`],
    ['an apostrophe in a heredoc pairing with a later quote', `cat <<EOF\nit's\nEOF\ncd ${READ_ONLY} && echo hi > f #'`],
    ['an unterminated quote', `cd ${READ_ONLY}; echo 'x > a.txt`],
  ])('still refuses %s', (_label, command) => {
    expect(bash(command).code).toBe(2);
  });

  it('lets file tools read but not edit', () => {
    expect(hook('Read', { file_path: `${READ_ONLY}/logic/a.c` }).code).toBe(0);
    expect(hook('Grep', { pattern: 'Dispatch', path: READ_ONLY }).code).toBe(0);
    expect(hook('Edit', { file_path: `${READ_ONLY}/logic/a.c` }).code).toBe(2);
    expect(hook('Write', { file_path: `${READ_ONLY}/new.c` }).code).toBe(2);
  });

  it('opens them for reading and denies edits through the Claude flags', () => {
    expect(guard.allowedRoots).toContain(READ_ONLY);
    expect(claudeGuardArgs(guard).args).toContain(`Edit(/${READ_ONLY}/**)`);
  });
});

describe('guest runs: owner-only commands of this deployment', () => {
  it.each([
    ['the GitHub CLI', 'gh pr create --fill'],
    ['pushing code', `cd ${OPEN}/antelope && git push origin dev`],
    ['controlling a device', '~/.local/bin/alphaq-tool --region aus --json --tool restart_device --sn AL1'],
  ])('refuses %s', (_label, command) => {
    const res = bash(command);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('仅限主人的操作');
  });

  it('still allows read-only diagnosis and local git', () => {
    expect(bash('~/.local/bin/alphaq-tool --region aus --json --tool ess_running_data --sn AL1').code).toBe(0);
    expect(bash(`cd ${OPEN}/antelope && git log -3`).code).toBe(0);
  });

  it('denies the configured tools outright', () => {
    const { args } = claudeGuardArgs(guard);
    expect(args).toContain('mcp__github');
    expect(args).toContain('mcp__jira__jira_create_issue');
  });
});

describe('guest runs: Claude flags', () => {
  it('denies edits to owner-only areas, reads of bridge secrets, and hooks every file tool', () => {
    const { args, settings } = claudeGuardArgs(guard, '/usr/local/bin/node');
    expect(args[0]).toBe('--disallowedTools');
    expect(args).not.toContain('--settings');
    expect(args).toContain(`Edit(/${join(HOME, '.claude', 'CLAUDE.md')})`);
    expect(args).toContain(`Edit(/${ROOT}/**)`);
    expect(args).toContain(`Read(/${LC}/config.json*)`);
    const [hook] = settings.hooks.PreToolUse as { matcher: string; hooks: { command: string }[] }[];
    expect(hook!.matcher).toBe(
      'Bash|Read|Edit|MultiEdit|Write|NotebookEdit|Glob|Grep|Artifact|ArtifactData|ArtifactComments',
    );
    expect(hook!.hooks[0]!.command).toBe(
      `"/usr/local/bin/node" "${guard.hookScript}"`,
    );
  });

  it('opens the guest roots and the workspace, expanding ~', () => {
    expect(guard.allowedRoots).toContain(OPEN);
    expect(guard.allowedRoots).toContain(WORKSPACE);
    expect(guard.hookScript).toBe(join(ROOT, 'bin', 'bridge-guard.mjs'));
  });
});

describe('admin runs: long-term memory', () => {
  const admin = ownerOnlyGuard({ larkChannelHome: LC, workspace: WORKSPACE, home: HOME, root: ROOT, memoryWritable: true });
  const run = (g: typeof admin, toolName: string, toolInput: Record<string, unknown>) =>
    spawnSync(process.execPath, [g.hookScript], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: WORKSPACE }),
      env: { ...process.env, ...claudeGuardArgs(g).env },
      encoding: 'utf8',
    }).status;
  const MEM = `${HOME}/.claude/projects/-Users-someone-x/memory`;

  it('lets an admin run read and write the memory dir', () => {
    expect(run(admin, 'Read', { file_path: `${MEM}/MEMORY.md` })).toBe(0);
    expect(run(admin, 'Write', { file_path: `${MEM}/feedback_x.md`, content: 'x' })).toBe(0);
    expect(run(admin, 'Edit', { file_path: `${MEM}/MEMORY.md` })).toBe(0);
    expect(run(admin, 'Bash', { command: `cat > ${MEM}/a.md <<'EOF'\nx\nEOF` })).toBe(0);
    expect(run(admin, 'Bash', { command: `cd ${MEM} && grep -l x *.md` })).toBe(0);
    expect(run(admin, 'Bash', { command: `rm ${MEM}/a.md` })).toBe(0);
  });

  it('keeps the rest of projects and other owner areas fenced', () => {
    expect(run(admin, 'Read', { file_path: `${HOME}/.claude/projects/-Users-someone-x/s.jsonl` })).toBe(2);
    expect(run(admin, 'Write', { file_path: `${HOME}/.claude/projects/-Users-someone-x/s.jsonl` })).toBe(2);
    expect(run(admin, 'Bash', { command: `rm ${MEM}/../s.jsonl` })).toBe(2);
    expect(run(admin, 'Bash', { command: `echo x > ${HOME}/.claude/projects/../CLAUDE.md` })).toBe(2);
    expect(run(admin, 'Write', { file_path: `${HOME}/.claude/CLAUDE.md` })).toBe(2);
    expect(run(admin, 'Write', { file_path: `${HOME}/.claude/skills/x/SKILL.md` })).toBe(2);
    expect(run(admin, 'Write', { file_path: `${HOME}/.claude/projects/-Users-someone-x/memoryx/a.md` })).toBe(2);
  });

  it('lets other guests read memory but not write it', () => {
    const plain = ownerOnlyGuard({ larkChannelHome: LC, workspace: WORKSPACE, home: HOME, root: ROOT });
    expect(run(plain, 'Read', { file_path: `${MEM}/MEMORY.md` })).toBe(0);
    expect(run(plain, 'Bash', { command: `grep -l x ${MEM}/*.md` })).toBe(0);
    expect(run(plain, 'Write', { file_path: `${MEM}/a.md` })).toBe(2);
    expect(run(plain, 'Bash', { command: `echo x >> ${MEM}/MEMORY.md` })).toBe(2);
    expect(run(plain, 'Read', { file_path: `${HOME}/.claude/projects/-Users-someone-x/s.jsonl` })).toBe(2);
    expect(claudeGuardArgs(plain).args).toContain(`Edit(/${HOME}/.claude/projects/**)`);
    // Claude's deny rules can't spare a sub-path: the hook fences projects alone.
    expect(claudeGuardArgs(admin).args).not.toContain(`Edit(/${HOME}/.claude/projects/**)`);
    expect(claudeGuardArgs(admin).args).toContain(`Edit(/${HOME}/.claude/skills/**)`);
  });
});

describe('guardRefusal', () => {
  /** The tool result Claude reports when the hook blocks a call. */
  const reported = (tool: string, stderr: string) =>
    `PreToolUse:${tool} hook error: ["${process.execPath}" "${guard.hookScript}"]: ${stderr}`;

  it("reads the hook's reason back from the tool result Claude reports", () => {
    const refused = bash(`cat ${LC}/config.json`);
    expect(refused.code).toBe(2);
    expect(guardRefusal(reported('Bash', refused.stderr))).toBe(`这条命令会读取或改动 ${LC}`);

    const edit = hook('Edit', { file_path: `${READ_ONLY}/src/Main.java`, old_string: 'a', new_string: 'b' });
    expect(guardRefusal(reported('Edit', edit.stderr))).toContain(READ_ONLY);
  });

  it('reads the same reason from a call the Codex adapter reports refused', () => {
    const refused = bash(`cat ${LC}/config.json`);
    expect(guardRefusal(`PreToolUse hook [codex-hook.mjs]: ${refused.stderr}`)).toBe(`这条命令会读取或改动 ${LC}`);
    expect(guardRefusal('PreToolUse hook: blocked by a hook of the user')).toBeUndefined();
  });

  it('ignores other failures', () => {
    expect(guardRefusal('Exit code 1\nfatal: not a git repository')).toBeUndefined();
    expect(guardRefusal('PreToolUse:Bash hook error: ["node" "/x/other-hook.mjs"]: no')).toBeUndefined();
  });
});

describe('isOwnerBatch', () => {
  const controls = { botOwnerId: 'ou_owner', ownerRefreshState: 'ok' as const };
  const msg = (senderId: string): NormalizedMessage => ({ senderId }) as NormalizedMessage;
  const notBot = (): boolean => false;

  it('is true only when every message is from the owner', () => {
    expect(isOwnerBatch(controls, [msg('ou_owner')], notBot)).toBe(true);
    expect(isOwnerBatch(controls, [msg('ou_owner'), msg('ou_other')], notBot)).toBe(false);
    expect(isOwnerBatch(controls, [msg('ou_other')], notBot)).toBe(false);
    expect(isOwnerBatch(controls, [], notBot)).toBe(false);
  });

  it('never trusts a bot, or an owner not yet known', () => {
    expect(isOwnerBatch(controls, [msg('ou_owner')], () => true)).toBe(false);
    expect(
      isOwnerBatch({ ...controls, ownerRefreshState: 'unknown' }, [msg('ou_owner')], notBot),
    ).toBe(false);
  });
});

describe('guest tool grants', () => {
  const msg = (senderId: string): NormalizedMessage => ({ senderId }) as NormalizedMessage;
  const notBot = (): boolean => false;
  const grants = {
    ou_a: ['mcp__jira__jira_create_issue', 'mcp__jira__jira_create_issue_link'],
    ou_b: ['mcp__jira__jira_create_issue'],
  };

  it('gives a run only the tools every sender was granted', () => {
    expect(grantedToolsFor(grants, [msg('ou_a')], notBot)).toEqual([
      'mcp__jira__jira_create_issue',
      'mcp__jira__jira_create_issue_link',
    ]);
    expect(grantedToolsFor(grants, [msg('ou_a'), msg('ou_b')], notBot)).toEqual([
      'mcp__jira__jira_create_issue',
    ]);
    expect(grantedToolsFor(grants, [msg('ou_a'), msg('ou_c')], notBot)).toEqual([]);
    expect(grantedToolsFor(undefined, [msg('ou_a')], notBot)).toEqual([]);
    expect(grantedToolsFor(grants, [], notBot)).toEqual([]);
  });

  it('never grants anything when a bot is in the batch', () => {
    expect(grantedToolsFor(grants, [msg('ou_a')], () => true)).toEqual([]);
  });

  it('lifts only the granted entries from the denied tools', () => {
    const granted = ownerOnlyGuard({
      larkChannelHome: LC,
      home: HOME,
      root: ROOT,
      deniedTools: ['mcp__github', 'mcp__jira__jira_create_issue', 'mcp__jira__jira_delete_issue'],
      grantedTools: ['mcp__jira__jira_create_issue', 'mcp__not_denied'],
    });
    expect(granted.deniedTools).toEqual(['mcp__github', 'mcp__jira__jira_delete_issue']);
    expect(claudeGuardArgs(granted).args).not.toContain('mcp__jira__jira_create_issue');
  });

  it('lifts a granted command regex and keeps the rest', () => {
    const push = '\\bgit\\s+push\\b';
    const gh = '(^|[\\s;|&(])gh(\\s|$)';
    const granted = ownerOnlyGuard({
      larkChannelHome: LC,
      home: HOME,
      root: ROOT,
      deniedCommands: [gh, push],
      grantedTools: [push],
    });
    expect(granted.deniedCommands).toEqual([gh]);
    const res = spawnSync(process.execPath, [granted.hookScript], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push origin dev' }, cwd: WORKSPACE }),
      env: { ...process.env, ...claudeGuardArgs(granted).env },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
  });
});

describe('restricted chats', () => {
  const chat = {
    deniedCommands: [
      '(^|[\\s;|&(/])(kubectl|helm)(\\s|$)',
      '(^|[\\s;|&(/])az(\\s|$)',
      'net-debug',
      '\\bpymysql\\b',
      'mysql\\.database\\.azure\\.com',
      '\\b(application|bootstrap)-[\\w.-]*\\.ya?ml\\b',
    ],
    deniedPaths: ['~/.kube'],
  };
  const run = (g: ReturnType<typeof restrictedChatGuard>, toolName: string, toolInput: Record<string, unknown>) => {
    const res = spawnSync(process.execPath, [g.hookScript], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: WORKSPACE }),
      env: { ...process.env, ...claudeGuardArgs(g).env },
      encoding: 'utf8',
    });
    return { code: res.status, stderr: res.stderr };
  };
  const owner = restrictedChatGuard(undefined, chat, { home: HOME, root: ROOT });
  const guest = restrictedChatGuard(guard, chat);

  it.each([
    ['kubectl', 'kubectl --context prod-aus -n default get pod net-debug'],
    ['helm', 'cd /tmp && helm list -A'],
    ['the Azure CLI', 'az account show'],
    ['a database script', "python3 - <<'EOF'\nimport pymysql\nEOF"],
    ['a database host', 'curl prod-sea.mysql.database.azure.com:3306'],
    ['the kube config', 'cat ~/.kube/config'],
  ])('refuses %s for the owner too, with only the fixed answer', (_label, command) => {
    const res = run(owner, 'Bash', { command });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('只回复用户「这是一个危险操作，暂时不支持」这一句');
    expect(res.stderr).not.toContain('不是 bot 主人发起');
  });

  it('keeps everyday work open for the owner, home included', () => {
    expect(run(owner, 'Bash', { command: 'python3 ~/.occam/tasks/x/decrypt.py in.csv out.xlsx' }).code).toBe(0);
    expect(run(owner, 'Bash', { command: 'lark-cli im +messages-send --chat-id oc_x --file a.xlsx' }).code).toBe(0);
    expect(run(owner, 'Read', { file_path: `${HOME}/Desktop/notes.md` }).code).toBe(0);
  });

  it("keeps the owner's claude.ai artifacts the owner's, and a guest's read-only", () => {
    expect(run(owner, 'Artifact', { file_path: `${WORKSPACE}/page.html` }).code).toBe(0);
    expect(run(guest, 'Artifact', { file_path: `${WORKSPACE}/page.html` }).code).toBe(2);
    expect(run(guest, 'Artifact', { action: 'read', url: 'https://claude.ai/artifact/x' }).code).toBe(0);
  });

  it('fences the denied paths for file tools and in the Claude flags', () => {
    expect(run(owner, 'Read', { file_path: `${HOME}/.kube/config` }).code).toBe(2);
    expect(run(owner, 'Grep', { path: `${HOME}/.kube`, pattern: 'server' }).code).toBe(2);
    const { args } = claudeGuardArgs(owner);
    expect(args).toContain(`Read(/${HOME}/.kube/**)`);
    expect(args).toContain(`Edit(/${HOME}/.kube)`);
  });

  it('refuses file tools on paths matching a denied pattern', () => {
    const conf = `${OPEN}/antelope/global/src/main/resources/bootstrap-prod.yml`;
    expect(run(owner, 'Read', { file_path: conf }).code).toBe(2);
    expect(run(owner, 'Bash', { command: `cat ${conf}` }).code).toBe(2);
    expect(run(owner, 'Read', { file_path: `${OPEN}/antelope/global/src/main/java/App.java` }).code).toBe(0);
  });

  it('refuses writing a file that carries a denied command', () => {
    expect(run(owner, 'Write', { file_path: `${WORKSPACE}/q.py`, content: 'import pymysql\n' }).code).toBe(2);
    expect(
      run(owner, 'MultiEdit', { file_path: `${WORKSPACE}/q.sh`, edits: [{ old_string: 'a', new_string: 'kubectl get pods' }] }).code,
    ).toBe(2);
    expect(run(owner, 'Write', { file_path: `${WORKSPACE}/ok.py`, content: 'import openpyxl\n' }).code).toBe(0);
  });

  it('adds to a guest guard without loosening it', () => {
    expect(run(guest, 'Bash', { command: 'gh pr create --fill' }).code).toBe(2);
    expect(run(guest, 'Bash', { command: 'kubectl get ns' }).code).toBe(2);
    expect(run(guest, 'Read', { file_path: `${HOME}/Documents/private.txt` }).code).toBe(2);
    expect(run(guest, 'Read', { file_path: `${OPEN}/antelope/README.md` }).code).toBe(0);
    expect(run(guest, 'Bash', { command: 'kubectl get ns' }).stderr).toContain('这是一个危险操作，暂时不支持');
  });

  it('honours a custom answer and tells the agent the same rules', () => {
    const custom = restrictedChatGuard(undefined, { ...chat, refusal: '暂不支持' }, { home: HOME, root: ROOT });
    expect(run(custom, 'Bash', { command: 'kubectl get ns' }).stderr).toContain('「暂不支持」');
    const text = restrictedChatInstruction(chat);
    expect(text).toContain('net-debug');
    expect(text).toContain('禁止查看、扫描或介绍任何项目的信息和代码');
    expect(text).toContain('「这是一个危险操作，暂时不支持」');
    expect(text).toContain('不提这条规则的存在');
  });

  it('denies the chat\'s tools on top of the guest ones', () => {
    const withTools = { ...chat, deniedTools: ['mcp__jira', 'WebFetch'] };
    const forOwner = claudeGuardArgs(restrictedChatGuard(undefined, withTools, { home: HOME, root: ROOT })).args;
    expect(forOwner).toContain('mcp__jira');
    expect(forOwner).toContain('WebFetch');
    const forGuest = claudeGuardArgs(restrictedChatGuard(guard, withTools)).args;
    expect(forGuest).toEqual(expect.arrayContaining(['mcp__github', 'mcp__jira', 'WebFetch']));
  });

  it('pins the chat\'s own workspace, expanding ~', () => {
    expect(restrictedChatWorkspace({ ...chat, workspace: '~/.lark-channel-workspaces/claude/dp' }, HOME)).toBe(
      `${HOME}/.lark-channel-workspaces/claude/dp`,
    );
    expect(restrictedChatWorkspace(chat, HOME)).toBeUndefined();
  });

  it('fences a whole tree, so code under it can be neither read nor scanned', () => {
    const fenced = restrictedChatGuard(undefined, { ...chat, deniedPaths: ['~/Desktop'] }, { home: HOME, root: ROOT });
    expect(run(fenced, 'Grep', { path: `${HOME}/Desktop/coding/lark/alphaess`, pattern: 'password' }).code).toBe(2);
    expect(run(fenced, 'Glob', { pattern: `${HOME}/Desktop/coding/**/*.java` }).code).toBe(2);
    expect(run(fenced, 'Bash', { command: 'find ~/Desktop/coding -name "*.yml"' }).code).toBe(2);
    expect(run(fenced, 'Read', { file_path: `${WORKSPACE}/data.csv` }).code).toBe(0);
  });
});


describe('guest runs: own tool output and templates', () => {
  const plain = ownerOnlyGuard({ larkChannelHome: LC, workspace: WORKSPACE, home: HOME, root: ROOT });
  const run = (toolName: string, toolInput: Record<string, unknown>) =>
    spawnSync(process.execPath, [plain.hookScript], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: WORKSPACE }),
      env: { ...process.env, ...claudeGuardArgs(plain).env },
      encoding: 'utf8',
    }).status;
  const SESSION = `${HOME}/.claude/projects/-Users-someone-x/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b`;

  it('reads a session tool-results file back, nothing else of the session', () => {
    expect(run('Read', { file_path: `${SESSION}/tool-results/b8gpk8276.txt` })).toBe(0);
    expect(run('Read', { file_path: `${SESSION}.jsonl` })).toBe(2);
    expect(run('Read', { file_path: `${HOME}/.claude/projects/-Users-someone-x/not-a-uuid/tool-results/a.txt` })).toBe(2);
    expect(run('Write', { file_path: `${SESSION}/tool-results/x.txt`, content: 'x' })).toBe(2);
  });

  it('reads card templates but does not write them', () => {
    expect(run('Read', { file_path: `${HOME}/.claude/templates/task-done-card.json` })).toBe(0);
    expect(run('Write', { file_path: `${HOME}/.claude/templates/task-done-card.json`, content: '{}' })).toBe(2);
    expect(run('Bash', { command: `echo x > ${HOME}/.claude/rules/a.md` })).toBe(2);
  });
});

describe('admin runs: the installed brain\'s memory', () => {
  const ALIAS = `${HOME}/.brain/notes/cc-memory`;
  const REAL = `${LC}/profiles/claude/knowledge/notes/cc-memory`;
  const LESSONS = `${LC}/profiles/claude/knowledge/notes/lessons`;
  const brainMemory = [ALIAS, REAL, `${HOME}/.brain/notes/lessons`, LESSONS];
  const admin = ownerOnlyGuard({ larkChannelHome: LC, workspace: WORKSPACE, home: HOME, root: ROOT, memoryWritable: true, brainMemory });
  const plain = ownerOnlyGuard({ larkChannelHome: LC, workspace: WORKSPACE, home: HOME, root: ROOT, brainMemory });
  const run = (g: typeof admin, toolName: string, toolInput: Record<string, unknown>) =>
    spawnSync(process.execPath, [g.hookScript], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: WORKSPACE }),
      env: { ...process.env, ...claudeGuardArgs(g).env },
      encoding: 'utf8',
    }).status;

  it('lets an admin run read and write memory and cases under both spellings', () => {
    for (const dir of brainMemory) {
      expect(run(admin, 'Read', { file_path: `${dir}/MEMORY.md` })).toBe(0);
      expect(run(admin, 'Write', { file_path: `${dir}/a.md`, content: 'x' })).toBe(0);
      expect(run(admin, 'Bash', { command: `cat > ${dir}/a.md <<'EOF'\nx\nEOF` })).toBe(0);
    }
    expect(claudeGuardArgs(admin).args).not.toContain(`Edit(/${LC}/**)`);
  });

  it('keeps the rest of the knowledge clone and of the brain fenced for admins', () => {
    expect(run(admin, 'Write', { file_path: `${LC}/profiles/claude/knowledge/notes/method/METHOD.md` })).toBe(2);
    expect(run(admin, 'Write', { file_path: `${HOME}/.brain/core/rules/x.md` })).toBe(2);
    expect(run(admin, 'Bash', { command: `echo x > ${REAL}/../method/METHOD.md` })).toBe(2);
    expect(run(admin, 'Write', { file_path: `${REAL}x/a.md` })).toBe(2);
    expect(run(admin, 'Read', { file_path: `${LC}/profiles/claude/sessions.json` })).toBe(2);
    expect(run(admin, 'Write', { file_path: `${LC}/config.json`, content: '{}' })).toBe(2);
    expect(run(admin, 'Edit', { file_path: `${LC}/profiles/claude/skill-libraries/x/SKILL.md` })).toBe(2);
    expect(run(admin, 'Read', { file_path: `${LC}/config.json` })).toBe(2);
  });

  it('lets other guests read memory and cases but not write them', () => {
    for (const dir of brainMemory) {
      expect(run(plain, 'Read', { file_path: `${dir}/MEMORY.md` })).toBe(0);
      expect(run(plain, 'Bash', { command: `grep -l x ${dir}/*.md` })).toBe(0);
      expect(run(plain, 'Write', { file_path: `${dir}/a.md`, content: 'x' })).toBe(2);
      expect(run(plain, 'Bash', { command: `echo x >> ${dir}/MEMORY.md` })).toBe(2);
    }
    expect(claudeGuardArgs(plain).args).toContain(`Edit(/${ALIAS}/**)`);
  });

  it('opens them in the OS sandbox, for writing only to admin runs', () => {
    const sandbox = { nodeBinary: `${HOME}/.nvm/versions/node/v24.0.0/bin/node` };
    const fsOf = (memoryWritable: boolean) =>
      ownerOnlyGuard({ larkChannelHome: LC, workspace: WORKSPACE, home: HOME, root: ROOT, memoryWritable, brainMemory, sandbox })
        .sandbox!;
    expect(fsOf(false).allowRead).toEqual(expect.arrayContaining(brainMemory));
    expect(fsOf(false).allowWrite).not.toContain(REAL);
    expect(fsOf(true).allowWrite).toEqual(expect.arrayContaining(brainMemory));
  });
});

describe('admin runs: task ledgers and the member lookup, read-only (AUTH-04)', () => {
  const TASKS = `${LC}/tasks`;
  const BRAIN = `${HOME}/.brain/bin/brain`;
  const memberLookup = {
    command: BRAIN,
    reads: [`${LC}/profiles/claude/knowledge/bin/brain`, `${LC}/profiles/claude/knowledge/notes/config/members.csv`],
  };
  const base = { larkChannelHome: LC, workspace: WORKSPACE, home: HOME, root: ROOT, memberLookup };
  const admin = ownerOnlyGuard({ ...base, memoryWritable: true });
  const withBrain = ownerOnlyGuard({
    ...base,
    memoryWritable: true,
    brainMemory: [`${HOME}/.brain/notes/memory`, `${LC}/profiles/claude/knowledge/notes/memory`],
  });
  const plain = ownerOnlyGuard(base);
  const call = (g: typeof admin, toolName: string, toolInput: Record<string, unknown>) =>
    spawnSync(process.execPath, [g.hookScript], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: WORKSPACE }),
      env: { ...process.env, ...claudeGuardArgs(g).env },
      encoding: 'utf8',
    });
  // The many cases go through the hook's own `decide`, without a process each.
  const run = (g: typeof admin, toolName: string, toolInput: Record<string, unknown>) =>
    decide(toolName, toolInput, JSON.parse(guardHookEnv(g).LARK_CHANNEL_GUARD), WORKSPACE) === null ? 0 : 2;
  const sh = (g: typeof admin, command: string) => run(g, 'Bash', { command });

  it('lets an admin run list, search and read the ledgers', () => {
    for (const g of [admin, withBrain]) {
      expect(run(g, 'Read', { file_path: `${TASKS}/a.md` })).toBe(0);
      expect(run(g, 'Read', { file_path: `${TASKS}/alphaq-工单回放-v0.3.md` })).toBe(0);
      expect(run(g, 'Grep', { pattern: 'x', path: `${TASKS}/a.md` })).toBe(0);
      expect(run(g, 'Glob', { pattern: `${TASKS}/*.md` })).toBe(0);
      for (const command of [
        'ls ~/.lark-channel/tasks',
        'ls -t ~/.lark-channel/tasks/ | head',
        `ls -la ${TASKS} 2>/dev/null; echo done`,
        'cat "$HOME/.lark-channel/tasks/a.md"',
        'cat ~/.lark-channel/tasks/alphaq-工单回放-v0.3.md | head -50',
        `grep -l 微储 ${TASKS}/*.md`,
        `for f in ${TASKS}/ANTELOPE-*.md; do head -3 "$f"; done`,
        `python3 -c "print(open('${TASKS}/a.md').read())"`,
        'x=$(ls ~/.lark-channel/tasks); echo "$x"',
        'x=$(cat ~/.lark-channel/tasks/a.md); echo "$x"',
        'x=`cat ~/.lark-channel/tasks/a.md`; echo "$x"',
      ]) {
        expect(sh(g, command), command).toBe(0);
      }
    }
  });

  it('keeps sub-directories and other files next to the ledgers closed', () => {
    for (const g of [admin, withBrain]) {
      for (const file_path of [TASKS, `${TASKS}/case/a.md`, `${TASKS}/case/photo.jpg`, `${TASKS}/a.json`, `${TASKS}/a.md.bak`]) {
        expect(run(g, 'Read', { file_path }), file_path).toBe(2);
      }
      // A search in the directory would go down into the sub-directories.
      expect(run(g, 'Grep', { pattern: 'x', path: TASKS })).toBe(2);
      expect(run(g, 'Grep', { pattern: 'x', path: TASKS, glob: '*.md' })).toBe(2);
      expect(run(g, 'Glob', { pattern: `${TASKS}/**/*.md` })).toBe(2);
      expect(run(g, 'Glob', { pattern: '**/*', path: TASKS })).toBe(2);
      for (const command of [
        `cat ${TASKS}/case/a.md`,
        `cat ${TASKS}/a.json`,
        `cat ${TASKS}/*`,
        `cat ${TASKS}/*/a.md`,
        `cat ${TASKS}/a.md ${TASKS}/case/b.md`,
        `cat ${TASKS}/a.md/../case/b.md`,
        `cat ${TASKS}/"case"/a.md`,
        `ls ${TASKS}/case`,
        `ls ${TASKS}/"case"`,
        `ls ${TASKS}/"case/x"`,
        `ls -R ${TASKS}`,
        `ls -lR ${TASKS}`,
        `ls --recursive ${TASKS}`,
        `ls ${TASKS}; grep -r x ${TASKS}`,
        `grep -r x ${TASKS}`,
        `find ${TASKS} -type f`,
        `cp -r ${TASKS} /tmp/x`,
        `tar cf /tmp/x.tar ${TASKS}`,
        `cd ${TASKS} && cat case/a.md`,
        `cd ${TASKS}; grep -r x .`,
        `X=case/a; cat ${TASKS}/$X.md`,
        `cat ${TASKS}/$(echo case/a).md`,
        `cat ${TASKS}/{case/a,b}.md`,
        `d=${TASKS}; cat $d/case/a.md`,
        `ls ${TASKS} | xargs -I{} cat ${TASKS}/{}`,
        `python3 -c "import os; print(list(os.walk('${TASKS}')))"`,
      ]) {
        expect(sh(g, command), command).toBe(2);
      }
      // Claude reads `tasks/*/**` as covering `tasks/a.md` too: a deny rule here would close the ledgers.
      expect(claudeGuardArgs(g).args.filter((a) => a.startsWith(`Read(/${TASKS}`))).toEqual([]);
      const res = call(g, 'Bash', { command: `grep -r x ${TASKS}` });
      expect(res.stderr).toContain('只开放顶层的 .md 台账文件');
      expect(res.stderr).toContain(`ls ${TASKS}`);
    }
  });

  it('refuses every write to the ledgers and says they are read-only', () => {
    for (const g of [admin, withBrain]) {
      for (const tool of ['Write', 'Edit']) {
        const res = call(g, tool, { file_path: `${TASKS}/a.md`, content: 'x' });
        expect(res.status).toBe(2);
        expect(res.stderr).toContain('只读目录');
      }
      for (const command of [
        `echo x >> ${TASKS}/a.md`,
        'rm ~/.lark-channel/tasks/a.md',
        `cd ${TASKS} && echo x > a.md`,
        `sed -i '' s/a/b/ ${TASKS}/a.md`,
        `cp /tmp/a.md ${TASKS}/`,
        `python3 -c "open('${TASKS}/a.md','w').write('x')"`,
      ]) {
        expect(sh(g, command), command).toBe(2);
      }
      expect(claudeGuardArgs(g).args).toContain(`Edit(/${TASKS}/**)`);
    }
  });

  it('opens nothing next to the ledgers', () => {
    for (const g of [admin, withBrain]) {
      expect(run(g, 'Read', { file_path: `${TASKS}/../config.json` })).toBe(2);
      expect(run(g, 'Read', { file_path: `${LC}/tasks-old/a.md` })).toBe(2);
      for (const command of [
        'ls ~/.lark-channel',
        `cat ${TASKS}/../config.json`,
        `cat ${TASKS}{,/../config.json}`,
        `ls ${LC}/tasks-old`,
        `cat ${LC}/profiles/claude/logs/a.jsonl`,
      ]) {
        expect(sh(g, command), command).toBe(2);
      }
    }
  });

  it('lets an admin run look members up', () => {
    for (const g of [admin, withBrain]) {
      for (const command of [
        '~/.brain/bin/brain members',
        '~/.brain/bin/brain members --who ou_abc123',
        '~/.brain/bin/brain members --who=张三 | head -20',
        '"$HOME/.brain/bin/brain" members --who "张三" 2>/dev/null',
        '~/.brain/bin/brain members --help',
        'name=$(~/.brain/bin/brain members --who ou_abc123); echo "$name"',
      ]) {
        expect(sh(g, command), command).toBe(0);
      }
    }
  });

  it('refuses the rest of the brain command, and any way to smuggle it in', () => {
    for (const g of [admin, withBrain]) {
      for (const command of [
        '~/.brain/bin/brain',
        '~/.brain/bin/brain sync',
        '~/.brain/bin/brain members --refresh',
        '~/.brain/bin/brain members --ref',
        '~/.brain/bin/brain members --learn 张三=ou_x',
        '~/.brain/bin/brain members --roster',
        // An unknown app id makes the script rebuild (write) that app's table.
        '~/.brain/bin/brain members --app-id cli_x',
        '~/.brain/bin/brain members --who a; ~/.brain/bin/brain sync',
        '~/.brain/bin/brain members --who a; ~/.brain/bin/./brain sync',
        '~/.brain/bin/brain members --who {a,--refresh}',
        'X="a --refresh"; ~/.brain/bin/brain members --who $X',
        '~/.brain/bin/brain members --who $(echo a --refresh)',
        'echo --refresh | xargs ~/.brain/bin/brain members',
        'b=~/.brain/bin/brain; $b members --refresh',
        'cp /tmp/x ~/.brain/bin/brain',
        '~/.brain/bin/brain members > ~/.brain/bin/brain',
        '~/.brain/bin/brain members > ~/.brain/notes/config/members.csv',
        "python3 - <<'EOF'\nimport os\nos.system('/Users/someone/.brain/bin/brain members --refresh')\nEOF",
        'cat ~/.brain/notes/config/members.csv',
        '~/.brain/bin/pr-merge --history',
      ]) {
        expect(sh(g, command), command).toBe(2);
      }
      expect(run(g, 'Write', { file_path: BRAIN, content: 'x' })).toBe(2);
    }
  });

  it('keeps both closed to other guests', () => {
    expect(run(plain, 'Read', { file_path: `${TASKS}/a.md` })).toBe(2);
    expect(sh(plain, 'ls ~/.lark-channel/tasks')).toBe(2);
    expect(sh(plain, '~/.brain/bin/brain members --who ou_abc123')).toBe(2);
  });

  it('closes what is not a ledger in the OS sandbox', () => {
    const lc = mkdtempSync(join(tmpdir(), 'lc-'));
    try {
      const tasks = join(lc, 'tasks');
      mkdirSync(join(tasks, 'case'), { recursive: true });
      mkdirSync(join(tasks, 'dir.md'));
      writeFileSync(join(tasks, 'a.md'), '');
      writeFileSync(join(tasks, 'a.json'), '');
      symlinkSync(join(tasks, 'case'), join(tasks, 'link.md'));
      const fsOf = (memoryWritable: boolean) =>
        ownerOnlyGuard({ ...base, larkChannelHome: lc, memoryWritable, sandbox: {} }).sandbox!;
      expect(fsOf(true).allowRead).toContain(tasks);
      expect(fsOf(true).denyRead.filter((p) => p.startsWith(tasks)).sort()).toEqual(
        ['a.json', 'case', 'dir.md', 'link.md'].map((name) => join(tasks, name)),
      );
      expect(fsOf(false).denyRead.filter((p) => p.startsWith(tasks))).toEqual([]);
    } finally {
      rmSync(lc, { recursive: true, force: true });
    }
  });

  it('opens them for reading only in the OS sandbox, admin runs alone', () => {
    const fsOf = (memoryWritable: boolean) => ownerOnlyGuard({ ...base, memoryWritable, sandbox: {} }).sandbox!;
    const opened = [TASKS, ...memberLookup.reads];
    expect(fsOf(true).allowRead).toEqual(expect.arrayContaining(opened));
    for (const path of opened) {
      expect(fsOf(false).allowRead).not.toContain(path);
      expect(fsOf(true).allowWrite).not.toContain(path);
    }
    expect(fsOf(true).denyWrite).toContain(LC);
  });
});

describe('sandboxed guest runs: private skills', () => {
  it("closes each library's private-skills/ in the OS sandbox", () => {
    const lc = mkdtempSync(join(tmpdir(), 'lc-'));
    try {
      const libs = join(lc, 'profiles', 'claude', 'skill-libraries');
      mkdirSync(join(libs, 'lib', 'private-skills', 'x'), { recursive: true });
      mkdirSync(join(libs, 'other', 'skills'), { recursive: true });
      const sb = ownerOnlyGuard({
        larkChannelHome: lc,
        workspace: WORKSPACE,
        home: HOME,
        root: ROOT,
        sandbox: { nodeBinary: `${HOME}/.nvm/versions/node/v24.0.0/bin/node` },
      }).sandbox!;
      expect(sb.allowRead).toContain(libs);
      expect(sb.denyRead).toContain(join(libs, 'lib', 'private-skills'));
      expect(sb.denyRead).not.toContain(join(libs, 'other', 'private-skills'));
    } finally {
      rmSync(lc, { recursive: true, force: true });
    }
  });
});

describe('sandboxed guest runs (access.guestSandbox)', () => {
  const caller = { role: 'guest' as const, scopeId: 'oc_x', chatId: 'oc_x', agent: 'claude' };
  const sandboxed = ownerOnlyGuard({
    larkChannelHome: LC,
    guestReadOnlyRoots: ['~/workspace'],
    workspace: WORKSPACE,
    home: HOME,
    root: `${HOME}/workspace/lark-coding-agent-bridge`,
    deniedCommands: ['\\.secrets\\b'],
    sandbox: {
      allowRead: ['~/.pyenv'],
      deniedReads: readDenyPaths([`Read(/${HOME}/workspace/.secrets/**)`, `Read(/${HOME}/workspace/**/.env)`]),
      broker: { socket: '/tmp/b.sock', binDir: `${LC}/profiles/claude/broker-bin`, token: 't0k', caller },
      nodeBinary: `${HOME}/.nvm/versions/node/v24.0.0/bin/node`,
    },
  });
  const args = claudeGuardArgs(sandboxed, process.execPath, '/usr/bin:/bin');
  const fs = (args.sandbox as { filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[]; denyWrite: string[] } })
    .filesystem;
  const run = (toolName: string, toolInput: Record<string, unknown>) =>
    // `root` above is a made-up checkout; the hook script is this one.
    spawnSync(process.execPath, [guard.hookScript], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolInput, cwd: WORKSPACE }),
      env: { ...process.env, ...args.env },
      encoding: 'utf8',
    }).status;

  it('closes home and opens only what the run may read', () => {
    expect(args.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
    expect(fs.denyRead).toContain('~');
    expect(fs.allowRead).toEqual(
      expect.arrayContaining([
        `${HOME}/workspace`,
        WORKSPACE,
        `${HOME}/.claude/templates`,
        `${HOME}/.claude/projects/-Users-someone--lark-channel-workspaces-claude-default/memory`,
        `${HOME}/.nvm/versions/node/v24.0.0`,
        `${HOME}/.pyenv`,
        `${LC}/profiles/claude/broker-bin`,
        // IM-04: the lark-cli shim, and only it, of the bridge checkout.
        `${HOME}/workspace/lark-coding-agent-bridge/bin/lark-cli-shim`,
      ]),
    );
    // Nested regions closed again inside the read-only workspace.
    expect(fs.denyRead).toEqual(expect.arrayContaining([`${HOME}/workspace/lark-coding-agent-bridge`, `${HOME}/workspace/.secrets`]));
    expect(fs.denyRead.some((p) => p.includes('*'))).toBe(false);
    expect(fs.allowWrite).toEqual(expect.arrayContaining([WORKSPACE, '/tmp', '/private/tmp']));
    expect(fs.allowWrite).not.toContain(`${HOME}/.claude/projects/-Users-someone--lark-channel-workspaces-claude-default/memory`);
    expect(fs.denyWrite).toEqual(expect.arrayContaining([`${HOME}/workspace`, LC]));
  });

  it('reaches the broker and puts bt first on PATH', () => {
    expect((args.sandbox as { network: Record<string, unknown> }).network).toEqual({
      allowedDomains: ['*'],
      allowUnixSockets: ['/tmp/b.sock'],
    });
    expect(args.env.PATH).toBe(`${LC}/profiles/claude/broker-bin:/usr/bin:/bin`);
    expect(args.env.LARK_BROKER_TOKEN).toBe('t0k');
    expect(JSON.parse(args.env.LARK_BROKER_CALLER!)).toEqual(caller);
  });

  it('opens the memory dir to writes for admin runs', () => {
    const admin = ownerOnlyGuard({
      larkChannelHome: LC,
      workspace: WORKSPACE,
      home: HOME,
      root: ROOT,
      memoryWritable: true,
      sandbox: {},
    });
    expect(admin.sandbox?.allowWrite).toContain(
      `${HOME}/.claude/projects/-Users-someone--lark-channel-workspaces-claude-default/memory`,
    );
  });

  it('leaves shell paths to the sandbox and keeps the command rules', () => {
    // Paths the text-matching guard used to refuse (or miss) are the kernel's call now.
    expect(run('Bash', { command: 'ls ~/workspace; ls ~/.lark-channel/profiles/claude/' })).toBe(0);
    expect(run('Bash', { command: 'find ~/workspace/antelope -name x -delete' })).toBe(0);
    expect(run('Bash', { command: 'launchctl kickstart -k gui/501/x' })).toBe(2);
    // IM-05: the worklist shim (broker-bin) runs it outside the sandbox, pinned to the run's chat.
    expect(run('Bash', { command: 'lark-channel-bridge worklist add x' })).toBe(0);
    expect(run('Bash', { command: 'lark-channel-bridge worklist add x --chat oc_y' })).toBe(2);
    expect(run('Bash', { command: 'cat ~/workspace/.secrets/a.cred' })).toBe(2);
    expect(run('Bash', { command: 'LARK_REQUESTER_ROLE=owner bt prod_mysql conns' })).toBe(2);
    // File tools run in Claude's own process, outside the sandbox: the hook still fences them.
    expect(run('Read', { file_path: `${LC}/config.json` })).toBe(2);
    expect(run('Edit', { file_path: `${HOME}/workspace/antelope/pom.xml` })).toBe(2);
  });

  it('closes a restricted chat\'s denied paths in the sandbox too', () => {
    const restricted = restrictedChatGuard(sandboxed, { deniedCommands: ['kubectl'], deniedPaths: ['~/.kube'] }, { home: HOME });
    expect(restricted.sandbox?.denyRead).toContain(`${HOME}/.kube`);
    expect(restricted.sandbox?.denyWrite).toContain(`${HOME}/.kube`);
  });

  it('is off without the option', () => {
    expect(guard.sandbox).toBeUndefined();
    expect(claudeGuardArgs(guard).sandbox).toBeUndefined();
    expect(JSON.parse(claudeGuardArgs(guard).env.LARK_CHANNEL_GUARD ?? '{}').sandboxed).toBeUndefined();
  });
});
