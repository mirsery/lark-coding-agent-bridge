import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import tempfile
import time
import tomllib
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from fixture import BLANK, PLUGINS, make_brain


OLD_CONFIG = '''model = "gpt-5" # 用户原有设置

[plugins."base@team-skills"]
enabled = true

[plugins."base-ops@team-skills"]

[plugins."other@local"]
enabled = true
'''


class CodexPluginsTest(unittest.TestCase):
    def setUp(self):
        scratch = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(scratch).resolve()
        self.config_dir = self.root / 'codex'
        self.config_dir.mkdir()
        self.config = self.config_dir / 'config.toml'
        self.config.write_text(OLD_CONFIG)
        self.backup_dir = self.root / 'backup'
        self.bridge_root = self.root / 'bridge'
        self.mode = self.root / 'install-mode.json'
        repo = make_brain(self.root, BLANK + PLUGINS)
        self.brain = runpy.run_path(str(repo / 'bin' / 'brain'))['cmd_doctor'].__globals__
        persona = str(self.root / 'persona.toml')
        entry = self.brain['GEN_MARK']
        self.brain.update(INSTALL_MODE=str(self.mode), MARKETS=str(self.root / 'marketplaces'),
                          IDENTITY=str(self.root / 'identity.json'),
                          LINK=self.brain['ROOT'], git=lambda *args: SimpleNamespace(stdout='0'),
                          git_rev=lambda: 'test', find_persona=lambda *args: persona,
                          entry_text=lambda *args, **kwargs: entry, merge_codex_hooks=lambda *args: [],
                          codex_hook_status=Mock(return_value=({}, 0)))
        self.manifest = self.brain['manifest']()
        original_get = os.environ.get
        config_paths = {'CODEX_HOME': str(self.config_dir), 'CLAUDE_CONFIG_DIR': str(self.root / 'claude'),
                        'LARK_CHANNEL_HOME': str(self.bridge_root)}
        def get_config_path(key, default=None):
            return config_paths.get(key, original_get(key, default))

        self.enterContext(patch.object(os.environ, 'get', side_effect=get_config_path))

    def install(self, dry=False):
        plan = self.brain['Plan'](dry, str(self.backup_dir))
        args = SimpleNamespace(no_skills=True, persona=None, ops=False)
        with contextlib.redirect_stdout(io.StringIO()):
            self.brain['install_codex'](self.manifest, plan, args)
        return plan

    def doctor(self):
        output = io.StringIO()
        with patch('shutil.which', return_value='/path/to/tool'), contextlib.redirect_stdout(output):
            with self.assertRaises(SystemExit) as status:
                self.brain['cmd_doctor'](None)
        return status.exception.code, output.getvalue()

    @unittest.skipUnless(shutil.which('codex'), '需要本机 Codex app-server')
    def test_migration_disables_only_managed_plugins_and_is_idempotent(self):
        preview = self.install(dry=True)
        self.assertTrue(any('停用 Codex 插件' in action for action in preview.done))
        self.assertEqual(self.config.read_text(), OLD_CONFIG)
        self.assertFalse(self.mode.exists())
        self.assertFalse(self.backup_dir.exists())

        self.install()
        content = self.config.read_text()
        plugins = tomllib.loads(content)['plugins']
        self.assertFalse(plugins['base@team-skills']['enabled'])
        self.assertFalse(plugins['base-ops@team-skills']['enabled'])
        self.assertEqual(plugins['other@local'], {'enabled': True})
        self.assertIn('model = "gpt-5" # 用户原有设置', content)
        self.assertEqual([path.read_text() for path in self.backup_dir.iterdir()], [OLD_CONFIG])
        self.assertFalse(json.loads(self.mode.read_text())['codex']['skills'])
        self.assertEqual(self.install().done, [])
        self.assertEqual(self.config.read_text(), content)
        self.assertEqual(self.doctor()[0], 0)

    def test_unresponsive_codex_is_killed_and_reported(self):
        fake = self.root / 'fake-bin' / 'codex'
        fake.parent.mkdir()
        fake.write_text('#!/bin/sh\nexec sleep 20\n')   # 启动了但一直不回话
        fake.chmod(0o755)
        self.brain['CODEX_WAIT'] = 0.5
        started = time.monotonic()
        with patch.dict(os.environ, {'PATH': f'{fake.parent}:{os.environ["PATH"]}'}):
            with self.assertRaisesRegex(RuntimeError, '没有响应.*codex --version'):
                self.brain['CodexRPC'](str(self.config_dir))
        self.assertLess(time.monotonic() - started, 10)

    def test_failed_config_write_does_not_record_migration(self):
        rpc = Mock()
        rpc.call.side_effect = [
            {'layers': [{'name': {'file': str(self.config), 'type': 'user'}, 'version': 'test'}]},
            RuntimeError('配置版本已变化'),
        ]
        with patch.dict(self.brain, {'CodexRPC': Mock(return_value=rpc)}), patch('shutil.which', return_value='/path/to/codex'):
            with self.assertRaisesRegex(SystemExit, '配置版本已变化'):
                self.install()
        rpc.close.assert_called_once()
        self.assertFalse(self.mode.exists())
        self.assertEqual(self.config.read_text(), OLD_CONFIG)

    def test_doctor_checks_old_bridge_without_install_mode_or_marketplace(self):
        profile = self.manifest.get('persona', {}).get('profiles', {}).get('codex', 'codex')
        (self.bridge_root / 'profiles' / profile / 'skill-libraries').mkdir(parents=True)
        code, output = self.doctor()
        self.assertEqual(code, 1)
        self.assertIn('仍启用了技能插件：base-ops@team-skills, base@team-skills', output)
        self.assertIn('brain install --agent codex --no-skills', output)
        self.assertNotIn('other@local', output)

        self.mode.write_text('{"codex":{"skills":true}}')
        self.assertEqual(self.doctor()[0], 0)
        self.mode.write_text('{"codex":{"skills":false}}')
        self.assertEqual(self.doctor()[0], 1)

    def test_invalid_config_is_reported_without_overwriting_it(self):
        invalid = '[plugins.'
        self.config.write_text(invalid)
        self.mode.write_text('{"codex":{"skills":false}}')
        code, output = self.doctor()
        self.assertEqual(code, 1)
        self.assertIn('无法读取 Codex 插件配置', output)
        with self.assertRaisesRegex(SystemExit, '无法读取 Codex 插件配置'):
            self.install()
        self.assertEqual(self.config.read_text(), invalid)
