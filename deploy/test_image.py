"""预构建镜像入口回归测试。无需 Docker、云账号或外部网络。"""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import image
import sync_readme


class ImageInstall(unittest.TestCase):
    def test_separate_instance_and_repeat_install(self):
        with tempfile.TemporaryDirectory() as parent, patch.object(image, 'resolve', side_effect=lambda images: images[0]), \
                patch.object(subprocess, 'run') as run:
            root = Path(parent)/'lightout-image'
            rev = 'a'*40
            fetched = []

            def fetch(name):
                fetched.append(name)
                return (Path(__file__).parent/name).read_bytes()

            previous = os.umask(0o077)
            self.addCleanup(os.umask, previous)
            image.install(root, rev, fetch)
            entry = root/rev/'deploy'/'entry.py'
            compile(entry.read_bytes(), str(entry), 'exec')
            self.assertIn('lightout-image', entry.read_text())
            self.assertIn(rev, (root/'deploy.sh').read_text())
            args = run.call_args[0][0]
            self.assertIn(image.APP, args)
            self.assertIn(image.SOURCES[0]+image.PG, args)
            self.assertNotIn('npm', ' '.join(args))
            state = root/'.lightout'/'ecs.env'
            state.write_text('preserve')
            image.install(root, rev, fetch)
            self.assertEqual(state.read_text(), 'preserve')
            self.assertEqual(fetched, list(image.FILES))

    def test_no_change_on_failed_pull(self):
        with tempfile.TemporaryDirectory() as parent, patch.object(image, 'resolve', side_effect=SystemExit), \
                patch.object(subprocess, 'run'):
            previous = os.umask(0o077)
            self.addCleanup(os.umask, previous)
            root = Path(parent)
            (root/'deploy.sh').write_text('previous')
            with self.assertRaises(SystemExit):
                image.install(root, 'a'*40, lambda name: b'example')
            self.assertEqual((root/'deploy.sh').read_text(), 'previous')

    def test_login_uses_temporary_config(self):
        with patch.object(image.sys.stdin, 'isatty', return_value=True), \
                patch('builtins.input', return_value='user'), \
                patch.object(image.getpass, 'getpass', return_value='private-test-value'), \
                patch.object(subprocess, 'run') as run:
            image.login_and_pull(image.APP)
            login, pull = run.call_args_list
            self.assertNotIn('private-test-value', ' '.join(login[0][0]))
            self.assertIn('--password-stdin', login[0][0])
            self.assertEqual(login[1]['input'], b'private-test-value\n')
            self.assertEqual(login[0][0][:3], pull[0][0][:3])
            self.assertFalse(Path(login[0][0][2]).exists())

    def test_manifests_use_same_image_and_no_baked_secrets(self):
        folder = Path(__file__).parent/'kubernetes'
        for name in ('lightout.yaml', 'lightout-with-postgres.yaml'):
            text = (folder/name).read_text()
            namespace, resources = text.split('\n---\n', 1)
            self.assertEqual(namespace, 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: lightout')
            for resource in resources.split('\n---\n'):
                self.assertIn('  namespace: lightout', resource.splitlines())
            self.assertEqual(text.count('image: '+image.APP+'\n'), 3)
            self.assertNotIn('imagePullSecrets:', text)
            self.assertNotIn(':latest', text)
            self.assertIn('kind: Job', text)
            self.assertIn('kind: Role\n', text)
            self.assertNotIn('kind: ClusterRole', text)
            self.assertNotIn('type: LoadBalancer', text)
            self.assertNotIn('ADMIN_PASSWORD: ', text)
            self.assertNotIn('SECRET_MASTER_KEY: ', text)
            internal = name == 'lightout-with-postgres.yaml'
            self.assertEqual('kind: PersistentVolumeClaim' in text, internal)
            self.assertEqual('kind: StatefulSet' in text, internal)
            self.assertEqual(image.SOURCES[0]+image.PG in text, internal)
            self.assertEqual('PGSSLMODE: verify-full' in text, not internal)

    def test_readme_embeds_current_manifests(self):
        doc = (sync_readme.ROOT/'README.md').read_text(encoding='utf-8')
        self.assertIn('### 准备命名空间', doc)
        self.assertNotRegex(doc, r'按需配置外部访问|kind: Ingress|type: LoadBalancer')
        self.assertNotRegex(doc, r'(?s)<details[^>]*>(?:(?!</details>).)*```yaml\n')
        self.assertNotRegex(doc, r'\[下载[^\]]*\.ya?ml\]')
        self.assertNotRegex(doc, r'kubectl apply[^\n]*-f \S+\.ya?ml')
        self.assertTrue(doc == sync_readme.render(doc), '请先运行 python3 deploy/sync_readme.py')
