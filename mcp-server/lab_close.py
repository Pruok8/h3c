#!/usr/bin/env python3
"""lab_close.py - 收工汇总：把 state.json / configs / evidence 合成报告草稿。

对应 skill 铁律 4（状态落盘）和铁律 5（写回记忆）：收工前跑一次，
拿到"这个实验到底有什么、验过什么、还缺什么"，不用再翻目录。

用法::

    python lab_close.py D:\\DSH\\NET\\wl32
    python lab_close.py D:\\DSH\\NET\\wl32 --json
    python lab_close.py D:\\DSH\\NET\\wl32 --write   # 写 report/summary.md（默认只打印）

退出码：0 正常；1 目录不像实验工作区。
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

SUBDIRS = ("topo", "configs", "evidence", "report", "shots")


def scan(root: Path) -> dict:
    files = {sub: sorted(p.name for p in (root / sub).glob("*") if p.is_file()) for sub in SUBDIRS}
    state = {}
    sp = root / "state.json"
    if sp.is_file():
        try:
            state = json.loads(sp.read_text(encoding="utf-8"))
        except Exception as exc:
            state = {"_error": "state.json 解析失败: %s" % exc}
    evidence_sizes = {
        p.name: p.stat().st_size for p in (root / "evidence").glob("*") if p.is_file()
    }
    return {
        "root": str(root),
        "name": root.name,
        "platform": state.get("platform", "?"),
        "created": state.get("created", "?"),
        "devices": state.get("devices", []),
        "checks": state.get("checks", []),
        "notes": state.get("notes", []),
        "files": files,
        "evidence_sizes": evidence_sizes,
        "state_error": state.get("_error"),
    }


def verdict(checks: list) -> tuple[int, int]:
    ok = sum(1 for c in checks if str(c.get("result", "")).upper().startswith(("PASS", "OK", "✅")))
    bad = sum(1 for c in checks if str(c.get("result", "")).upper().startswith(("FAIL", "❌")))
    return ok, bad


def render(info: dict) -> str:
    ok, bad = verdict(info["checks"])
    lines = []
    lines.append("# %s 收工汇总" % info["name"])
    lines.append("")
    lines.append("- 平台：**%s**" % info["platform"])
    lines.append("- 工作区：`%s`" % info["root"])
    lines.append("- 创建时间：%s" % info["created"])
    lines.append("- 生成时间：%s" % datetime.now().isoformat(timespec="seconds"))
    if info["state_error"]:
        lines.append("- ⚠️ %s" % info["state_error"])
    lines.append("")
    lines.append("## 产物")
    lines.append("")
    lines.append("| 目录 | 文件数 | 内容 |")
    lines.append("|---|---|---|")
    for sub in SUBDIRS:
        names = info["files"][sub]
        preview = "、".join(names[:6]) + ("…" if len(names) > 6 else "")
        lines.append("| `%s/` | %d | %s |" % (sub, len(names), preview or "（空）"))
    lines.append("")
    lines.append("## 验证")
    lines.append("")
    lines.append("- 通过 **%d** 项，失败 **%d** 项（state.json 的 `checks`）" % (ok, bad))
    if info["checks"]:
        lines.append("")
        lines.append("| 项 | 结果 | 证据 |")
        lines.append("|---|---|---|")
        for c in info["checks"]:
            lines.append("| %s | %s | %s |" % (c.get("id", "-"), c.get("result", "-"), c.get("evidence", "-")))
    lines.append("")
    lines.append("## 设备")
    lines.append("")
    if info["devices"]:
        lines.append("| 名称 | 型号 | 端口 | 角色 | 状态 |")
        lines.append("|---|---|---|---|---|")
        for d in info["devices"]:
            if isinstance(d, dict):
                lines.append("| %s | %s | %s | %s | %s |" % (
                    d.get("name", "-"), d.get("model", "-"), d.get("port", "-"),
                    d.get("role", "-"), d.get("state", "-")))
    else:
        lines.append("（state.json 里没登记设备 —— 发现设备后把结果写进 `devices`）")
    lines.append("")
    if info["notes"]:
        lines.append("## 记录")
        lines.append("")
        for n in info["notes"]:
            lines.append("- %s" % n)
        lines.append("")
    lines.append("## 还缺什么")
    lines.append("")
    missing = []
    if not info["files"]["topo"]:
        missing.append("`topo/` 没有拓扑快照")
    if not info["files"]["configs"]:
        missing.append("`configs/` 没有配置导出")
    if not info["files"]["evidence"]:
        missing.append("`evidence/` 没有命令回显")
    if not info["checks"]:
        missing.append("`state.json` 没有验证记录")
    if not info["files"]["shots"]:
        missing.append("`shots/` 没有截图")
    lines.extend("- %s" % m for m in missing) if missing else lines.append("- 无（产物齐全）")
    lines.append("")
    lines.append("> 有新增坑/新结论时，写回 `references/platforms/<platform>/` 或 skill 的 `cases.md`。")
    return "\n".join(lines) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser(description="实验收工汇总")
    ap.add_argument("root", help="实验工作区目录，例如 D:\\DSH\\NET\\wl32")
    ap.add_argument("--write", action="store_true", help="写 report/summary.md（默认只打印）")
    ap.add_argument("--json", action="store_true", help="JSON 输出")
    args = ap.parse_args()

    root = Path(args.root)
    if not root.is_dir():
        print("不是目录：%s" % root, file=sys.stderr)
        return 1
    if not any((root / s).is_dir() for s in SUBDIRS) and not (root / "state.json").is_file():
        print("不像实验工作区（既没有子目录也没有 state.json）：%s" % root, file=sys.stderr)
        return 1

    info = scan(root)
    if args.json:
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return 0

    text = render(info)
    print(text)
    if args.write:
        out = root / "report" / "summary.md"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text, encoding="utf-8")
        print("已写入：%s" % out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
