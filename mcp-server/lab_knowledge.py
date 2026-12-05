#!/usr/bin/env python3
"""lab_knowledge.py - 按平台 / 型号 / 主题检索平台知识库（拓扑驱动的知识入口）。

索引文件是 ``references/platforms/index.json``（结构见该文件），本脚本只做查询，
加平台/型号只改 json，不改代码。

用法::

    python lab_knowledge.py --list
    python lab_knowledge.py --platform huawei
    python lab_knowledge.py --platform huawei --model AC6605
    python lab_knowledge.py --topic wlan
    python lab_knowledge.py --detect            # 扫设备 → 自动匹配型号 → 给文档与坑
    python lab_knowledge.py --detect --json     # 给别的脚本消费

``--detect`` 探测顺序：先 eNSP（ensp_topo.py，端口 2000 起），再 HCL（hcl_ports.py）。
两个脚本都在同目录，缺哪个就跳过哪个。

退出码：0 命中；4 没命中；1 参数/索引错误。
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def find_index() -> Path | None:
    candidates = [
        HERE.parent / "references" / "platforms" / "index.json",                     # 插件 / skill 根
        HERE.parent.parent / "references" / "platforms" / "index.json",              # 仓库根
        Path.home() / ".dsh" / "skills" / "h3c-lab-automation" / "references" / "platforms" / "index.json",
    ]
    for c in candidates:
        if c.is_file():
            return c
    return None


def load(idx_path: Path) -> dict:
    try:
        return json.loads(idx_path.read_text(encoding="utf-8"))
    except Exception as exc:
        print("索引解析失败：%s (%s)" % (idx_path, exc), file=sys.stderr)
        raise SystemExit(1)


def refs_root(idx_path: Path) -> Path:
    """index.json 在 <references>/platforms/ 下，references 根就是它的祖父。"""
    return idx_path.parent.parent


def resolve_docs(idx_path: Path, platform: str, spec: dict) -> list[str]:
    knowledge = spec.get("knowledge", {}) or {}
    root = knowledge.get("root", ".")
    base = (refs_root(idx_path) / root).resolve() if root not in ("", ".") else refs_root(idx_path)
    out = []
    for _key, rel in (knowledge.get("files") or {}).items():
        p = (base / rel).resolve()
        out.append(str(p) if p.is_file() else "%s（缺失）" % p)
    return out


def match_models(models: dict, wanted: str) -> list[str]:
    """型号匹配：精确 → 大小写不敏感 → 子串（兼容 'AC6605 V200R007' 这类回显）。"""
    if not wanted:
        return list(models)
    if wanted in models:
        return [wanted]
    low = wanted.lower()
    ci = [m for m in models if m.lower() == low]
    if ci:
        return ci
    sub = [m for m in models if m.lower() in low or low in m.lower()]
    if sub:
        return sub
    norm = lambda s: s.lower().replace("-", "").replace("_", "")
    nsub = [m for m in models if norm(m) in norm(wanted) or norm(wanted) in norm(m)]
    return nsub


def impact(data: dict, platform: str, model: str | None, topic: str | None, idx_path: Path) -> dict:
    spec = data["platforms"][platform]
    models = spec.get("models", {}) or {}
    pits = spec.get("pitfall_index", {}) or {}
    result = {
        "platform": platform,
        "label": spec.get("label"),
        "simulator": spec.get("simulator"),
        "console": spec.get("console"),
        "discovery": spec.get("discovery", []),
        "models": [],
        "docs": [],
        "pitfalls": [],
        "topic_docs": [],
    }

    names = match_models(models, model) if model else list(models)
    for name in names:
        m = models[name]
        result["models"].append(
            {"model": name, "role": m.get("role"), "topics": m.get("topics", []), "pitfalls": m.get("pitfalls", [])}
        )
        for pid in m.get("pitfalls", []):
            if pid in pits and pid not in [p["id"] for p in result["pitfalls"]]:
                result["pitfalls"].append({"id": pid, "text": pits[pid]})

    result["docs"] = resolve_docs(idx_path, platform, spec)

    if topic:
        t = (data.get("topics") or {}).get(topic)
        if t and platform in t.get("platforms", []):
            result["topic_docs"] = [
                str((refs_root(idx_path) / d).resolve()) for d in t.get("docs", [])
            ]
    return result


def run_json(script: str, args: list[str], timeout: int = 120) -> dict | None:
    path = HERE / script
    if not path.is_file():
        return None
    try:
        out = subprocess.run(
            [sys.executable, str(path), *args],
            capture_output=True, text=True, timeout=timeout, encoding="utf-8", errors="replace",
        )
        if not out.stdout.strip():
            return None
        return json.loads(out.stdout)
    except Exception:
        return None


def detect() -> list[dict]:
    """探测当前在跑的实验环境，返回 [{platform, model, port, role}]。"""
    found: list[dict] = []

    ensp = run_json("ensp_topo.py", ["--range", "2000-2010", "--json"])
    if ensp and ensp.get("devices"):
        for d in ensp["devices"]:
            found.append({
                "platform": "huawei", "port": d.get("port"),
                "model": d.get("model") or "", "name": d.get("name") or "",
                "role": d.get("role") or "?",
            })

    hcl = run_json("hcl_ports.py", ["--json"])
    if hcl:
        ports = hcl.get("ports") or hcl.get("devices") or []
        if isinstance(ports, dict):
            ports = [{"port": k, **v} if isinstance(v, dict) else {"port": k, "model": v} for k, v in ports.items()]
        for d in ports:
            if not isinstance(d, dict):
                continue
            found.append({
                "platform": "h3c", "port": d.get("port"),
                "model": d.get("model") or d.get("hostname") or "",
                "name": d.get("hostname") or d.get("name") or "",
                "role": d.get("role") or "?",
            })
    return found


def print_human(r: dict) -> None:
    print("平台   : %s（%s）" % (r["platform"], r.get("simulator") or "-"))
    c = r.get("console") or {}
    if c:
        print("控制台 : %s 起（%s）" % (c.get("base"), c.get("rule", "")))
    if r["models"]:
        print("型号   :")
        for m in r["models"]:
            print("  - %-18s 角色=%-14s 主题=%s" % (m["model"], m["role"], ", ".join(m["topics"]) or "-"))
    if r["docs"]:
        print("文档   :")
        for d in r["docs"]:
            print("  - %s" % d)
    if r["topic_docs"]:
        print("主题文档:")
        for d in r["topic_docs"]:
            print("  - %s" % d)
    if r["pitfalls"]:
        print("已知坑 :")
        for p in r["pitfalls"]:
            print("  %-3s %s" % (p["id"], p["text"]))
    else:
        print("已知坑 : （该型号没有登记坑）")


def main() -> int:
    ap = argparse.ArgumentParser(description="按平台/型号/主题检索平台知识库")
    ap.add_argument("--platform", help="h3c / huawei；与 --detect 同用时作为过滤")
    ap.add_argument("--model", help="型号（大小写/连字符不敏感，可用回显里的长串）")
    ap.add_argument("--topic", help="主题：wlan / capwap / ospf / irf / m-lag …")
    ap.add_argument("--detect", action="store_true", help="扫描在跑的实验环境并自动匹配")
    ap.add_argument("--list", action="store_true", help="列出索引里的平台与型号")
    ap.add_argument("--json", action="store_true", help="JSON 输出")
    args = ap.parse_args()

    idx = find_index()
    if not idx:
        print("找不到 references/platforms/index.json（插件目录或 skill 目录下）", file=sys.stderr)
        return 1
    data = load(idx)

    if args.list:
        if args.json:
            print(json.dumps({p: list(v.get("models", {})) for p, v in data["platforms"].items()},
                             ensure_ascii=False, indent=2))
        else:
            for p, v in data["platforms"].items():
                print("%-8s %-22s 型号: %s" % (p, v.get("label", ""), ", ".join(v.get("models", {}))))
            print("\n索引:", idx)
        return 0

    results: list[dict] = []

    if args.detect:
        found = detect()
        if not found:
            print("没探测到设备（eNSP 2000+ / HCL 30001+ 都没响应）", file=sys.stderr)
        for dev in found:
            platform = dev["platform"]
            if args.platform and platform != args.platform:
                continue
            r = impact(data, platform, dev.get("model"), args.topic, idx)
            r["detected"] = dev
            results.append(r)
        if not results:
            return 4
    else:
        platform = args.platform
        if not platform:
            print("需要 --platform（或用 --detect / --list）", file=sys.stderr)
            return 1
        if platform not in data["platforms"]:
            print("未知平台 %s，可选：%s" % (platform, ", ".join(data["platforms"])), file=sys.stderr)
            return 1
        results.append(impact(data, platform, args.model, args.topic, idx))

    if args.json:
        print(json.dumps(results if len(results) > 1 else results[0], ensure_ascii=False, indent=2))
    else:
        for i, r in enumerate(results):
            if i:
                print("-" * 60)
            dev = r.get("detected")
            if dev:
                print("设备   : %s 端口 %s 型号 %s 角色 %s"
                      % (dev.get("name") or "-", dev.get("port"), dev.get("model") or "-", dev.get("role")))
            print_human(r)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
