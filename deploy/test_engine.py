"""离线测试 Docker 预检，命令均由临时目录中的测试替身处理。"""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('install-docker.sh')

class EngineTest(unittest.TestCase):
    def simulate(self, system, version, flags='', expected=0):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            release = work/'os-release'
            release.write_text('ID='+system+'\nVERSION_ID='+version+'\n')
            script = SCRIPT.read_text().replace('/etc/os-release',str(release))
            log = work/'calls'
            def stub(name, body):
                dest = work/name
                dest.write_text('#!/bin/bash\necho "'+name+' $*" >>calls\n'+body+'\n')
                dest.chmod(0o755)
            stub('uname','if [[ $1 == -s ]]; then echo Linux; else echo x86_64; fi')
            stub('id','echo 0')
            stub('systemctl','case $1 in is-active) [[ -e running ]];; start|enable) : >running;; esac')
            stub('python3','[[ $1 == -I ]] || exit 1; : >plugin')
            for name in ('apt-get','dnf'):
                stub(name,'if [[ "$*" == *install* ]]; then /bin/cp engine docker; fi')
            stub('engine',"""
case "$*" in
  --version) echo 'Docker version 24.0.9';;
  info) [[ -f running ]];;
  'compose version') [[ -f plugin ]];;
  'compose up --help') [[ -f plugin ]] && echo --wait-timeout;;
  *) exit 1;;
esac""")
            if 'installed' in flags:
                (work/'docker').symlink_to(work/'engine')
            for item in ('running','plugin'):
                if item in flags:
                    (work/item).touch()
            result = subprocess.run(['/bin/bash','-s'],input=script,universal_newlines=True,
                                    cwd=tmp,env={'PATH':tmp},stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
            self.assertEqual(result.returncode,expected,result.stdout)
            return log.read_text(),result.stdout

    def test_existing_engine(self):
        for distro in ('alinux','ubuntu','debian','other'):
            with self.subTest(distro=distro):
                calls,_=self.simulate(distro,'4','installed running')
                self.assertIn('python3 -I',calls)
                for cmd in ('systemctl','apt-get','dnf'):
                    self.assertNotIn(cmd,calls)
    def test_running(self):
        calls,_=self.simulate('alinux','4','installed running plugin')
        self.assertNotIn('systemctl',calls)
        self.assertNotIn('python3',calls)
    def test_stopped(self):
        calls,_=self.simulate('ubuntu','24.04','installed plugin')
        self.assertIn('systemctl start docker',calls)
        self.assertNotIn('python3',calls)
    def test_install(self):
        for system,ver,package in [('alinux','3','centos/8/'),('alinux','4','install moby'),
            ('ubuntu','24.04','docker.io'),('debian','12','docker.io'),('rhel','9.4','rhel/9/'),
            ('centos','9','centos/9/'),('rocky','8.9','centos/8/'),('almalinux','10','centos/10/'),
            ('anolis','8.10','centos/8/'),('fedora','41','moby-engine'),('amzn','2023','install docker')]:
            with self.subTest(os=system,ver=ver):
                calls,_=self.simulate(system,ver)
                self.assertIn(package,calls)
                self.assertIn('systemctl enable --now docker',calls)
    def test_unknown(self):
        calls,out=self.simulate('other','1',expected=1)
        self.assertIn('无自动安装规则',out)
        self.assertNotIn('install',calls)
