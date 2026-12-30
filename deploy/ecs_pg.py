"""单台 ECS 预编译应用的外部 PostgreSQL 配置。"""
import getpass
import hashlib
import ipaddress
from pathlib import Path
import re
import ssl
import subprocess
import sys
import warnings

KEYS = ('EXTERNAL_HOST', 'EXTERNAL_PORT', 'EXTERNAL_NAME', 'EXTERNAL_USER',
        'EXTERNAL_PASSWORD', 'EXTERNAL_SSL', 'EXTERNAL_CA')


def ask(label, default=''):
    print(label + (' [' + default + ']' if default else '') + '：', end='', file=sys.stderr, flush=True)
    try:
        # curl | bash 和引导脚本均会占用 stdin。
        with open('/dev/tty', encoding='utf-8') as tty:
            line = tty.readline()
    except OSError:
        raise SystemExit('请通过交互式 SSH 终端配置外部 PostgreSQL。')
    if not line:
        raise SystemExit('已取消配置')
    return line.strip() or default


def password():
    with warnings.catch_warnings():
        warnings.simplefilter('error', getpass.GetPassWarning)
        try:
            return getpass.getpass('数据库密码（隐藏输入）：')
        except (getpass.GetPassWarning, EOFError, OSError):
            raise SystemExit('终端无法隐藏密码，已取消配置。请在交互式 SSH 终端重试。')


def validate(cfg):
    for key in KEYS:
        value = cfg.get(key, '')
        if key != 'EXTERNAL_CA' and (not value or not value.isprintable()):
            raise SystemExit('请填写有效的数据库配置 ' + key)
    if not re.fullmatch(r'[0-9]{1,5}', cfg['EXTERNAL_PORT']) or not 1 <= int(cfg['EXTERNAL_PORT']) <= 65535:
        raise SystemExit('数据库端口应为 1–65535')
    if cfg['EXTERNAL_SSL'] not in ('verify-full', 'disable'):
        raise SystemExit('SSL 模式应为 verify-full 或 disable')
    host = cfg['EXTERNAL_HOST']
    try:
        ipaddress.ip_address(host)
    except ValueError:
        if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]*', host):
            raise SystemExit('数据库主机请只填域名或 IP，端口单独填写')
    else:
        if cfg['EXTERNAL_SSL'] == 'verify-full':
            raise SystemExit('verify-full 请使用与证书匹配的数据库域名')
    if cfg.get('EXTERNAL_CA') and not re.fullmatch('[a-f0-9]{64}', cfg['EXTERNAL_CA']):
        raise SystemExit('数据库 CA 证书标识无效')


def ca_dir(state):
    folder = state / 'db-ca'
    if folder.is_symlink():
        raise SystemExit('数据库 CA 目录不能是符号链接')
    folder.mkdir(mode=0o700, exist_ok=True)
    # 容器内的 node 用户需要读取公开证书。此目录只存放 CA。
    folder.chmod(0o755)
    return folder


def store_ca(state, name):
    path = Path(name).expanduser()
    if not path.is_file() or path.stat().st_size > 1024 * 1024:
        raise SystemExit('请提供 PEM 格式的 CA 公共证书文件')
    try:
        pem = path.read_text(encoding='ascii').strip()
        if not re.fullmatch(r'(?:-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\s]+-----END CERTIFICATE-----\s*)+', pem):
            raise ValueError()
        ssl.create_default_context(cadata=pem)
    except (ValueError, ssl.SSLError):
        raise SystemExit('CA 文件必须只包含有效的 PEM 公共证书')
    digest = hashlib.sha256(pem.encode('ascii')).hexdigest()
    target = ca_dir(state) / (digest + '.pem')
    if not target.exists():
        with target.open('x') as stream:
            stream.write(pem)
        target.chmod(0o644)
    return digest


def prompt(state, old):
    print('外部 PostgreSQL · 需要已创建的专用数据库，回车沿用方括号内的值。', flush=True)
    cfg = dict(EXTERNAL_HOST=ask('数据库主机', old.get('EXTERNAL_HOST')),
               EXTERNAL_PORT=ask('端口', old.get('EXTERNAL_PORT', '5432')),
               EXTERNAL_NAME=ask('数据库名', old.get('EXTERNAL_NAME', 'lightout')),
               EXTERNAL_USER=ask('用户名', old.get('EXTERNAL_USER', 'lightout')),
               EXTERNAL_PASSWORD=password(),
               EXTERNAL_SSL=ask('SSL 模式（verify-full 校验证书与域名，disable 明文）',
                                old.get('EXTERNAL_SSL', 'verify-full')),
               EXTERNAL_CA='')
    validate(cfg)
    if cfg['EXTERNAL_SSL'] == 'verify-full':
        old_ca = old.get('EXTERNAL_CA')
        path = ask('CA 证书 PEM 文件路径（- 使用系统信任）', '保留' if old_ca else '-')
        if path == '保留' and old_ca:
            cfg['EXTERNAL_CA'] = old_ca
        elif path != '-':
            cfg['EXTERNAL_CA'] = store_ca(state, path)
    return cfg


def environment(state, settings):
    validate(settings)
    folder = ca_dir(state)
    digest = settings.get('EXTERNAL_CA')
    if digest:
        path = folder / (digest + '.pem')
        if path.is_symlink() or not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise SystemExit('数据库 CA 证书缺失或已变更，请重新配置')
    return dict(HD_CA_DIR=str(folder), HD_CA_PATH='/db-ca/' + digest + '.pem' if digest else '')


def preflight(compose, script):
    print('正在检查外部 PostgreSQL 连接、数据库归属和建表权限…', flush=True)
    try:
        output = compose('run', '--rm', '--no-deps', '-T', 'app', 'node', '-',
                         data=script, capture=True, timeout=90)
    except subprocess.TimeoutExpired:
        raise SystemExit('检查外部 PostgreSQL 超时，请核对网络和白名单。')
    result = output.strip()
    if result not in ('empty', 'bound'):
        raise SystemExit('无法确认目标数据库状态，已停止切换。')
    print('检查通过 · ' + ('专用空库' if result == 'empty' else '已绑定本实例的数据库'), flush=True)
    return result


def confirm(target):
    if target == 'empty':
        print('目标为空库，将初始化新的 Dashboard。原数据不会自动迁移。若需保留原数据，请先取消并完成迁移。')
    else:
        print('即将切换至' + ('原内置 PostgreSQL' if target == 'internal' else '已绑定的外部 PostgreSQL') +
              '。应用会短暂重启，两边数据不会自动同步。')
    if ask('输入 YES 确认切换，其他输入取消') != 'YES':
        raise SystemExit('已取消，原数据库配置未变更。')


def switch(compose, previous, settings, path, save):
    # 连接已预检。保持旧文件和旧库，直到新应用的数据库健康检查通过。
    args = ('up', '-d', '--no-build', '--wait', '--wait-timeout', '240')
    try:
        compose(*args)
        save(path, ''.join(k + '=' + v + '\n' for k, v in settings.items()))
    except (OSError, subprocess.SubprocessError, KeyboardInterrupt, SystemExit):
        print('数据库切换未完成，正在使用原配置恢复服务…', flush=True)
        try:
            compose(*args, selected=previous)
        except (OSError, subprocess.SubprocessError, KeyboardInterrupt, SystemExit):
            raise SystemExit('自动恢复失败，原配置仍保留。请检查原数据库和服务日志，修复后运行 ecs up。')
        raise SystemExit('数据库切换失败，已使用原配置恢复服务。请检查目标库和应用日志。')
    if previous.get('HD_DB_MODE') != 'external':
        try:
            compose('stop', 'pg', selected=previous)
        except (OSError, subprocess.SubprocessError):
            print('原内置库仍可能在运行，请核对 pg 容器。数据卷已保留。', file=sys.stderr)
    print('数据库切换成功，应用健康检查通过。请登录核对业务数据。', flush=True)
