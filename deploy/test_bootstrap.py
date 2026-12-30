"""离线验证 README 的两个 ECS 入口，避免调用真实安装程序。"""
import getpass
import io
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
import warnings
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
bootstrap = runpy.run_path(str(ROOT / "install.py"))


class BootstrapTest(unittest.TestCase):
    def test_readme_commands(self):
        cmd = "curl -fsSL " + bootstrap["BASE"] + "/main/install."
        lines = (ROOT / "README.md").read_text(encoding="utf-8").splitlines()
        self.assertIn(cmd + "sh | bash", lines)
        self.assertIn(cmd + "py | sudo python3 -I - image", lines)

    def test_dispatch_and_terminal(self):
        ref = bootstrap["REVISION"]
        self.assertRegex(ref, r"^[0-9a-f]{40}$")
        for args, path in (([], "release/install.py"), (["image"], "deploy/image.py")):
            source = (ROOT / path).read_bytes()
            pipe, terminal = io.StringIO(), io.StringIO()
            with self.subTest(path=path), patch("sys.stdin", pipe), \
                    patch("urllib.request.urlopen", return_value=io.BytesIO(source)) as fetch, \
                    patch("builtins.open", return_value=terminal) as tty, patch("builtins.exec") as run:
                bootstrap["main"](args)
                fetch.assert_called_once_with(bootstrap["BASE"] + "/" + ref + "/" + path, timeout=90)
                run.assert_called_once()
                code, namespace = run.call_args[0]
                self.assertEqual(code.co_filename, path)
                self.assertEqual(namespace["ref"], ref)
                self.assertEqual(namespace["__name__"], "__main__")
                self.assertIs(sys.stdin, terminal if args else pipe)
                if args:
                    tty.assert_called_once_with("/dev/tty", encoding="utf-8")

    def test_refuse_visible_password(self):
        source = (ROOT / "deploy/image.py").read_bytes()

        def insecure_prompt(*args):
            warnings.warn("echo", getpass.GetPassWarning)

        with patch("urllib.request.urlopen", return_value=io.BytesIO(source)), \
                patch("builtins.exec", side_effect=insecure_prompt), \
                patch("sys.stdin", io.StringIO()), patch("builtins.open", side_effect=OSError), \
                self.assertRaisesRegex(SystemExit, "无法隐藏密码"):
            bootstrap["main"](["image"])

    def test_invalid_arguments_and_corrupt_download(self):
        with patch("urllib.request.urlopen", return_value=io.BytesIO(b"incomplete")) as fetch:
            with self.assertRaises(SystemExit):
                bootstrap["main"](["unknown"])
            fetch.assert_not_called()
            with self.assertRaisesRegex(SystemExit, "校验失败"):
                bootstrap["main"]([])


class ShellInstallTest(unittest.TestCase):
    def simulate(self, uid=0, packages=None, ready=True, expected=0, kernel="Linux x86_64"):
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
                ["/bin/bash"], input=(ROOT / "install.sh").read_bytes(), env={"PATH": tmp},
                cwd=tmp, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            self.assertEqual(result.returncode, expected, result.stdout)
            calls = (work / "calls").read_text()
            if expected:
                self.assertFalse((work / "launcher").exists())
            else:
                self.check_launcher((work / "launcher").read_text())
            return calls

    def check_launcher(self, script):
        url = bootstrap["BASE"] + "/" + bootstrap["REVISION"] + "/release/install.py"
        source = (ROOT / "release/install.py").read_bytes()
        for data in (source, b"incomplete"):
            run = Mock()
            with patch("urllib.request.urlopen", return_value=io.BytesIO(data)) as fetch:
                if data == source:
                    exec(script, {"exec": run})
                    code, namespace = run.call_args[0]
                    self.assertEqual(code.co_filename, "release/install.py")
                    self.assertEqual(namespace["ref"], bootstrap["REVISION"])
                    self.assertEqual(namespace["__name__"], "__main__")
                else:
                    with self.assertRaisesRegex(SystemExit, "校验失败"):
                        exec(script, {"exec": run})
                    run.assert_not_called()
                fetch.assert_called_once_with(url, timeout=90)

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
