import unittest
from unittest.mock import patch
import subprocess
from tempfile import TemporaryDirectory
from pathlib import Path
import install as app

def ref(i,name):
    return app.SOURCES[i]+'/'+name+'@sha256:'+app.IMAGES[name]

class TestRuntime(unittest.TestCase):
    def test_both_images(self):
        local=set()
        calls=[]
        def execute(cmd,**kw):
            image=cmd[-1]
            if cmd[1]=='image':
                return subprocess.CompletedProcess(cmd,0 if image in local else 1,stdout=b'linux/amd64\n')
            calls.append(image)
            self.assertEqual(cmd[1:4],['pull','--platform','linux/amd64'])
            self.assertTrue(kw['timeout'] and kw['check'])
            if image.startswith(app.SOURCES[0]):
                raise subprocess.TimeoutExpired(cmd,300)
            if image==ref(1,'postgres'):
                raise subprocess.CalledProcessError(1,cmd)
            local.add(image)
        with patch.object(subprocess,'run',side_effect=execute):
            expected=(ref(1,'node'),ref(2,'postgres'))
            self.assertEqual(app.runtime(),expected)
            self.assertEqual(app.runtime(),expected)
        self.assertEqual(calls,[ref(0,'node'),ref(1,'node'),ref(0,'postgres'),ref(1,'postgres'),ref(2,'postgres')])
    def test_external_does_not_resolve_postgres(self):
        with patch.object(app,'resolve_image',return_value=ref(0,'node')) as resolve:
            self.assertEqual(app.runtime(True),(ref(0,'node'),None))
            resolve.assert_called_once_with('node')

    def test_existing(self):
        with patch.object(app,'cached',side_effect=lambda img:img.startswith(app.SOURCES[1])),patch.object(subprocess,'run') as docker:
            self.assertEqual(app.runtime(),(ref(1,'node'),ref(1,'postgres')))
            docker.assert_not_called()
    def test_invalid_platform(self):
        with patch.object(subprocess,'run',return_value=subprocess.CompletedProcess([],0,b'linux/arm64')):
            self.assertFalse(app.cached(ref(0,'node')))
            with self.assertRaisesRegex(SystemExit,'node 镜像拉取失败'):
                app.runtime()
    def test_no_source(self):
        with patch.object(app,'cached',return_value=False),patch.object(subprocess,'run',side_effect=subprocess.CalledProcessError(1,'docker')) as docker:
            with self.assertRaisesRegex(SystemExit,'node 镜像拉取失败'):
                app.runtime()
            self.assertEqual(docker.call_count,len(app.SOURCES))
            self.assertTrue(all(a[0][0][1]=='pull' for a in docker.call_args_list))
    def test_npm(self):
        for status,error,expected in [(125,b'docker: ETIMEDOUT',1),(1,b'npm error ENOSPC',1),(1,b'npm error code ETIMEDOUT',2),(1,b'npm error code E502',2),(0,b'',1)]:
            with self.subTest(error=error),TemporaryDirectory() as tmp:
                dest=Path(tmp)
                (dest/'app/backend').mkdir(parents=True)
                with patch.object(subprocess,'run',side_effect=[subprocess.CompletedProcess([],status,stderr=error),subprocess.CompletedProcess([],0,stderr=b'')]) as docker:
                    if expected==1 and status:
                        with self.assertRaises(SystemExit):
                            app.prepare(dest,ref(1,'node'))
                    else:
                        app.prepare(dest,ref(1,'node'))
                    self.assertEqual(docker.call_count,expected)
                    for args,kw in docker.call_args_list:
                        self.assertIn('--pull=never',args[0])
                        self.assertIn(ref(1,'node'),args[0])
                    if expected==2:
                        self.assertIn('--registry=https://registry.npmjs.org',docker.call_args[0][0])
