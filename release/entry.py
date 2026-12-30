"""已安装的 ECS 版本从安装根目录读写配置，与具体版本目录解耦。"""
import shlex
import sys
from pathlib import Path

if __name__ == '__main__':
    # 由 python3 -I 执行，只添加当前版本的部署模块目录。
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import main

    home = main.ROOT.parent
    main.STATE = home / '.lightout'
    main.CLI = 'sudo bash ' + shlex.quote(str(home / 'deploy.sh'))
    main.entry()
