"""KNOW-06：随 bridge 分发的 brain 不带任何一家的私有约定，专属内容都从大脑仓库的配置和名单来。"""
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest

from fixture import BLANK, BRAIN, PLUGINS, ROSTER, Machine, make_brain

PRIVATE = ('boss', 'cc-ops', 'cc-me', '归因回路', 'METHOD', '机器人周会', 'reply_quality')


class NeutralTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.machine = Machine(self.root)

    def globals(self, repo):
        return runpy.run_path(str(repo / 'bin' / 'brain'))['cmd_doctor'].__globals__

    def test_source_has_no_private_wording(self):
        source = BRAIN.read_text()
        for word in PRIVATE:
            self.assertNotIn(word, source)

    def test_blank_brain_installs_and_passes_doctor(self):
        repo = make_brain(self.root)
        self.machine.persona()
        for agent in ('claude', 'codex'):
            self.machine.command(agent, 'echo "[]"')
        done = self.machine.run(repo, 'install', '--agent', 'claude', '--no-skills')
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        entry = self.machine.read('.claude/CLAUDE.md')
        self.assertRegex(entry.splitlines()[0], r'由 brain install 生成.*brain 2030\.01\.01-1 ·')
        self.assertIn('~/.brain/core/rules/example.md', entry)
        self.assertIn('~/.brain/notes/memory/', entry)
        self.assertIn('你叫 Bot，主人是Alice', entry)
        self.assertNotIn('技能与部门知识库', entry)
        for word in PRIVATE:
            self.assertNotIn(word, entry)
        checked = self.machine.run(repo, 'doctor')
        self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
        self.assertIn('全部通过', checked.stdout)

    def test_brain_without_lessons_or_rules_still_installs(self):
        config = '\n'.join(x for x in BLANK.splitlines() if not x.startswith(('lessons', 'instructions'))) + '\n'
        repo = make_brain(self.root, config)
        done = self.machine.run(repo, 'install', '--agent', 'claude', '--no-skills')
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertNotIn('案例在', self.machine.read('.claude/CLAUDE.md'))

    def entry(self, config):
        g = self.globals(make_brain(self.root, config))
        return g['entry_text'](g['manifest'](), 'claude', inline=False)

    def test_plugin_and_knowledge_notes_follow_the_manifest(self):
        entry = self.entry(BLANK + PLUGINS)
        self.assertIn('`base:<名字>`、`base-ops:<名字>`、`base-me:<名字>`', entry)
        self.assertIn('`base-ops` 是管理员 / 主人技能', entry)
        self.assertIn('`base-me` 是主人私人技能', entry)
        self.assertIn('team-docs 在 ', entry)

    def test_entry_wording_can_be_configured(self):
        entry = self.entry(BLANK + PLUGINS + '''
[entry]
memory_rule = "照团队规范"
review_note = "规则的改动开 PR。"
knowledge_note = "写入走评审。"
''')
        self.assertIn('- 新记忆照团队规范写到这两个目录。', entry)
        self.assertIn('可以之后手动 `brain sync`。规则的改动开 PR。\n', entry)
        self.assertIn('飞书里用 bridge 注入的知识库索引；写入走评审。\n', entry)

    def test_owner_comes_from_the_roster_access_column(self):
        g = self.globals(make_brain(self.root, roster=ROSTER))
        people = {r['name']: r for r in g['read_csv'](g['MEMBERS'])[1]}
        context = lambda who: g['wrap_prompt']({'sender': who, 'prompt': 'hi'}, people)
        self.assertIn('"senderIsOwner": true', context('Alice'))
        self.assertIn('"senderIsOwner": false', context('Bob'))

    def test_new_eval_case_defaults_to_the_owner(self):
        repo = make_brain(self.root, roster=ROSTER)
        made = self.machine.run(repo, 'eval-new', '--id', 'x')
        self.assertEqual(made.returncode, 0, made.stderr)
        self.assertEqual(json.loads((repo / 'evals/cases/x.json').read_text())['sender'], 'Alice')

    def test_protected_paths_and_doctor_commands_can_be_configured(self):
        repo = make_brain(self.root, BLANK + '''
[sync]
protected = ["rules/"]

[doctor]
commands = ["git", "no-such-tool"]
''')
        for d in ('rules', 'core'):
            (repo / d).mkdir(exist_ok=True)
            (repo / d / 'new.md').write_text('x')
        (repo / 'brain.toml').write_text((repo / 'brain.toml').read_text() + '# edited\n')
        free, blocked = self.globals(repo)['dirty_paths']()
        self.assertEqual(free, ['core/new.md'])
        self.assertEqual(sorted(blocked), ['brain.toml', 'rules/new.md'])
        self.assertIn('✗ 命令 no-such-tool', self.machine.run(repo, 'doctor').stdout)

    def test_old_python_gets_a_clear_message(self):
        code = ('import runpy, sys; sys.version_info = (3, 9, 6, "final", 0); '
                f'sys.argv = ["brain", "doctor"]; runpy.run_path({str(BRAIN)!r}, run_name="__main__")')
        r = subprocess.run([sys.executable, '-c', code], capture_output=True, text=True)
        self.assertEqual(r.returncode, 1)
        self.assertIn('需要 Python 3.11', r.stderr)
        self.assertNotIn('Traceback', r.stderr)

    def test_doctor_reports_the_bridge_check(self):
        repo = make_brain(self.root)
        for state, mark in (('current', '✓'), ('outdated', '✗'), ('modified', '✗')):
            self.machine.command('lark-channel-bridge', 'echo \'{"state":"%s","message":"M-%s"}\'' % (state, state))
            self.assertIn(f'{mark} M-{state}', self.machine.run(repo, 'doctor').stdout)

    def test_doctor_skips_a_bridge_without_the_check(self):
        repo = make_brain(self.root)
        self.machine.command('lark-channel-bridge', 'echo "error: unknown command" >&2; exit 1')
        self.assertNotIn('brain 工具', self.machine.run(repo, 'doctor').stdout)


if __name__ == '__main__':
    unittest.main()
