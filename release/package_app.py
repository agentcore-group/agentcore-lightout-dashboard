"""在干净的源码目录构建前端和后端后运行，生成 ECS 所需的轻量应用包。"""
from hashlib import sha256
import io
import lzma
from pathlib import Path
import re
import tarfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent


def build():
    files = ['index.html', 'backend/package.json', 'backend/package-lock.json', 'backend/presets/dev-team-1.0.0.zip']
    for folder in ['backend/dist', 'backend/postgres', 'assets', 'visual-lab']:
        for path in (ROOT / folder).rglob('*'):
            if path.is_symlink() or path.name.startswith('.') or path.suffix in {'.pem', '.key', '.env', '.dump'}:
                raise ValueError('检查构建目录中的非发布文件：' + str(path))
            if path.is_file():
                files.append(path.relative_to(ROOT).as_posix())
    if 'backend/dist/index.js' not in files:
        raise SystemExit('请先在 backend 目录执行 npm run build')
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w') as archive:
        for name in sorted(files):
            data = (ROOT / name).read_bytes()
            info = tarfile.TarInfo('app/' + name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    (HERE/'app.tar.xz').write_bytes(lzma.compress(buf.getvalue(), preset=6))
    installer = HERE/'install.py'
    script = installer.read_text()
    for key, path in [('APP_SHA', HERE/'app.tar.xz'), ('ENTRY_SHA', HERE/'entry.py'), ('MAIN_SHA', ROOT/'deploy/main.py')]:
        digest = sha256(path.read_bytes()).hexdigest()
        script, count = re.subn(r"^" + key + " = '[0-9a-f]{64}'$", key + " = '" + digest + "'", script, flags=re.M)
        if count != 1:
            raise ValueError('未找到唯一校验值 ' + key)
    installer.write_text(script)


if __name__ == '__main__':
    build()
