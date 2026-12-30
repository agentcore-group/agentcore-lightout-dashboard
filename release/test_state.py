"""默认实例、失败重试及旧版配置目录回归，全程不访问网络和真实 Docker。"""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import install as app

HERE = Path(__file__).resolve().parent
SOURCE = HERE.parent

class TestState(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        self.root = base/'test install'
        self.dest = self.root/('v'+app.VERSION)
        self.state = self.root/'.lightout'
        self.legacy = self.dest/'.lightout'
        self.fetches = []
        docker = base/'docker'
        docker.write_text("""#!/bin/sh
case "$1" in
  info) exit 0 ;;
  compose) case " $* " in
    *" port app 8080 "*) echo "$HD_BIND:$HD_PORT" ;;
  esac; exit 0 ;;
  volume) echo "$TEST_VOLUMES"; exit 0 ;;
  *) exit 42 ;;
esac
""")
        docker.chmod(0o700)
        env = patch.dict(os.environ,PATH=str(base)+os.pathsep+os.environ['PATH'],TEST_VOLUMES='')
        env.start()
        self.addCleanup(env.stop)
        self.addCleanup(os.umask,os.umask(0o022))

    def fetch(self,name):
        self.fetches.append(name)
        if name in app.PG_FILES or name=='release/entry.py':
            return (SOURCE/name).read_bytes()
        if name.startswith('release/'):
            return b''
        return (SOURCE/name).read_bytes()

    def install(self,**options):
        original = app.run
        def execute(*args):
            if Path(args[1]).name!='install-docker.sh':
                original(*args)
        with patch.object(app,'runtime',return_value=('node:test','pg:test')), \
             patch.object(app,'run',side_effect=execute),patch.object(app,'prepare'), \
             patch.object(app,'unpack',side_effect=lambda raw,stage:(stage/'app').mkdir()):
            app.install(self.fetch,self.root,**options)

    def emulate_old(self):
        (self.dest/'deploy').mkdir(parents=True)
        for name in app.FILES+('deploy.sh','deploy/main.py'):
            (self.dest/name).write_bytes((SOURCE/name).read_bytes())
        self.state.mkdir(mode=0o700)
        self.legacy.symlink_to(self.state,target_is_directory=True)

    def test_default_fresh_and_repeat(self):
        self.install()
        cfg = self.state/'ecs.env'
        data = cfg.read_bytes()
        self.assertEqual(cfg.stat().st_mode & 0o777,0o600)
        self.assertFalse(os.path.lexists(str(self.legacy)))
        self.assertRegex(data,rb'HD_PORT=80[89][0-9]\n')
        self.assertIn(b'HD_PORT_MODE=auto',data)
        self.assertIn(b'HD_BIND=0.0.0.0',data)
        self.assertIn(subprocess.check_output(['bash',str(self.root/'deploy.sh'),'ecs','password']).strip(),data)
        self.fetches.clear()
        self.install()
        self.assertEqual(self.fetches,[])
        self.assertEqual(cfg.read_bytes(),data)

    def test_default_failed_install(self):
        self.emulate_old()
        result = subprocess.run(['bash',str(self.dest/'deploy.sh'),'ecs','password'],stderr=subprocess.PIPE)
        self.assertIn('部署配置目录不能是符号链接',result.stderr.decode())
        self.install()
        self.assertEqual(self.fetches,['release/entry.py']+list(app.PG_FILES))
        self.assertFalse(os.path.lexists(str(self.legacy)))
        self.assertTrue((self.state/'ecs.env').is_file())

    def test_preserve_data(self):
        self.emulate_old()
        cfg = self.state/'ecs.env'
        data = ('ADMIN_PASSWORD='+'1'*32+'\nSECRET_MASTER_KEY='+'2'*64+'\nDB_PASSWORD='+'3'*48+'\nHD_INSTALLATION_ID='+'4'*32+'\n')
        cfg.write_text(data+'HD_BIND=127.0.0.1\n')
        cfg.chmod(0o600)
        (self.state/'backup.dump').write_bytes(b'backup')
        with patch.dict(os.environ,TEST_VOLUMES='lightout_pgdata'):
            self.install()
        self.assertIn('HD_BIND=127.0.0.1',cfg.read_text().splitlines())
        for line in data.splitlines():
            self.assertIn(line,cfg.read_text().splitlines())
        self.assertEqual((self.state/'backup.dump').read_bytes(),b'backup')

    def test_detect_saved_database_before_resolving_images(self):
        self.install()
        config = self.state/'ecs.env'
        with config.open('a') as f:
            f.write('HD_DB_MODE=external\n')
        with patch.object(app,'runtime',return_value=('node:test',None)) as runtime, patch.object(app,'run') as run:
            app.install(self.fetch,self.root)
        runtime.assert_called_once_with(True)
        args = run.call_args[0]
        self.assertIn('--external-pg',args)
        self.assertNotIn('--pg-image',args)

    def test_named_instance(self):
        self.emulate_old()
        self.install(project='other')
        self.assertTrue((self.state/'instances/other/ecs.env').is_file())
        self.assertFalse((self.state/'ecs.env').exists())

    def test_unexpected_link(self):
        self.emulate_old()
        self.legacy.unlink()
        self.legacy.symlink_to(self.root)
        with self.assertRaisesRegex(SystemExit,'旧配置目录'):
            self.install()
        self.assertTrue(self.legacy.is_symlink())
        self.assertFalse(self.fetches)

    def test_root_link(self):
        self.root.mkdir()
        self.state.symlink_to(self.root)
        with self.assertRaisesRegex(SystemExit,'真实目录'):
            self.install()
        self.assertFalse(self.fetches)

    def test_existing_volume_without_config(self):
        self.emulate_old()
        with patch.dict(os.environ,TEST_VOLUMES='lightout_pgdata'), self.assertRaises(subprocess.CalledProcessError):
            self.install()
        self.assertFalse((self.state/'ecs.env').exists())
