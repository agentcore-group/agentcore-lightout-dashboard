"""离线验证 README 的两个 ECS 入口，避免调用真实安装程序。"""
import getpass
import io
from pathlib import Path
import runpy
import sys
import unittest
import warnings
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
bootstrap = runpy.run_path(str(ROOT / "install.py"))


class BootstrapTest(unittest.TestCase):
    def test_readme_commands(self):
        cmd = "curl -fsSL " + bootstrap["BASE"] + "/main/install.py | sudo python3 -I"
        lines = (ROOT / "README.md").read_text(encoding="utf-8").splitlines()
        self.assertIn(cmd, lines)
        self.assertIn(cmd + " - image", lines)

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
