"""单台 ECS 数据库切换回归。仅模拟 Docker，实际读写临时配置。"""
import getpass
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import ecs_pg
import main


class ExternalDatabaseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        state = root / 'state'
        self.path = state / 'ecs.env'
        self.calls = []
        self.volume = ''
        self.probe = 'empty'
        self.fail = False
        self.secret = 'test $ #= : 密码'
        shutil.copyfile(main.ROOT / 'release/compose-external.yaml', root / 'compose-external.yaml')
        shutil.copyfile(main.HERE / 'check-pg.cjs', root / 'check-pg.cjs')
        for obj in (patch.object(main, 'STATE', state), patch.object(main, 'HERE', root),
                    patch.object(main, 'show_access'), patch.object(main, 'port_busy', return_value=False),
                    patch.object(main, 'run', self.docker), patch.object(main, 'compose_up', self.docker),
                    patch.object(getpass, 'getpass', return_value=self.secret)):
            obj.start()
            self.addCleanup(obj.stop)

    def docker(self, *args, **kw):
        if args[1] == 'volume':
            return self.volume
        if '-f' not in args:
            return ''
        i = args.index('-f')
        file = Path(args[i+1]).name
        cmd = args[i+2:]
        self.assertNotIn(self.secret, str(args))
        self.calls.append((file, cmd, kw['env']))
        if cmd[0] == 'run':
            self.assertIn('ROLLBACK', kw['data'])
            if self.probe == 'fail':
                raise subprocess.CalledProcessError(1, cmd)
            return self.probe + '\n'
        if self.fail and cmd[0] == 'up' and file == 'compose-external.yaml':
            raise subprocess.CalledProcessError(1, cmd)
        return ''

    def invoke(self, *args, answers=()):
        with patch.object(sys, 'argv', ['deploy.sh', 'ecs', *args]), patch.object(ecs_pg, 'ask', side_effect=answers):
            main.ecs(main.parse())

    def install(self):
        self.invoke('--image', 'node:test')
        self.calls.clear()
        return self.path.read_bytes()

    def answers(self, confirm='YES'):
        return ['db.example.invalid', '5432', 'app', 'alice', 'verify-full', '-', confirm]

    def test_fresh_repeat_and_backup(self):
        self.invoke('--image', 'node:test', '--external-pg', answers=self.answers()[:-1])
        raw = self.path.read_bytes()
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(main.private_file(self.path)['EXTERNAL_PASSWORD'], self.secret)
        self.probe = 'bound'
        with patch.dict(os.environ, EXTERNAL_HOST='wrong', EXTERNAL_PASSWORD='wrong'):
            self.invoke('up')
            self.invoke('status')
        self.assertEqual(raw, self.path.read_bytes())
        for file, cmd, env in self.calls:
            self.assertEqual(file, 'compose-external.yaml')
            self.assertEqual(env['EXTERNAL_HOST'], 'db.example.invalid')
            self.assertEqual(env['EXTERNAL_PASSWORD'], self.secret)
            self.assertNotIn('pg', cmd)
        with self.assertRaisesRegex(SystemExit, '外部 PostgreSQL'):
            self.invoke('backup')
        with self.assertRaisesRegex(SystemExit, '数据卷'):
            self.invoke('config-db', '--internal-pg')
        self.assertEqual(raw, self.path.read_bytes())

    def test_cancel_or_failed_preflight_never_restarts(self):
        raw = self.install()
        with self.assertRaisesRegex(SystemExit, '取消'):
            self.invoke('config-db', answers=self.answers(''))
        self.probe = 'fail'
        with self.assertRaises(subprocess.CalledProcessError):
            self.invoke('config-db', answers=self.answers())
        self.assertEqual(raw, self.path.read_bytes())
        self.assertFalse(any(c[0] in ('up', 'stop') for _, c, _ in self.calls))

    def test_failed_health_check_recovers_previous_compose(self):
        raw = self.install()
        self.fail = True
        with self.assertRaisesRegex(SystemExit, '已使用原配置恢复'):
            self.invoke('config-db', answers=self.answers())
        self.assertEqual(raw, self.path.read_bytes())
        self.assertEqual([f for f, c, _ in self.calls if c[0] == 'up'],
                         ['compose-external.yaml', 'compose.yaml'])
        self.assertFalse(any(c[0] == 'stop' for _, c, _ in self.calls))

    def test_switch_rotate_and_restore_local(self):
        raw = self.install()
        self.invoke('config-db', answers=self.answers())
        self.assertEqual(self.calls[-1][:2], ('compose.yaml', ('stop', 'pg')))
        self.probe = 'bound'
        with patch.object(ecs_pg, 'password', return_value='rotated'):
            self.invoke('config-db', answers=self.answers())
        self.assertEqual(main.private_file(self.path)['EXTERNAL_PASSWORD'], 'rotated')
        self.volume = 'lightout_pgdata\n'
        self.invoke('config-db', '--internal-pg', answers=['YES'])
        self.assertEqual(raw, self.path.read_bytes())

    def test_invalid_input_and_missing_terminal(self):
        for value in ['0', '65536', '5432 extra']:
            args = self.answers()
            args[1] = value
            with self.assertRaisesRegex(SystemExit, '端口'):
                self.invoke('--external-pg', '--image', 'node:test', answers=args)
        self.assertFalse(self.path.exists())
        with patch('builtins.open', side_effect=OSError), self.assertRaisesRegex(SystemExit, 'SSH'):
            ecs_pg.ask('主机')
        with patch.object(getpass, 'getpass', side_effect=getpass.GetPassWarning), self.assertRaisesRegex(SystemExit, '隐藏'):
            ecs_pg.password()
