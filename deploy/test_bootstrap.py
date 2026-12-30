"""离线验证 ECS 安装命令和 ACK、ACS 部署清单。"""
import io
import os
import tarfile
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
bootstrap = runpy.run_path(str(ROOT / "install.py"))


class BootstrapTest(unittest.TestCase):
    def test_readme_commands(self):
        lines = (ROOT / "README.md").read_text(encoding="utf-8").splitlines()
        ecs = lines[lines.index("## 单台 ECS"):lines.index("## ACK 或 ACS")]
        self.assertEqual([line for line in ecs if line.startswith("curl ")], [
            "curl -f https://api.github.com/repos/agentcore-group/agentcore-lightout-dashboard/contents/install.sh "
            "-H 'Accept:application/vnd.github.raw' | bash",
            "curl -f https://api.github.com/repos/agentcore-group/agentcore-lightout-dashboard/contents/install.sh "
            "-H 'Accept:application/vnd.github.raw' | bash -s -- --external-pg"
        ])
        self.assertFalse(any("install.py" in line for line in lines))

    def test_inline_kubernetes_manifest(self):
        from sync_readme import render
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        self.assertEqual(render(readme), readme)
        self.assertEqual(readme.count("<!-- manifest: deploy/kubernetes/"), 1)
        with self.assertRaises(ValueError):
            render(readme + readme)

    def test_english_readme_uses_the_same_commands_and_manifest(self):
        from sync_readme import render, IMAGE
        english = (ROOT / "README.en.md").read_text(encoding="utf-8")
        chinese = (ROOT / "README.md").read_text(encoding="utf-8")
        self.assertEqual(render(english, english=True), english)
        self.assertIn(f"IMAGE='{IMAGE}'", english)
        commands = lambda text: [s for s in text.splitlines() if s.startswith("curl ")]
        self.assertEqual(commands(english), commands(chinese))

    def test_customer_registry_and_external_postgres(self):
        from sync_readme import IMAGE, load_manifest
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        self.assertIn(f"IMAGE='{IMAGE}'", readme)
        self.assertNotIn("ghcr.io/", readme)
        body = load_manifest()
        self.assertIn("name: lightout-db", body)
        for token in ("imagePullSecrets", "kubernetes.io/dockerconfigjson", "kind: StatefulSet",
                      "kind: PersistentVolumeClaim", "storageClassName:"):
            self.assertNotIn(token, body)
        custom = "registry.example.org:5000/team/dashboard:v2"
        images = [line.strip().split()[1] for line in body.replace(IMAGE, custom).splitlines()
                  if line.strip().startswith("image: ")]
        self.assertEqual(images, [custom] * 3)

    def test_mismatched_image_placeholder_rejected(self):
        from sync_readme import MANIFEST, IMAGE, load_manifest
        body = (ROOT / MANIFEST).read_text(encoding="utf-8")
        with patch.object(Path, "read_text", return_value=body.replace(IMAGE, "other:v1", 1)):
            with self.assertRaisesRegex(ValueError, "示例镜像地址"):
                load_manifest()

    def test_legacy_bootstrap(self):
        ref = bootstrap["REVISION"]
        self.assertRegex(ref, r"^[0-9a-f]{40}$")
        path = "release/install.py"
        source = (ROOT / path).read_bytes()
        with patch("urllib.request.urlopen", return_value=io.BytesIO(source)) as fetch, patch("builtins.exec") as run:
            bootstrap["main"]([])
            fetch.assert_called_once_with(bootstrap["BASE"] + "/" + ref + "/" + path, timeout=90)
            run.assert_called_once()
            code, namespace = run.call_args[0]
            self.assertEqual(code.co_filename, path)
            self.assertEqual(namespace["ref"], ref)
            self.assertEqual(namespace["__name__"], "__main__")

    def test_invalid_arguments_and_corrupt_download(self):
        with patch("urllib.request.urlopen", return_value=io.BytesIO(b"incomplete")) as fetch:
            for option in ("unknown", "image"):
                with self.assertRaises(SystemExit):
                    bootstrap["main"]([option])
            fetch.assert_not_called()
            with self.assertRaisesRegex(SystemExit, "校验失败"):
                bootstrap["main"]([])


class ShellInstallTest(unittest.TestCase):
    def simulate(self, uid=0, packages=None, ready=True, expected=0, kernel="Linux x86_64", script=None, args=()):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            (work / "bash").symlink_to("/bin/bash")

            def stub(name, body):
                file = work / name
                file.write_text('#!/bin/bash\necho "' + name + ' $*" >> calls\n' + body + '\n')
                file.chmod(0o755)

            stub("uname", 'echo "' + kernel + '"')
            stub("id", "echo " + str(uid))
            stub("sudo", '[[ $1 == -- ]] && shift; exec "$@"')
            if ready:
                (work / "ready").touch()
            if packages:
                stub(packages, 'if [[ " $* " == *" install "* ]]; then : >ready; fi')
            stub("python3", """
[[ $1 == -I && -f ready ]] || exit 1
if [[ $2 == - ]]; then /bin/cat >launcher; fi
""")
            result = subprocess.run(
                ["/bin/bash", "-s", "--", *args], input=script.encode() if script else (ROOT / "install.sh").read_bytes(), env={"PATH": tmp},
                cwd=tmp, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            self.assertEqual(result.returncode, expected, result.stdout)
            calls = (work / "calls").read_text() if (work / "calls").exists() else ""
            if expected:
                self.assertFalse((work / "launcher").exists())
            else:
                self.assertEqual((work / "launcher").read_text(), self.script + "\n")
            return calls

    script = (ROOT / "install.sh").read_text().split("<<'PY'\n")[1].split("\nPY\n")[0]
    paths = ("deploy/ecs_pg.py", "deploy/check-pg.cjs", "release/compose-external.yaml",
             "release/install.py", "release/app.tar.xz", "release/start.sh",
             "release/compose.yaml", "release/entry.py", "deploy/main.py",
             "deploy/cluster.py", "deploy/smoke.cjs", "deploy/install-docker.sh")
    repo = "agentcore-group/agentcore-lightout-dashboard"
    rev = bootstrap["REVISION"]

    def archive(self, corrupt=False):
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode="w:gz", compresslevel=1) as tar:
            for path in self.paths:
                body = (ROOT / path).read_bytes()
                if corrupt and path == "deploy/smoke.cjs":
                    body += b"!"
                member = tarfile.TarInfo("agentcore-lightout-dashboard-" + self.rev + "/" + path)
                member.size = len(body)
                tar.addfile(member, io.BytesIO(body))
        data.seek(0)
        return data

    def launch(self, download, external=False):
        def check_files(fetch, external_pg):
            self.assertEqual(external_pg, external)
            self.assertEqual(os.environ["LIGHTOUT_REVISION"], self.rev)
            for path in self.paths:
                self.assertEqual(fetch(path), (ROOT / path).read_bytes())

        main = Mock(side_effect=check_files)

        def load(code, namespace):
            self.assertEqual(code.co_filename, "release/install.py")
            self.assertEqual(namespace["ref"], self.rev)
            self.assertNotEqual(namespace["__name__"], "__main__")
            namespace["main"] = main

        args = ["-"] + (["--external-pg"] if external else [])
        with patch.object(sys, "argv", args), patch.dict(os.environ), patch("urllib.request.urlopen", side_effect=download):
            exec(self.script, {"exec": load})
        main.assert_called_once()

    def test_external_argument_survives_sudo_and_stdin(self):
        for uid in (0, 1000):
            calls = self.simulate(uid=uid, args=("--external-pg",))
            self.assertIn("python3 -I - --external-pg", calls)
        self.simulate(args=("--unknown",), expected=1)
        self.simulate(args=("--external-pg", "ignored"), expected=1)
        self.launch(Mock(return_value=self.archive()), external=True)

    def test_codeload_only(self):
        download = Mock(return_value=self.archive())
        self.launch(download)
        download.assert_called_once_with("https://codeload.github.com/" + self.repo + "/tar.gz/" + self.rev,
                                         timeout=90)

    def test_fallback_to_contents_api(self):
        def download(request, timeout):
            if isinstance(request, str):
                raise ConnectionResetError()
            self.assertEqual(request.get_header("Accept"), "application/vnd.github.raw+json")
            base = "https://api.github.com/repos/" + self.repo + "/contents/"
            self.assertTrue(request.full_url.startswith(base))
            self.assertEqual(request.full_url.split("?")[1], "ref=" + self.rev)
            path = request.full_url[len(base):].split("?")[0]
            self.assertIn(path, self.paths)
            return (ROOT / path).open("rb")

        self.launch(download)

    def test_refuse_corrupt_files_or_failed_download(self):
        with self.assertRaisesRegex(SystemExit, "校验失败"):
            self.launch(Mock(return_value=self.archive(corrupt=True)))
        with self.assertRaisesRegex(SystemExit, "无法下载"):
            self.launch(Mock(side_effect=ConnectionResetError()))

    def test_root_reuses_runtime(self):
        calls = self.simulate(packages="dnf")
        self.assertNotIn("sudo", calls)
        self.assertNotIn("dnf", calls)

    def test_sudo_and_missing_runtime(self):
        for manager in ("dnf", "yum", "apt-get"):
            with self.subTest(manager=manager):
                calls = self.simulate(uid=1000, packages=manager, ready=False)
                self.assertIn("sudo -- bash", calls)
                self.assertIn(manager + " install", calls)
                self.assertIn("python3 ca-certificates", calls)

    def test_stop_before_deployment(self):
        self.simulate(ready=False, expected=1)
        calls = self.simulate(uid=1000, kernel="Linux aarch64", expected=1)
        self.assertNotIn("sudo", calls)

    def test_release_assets(self):
        from build_ecs_release import write_assets
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            write_assets(out)
            bootstrap = (out / "ecs.sh").read_bytes()
            self.assertEqual(bootstrap, (ROOT / "install.sh").read_bytes())
            self.assertLess(len(bootstrap), 16 * 1024)
            self.assertIn(b"codeload.github.com", bootstrap)
            script = (out / "install.sh").read_text(encoding="utf-8")
        self.assertNotIn("codeload.github.com", script)
        self.assertNotIn("api.github.com", script)
        self.assertNotIn("raw.githubusercontent.com", script)
        with patch.object(self, "script", script.split("<<'PY'\n")[1].split("\nPY\n")[0]):
            self.launch(Mock(side_effect=AssertionError("不应访问网络")))
            self.simulate(script=script)
