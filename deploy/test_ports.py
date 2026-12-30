"""ECS 端口检查和 Compose 启动竞争。"""
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import main


class PortTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)/"ecs.env"
        self.settings = dict(HD_BIND="127.0.0.1", HD_PORT="8080", DB_PASSWORD="keep")
        self.compose = Mock(return_value="")
        busy = patch.object(main,"port_busy",return_value=False)
        self.busy = busy.start()
        self.addCleanup(busy.stop)

    def start(self, automatic=True):
        main.start_ecs(self.compose,self.settings,self.path,automatic)
        saved = main.private_file(self.path)
        self.assertEqual(saved,self.settings)
        self.assertEqual(saved["DB_PASSWORD"],"keep")
        return saved["HD_PORT"]

    def test_default_free(self):
        self.assertEqual(self.start(),"8080")

    def test_old_partial_and_multiple_conflicts(self):
        self.path.write_text("HD_PORT=8080\n")
        self.busy.side_effect = lambda bind,p:p in (8080,8081)
        self.compose.side_effect = [subprocess.CalledProcessError(1,"port"),None]
        self.assertEqual(self.start(),"8082")
        self.assertEqual(self.compose.call_count,2)

    def test_keep_current_mapping(self):
        self.path.touch()
        self.settings["HD_PORT"]="8082"
        self.busy.return_value = True
        self.compose.return_value = "127.0.0.1:8082\n"
        self.assertEqual(self.start(),"8082")

    def test_prefer_saved_port_when_free(self):
        self.settings["HD_PORT"]="8083"
        self.assertEqual(self.start(),"8083")

    def test_explicit_conflict(self):
        self.busy.return_value = True
        with self.assertRaisesRegex(SystemExit,"8080"):
            self.start(False)
        self.assertFalse(self.path.exists())
        self.compose.assert_not_called()

    def test_race_after_preflight(self):
        err="Bind for 127.0.0.1:8080 failed: port is already allocated"
        self.compose.side_effect = [subprocess.CalledProcessError(1,"up",stderr=err),None]
        self.assertEqual(self.start(),"8081")
        self.assertEqual(self.compose.call_count,2)

    def test_no_retry_for_other_errors(self):
        for err in ["app unhealthy","Bind for 127.0.0.1:80801 failed: port is already allocated"]:
            self.compose.reset_mock()
            self.compose.side_effect = subprocess.CalledProcessError(1,"up",stderr=err)
            with self.assertRaises(subprocess.CalledProcessError):
                self.start()
            self.assertEqual(self.compose.call_count,1)

    def test_exhaustion(self):
        self.busy.return_value = True
        with self.assertRaisesRegex(SystemExit,"8099"):
            self.start()
        self.assertFalse(self.path.exists())
        self.compose.assert_not_called()

    def test_wildcard_checks_all_interfaces(self):
        self.settings["HD_BIND"]="0.0.0.0"
        self.busy.side_effect=[True,False]
        self.assertEqual(self.start(),"8081")
        self.busy.assert_called_with("0.0.0.0",8081)
        self.assertEqual(main.private_file(self.path)["HD_BIND"],"0.0.0.0")

    def test_wildcard_docker_conflict(self):
        self.settings["HD_BIND"]="0.0.0.0"
        err="Bind for 0.0.0.0:8080 failed: port is already allocated"
        self.compose.side_effect = [subprocess.CalledProcessError(1,"up",stderr=err),None]
        self.assertEqual(self.start(),"8081")

    def test_switch_binding_same_instance(self):
        self.path.touch()
        self.busy.return_value = True
        for previous,requested in [("0.0.0.0","127.0.0.1"),("127.0.0.1","0.0.0.0")]:
            self.compose.return_value = previous+":8080\n"
            self.settings["HD_BIND"]=requested
            self.assertEqual(self.start(False),"8080")
            self.assertEqual(main.private_file(self.path)["HD_BIND"],requested)

    def test_metadata_hardened_mode(self):
        token = Mock(status=200)
        token.read.return_value=b"short-lived"
        address = Mock(status=200)
        address.read.return_value=b"47.96.1.2"
        with patch.object(Path,"is_file",return_value=True), patch.object(Path,"read_bytes",return_value=b"Alibaba Cloud"), \
             patch.object(main.http.client,"HTTPConnection") as http:
            conn=http.return_value
            conn.getresponse.side_effect=[token,Mock(status=404),address]
            self.assertEqual(main.ecs_public_ip(),"47.96.1.2")
            calls=conn.request.call_args_list
            self.assertEqual(calls[0][0][:2],("PUT","/latest/api/token"))
            for call in calls[1:]:
                self.assertEqual(call[1]["headers"]["X-aliyun-ecs-metadata-token"],"short-lived")
            conn.getresponse.side_effect=[Mock(status=403)]
            self.assertIsNone(main.ecs_public_ip())
            self.assertEqual(conn.request.call_count,4)

    def test_access_instructions(self):
        import io
        self.settings.update(HD_PORT="8083",HD_BIND="0.0.0.0")
        for response,host in [("47.96.1.2","47.96.1.2"),(TimeoutError(),"<ECS公网IP>")]:
            with patch.object(main,"ecs_public_ip",side_effect=[response]), patch("sys.stdout",new_callable=io.StringIO) as out:
                main.show_access(self.settings,"")
                self.assertIn("http://"+host+":8083/",out.getvalue())
                self.assertNotIn("ssh -N",out.getvalue())
        with patch.object(main,"ecs_public_ip") as metadata, patch("sys.stdout",new_callable=io.StringIO) as out:
            self.settings["HD_BIND"]="127.0.0.1"
            main.show_access(self.settings,"")
            metadata.assert_not_called()
            self.assertIn("ssh -N",out.getvalue())
