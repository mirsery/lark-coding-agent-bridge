"""KNOW-10 跑回归题时被测 bot 看不到题目；KNOW-11 brain search 一次搜完各处记录。"""
import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest

from fixture import BLANK, Machine, make_brain

CASE = {'id': 'demo-case', 'principle': 'P1', 'chat': 'p2p', 'sender': 'Alice', 'prompt': '问题', 'expect': ['要点'], 'must_not': []}


class SearchTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.machine = Machine(self.root)
        self.repo = make_brain(self.root, BLANK + '\n[search]\nextra = ["~/extra/*.md"]\n')

    def put(self, rel, text, base=None):
        f = (base or self.machine.home) / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(text)
        return f

    def find(self, *query):
        done = self.machine.run(self.repo, 'search', '--json', *query)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)

    def test_one_command_covers_every_kind_of_record(self):
        self.put('notes/memory/td.md', '# TD 报 0x2603\n', self.repo)
        self.put('notes/lessons/a.md', '# 案例\n查 0x2603 先翻记录\n', self.repo)
        self.put('core/rules/r.md', '# 规则\n遇到 0x2603\n', self.repo)
        self.put('workspace/app/docs/incidents/2030-01-01-x/ir.md', '# 事故\n0x2603\n')
        self.put('workspace/app/.claude/skills/td-check/SKILL.md', '---\nname: td-check\ndescription: 查 0x2603\n---\n')
        self.put('.local/share/brain/knowledge/team/shared/n.md', '# 部门\n0x2603\n')
        self.put('extra/e.md', '# 另外\n0x2603\n')
        got = self.find('0x2603')
        self.assertEqual({h['kind'] for h in got['hits']}, {'记忆', '案例', '规则', '事故报告', '技能', '知识库', '其他'})

    def test_loose_wording_still_matches_and_title_hits_come_first(self):
        named = self.put('notes/memory/a.md', '# 关闭电池馈网控制\n正文\n', self.repo)
        self.put('notes/memory/b.md', '# 别的事\n顺带提到馈网控制\n', self.repo)
        self.put('notes/memory/c.md', '# 无关\n内容\n', self.repo)
        hits = self.find('怎么关闭馈网的控制')['hits']
        self.assertEqual([h['path'] for h in hits], [str(named), str(self.repo / 'notes/memory/b.md')])

    def test_mirrors_of_the_same_skill_are_listed_once(self):
        for place in ('.lark-channel/profiles/x/skill-libraries/lib/skills', '.local/share/brain/marketplaces/lib/skills',
                      '.local/share/brain/knowledge/team/skills'):
            self.put(f'{place}/capture/SKILL.md', '---\ndescription: 抓包 tcpdump\n---\n')
        self.assertEqual(len(self.find('tcpdump')['hits']), 1)

    def test_no_hit_says_it_proves_nothing_and_names_the_missing_words(self):
        done = self.machine.run(self.repo, 'search', 'nosuchword')
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn('nosuchword', done.stdout)
        self.assertIn('不等于没有', done.stdout)
        self.assertEqual(self.machine.run(self.repo, 'search', '的').returncode, 0)

    def test_questions_are_not_search_results(self):
        self.put('evals/cases/demo-case.json', json.dumps(CASE | {'prompt': 'uniqueword'}), self.repo)
        self.assertEqual(self.find('uniqueword')['hits'], [])


class HiddenCasesTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.machine = Machine(self.root)
        self.repo = make_brain(self.root)
        (self.repo / 'evals/cases/demo-case.json').write_text(json.dumps(CASE))

    def eval(self, agent, body):
        self.machine.command(agent, body)
        done = self.machine.run(self.repo, 'eval', '--agent', agent)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        out = json.loads(next((self.repo / 'evals/results').glob('*.json')).read_text())
        return out, done.stderr

    def claude(self):
        """假 claude：把参数记下来；没给工具的那次是评分。"""
        (self.root / 'claude.py').write_text(
            'import json, sys\n'
            f'open({str(self.root / "calls")!r}, "a").write(json.dumps(sys.argv[1:]) + "\\n")\n'
            'judge = sys.argv[sys.argv.index("--tools") + 1] == ""\n'
            'text = json.dumps({"expect": [{"ok": True}], "must_not": []}) if judge else "结论"\n'
            'print(json.dumps({"result": text}))\n')
        return f'exec python3 {self.root / "claude.py"} "$@"'

    def test_claude_cannot_read_cases_results_or_transcripts(self):
        out, _ = self.eval('claude', self.claude())
        self.assertTrue(out['cases_hidden'])
        self.assertEqual(out['summary']['avg_score'], 1)
        asked, judged = [json.loads(x) for x in (self.root / 'calls').read_text().splitlines()]
        deny = json.loads(asked[asked.index('--settings') + 1])['permissions']['deny']
        self.assertIn('Read(//**/evals/cases/demo-case.json)', deny)
        self.assertIn('Read(//**/evals/results/20*.json)', deny)
        self.assertIn('Read(~/.claude/projects/**/*.jsonl)', deny)
        self.assertNotIn('--settings', judged)

    def test_codex_run_is_marked_as_not_hidden(self):
        self.machine.command('claude', self.claude())
        out, err = self.eval('codex', 'while [ "$1" != "-o" ]; do shift; done; echo 结论 > "$2"')
        self.assertFalse(out['cases_hidden'])
        self.assertIn('可能偏高', err)


if __name__ == '__main__':
    unittest.main()
