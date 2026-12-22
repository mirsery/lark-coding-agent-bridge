"""测试用的大脑仓库：把 brain 脚本和钩子复制进一个临时仓库，和真实用法一样从 bin/brain 启动。"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

TOOL = Path(__file__).resolve().parents[1]
BRAIN = TOOL / 'bin' / 'brain'

BLANK = '''version = "2030.01.01-1"
instructions = ["core/rules/*.md"]

[memory]
index = "notes/memory/MEMORY.md"
dir = "notes/memory"
lessons = "notes/lessons"

[bin]
files = ["bin/brain"]

[[guards]]
id = "brain-sync-ask"
event = "stop"
run = "hooks/brain-sync-ask.sh"
timeout = 10
'''

PLUGINS = '''
[[plugins]]
marketplace = "team-skills"
repo = "https://example.com/team/skills.git"
install = ["base"]
ops = ["base-ops"]
owner = ["base-me"]

[[knowledge]]
name = "team-docs"
repo = "https://example.com/team/docs.git"
read = "shared/"
'''

ROSTER = '''name,english_name,address_as,role,union_id,access
Alice,Alice,Alice,,on_alice,owner
Bob,Bob,boss,,on_bob,
'''


def make_brain(root, config=BLANK, roster=None):
    """在 root 下建一个大脑仓库（已提交一次），返回仓库路径。"""
    repo = Path(root) / 'brain-repo'
    for d in ('bin', 'hooks', 'core/rules', 'notes/memory', 'notes/lessons', 'notes/config', 'evals/cases'):
        (repo / d).mkdir(parents=True)
    shutil.copy2(BRAIN, repo / 'bin' / 'brain')
    shutil.copy2(TOOL / 'hooks' / 'brain-sync-ask.sh', repo / 'hooks')
    (repo / 'brain.toml').write_text(config)
    (repo / 'core/rules/example.md').write_text('# 示例规则\n')
    (repo / 'notes/memory/MEMORY.md').write_text('# 记忆索引\n')
    if roster:
        (repo / 'notes/config/members.csv').write_text(roster)
    git = ['git', '-C', str(repo), '-c', 'user.name=t', '-c', 'user.email=t@example.com']
    subprocess.run([*git, 'init', '-q'], check=True)
    subprocess.run([*git, 'add', '-A'], check=True)
    subprocess.run([*git, 'commit', '-q', '-m', 'seed'], check=True)
    return repo


class Machine:
    """一台假机器：自己的 HOME 和 PATH，PATH 里只有 git、python3、sh 和测试放进去的命令。"""

    def __init__(self, root):
        self.root = Path(root)
        self.home = self.root / 'home'
        self.path = self.root / 'path'
        self.home.mkdir()
        self.path.mkdir()
        os.symlink(sys.executable, self.path / 'python3')
        for tool in ('git', 'sh', 'env'):
            os.symlink(shutil.which(tool), self.path / tool)

    def command(self, name, body):
        f = self.path / name
        f.write_text('#!/bin/sh\n' + body + '\n')
        f.chmod(0o755)

    def persona(self):
        f = self.home / '.config' / 'brain' / 'persona.toml'
        f.parent.mkdir(parents=True)
        f.write_text('name = "Bot"\nowner = "Alice"\naddress = "Alice"\n')

    def env(self, **extra):
        return {'HOME': str(self.home), 'PATH': str(self.path), 'LANG': 'en_US.UTF-8', 'PYTHONUTF8': '1', **extra}

    def run(self, repo, *args, stdin=None, **env):
        return subprocess.run([str(self.path / 'python3'), str(repo / 'bin' / 'brain'), *args],
                              capture_output=True, text=True, env=self.env(**env), cwd=self.root, input=stdin)

    def read(self, rel):
        return (self.home / rel).read_text()

    def read_json(self, rel):
        return json.loads(self.read(rel))
