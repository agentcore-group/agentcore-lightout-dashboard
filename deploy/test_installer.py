"""发布安装器契约。所有测试均可离线运行。"""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import cluster
import make_installer
import main
from test_deploy import Kubernetes


class InstallerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.tag = "lightout-v0.1.0"
        self.image = "registry.example.com/team/lightout-dashboard@sha256:" + "a"*64
        self.cli = make_installer.generate(self.work,self.tag,self.image)

    def execute(self,*args):
        return subprocess.run([sys.executable,"-I",self.cli.name,*args],cwd=str(self.work),
                              env={**os.environ,"HOME":str(self.work)},universal_newlines=True,
                              stdout=subprocess.PIPE,stderr=subprocess.PIPE)

    def test_archive(self):
        archive = self.cli.read_bytes()
        self.assertLess(len(archive),65536)
        other = make_installer.generate(self.work/"second",self.tag,self.image)
        self.assertEqual(archive,other.read_bytes())
        with zipfile.ZipFile(self.cli) as z:
            self.assertEqual(set(z.namelist()),set(make_installer.FILES)|{"__main__.py","release.json"})
        with self.assertRaises(ValueError):
            make_installer.generate(self.work,"main","example:latest")

    def test_no_build(self):
        for args in [("image","--push"),("acs","--build-push"),("ack","--build-push")]:
            r=self.execute(*args)
            self.assertEqual(r.returncode,2)
        self.assertEqual(self.execute("--version").stdout.splitlines(),[self.tag,self.image])

    def test_installed_cluster(self):
        for target in ("ack","acs"):
            for args in ((),("--db","external")):
                r=self.execute(target,"render",*args)
                self.assertEqual(r.returncode,0,r.stderr)
                objects=json.loads(r.stdout)["items"]
                self.assertEqual([o["kind"] for o in objects],["Service","Deployment"])
                self.assertEqual(objects[1]["spec"]["template"]["spec"]["containers"][0]["image"],self.image)
            for flag in ("--db","--pg-image","--storage-class"):
                self.assertEqual(self.execute(target,"render",flag,"internal").returncode,2)

    def test_ecs_without_source(self):
        docker = self.work/"docker"
        docker.write_text('#!/bin/sh\necho "$@" >> "$HOME/commands"\necho "$APP_IMAGE" >> "$HOME/images"\n')
        docker.chmod(0o700)
        with patch.dict(os.environ,{"PATH":str(self.work)}):
            for _ in range(2):
                r=self.execute("ecs")
                self.assertEqual(r.returncode,0,r.stderr)
        commands=(self.work/"commands").read_text()
        self.assertIn("pull --policy missing",commands)
        self.assertIn("up -d --no-build",commands)
        self.assertNotIn("docker build",commands)
        self.assertNotIn(" build ",commands)
        self.assertIn(self.image,(self.work/"images").read_text())
        cfg=self.work/".local/share/lightout/ecs.env"
        self.assertEqual(cfg.stat().st_mode & 0o777,0o600)
        self.assertNotIn(main.private_file(cfg)["ADMIN_PASSWORD"],r.stdout+commands)

    def test_interactive_db(self):
        k=Kubernetes()
        with patch("sys.argv",["deploy.sh","ack","--image",self.image,"--context","local","--db","external"]):
            opts=main.parse()
        with patch("sys.stdin.isatty",return_value=True), patch("builtins.input",side_effect=["pg.example.org","","","user"]), patch("getpass.getpass",return_value="dummy-password"), contextlib.redirect_stdout(io.StringIO()) as out:
            for _ in range(2):
                cluster.cluster(opts,k,main.require,main.image_name,main.private_file,main.credentials,main.SMOKE,None)
        self.assertNotIn("dummy-password",out.getvalue()+str(k.commands))
        self.assertNotIn(("statefulset","lightout-pg"),k.objects)


if __name__=="__main__":
    unittest.main()
