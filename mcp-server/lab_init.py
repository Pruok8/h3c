#!/usr/bin/env python3
"""lab_init.py - 建一个标准实验工作区（拓扑/配置/证据/报告/截图 + state.json）。

为什么要有它：每次实验的拓扑快照、配置导出、evidence、报告、截图散在
``D:\\DSH\\NET\\labXX``、``~/.dsh/h3clab/evidence``、临时目录里，事后找不齐。
固定骨架之后，"状态落盘"从靠自觉变成有工具。

用法::

    python lab_init.py wlan32
    python lab_init.py wlan32 --platform huawei
    python lab_init.py lab20 --platform h3c --dir D:\\DSH\\NET
    python lab_init.py wlan32 --json

生成::

    <dir>/<name>/
      README.md        实验索引（跑过什么、结论、待办）
      state.json       设备/地址/VLAN/验证结果（lab_state 的种子）
      topo/            拓扑文件与连线表快照
      configs/         各设备 running-config 导出
      evidence/        命令回显、验证报告
      report/          交付报告
      shots/           截图

退出码：0 新建；2 已存在（只补缺失目录，不覆盖已有文件）。
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

SUBDIRS = ("topo", "configs", "evidence", "report", "shots")

PLATFORM_HINT = {
    "huawei": {
        "discover": "python <pkg>/scripts/ensp_topo.py --range 2000-2100",
        "knowledge": "python <pkg>/scripts/lab_knowledge.py --platform huawei --model AC6605",
        "console": "127.0.0.1:2000 起（ask.py <port> --yes）",
    },
    "h3c": {
        "discover": "python <pkg>/scripts/hcl_ports.py",
        "knowledge": "python <pkg>/scripts/lab_knowledge.py --platform h3c --model S6850",
        "console": "127.0.0.1:30001 起（h3c_devices / ask.py <port>）",
    },
}


def build_state(name: str, platform: str) -> dict:
    return {
        "name": name,
        "platform": platform,
        "created": datetime.now().isoformat(timespec="seconds"),
        "devices": [],
        "addresses": {},
        "vlans": {},
        "checks": [],
        "notes": [],
        "artifacts": {"topo": [], "configs": [], "evidence": [], "report": [], "shots": []},
    }


def build_readme(name: str, platform: str) -> str:
    hint = PLATFORM_HINT.get(platform, {})
    return """# {name}（{platform}）

创建于 {ts}

## 目录约定

| 目录 | 放什么 |
|---|---|
| `topo/` | 拓扑文件（`.net` / `.topo`）与连线表快照 |
| `configs/` | 每台设备的 running-config 导出 |
| `evidence/` | 命令回显、验证报告（`verify-report.txt` 之类） |
| `report/` | 交付报告（`lab_close.py` 会生成 `report/summary.md`） |
| `shots/` | 截图 |
| `state.json` | 设备、地址、VLAN、验证结果（机器可读） |

## 下一步

1. 发现设备：`{discover}`
2. 拉平台知识：`{knowledge}`
3. 控制台地址：{console}
4. 收工：`python <pkg>/scripts/lab_close.py {dir}` 生成报告草稿

## 记录

（在这里写：做了什么、结论、遗留问题。`lab_close.py` 会把 state.json 的校验结果汇总进 report/summary.md。）
""".format(name=name, platform=platform, ts=datetime.now().isoformat(timespec="seconds"),
           discover=hint.get("discover", "-"), knowledge=hint.get("knowledge", "-"),
           console=hint.get("console", "-"), dir=name)


def main() -> int:
    ap = argparse.ArgumentParser(description="建标准实验工作区")
    ap.add_argument("name", help="实验目录名，例如 wlan32")
    ap.add_argument("--platform", default="huawei", choices=["huawei", "h3c"], help="平台（默认 huawei）")
    ap.add_argument("--dir", dest="base", default=r"D:\DSH\NET", help="工作区父目录（默认 D:\\DSH\\NET）")
    ap.add_argument("--json", action="store_true", help="JSON 输出")
    args = ap.parse_args()

    root = Path(args.base) / args.name
    existed = root.exists()
    for sub in SUBDIRS:
        (root / sub).mkdir(parents=True, exist_ok=True)

    state_path = root / "state.json"
    if not state_path.exists():
        state_path.write_text(json.dumps(build_state(args.name, args.platform), ensure_ascii=False, indent=2) + "\n",
                              encoding="utf-8")
    readme = root / "README.md"
    if not readme.exists():
        readme.write_text(build_readme(args.name, args.platform), encoding="utf-8")

    info = {
        "root": str(root),
        "existed": existed,
        "platform": args.platform,
        "subdirs": list(SUBDIRS),
        "state": str(state_path),
        "readme": str(readme),
    }
    if args.json:
        print(json.dumps(info, ensure_ascii=False, indent=2))
    else:
        print("%s %s" % ("已存在，补齐缺失目录：" if existed else "已创建：", root))
        print("  子目录 : %s" % ", ".join(SUBDIRS))
        print("  状态   : %s" % state_path)
        print("  说明   : %s" % readme)
        hint = PLATFORM_HINT.get(args.platform, {})
        if hint:
            print("\n下一步：")
            print("  发现设备 : %s" % hint["discover"])
            print("  平台知识 : %s" % hint["knowledge"])
            print("  控制台   : %s" % hint["console"])
            print("  收工     : python lab_close.py %s" % root)
    return 0 if not existed else 2


if __name__ == "__main__":
    raise SystemExit(main())
