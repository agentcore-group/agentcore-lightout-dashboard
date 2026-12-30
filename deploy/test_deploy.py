"""命令行部署回归。模拟 kubectl，不访问集群或 Docker。"""
import base64
import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import main
import cluster


class Kubernetes:
    def __init__(self):
        self.objects = {}
        self.commands = []

    def __call__(self, *cmd, data=None, **kwargs):
        assert cmd[:5] == ("kubectl","--context","local","-n","lightout")
        cmd = cmd[5:]
        self.commands.append(cmd)
        if cmd[0] == "get":
            obj = self.objects.get((cmd[1].lower(),cmd[2]))
            return json.dumps(obj) if obj else ""
        if cmd[:2] == ("create","namespace"):
            self.objects["namespace",cmd[2]]={"metadata":{"name":cmd[2]}}
        if data:
            obj = json.loads(data)
            key = obj["kind"].lower(),obj["metadata"]["name"]
            if key[0] == "secret":
                assert key not in self.objects and cmd[0]=="create"
                obj["data"]={k:base64.b64encode(v.encode()).decode() for k,v in obj.pop("stringData").items()}
            self.objects[key] = obj


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name)/"db.env"
        self.db.write_text("DB_NAME=lightout\nDB_PASSWORD=pa$#s=x yz\nDB_HOST=db.example.net\nDB_PORT=5432\nDB_USER=hd\n")
        self.db.chmod(0o600)
        self.k=Kubernetes()

    def options(self,target="ack",extra=()):
        args = ["deploy.sh",target,"--context","local","--image","acr.example.net/test/app:100"]
        with patch("sys.argv",args+list(extra)):
            return main.parse()

    def apply(self,o):
        with contextlib.redirect_stdout(io.StringIO()) as buf:
            cluster.cluster(o,self.k,main.require,main.image_name,main.private_file,main.credentials,main.SMOKE,None)
        self.assertNotIn("pa$#",buf.getvalue())
        self.assertNotIn("pa$#",str(self.k.commands))

    def test_external_database_on_both_clusters(self):
        for target in ("ack","acs"):
            with self.subTest(target=target):
                self.k=Kubernetes()
                o=self.options(target,["--db-file",str(self.db)])
                self.apply(o)
                saved=self.k.objects["secret","lightout-config"]["data"].copy()
                self.apply(self.options(target,["--db","external"]))
                self.assertEqual(saved,self.k.objects["secret","lightout-config"]["data"])
                self.assertEqual(len(base64.b64decode(saved["SECRET_MASTER_KEY"])),64)
                self.assertEqual(set(self.k.objects), {
                    ("namespace","lightout"), ("secret","lightout-config"),
                    ("service","lightout"), ("deployment","lightout")})
                self.assertEqual(base64.b64decode(saved["DB_PASSWORD"]),b"pa$#s=x yz")
                self.assertEqual(base64.b64decode(saved["PGSSLMODE"]),b"verify-full")
                self.assertNotIn("pa$#",json.dumps(cluster.resources(o)))

    def test_missing_database_does_not_create_resources(self):
        with patch("sys.stdin.isatty",return_value=False), self.assertRaisesRegex(SystemExit,"--db-file"):
            self.apply(self.options())
        self.assertFalse(self.k.objects)

    def test_refuse_switch_and_lost_key(self):
        o=self.options(extra=["--db-file",str(self.db)])
        self.apply(o)
        self.k.objects["secret","lightout-config"]["metadata"]["labels"]["lightout-db"]="internal"
        with self.assertRaisesRegex(SystemExit,"禁止原地切换"):
            self.apply(o)
        del self.k.objects["secret","lightout-config"]
        with self.assertRaisesRegex(SystemExit,"原 Secret 丢失"):
            self.apply(o)

    def test_existing_foreign_resources(self):
        self.k.objects["service","lightout"]={"metadata":{"name":"lightout"}}
        with self.assertRaisesRegex(SystemExit,"不覆盖其他应用"):
            self.apply(self.options(extra=["--db-file",str(self.db)]))
        self.assertNotIn(("secret","lightout-config"),self.k.objects)

    def test_invalid_inputs(self):
        self.db.chmod(0o644)
        with self.assertRaises(SystemExit):
            self.apply(self.options(extra=["--db-file",str(self.db)]))
        self.assertFalse(self.k.commands)
        with self.assertRaises(SystemExit):
            self.apply(self.options(extra=["--context",""]))
        with self.assertRaises(SystemExit):
            self.apply(self.options(extra=["--image","app:latest"]))

    def test_private_ca(self):
        ca=self.db.parent/"ca"
        ca.write_text("-----BEGIN CERTIFICATE-----\nexample\n-----END CERTIFICATE-----")
        self.apply(self.options(extra=["--db-file",str(self.db),"--ca",str(ca)]))
        self.apply(self.options())
        spec=self.k.objects["deployment","lightout"]["spec"]
        self.assertIn("NODE_EXTRA_CA_CERTS",json.dumps(spec))
        self.assertNotIn("BEGIN CERTIFICATE",json.dumps(spec))


if __name__=="__main__":
    unittest.main()
