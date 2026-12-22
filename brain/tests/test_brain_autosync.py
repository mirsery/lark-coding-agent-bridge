"""KNOW-07：按机器开启的自动同步。远端是临时裸仓库，launchctl 是假的，HOME 在临时目录里。"""
import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
import plistlib
import runpy
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from fixture import BLANK, Machine, make_brain

LABEL = 'ai.lark-channel-bridge.brain-autosync'
PLIST = f'Library/LaunchAgents/{LABEL}.plist'
SETTING = '.config/brain/autosync.json'
STATE = '.local/state/brain/autosync-state.json'
LOG = '.local/state/brain/autosync.log'

# bootstrap 时按 plist 里的命令和环境变量真的跑一次，和 launchd 的 RunAtLoad 一样，不继承测试进程的环境
LAUNCHCTL = r'''
import json, os, pathlib, plistlib, subprocess, sys
home = pathlib.Path(os.environ['HOME'])
mark, log = home / 'launchctl.loaded', home / 'launchctl.log'
with log.open('a') as f:
    f.write(json.dumps(sys.argv[1:]) + '\n')
cmd = sys.argv[1]
if cmd == 'print':
    if not mark.exists():
        sys.exit(113)
    p = plistlib.loads(mark.read_bytes())
    print(sys.argv[2] + ' = {\n\tstate = not running\n\tminimum runtime = 10')
    for t in p.get('StartCalendarInterval', []):
        print('\t\tstream = com.apple.launchd.calendarinterval\n\t\tdescriptor = {\n\t\t\t"Minute" => %d\n\t\t}' % t['Minute'])
    if 'StartInterval' in p:
        print('\trun interval = %d seconds' % p['StartInterval'])
    print('}')
if cmd == 'bootout':
    if not mark.exists():
        sys.exit(3)
    mark.unlink()
if cmd == 'bootstrap':
    broken = home / 'launchctl.broken'   # 内容是还要失败几次，空的一直失败
    if broken.exists() and broken.read_text():
        left = int(broken.read_text()) - 1
        broken.write_text(str(left)) if left else broken.unlink()
        sys.exit('Bootstrap failed: 5: Input/output error')
    if mark.exists() or broken.exists():
        print('Bootstrap failed: 5: Input/output error', file=sys.stderr)
        sys.exit(5)
    mark.write_bytes(pathlib.Path(sys.argv[3]).read_bytes())
    p = plistlib.loads(mark.read_bytes())
    if p['RunAtLoad']:
        with open(p['StandardErrorPath'], 'a') as err:
            subprocess.run(p['ProgramArguments'], env={'HOME': str(home), **p['EnvironmentVariables']},
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err)
'''


class AutosyncTest(unittest.TestCase):
    config = BLANK

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.machine = Machine(self.root)
        self.home = self.machine.home
        (self.home / '.gitconfig').write_text('[user]\n\tname = t\n\temail = t@example.com\n')
        self.script('launchctl', LAUNCHCTL)
        self.script('ioreg', 'print(\'  "IOPlatformUUID" = "11111111-2222-3333-4444-555555555555"\')\n')
        self.script('osascript', 'import json, os, sys\n'
                    'with open(os.path.join(os.environ["HOME"], "osascript.log"), "a") as f:\n'
                    '    f.write(json.dumps(sys.argv[1:], ensure_ascii=False) + "\\n")\n')
        self.repo = make_brain(self.root, self.config)
        self.remote = self.root / 'remote.git'
        subprocess.run(['git', 'init', '-q', '--bare', '--initial-branch=main', str(self.remote)], check=True)
        self.git('branch', '-M', 'main')
        self.git('remote', 'add', 'origin', str(self.remote))
        self.git('push', '-q', '-u', 'origin', 'main')
        os.symlink(self.repo, self.home / '.brain')
        self.other = self.root / 'other'
        self.git('clone', '-q', str(self.remote), str(self.other), at=self.root)

    # ---- 工具 ----
    def script(self, name, body):
        f = self.machine.path / name
        f.write_text(f'#!{sys.executable}\n{body}')
        f.chmod(0o755)

    def git(self, *a, at=None, ok=True):
        r = subprocess.run(['git', '-C', str(at or self.repo), *a], capture_output=True, text=True, env=self.machine.env())
        if ok:
            self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def put(self, rel, text, at=None):
        f = (at or self.repo) / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(text)

    def push_other(self, rel, text):
        """另一台机器推了一个改动。"""
        self.git('pull', '-q', '--rebase', at=self.other)
        self.put(rel, text, at=self.other)
        self.git('add', '-A', at=self.other)
        self.git('commit', '-q', '-m', f'other {rel}', at=self.other)
        self.git('push', '-q', at=self.other)

    def on_remote(self, rel):
        r = subprocess.run(['git', '-C', str(self.remote), 'show', f'main:{rel}'], capture_output=True, text=True)
        return r.stdout if r.returncode == 0 else None

    def remote_head(self):
        return self.git('rev-parse', 'main', at=self.remote)

    def enable(self):
        """直接写设置，不经过 install，免得每个用例先跑一轮。"""
        for rel, text in ((SETTING, json.dumps({'repo': str(self.repo)})), (PLIST, '')):
            (self.home / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.home / rel).write_text(text)

    def sync(self, ok=True):
        r = self.machine.run(self.repo, 'autosync', 'run')
        self.assertEqual(r.returncode, 0 if ok else 1, r.stdout + r.stderr)
        self.assertNotIn('Traceback', r.stderr)
        self.assert_settled()
        return r.stdout + r.stderr

    def assert_settled(self):
        for name in ('rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'index.lock'):
            self.assertFalse((self.repo / '.git' / name).exists(), name)
        self.assertEqual(self.git('stash', 'list'), '')
        self.assertEqual(len(self.git('worktree', 'list').splitlines()), 1)

    def state(self):
        return self.machine.read_json(STATE)

    def popups(self):
        f = self.home / 'osascript.log'
        return f.read_text().splitlines() if f.exists() else []

    def module(self, **override):
        """在本进程里加载脚本，用来改时间、超时这类常量。"""
        self.enterContext(patch.dict(os.environ, self.machine.env(), clear=True))
        g = runpy.run_path(str(self.repo / 'bin' / 'brain'))['cmd_doctor'].__globals__
        g.update(override)
        return g

    def round(self, g):
        with contextlib.redirect_stdout(io.StringIO()):
            ok = g['autosync_run']()
        self.assert_settled()
        return ok


class PushOnlyMemoryTest(AutosyncTest):
    def setUp(self):
        super().setUp()
        self.enable()

    def test_pushes_memory_and_lessons_and_pulls(self):
        self.put('notes/memory/新 记忆[1].md', '一')
        self.put('notes/lessons/a.md', '二')
        self.push_other('notes/memory/theirs.md', '三')
        self.sync()
        self.assertEqual(self.on_remote('notes/memory/新 记忆[1].md'), '一')
        self.assertEqual(self.on_remote('notes/lessons/a.md'), '二')
        self.assertEqual((self.repo / 'notes/memory/theirs.md').read_text(), '三')
        self.assertEqual(self.git('status', '--porcelain'), '')
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.remote_head())
        self.assertEqual(self.git('log', '--merges', '--oneline'), '')
        self.assertEqual(self.state()['result'], 'ok')

    def test_pushes_edits_deletions_and_moves(self):
        for n in 'abc':
            self.put(f'notes/memory/{n}.md', f'long enough content {n}\n' * 5)
        self.sync()
        self.put('notes/memory/a.md', 'edited')
        self.git('rm', '-q', 'notes/memory/b.md')
        self.git('mv', 'notes/memory/c.md', 'notes/memory/d.md')
        self.put('notes/memory/gone.md', 'x')
        self.git('add', 'notes/memory/gone.md')
        (self.repo / 'notes/memory/gone.md').unlink()   # 暂存后又删了，哪边都没有
        self.sync()
        self.assertEqual(self.git('ls-tree', '--name-only', 'main', 'notes/memory/', at=self.remote).split(),
                         ['notes/memory/MEMORY.md', 'notes/memory/a.md', 'notes/memory/d.md'])
        self.assertEqual(self.on_remote('notes/memory/a.md'), 'edited')

    def test_both_sides_appending_to_a_union_file_keeps_both(self):
        self.push_other('.gitattributes', 'MEMORY.md merge=union\n')
        self.sync()
        self.put('notes/memory/MEMORY.md', '# 记忆索引\n- 我的\n')
        self.push_other('notes/memory/MEMORY.md', '# 记忆索引\n- 别人的\n')
        self.sync()
        self.assertEqual(sorted(self.on_remote('notes/memory/MEMORY.md').splitlines()), ['# 记忆索引', '- 别人的', '- 我的'])

    def test_nothing_to_do_makes_no_commit(self):
        before = self.remote_head()
        self.assertIn('没有变化', self.sync())
        self.assertEqual(self.remote_head(), before)

    def test_uncommitted_and_staged_rule_edits_stay_where_they_are(self):
        self.put('core/rules/example.md', '改了没暂存')
        self.put('core/rules/staged.md', '暂存的')
        self.put('chats/x.md', '别的目录')
        self.git('add', 'core/rules/staged.md')
        self.put('notes/memory/m.md', 'm')
        self.push_other('notes/memory/theirs.md', 't')
        before = self.git('status', '--porcelain', '-uall', '--', 'core', 'chats')
        self.sync()
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'm')
        self.assertTrue((self.repo / 'notes/memory/theirs.md').exists())
        self.assertEqual(self.git('status', '--porcelain', '-uall'), before)
        self.assertEqual(self.on_remote('core/rules/example.md'), '# 示例规则\n')
        self.assertIsNone(self.on_remote('core/rules/staged.md'))
        self.assertIsNone(self.on_remote('chats/x.md'))
        status = self.machine.run(self.repo, 'autosync', 'status').stdout
        for f in ('core/rules/example.md', 'core/rules/staged.md', 'chats/x.md'):
            self.assertIn(f, status)

    def test_unpushed_rule_commit_blocks_the_push_but_not_the_pull(self):
        self.put('notes/memory/first.md', '1')
        self.git('add', '-A')
        self.git('commit', '-q', '-m', 'memory')
        self.put('core/rules/example.md', '新规则')
        self.git('commit', '-qam', 'rule')
        self.put('notes/memory/m.md', 'm')
        self.push_other('notes/memory/theirs.md', 't')
        before = self.remote_head()
        self.assertIn('core/rules/example.md', self.sync(ok=False))
        self.assertEqual(self.remote_head(), before)
        self.assertEqual((self.repo / 'notes/memory/theirs.md').read_text(), 't')
        self.assertEqual((self.repo / 'core/rules/example.md').read_text(), '新规则')
        self.assertEqual(self.git('log', '--format=%s', 'origin/main..'), 'rule\nmemory')
        self.assertEqual(self.git('status', '--porcelain'), '?? notes/memory/m.md')
        self.assertEqual(self.state()['result'], 'paused')
        self.assertEqual(len(self.popups()), 1)

    def test_blocked_push_also_says_when_it_could_not_pull(self):
        self.put('core/rules/example.md', '新规则')
        self.git('commit', '-qam', 'rule')
        self.put('notes/memory/MEMORY.md', '我的')
        self.push_other('notes/memory/MEMORY.md', '别人的')
        out = self.sync(ok=False)
        self.assertIn('core/rules/example.md', out)
        self.assertIn('notes/memory/MEMORY.md', out)
        self.assertEqual((self.repo / 'notes/memory/MEMORY.md').read_text(), '我的')

    def test_moving_a_rule_into_memory_is_a_rule_change(self):
        self.git('mv', 'core/rules/example.md', 'notes/memory/example.md')
        self.git('commit', '-q', '-m', 'move')
        self.sync(ok=False)
        self.assertEqual(self.on_remote('core/rules/example.md'), '# 示例规则\n')

    def test_rule_commit_that_landed_upstream_unblocks(self):
        self.put('core/rules/example.md', '新规则')
        self.git('commit', '-qam', 'rule')
        self.push_other('core/rules/example.md', '新规则')
        self.put('notes/memory/m.md', 'm')
        self.sync()
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'm')

    def test_merge_commit_is_left_alone(self):
        self.push_other('notes/memory/theirs.md', 't')
        self.put('notes/memory/m.md', 'm')
        self.git('add', '-A')
        self.git('commit', '-q', '-m', 'm')
        self.git('pull', '-q', '--no-rebase', '--no-edit')
        head = self.git('rev-parse', 'HEAD')
        self.assertIn('合并提交', self.sync(ok=False))
        self.assertEqual(self.git('rev-parse', 'HEAD'), head)
        self.assertIsNone(self.on_remote('notes/memory/m.md'))

    def test_other_branch_and_detached_head_are_left_alone(self):
        for switch in (('switch', '-q', '-c', 'topic'), ('switch', '-q', '--detach')):
            self.git(*switch)
            self.put('notes/memory/m.md', 'm')
            head, before = self.git('rev-parse', 'HEAD'), self.remote_head()
            self.assertIn('main', self.sync(ok=False))
            self.assertEqual((self.git('rev-parse', 'HEAD'), self.remote_head()), (head, before))
            self.assertEqual(self.git('status', '--porcelain'), '?? notes/memory/m.md')

    def test_unfinished_merge_is_left_alone(self):
        self.push_other('notes/memory/m.md', 'theirs')
        self.put('notes/memory/m.md', 'mine')
        self.git('add', '-A')
        self.git('commit', '-q', '-m', 'm')
        self.git('pull', '-q', '--no-rebase', ok=False)
        before = self.remote_head()
        r = self.machine.run(self.repo, 'autosync', 'run')
        self.assertEqual(r.returncode, 1)
        self.assertIn('没做完', r.stdout)
        self.assertTrue((self.repo / '.git/MERGE_HEAD').exists())
        self.assertEqual(self.remote_head(), before)

    def test_local_brain_toml_cannot_widen_what_is_pushed(self):
        self.put('brain.toml', BLANK.replace('dir = "notes/memory"', 'dir = "core"'))
        self.put('core/rules/new.md', 'x')
        self.put('notes/memory/m.md', 'm')
        self.sync()
        self.assertIsNone(self.on_remote('core/rules/new.md'))
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'm')

    def test_a_commit_hook_cannot_smuggle_other_files(self):
        hook = self.repo / '.git/hooks/pre-commit'
        hook.parent.mkdir(exist_ok=True)
        hook.write_text('#!/bin/sh\necho x > core/extra.md\ngit add core/extra.md\n')
        hook.chmod(0o755)
        self.put('notes/memory/m.md', 'm')
        before = self.remote_head()
        self.sync(ok=False)
        self.assertEqual(self.remote_head(), before)


class ConfiguredDirsTest(AutosyncTest):
    config = BLANK.replace('notes/memory', 'kb/mem').replace('notes/lessons', 'kb/cases')

    def test_dirs_come_from_brain_toml(self):
        self.enable()
        for d in ('kb/mem', 'kb/cases', 'notes/memory'):
            self.put(f'{d}/x.md', d)
        self.sync()
        self.assertEqual([self.on_remote(f'{d}/x.md') for d in ('kb/mem', 'kb/cases', 'notes/memory')],
                         ['kb/mem', 'kb/cases', None])


class FailureTest(AutosyncTest):
    def setUp(self):
        super().setUp()
        self.enable()

    def test_conflict_keeps_both_sides_and_recovers_after_a_manual_fix(self):
        self.put('notes/memory/m.md', 'mine')
        self.push_other('notes/memory/m.md', 'theirs')
        for _ in range(2):
            self.assertIn('notes/memory/m.md', self.sync(ok=False))
        self.assertEqual((self.repo / 'notes/memory/m.md').read_text(), 'mine')
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'theirs')
        self.assertEqual(self.git('status', '--porcelain'), '')
        self.assertEqual(len(self.popups()), 1)

        self.git('pull', '-q', '--rebase', ok=False)
        self.put('notes/memory/m.md', 'both')
        self.git('add', '-A')
        self.git('-c', 'core.editor=:', 'rebase', '--continue')
        self.sync()
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'both')
        self.assertIn('恢复', self.popups()[-1])

    def test_offline_changes_nothing_is_told_once_and_retries(self):
        self.put('notes/memory/m.md', 'm')
        self.git('remote', 'set-url', 'origin', 'https://user:secret@127.0.0.1:1/x.git')
        g = self.module(RETRY_WAITS=(0, 0))
        self.assertFalse(self.round(g))
        self.assertEqual((self.popups(), self.state()['streak']), ([], 1))   # 一轮里试几次都只算一轮
        for _ in range(3):
            self.assertFalse(self.round(g))
        self.assertEqual(len(self.popups()), 1)
        self.assertEqual(self.git('status', '--porcelain'), '?? notes/memory/m.md')
        self.assertEqual(self.state()['key'], 'network')
        self.assertNotIn('secret', self.machine.read(LOG) + self.machine.read(STATE))
        self.git('remote', 'set-url', 'origin', str(self.remote))
        self.sync()
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'm')
        self.assertEqual(self.state()['told'], {})

    def ssh(self, body):
        self.machine.command('ssh', f'echo "$@" >> "{self.root}/ssh.log"\n{body}')
        self.git('remote', 'set-url', 'origin', 'git@example.com:x.git')

    def test_auth_failure_is_told_at_once_and_ssh_never_asks(self):
        self.ssh('echo "git@example.com: Permission denied (publickey)." >&2; exit 255')
        self.assertIn('认证', self.sync(ok=False))
        self.assertEqual(self.state()['key'], 'auth')
        self.assertEqual(len(self.popups()), 1)
        self.assertIn('BatchMode=yes', (self.root / 'ssh.log').read_text())

    def test_hung_network_times_out(self):
        self.ssh('exec /bin/sleep 60')
        g = self.module(NET_TIMEOUT=1, RETRY_WAITS=())
        start = time.monotonic()
        self.assertFalse(self.round(g))
        self.assertLess(time.monotonic() - start, 20)
        self.assertEqual(self.state()['key'], 'network')

    @contextlib.contextmanager
    def sleeping(self, g, sleep):
        """只换脚本里的 time.sleep；subprocess 等子进程时也用 time.sleep，不能全局换。"""
        with patch.dict(g, time=SimpleNamespace(**{**vars(time), 'sleep': sleep})):
            yield

    def flaky(self, failures, message='ssh: Could not resolve hostname example.com'):
        """前几次连接失败，之后通的 ssh。返回已经连了几次。"""
        self.ssh(f'n=$(/usr/bin/wc -l < "{self.root}/ssh.log")\n'
                 f'[ "$n" -le {failures} ] && {{ echo "{message}" >&2; exit 255; }}\n'
                 f'for last; do :; done\nexec sh -c "$(echo "$last" | /usr/bin/sed "s#x.git#{self.remote}#")"')
        return lambda: len((self.root / 'ssh.log').read_text().splitlines())

    def test_offline_after_waking_is_retried_within_the_round(self):
        calls = self.flaky(2)
        self.put('notes/memory/m.md', 'm')
        waits = []
        g = self.module()
        with self.sleeping(g, waits.append):
            self.assertTrue(self.round(g))
        self.assertEqual(waits, list(g['RETRY_WAITS'][:2]))
        self.assertEqual(calls(), 4)   # 两次失败，加上成功那次的拉取和推送
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'm')
        self.assertEqual((self.state()['result'], self.state()['streak'], self.popups()), ('ok', 0, []))
        self.assertEqual(len(self.machine.read(LOG).splitlines()), 1)

    def test_retries_run_out(self):
        calls = self.flaky(99)
        g = self.module(RETRY_WAITS=(0, 0, 0))
        self.assertFalse(self.round(g))
        self.assertEqual((calls(), self.state()['key'], self.state()['streak']), (4, 'network', 1))
        self.assertIn('试了 4 次', self.state()['text'])
        self.assertEqual(len(self.machine.read(LOG).splitlines()), 1)

    def test_problems_that_need_a_person_are_not_retried(self):
        no_wait = Mock(side_effect=AssertionError('不该等'))
        self.put('notes/memory/m.md', 'mine')
        self.push_other('notes/memory/m.md', 'theirs')
        g = self.module()
        with self.sleeping(g, no_wait):
            self.assertFalse(self.round(g))
        self.assertTrue(self.state()['key'].startswith('conflict'))
        self.git('reset', '-q', '--hard', 'origin/main')
        self.put('core/rules/example.md', '新规则')
        self.git('commit', '-qam', 'rule')
        with self.sleeping(g, no_wait):
            self.assertFalse(self.round(g))
        self.assertEqual(self.state()['key'], 'rules')
        calls = self.flaky(99, 'git@example.com: Permission denied (publickey).')
        with self.sleeping(g, no_wait):
            self.assertFalse(self.round(g))
        self.assertEqual((self.state()['key'], calls()), ('auth', 1))

    def test_a_round_has_a_total_time_limit(self):
        self.ssh('exec /bin/sleep 60')
        g = self.module(ROUND_LIMIT=4, NET_TIMEOUT=3, RETRY_WAITS=(0,) * 50)
        start = time.monotonic()
        self.assertFalse(self.round(g))
        self.assertLess(time.monotonic() - start, 15)
        self.assertEqual(self.state()['key'], 'network')
        # 剩下的时间不够等到下一次，就不等了
        g.update(ROUND_LIMIT=20, NET_TIMEOUT=1, RETRY_WAITS=(1000,))
        start = time.monotonic()
        self.assertFalse(self.round(g))
        self.assertLess(time.monotonic() - start, 15)

    def test_default_limits_leave_room_before_the_next_round(self):
        g = self.module()
        self.assertLessEqual(g['ROUND_LIMIT'] + 5 * (g['LOCAL_TIMEOUT'] + 10), g['AUTOSYNC_MINUTES'] * 60 / 2 + 60)
        self.assertLess(sum(g['RETRY_WAITS']) + (len(g['RETRY_WAITS']) + 1) * g['NET_TIMEOUT'], g['ROUND_LIMIT'])

    def test_running_out_of_time_never_leaves_the_checkout_half_moved(self):
        self.push_other('notes/memory/theirs.md', 't')
        g = self.module()
        move = g['move_checkout']

        def late(*a):
            g['ROUND_END'] = time.monotonic() - 1
            return move(*a)
        g['move_checkout'] = late
        head = self.git('rev-parse', 'HEAD')
        self.assertFalse(self.round(g))
        self.assertEqual((self.git('rev-parse', 'HEAD'), self.git('status', '--porcelain')), (head, ''))

    def test_manual_sync_is_not_held_up_while_waiting_to_retry(self):
        self.flaky(1)
        self.put('notes/memory/m.md', 'm')
        manual = []

        def sleeping(_):
            r = subprocess.run([str(self.machine.path / 'python3'), str(self.repo / 'bin/brain'), 'sync'],
                               env=self.machine.env(), capture_output=True, text=True, timeout=30)
            manual.append((r.returncode, r.stdout))
        g = self.module()
        with self.sleeping(g, sleeping):
            self.assertTrue(self.round(g))
        self.assertEqual(len(manual), 1)
        self.assertEqual(manual[0][0], 0)
        self.assertNotIn('等它结束', manual[0][1])
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'm')

    def test_same_problem_is_told_again_after_a_day(self):
        self.git('switch', '-q', '-c', 'topic')
        g = self.module()
        now = time.time()
        for hours, told in ((0, 1), (1, 1), (23, 1), (25, 2)):
            with patch('time.time', return_value=now + hours * 3600):
                self.round(g)
            self.assertEqual(len(self.popups()), told, hours)

    def test_push_that_lost_the_race_is_retried(self):
        self.put('notes/memory/theirs.md', 't', at=self.other)
        self.git('add', '-A', at=self.other)
        self.git('commit', '-q', '-m', 't', at=self.other)
        hook = self.repo / '.git/hooks/pre-push'
        hook.parent.mkdir(exist_ok=True)
        hook.write_text(f'#!/bin/sh\n[ -e "{self.root}/raced" ] && exit 0\n: > "{self.root}/raced"\n'
                        f'unset GIT_DIR\ngit -C "{self.other}" push -q\n')
        hook.chmod(0o755)
        self.put('notes/memory/m.md', 'm')
        self.sync()
        self.assertTrue((self.root / 'raced').exists())
        self.assertEqual((self.on_remote('notes/memory/m.md'), self.on_remote('notes/memory/theirs.md')), ('m', 't'))
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.remote_head())

    def test_push_refused_by_the_server_keeps_the_commit(self):
        hook = self.remote / 'hooks/pre-receive'
        hook.parent.mkdir(exist_ok=True)
        hook.write_text('#!/bin/sh\necho protected >&2\nexit 1\n')
        hook.chmod(0o755)
        self.put('notes/memory/m.md', 'm')
        self.sync(ok=False)
        self.assertEqual(self.state()['key'], 'refused')
        self.assertEqual(self.git('log', '-1', '--name-only', '--format='), 'notes/memory/m.md')
        self.assertIn('1 个提交没推', self.machine.run(self.repo, 'autosync', 'status').stdout)
        hook.unlink()
        self.sync()
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'm')

    def test_incoming_change_never_overwrites_local_files(self):
        self.put('.git/info/exclude', 'core/ignored.md\n')
        for rel in ('core/rules/example.md', 'core/untracked.md', 'core/ignored.md'):
            with self.subTest(rel):
                self.put(rel, 'mine')
                self.push_other(rel, 'theirs')
                self.put('notes/memory/m.md', rel)
                self.assertIn(rel, self.sync(ok=False))
                self.assertEqual((self.repo / rel).read_text(), 'mine')
                self.assertEqual(self.on_remote('notes/memory/m.md'), rel)
                self.git('checkout', '-q', '--', rel) if 'example' in rel else (self.repo / rel).unlink()
                self.sync()
                self.assertEqual((self.repo / rel).read_text(), 'theirs')

    def test_incoming_case_rename_and_directory_turned_file(self):
        self.push_other('notes/memory/Note.md', 'n')
        self.push_other('notes/memory/topic/a.md', 'a')
        self.sync()
        self.git('mv', 'notes/memory/Note.md', 'notes/memory/note.md', at=self.other)
        self.git('rm', '-rq', 'notes/memory/topic', at=self.other)
        self.put('notes/memory/topic', 'file', at=self.other)
        self.git('add', '-A', at=self.other)
        self.git('commit', '-q', '-m', 'rename', at=self.other)
        self.git('push', '-q', at=self.other)
        self.sync()
        self.assertEqual(self.git('status', '--porcelain'), '')
        self.assertIn('note.md', os.listdir(self.repo / 'notes/memory'))
        self.assertEqual((self.repo / 'notes/memory/topic').read_text(), 'file')

    def test_leftovers_of_a_killed_round_are_cleaned(self):
        work = self.home / '.local/state/brain/autosync-work'
        work.parent.mkdir(parents=True, exist_ok=True)
        self.git('worktree', 'add', '-q', '--detach', str(work))
        self.put('notes/memory/m.md', 'm')
        self.push_other('notes/memory/theirs.md', 't')
        self.sync()
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'm')

    def test_rounds_and_manual_syncs_at_the_same_time(self):
        self.put('notes/memory/m.md', 'm')
        self.push_other('notes/memory/theirs.md', 't')
        cmd = [str(self.machine.path / 'python3'), str(self.repo / 'bin/brain')]
        runs = [subprocess.Popen([*cmd, *a], env=self.machine.env(), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
                for a in (['autosync', 'run'], ['sync'], ['autosync', 'run'], ['sync'])]
        for r in runs:
            out, _ = r.communicate(timeout=120)
            self.assertEqual(r.returncode, 0, out)
        self.assert_settled()
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'm')
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.remote_head())

    def test_gives_way_while_another_sync_holds_the_lock(self):
        self.put('notes/memory/m.md', 'm')
        lock = self.home / '.local/state/brain/sync.lock'
        lock.parent.mkdir(parents=True, exist_ok=True)
        with lock.open('w') as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            self.assertFalse(self.round(self.module(LOCK_WAIT=0)))
        self.assertEqual(self.state()['key'], 'busy')
        self.assertIsNone(self.on_remote('notes/memory/m.md'))


class PopupTest(AutosyncTest):
    def stop(self, sid='s1'):
        transcript = self.root / 't.jsonl'
        transcript.write_text('notes/memory/m.md')
        # Linux 的 CI 上走 zenity，两边都记到同一个日志
        self.script('zenity', (self.machine.path / 'osascript').read_text().split('\n', 1)[1] + 'sys.exit(1)\n')
        self.machine.run(self.repo, 'sync', '--hook', DISPLAY=':0',
                         stdin=json.dumps({'session_id': sid, 'transcript_path': str(transcript)}))

    def test_default_still_asks_and_uninstall_brings_it_back(self):
        self.put('notes/memory/m.md', 'm')
        self.stop('s1')
        self.assertEqual(len(self.popups()), 1)
        self.assertIsNone(self.on_remote('notes/memory/m.md'))

        self.assertEqual(self.machine.run(self.repo, 'autosync', 'install').returncode, 0)
        self.put('notes/memory/m.md', 'm2')
        self.stop('s2')
        self.assertEqual(len(self.popups()), 1)

        self.machine.run(self.repo, 'autosync', 'uninstall')
        self.stop('s3')
        self.assertEqual(len(self.popups()), 2)

    def test_asks_again_when_the_job_file_is_gone(self):
        self.enable()
        (self.home / PLIST).unlink()
        self.put('notes/memory/m.md', 'm')
        self.stop()
        self.assertEqual(len(self.popups()), 1)


class InstallTest(AutosyncTest):
    def brain(self, *a, code=0, **env):
        r = self.machine.run(self.repo, *a, **env)
        self.assertEqual(r.returncode, code, r.stdout + r.stderr)
        return r.stdout + r.stderr

    def calls(self, name):
        f = self.home / 'launchctl.log'
        return [c for c in map(json.loads, f.read_text().splitlines()) if c[0] == name] if f.exists() else []

    def files(self):
        return sorted(str(p.relative_to(self.home)) for p in self.home.rglob('*')
                      if p.is_file() and 'launchctl' not in p.name and '.brain' not in p.parts)

    def test_install_runs_a_round_in_the_job_environment(self):
        self.put('notes/memory/m.md', 'm')
        out = self.brain('autosync', 'install')
        self.assertIn('已开启', out)
        self.assertEqual(self.on_remote('notes/memory/m.md'), 'm')
        job = plistlib.loads((self.home / PLIST).read_bytes())
        self.assertEqual((job['Label'], job['RunAtLoad']), (LABEL, True))
        self.assertNotIn('StartInterval', job)   # 睡眠时错过的不补跑
        first, second = (t.pop('Minute') for t in job['StartCalendarInterval'])
        self.assertEqual((second - first, job['StartCalendarInterval']), (30, [{}, {}]))
        self.assertIn(first, range(30))
        self.assertEqual(self.git('status', '--porcelain'), '')
        status = self.brain('autosync', 'status')
        for word in ('已开启', '上次成功', '上次结果：成功', '没推的内容：没有', LOG):
            self.assertIn(word, status)
        self.assertIn('✓ 自动同步', self.machine.run(self.repo, 'doctor').stdout)

    def test_dry_run_and_repeated_install(self):
        before = self.files()
        self.assertIn('[预览]', self.brain('autosync', 'install', '-n'))
        self.assertEqual((self.files(), self.calls('bootstrap')), (before, []))
        self.brain('autosync', 'install')
        self.assertIn('没有改动', self.brain('autosync', 'install'))
        self.assertEqual(len(self.calls('bootstrap')), 1)
        (self.home / PLIST).write_text('damaged')
        self.brain('autosync', 'install')
        self.assertEqual(len(self.calls('bootstrap')), 2)
        self.assertTrue((self.home / 'launchctl.loaded').exists())

    def minutes(self):
        return [t['Minute'] for t in plistlib.loads((self.home / PLIST).read_bytes())['StartCalendarInterval']]

    def test_minutes_stay_the_same_on_one_machine_and_differ_between_machines(self):
        self.brain('autosync', 'install')
        first = self.minutes()
        self.brain('autosync', 'uninstall')
        self.brain('autosync', 'install')
        self.assertEqual(self.minutes(), first)
        self.brain('autosync', 'uninstall')
        g = self.module()
        seen = set()
        for n in range(20):
            self.script('ioreg', f'print(\'"IOPlatformUUID" = "machine-{n}"\')\n')
            seen.add(g['machine_minute']())
        self.assertGreater(len(seen), 5)
        self.assertLessEqual(seen, set(range(30)))
        # 装着的时候以记下的为准，认机器的办法变了也不换时刻
        self.brain('autosync', 'install')
        kept = self.minutes()
        (self.machine.path / 'ioreg').unlink()
        self.assertIn('没有改动', self.brain('autosync', 'install'))
        self.assertEqual(self.minutes(), kept)

    def old_install(self):
        """1.1.0 装出来的样子：StartInterval，设置里没有 minute。"""
        self.brain('autosync', 'install')
        job = plistlib.loads((self.home / PLIST).read_bytes())
        del job['StartCalendarInterval']
        old = plistlib.dumps({**job, 'StartInterval': 1800})
        (self.home / PLIST).write_bytes(old)
        (self.home / 'launchctl.loaded').write_bytes(old)
        (self.home / SETTING).write_text(json.dumps({'repo': str(self.repo), 'mine': 1}))
        return old

    def assert_told_to_reinstall(self):
        for out in (self.brain('autosync', 'status'), self.machine.run(self.repo, 'doctor').stdout):
            self.assertRegex(out, '旧的定时.*brain autosync install')

    def test_reinstall_replaces_the_old_schedule(self):
        self.old_install()
        self.assert_told_to_reinstall()
        state = self.state()
        (self.home / STATE).write_text(json.dumps({**state, 'last_ok': 1000}))
        self.git('switch', '-q', '-c', 'topic')   # 换完那一轮不成功，上次成功的时间也要还在
        self.assertNotIn('没有改动', self.brain('autosync', 'install'))
        for f in (PLIST, 'launchctl.loaded'):
            job = plistlib.loads((self.home / f).read_bytes())
            self.assertNotIn('StartInterval', job)
            self.assertEqual((job['Label'], len(job['StartCalendarInterval'])), (LABEL, 2))
        self.assertEqual(len(list((self.home / 'Library/LaunchAgents').iterdir())), 1)
        self.assertEqual({c[1] for c in self.calls('bootout')}, {f'gui/{os.getuid()}/{LABEL}'})
        self.assertEqual(self.state()['last_ok'], 1000)
        self.assertEqual(self.machine.read_json(SETTING)['mine'], 1)
        self.assertNotIn('旧的定时', self.brain('autosync', 'status'))
        self.assertIn('没有改动', self.brain('autosync', 'install'))

    def test_new_file_with_the_old_job_still_loaded_is_not_done(self):
        old = self.old_install()
        self.brain('autosync', 'install')
        (self.home / 'launchctl.loaded').write_bytes(old)
        self.assert_told_to_reinstall()
        self.assertNotIn('没有改动', self.brain('autosync', 'install'))
        self.assertNotIn(b'<key>StartInterval', (self.home / 'launchctl.loaded').read_bytes())

    def test_failed_switch_goes_back_to_what_was_running(self):
        old = self.old_install()
        (self.home / 'launchctl.broken').write_text('1')
        self.assertIn('Input/output error', self.brain('autosync', 'install', code=1))
        self.assertEqual((self.home / PLIST).read_bytes(), old)
        self.assertEqual((self.home / 'launchctl.loaded').read_bytes(), old)
        self.assertTrue(self.state()['last_ok'])
        self.assertEqual(self.machine.read_json(SETTING)['mine'], 1)

    def test_failed_switch_that_cannot_go_back_restores_the_popup(self):
        self.old_install()
        (self.home / 'launchctl.broken').touch()
        self.assertIn('弹窗', self.brain('autosync', 'install', code=1))
        self.assertFalse((self.home / PLIST).exists())
        self.assertTrue(self.state()['last_ok'])

    def test_uninstall_removes_everything_it_added(self):
        before = self.files()
        self.brain('autosync', 'install')
        kept = self.files()
        self.assertIn('[预览]', self.brain('autosync', 'uninstall', '-n'))
        self.assertEqual(self.files(), kept)
        self.brain('autosync', 'uninstall')
        self.assertEqual([f for f in self.files() if not f.endswith('sync.lock')], before)
        self.assertFalse((self.home / 'launchctl.loaded').exists())
        self.assertIn('没有开启', self.brain('autosync', 'uninstall'))
        self.assertIn('未开启', self.brain('autosync', 'status'))
        self.assertNotIn('自动同步', self.machine.run(self.repo, 'doctor').stdout)

    def test_failed_install_leaves_the_popup_mode(self):
        before = self.files()
        (self.home / 'launchctl.broken').touch()
        self.assertIn('Input/output error', self.brain('autosync', 'install', code=1))
        self.assertEqual(self.files(), before)

    def test_failing_first_round_is_reported(self):
        self.git('switch', '-q', '-c', 'topic')
        self.assertIn('topic', self.brain('autosync', 'install'))
        doctor = self.machine.run(self.repo, 'doctor').stdout
        self.assertIn('✗ 自动同步', doctor)

    def test_doctor_notices_a_job_that_is_not_loaded(self):
        self.brain('autosync', 'install')
        (self.home / 'launchctl.loaded').unlink()
        self.assertIn('✗ 自动同步', self.machine.run(self.repo, 'doctor').stdout)

    def test_refuses_where_the_bridge_syncs(self):
        profile = self.home / '.lark-channel/profiles/bot'
        profile.mkdir(parents=True)
        os.symlink(self.repo, profile / 'knowledge')
        self.assertIn('bridge', self.brain('autosync', 'install', code=1))
        self.assertFalse((self.home / PLIST).exists())
        self.assertIn('bridge', self.brain('autosync', 'status'))
        # 先开了自动同步、后来才接上 bridge：到点也不跑
        self.enable()
        self.put('notes/memory/m.md', 'm')
        self.assertIn('bridge', self.sync(ok=False))
        self.assertIsNone(self.on_remote('notes/memory/m.md'))

    def test_refuses_without_launchctl_link_or_remote(self):
        self.git('remote', 'remove', 'origin')
        self.assertIn('origin', self.brain('autosync', 'install', code=1))
        (self.home / '.brain').unlink()
        self.assertIn('brain install', self.brain('autosync', 'install', code=1))
        (self.machine.path / 'launchctl').unlink()
        self.assertIn('macOS', self.brain('autosync', 'install', code=1))

    def test_run_needs_it_to_be_on(self):
        self.put('notes/memory/m.md', 'm')
        self.assertIn('没有开启', self.brain('autosync', 'run', code=1))
        self.enable()
        self.assertIn('-n', self.brain('autosync', 'run', '-n', code=1))
        self.assertIsNone(self.on_remote('notes/memory/m.md'))


if __name__ == '__main__':
    unittest.main()
