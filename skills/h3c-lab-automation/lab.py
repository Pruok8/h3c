#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""lab.py — H3C/华为 实验编排统一入口。

把「需求 → 命令 → 下发 → 验证」串起来，替代散落的一堆脚本。

    lab recipe list                         # 有哪些技术模板
    lab recipe render vrrp --vlan 10 ...    # 渲染成命令 + 断言
    lab topo parse labv4.net                # 拓扑 → 邻接表
    lab topo check labv4.net                # 拓扑体检（端口冲突/对端不匹配）
    lab explain "% Unrecognized command"    # 报错 → 正确写法
    lab apply plan.json --snapshot          # 事务下发（失败回滚）
    lab new campus --size 10 --platform hcl # 生成实验骨架
    lab state get/set                       # 实验状态

设计原则：每个子命令都能独立使用，不强制依赖别的模块。
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / "scripts"))   # hcldrv.py 在 scripts/ 下
sys.path.insert(0, str(HERE.parent))        # 让 `from labcore...` 也能解析

from hcldrv import Console, ConsoleError, ConsoleTimeout  # noqa: E402

try:
    from labcore.recipe import Recipe, RecipeError, recipe_dir
except Exception:  # 兼容直接 python lab.py 的调用
    Recipe = None
    RecipeError = Exception
    recipe_dir = lambda: None


# ---------------------------------------------------------------- explain
# 踩过的坑 → 正确写法。key 是一段能唯一识别错误的特征串。
_EXPLAIN = [
    ("traffic policy", "Comware 7 的 MQC 用 `qos policy`，不是 `traffic policy`",
     "qos policy POL-IN"),
    ("ipv6 enable", "Comware/VRP 都不需要 `ipv6 enable`，配 `ipv6 address` 即可",
     "interface X / ipv6 address 2001:db8::1 64"),
    ("mode dynamic", "聚合模式要带前缀：`link-aggregation mode dynamic`",
     "interface Bridge-Aggregation N / link-aggregation mode dynamic"),
    ("port link-aggregation mode", "同上，正确写法没有 `port` 前缀",
     "link-aggregation mode dynamic"),
    ("vlan batch 10 20 100 4094", "`vlan` 不支持多值（H3C），逐条写",
     "vlan 10 / quit / vlan 20 / quit"),
    ("remote-identity", "ike profile 里没有 `remote-identity`",
     "match remote identity address <ip> 255.255.255.255"),
    ("m-lag keepalive ip local", "keepalive 只有 destination（源地址走路由）",
     "m-lag keepalive ip destination <对端IP>"),
    ("Can't assign the port to the aggregation group",
     "成员口属性不一致：先撤 m-lag group、加成员、最后再设 peer-link；必要时 undo 聚合口重建",
     "undo interface Bridge-Aggregation N → 建口 → mode dynamic → 加成员 → 最后 peer-link"),
    ("Undo the configuration on the interface first",
     "接口上还有依赖（聚合成员/VLAN），先把成员撤掉",
     "interface X / undo port link-aggregation group N"),
    ("The ip cannot be changed because the interface has been used by wlan",
     "接口被 CAPWAP 源锁住：先把 capwap source 切走，改完再切回",
     "capwap source interface Vlanif 99 → 改地址 → undo capwap source interface Vlanif 99 → 切回"),
    ("The capwap source interface has been configured",
     "接口名大小写/空格不对（LoopBack 0 / Vlanif 99），或需要先 undo",
     "capwap source interface LoopBack 0"),
    ("Incomplete command", "视图不对或参数没写完；用 `?` 探一层",
     "在正确视图下敲 `命令 ?` 看候选"),
    ("% Unrecognized command", "该视图没有这条命令；通常是视图错了或平台语法不同",
     "先 `return` 回用户视图，再按 系统视图 → 子视图 逐层进"),
    ("ConsoleTimeout", "命令弹了确认或卡在分页；也可能设备忙",
     "加 --yes 自动应答，或先 `screen-length disable`"),
    ("Destination host unreachable", "发端没有网关或掩码错（不是对端不回）",
     "检查 ipconfig 的网关/掩码；gateway-list 是否残留旧值"),
    ("100.0% packet loss", "验证断言别用 `0.0% packet loss` 做 expect —— 会子串误判",
     "expect: [\"packet loss\"], expect_not: [\"100\\\\.0%\"]"),
]


def cmd_explain(args) -> int:
    text = " ".join(args.error)
    hits = []
    low = text.lower()
    for pat, why, fix in _EXPLAIN:
        if pat.lower() in low:
            hits.append((pat, why, fix))
    if not hits:
        print("没有匹配到已知报错。已知特征共 %d 条：\n" % len(_EXPLAIN))
        for pat, why, _ in _EXPLAIN:
            print("  %-45s %s" % (pat[:45], why[:60]))
        return 1
    for pat, why, fix in hits:
        print("匹配: %s" % pat)
        print("  原因: %s" % why)
        print("  改法: %s" % fix)
    return 0


# ---------------------------------------------------------------- topo
def _parse_net(path: Path) -> dict:
    """解析 HCL 的 .net（ini 风格：[[型号 名字]] + 端口 = 对端 端口）。"""
    devs: dict[str, dict] = {}
    cur = None
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        m = re.match(r"\[\[([^\]]+)\]\]", line)
        if m:
            parts = m.group(1).split()
            model = parts[0] if parts else "?"
            name = parts[-1]
            if model.upper() in ("NOTE", "SHAPE", "TEXT", "TXT"):
                cur = None          # 注释/图形不是设备，跳过
                continue
            cur = name
            devs[name] = {"model": model, "links": []}
            continue
        m = re.match(r"((?:GE|FGE|XGE)_\S+)\s*=\s*(\S+)\s+((?:GE|FGE|XGE)_\S+)", line)
        if m and cur:
            devs[cur]["links"].append({"local": m.group(1), "peer": m.group(2), "peer_port": m.group(3)})
    return devs


def _parse_topo(path: Path) -> dict:
    """解析 eNSP 的 .topo（XML；文件可能是 UTF-8 但声明写 UNICODE）。"""
    raw = path.read_text(encoding="utf-8", errors="replace")
    raw = raw.replace('encoding="UNICODE"', 'encoding="utf-8"')
    root = ET.fromstring(raw)
    devs: dict[str, dict] = {}
    id2name = {}
    for d in root.find("devices").findall("dev"):
        name = d.get("name")
        id2name[d.get("id")] = name
        devs[name] = {"model": d.get("model"), "com_port": d.get("com_port"), "links": []}
    for ln in root.find("lines").findall("line"):
        ip = ln.find("interfacePair")
        s = id2name.get(ln.get("srcDeviceID"))
        e = id2name.get(ln.get("destDeviceID"))
        if not s or not e:
            continue
        devs[s]["links"].append({"local": "idx%s" % ip.get("srcIndex"), "peer": e,
                                 "peer_port": "idx%s" % ip.get("tarIndex")})
        devs[e]["links"].append({"local": "idx%s" % ip.get("tarIndex"), "peer": s,
                                 "peer_port": "idx%s" % ip.get("srcIndex")})
    return devs


def cmd_topo(args) -> int:
    p = Path(args.file)
    if not p.is_file():
        print("找不到 %s" % p)
        return 1
    devs = _parse_topo(p) if p.suffix.lower() == ".topo" else _parse_net(p)

    if args.action == "parse":
        print("%-10s %-10s %-6s %s" % ("device", "model", "links", "neighbors"))
        for name, d in sorted(devs.items()):
            nbrs = ", ".join("%s[%s]" % (l["peer"], l["peer_port"]) for l in d["links"])
            print("%-10s %-10s %-6d %s" % (name, d.get("model", "?"), len(d["links"]), nbrs))
        total = sum(len(d["links"]) for d in devs.values()) // 2
        print("\n%d 台设备 / %d 条链路" % (len(devs), total))
        if args.json:
            print(json.dumps(devs, ensure_ascii=False, indent=2))
        return 0

    # check
    problems = []
    for name, d in devs.items():
        ports = [l["local"] for l in d["links"]]
        dup = {p for p in ports if ports.count(p) > 1}
        if dup:
            problems.append("%s 端口重复使用：%s" % (name, ", ".join(sorted(dup))))
        if not d["links"]:
            problems.append("%s 是孤立设备（没有任何连线）" % name)
        if len(d["links"]) > args.max_links:
            problems.append("%s 连线 %d 根，超过上限 %d（HCL 默认 7）"
                            % (name, len(d["links"]), args.max_links))
        for l in d["links"]:
            peer = devs.get(l["peer"])
            if not peer:
                problems.append("%s 指向不存在的设备 %s" % (name, l["peer"]))
                continue
            back = [x for x in peer["links"] if x["peer"] == name and x["local"] == l["peer_port"]]
            if not back:
                problems.append("%s[%s] → %s[%s] 对端没有对应连线（单向）"
                                % (name, l["local"], l["peer"], l["peer_port"]))
    if problems:
        print("发现 %d 个问题：" % len(problems))
        for x in problems:
            print("  ! " + x)
        return 1
    print("拓扑体检通过：%d 台 / %d 条链路，无端口冲突、无单向连线"
          % (len(devs), sum(len(d["links"]) for d in devs.values()) // 2))
    return 0


# ---------------------------------------------------------------- apply
def _snapshot(port: int, host: str, out_dir: Path, name: str) -> Path | None:
    try:
        con = Console(host=host, port=port, timeout=30)
        con.connect(timeout=4.0)
        con.prep(timeout=30)
        try:
            con.command("screen-length disable", timeout=10)
        except Exception:
            pass
        cfg = con.command("display current-configuration", timeout=90)
        f = out_dir / ("%s-snapshot.cfg" % name)
        f.write_text(cfg or "", encoding="utf-8")
        return f
    except Exception as exc:
        print("  [%s] 快照失败：%s" % (name, exc))
        return None


def cmd_apply(args) -> int:
    plan = json.loads(Path(args.plan).read_text(encoding="utf-8"))
    devs = plan.get("devices") or []
    if not devs:
        print("plan 里没有 devices")
        return 1
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    out = Path(args.out or ("evidence/apply-%s" % stamp))
    out.mkdir(parents=True, exist_ok=True)

    snaps: dict[str, Path] = {}
    if args.snapshot:
        print("=== 快照 ===")
        for d in devs:
            f = _snapshot(int(d["port"]), args.host, out, d.get("name", str(d["port"])))
            if f:
                snaps[d["name"]] = f
                print("  %s -> %s" % (d["name"], f.name))

    t0 = time.time()
    results = []
    for d in devs:
        name, port = d.get("name", str(d["port"])), int(d["port"])
        cmds = d.get("commands") or []
        t1 = time.time()
        errs = []
        try:
            con = Console(host=args.host, port=port, timeout=args.timeout)
            con.connect(timeout=4.0)
            con.prep(timeout=args.timeout)
            try:
                con.command("screen-length disable", timeout=10)
            except Exception:
                pass
            for c in cmds:
                try:
                    o = con.command(c, timeout=args.timeout)
                except ConsoleTimeout as exc:
                    o = exc.transcript
                    if re.search(r"\[Y/N\]|\(y/n\)|Continue\?", o or "", re.I):
                        try:
                            con.command("y", timeout=args.timeout)
                        except Exception:
                            pass
                for line in (o or "").splitlines():
                    if "% Unrecognized" in line or "% Wrong" in line or "Error:" in line:
                        errs.append((c, line.strip()))
            con.close()
        except Exception as exc:
            errs.append(("<connect>", str(exc)))
        results.append({"name": name, "port": port, "cmds": len(cmds),
                        "errs": errs, "sec": round(time.time() - t1, 1)})
        print("  %-8s %3d 条  %2d 错  %.1f s" % (name, len(cmds), len(errs), time.time() - t1))
        for c, e in errs[:3]:
            print("       ! %s -> %s" % (c[:40], e[:70]))

    total_err = sum(len(r["errs"]) for r in results)
    print("\n=== 合计 %d 条 / %d 错 / %.1f s ===" % (sum(r["cmds"] for r in results), total_err, time.time() - t0))

    if total_err and args.rollback and snaps:
        print("\n=== 回滚（%d 台）===" % len(snaps))
        for d in devs:
            name = d.get("name")
            if name not in snaps:
                continue
            try:
                con = Console(host=args.host, port=int(d["port"]), timeout=args.timeout)
                con.connect(timeout=4.0)
                con.prep(timeout=args.timeout)
                con.command("system-view", timeout=10)
                cfg = snaps[name].read_text(encoding="utf-8")
                # 只回滚 # 之前的有效行，逐条下发
                n = 0
                for line in cfg.splitlines():
                    s = line.strip()
                    if not s or s.startswith("#") or s.startswith("!"):
                        continue
                    try:
                        con.command(s, timeout=args.timeout)
                        n += 1
                    except Exception:
                        pass
                con.command("return", timeout=10)
                print("  %s 回滚 %d 行" % (name, n))
            except Exception as exc:
                print("  %s 回滚失败：%s" % (name, exc))

    (out / "apply-result.json").write_text(
        json.dumps({"plan": args.plan, "results": results, "at": stamp}, ensure_ascii=False, indent=2),
        encoding="utf-8")
    return 0 if total_err == 0 else 1


# ---------------------------------------------------------------- new
_SCAFFOLD = {
    "README.md": "# {name}\n\n平台：{platform}\n创建：{ts}\n\n"
                 "## 目录\n"
                 "| 目录 | 内容 |\n|---|---|\n"
                 "| `topo/` | 拓扑文件 |\n| `configs/` | 配置导出 |\n"
                 "| `evidence/` | 回显与验证结果 |\n| `report/` | 报告 |\n| `shots/` | 截图 |\n",
    "state.json": '{{\n  "name": "{name}",\n  "platform": "{platform}",\n  "created": "{ts}",\n'
                  '  "devices": [],\n  "checks": [],\n  "notes": []\n}}\n',
}


def cmd_new(args) -> int:
    root = Path(args.dir) / args.name
    for sub in ("topo", "configs", "evidence", "report", "shots"):
        (root / sub).mkdir(parents=True, exist_ok=True)
    ts = datetime.now().isoformat(timespec="seconds")
    for fn, tpl in _SCAFFOLD.items():
        p = root / fn
        if not p.exists():
            p.write_text(tpl.format(name=args.name, platform=args.platform, ts=ts), encoding="utf-8")
    print("已创建 %s（%s）" % (root, args.platform))
    print("  topo/ configs/ evidence/ report/ shots/ README.md state.json")
    if args.tech:
        print("  建议 recipe: %s" % ", ".join(args.tech.split(",")))
    return 0


# ---------------------------------------------------------------- state
def cmd_state(args) -> int:
    p = Path(args.file)
    data = {}
    if p.is_file():
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            data = {}
    if args.action == "get":
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    if args.action == "set":
        kv = json.loads(args.json)
        data.update(kv)
        data["_updated"] = datetime.now().isoformat(timespec="seconds")
        p.parent.mkdir(parents=True, exist_ok=True)
        if p.is_file():
            shutil.copy2(p, str(p) + ".bak-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
        p.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        print("已写入 %s（%d 个键）" % (p, len(kv)))
        return 0
    print("state get|set")
    return 1


# ---------------------------------------------------------------- recipe
def cmd_recipe(args) -> int:
    if Recipe is None:
        print("recipe 模块不可用（检查 labcore/recipe.py）")
        return 1
    if args.action == "list":
        rows = Recipe.list_all()
        if not rows:
            print("recipes 目录为空：%s" % recipe_dir())
            return 1
        print("%-12s %-40s %-20s %s" % ("tech", "desc", "platforms", "params"))
        for r in rows:
            if r.get("error"):
                print("%-12s ERROR %s" % (r["tech"], r["error"]))
                continue
            print("%-12s %-40s %-20s %s"
                  % (r["tech"], r["desc"][:40], ",".join(r["platforms"]), ",".join(r["params"])))
        return 0
    if args.action == "show":
        print(Recipe.find(args.tech).describe())
        return 0
    if args.action == "render":
        r = Recipe.find(args.tech)
        kv = {}
        for item in (args.param or []):
            k, _, v = item.partition("=")
            try:
                v = int(v)
            except ValueError:
                v = {"true": True, "false": False}.get(v.lower(), v)
            kv[k.replace("-", "_")] = v
        for line in r.render(args.platform, **kv):
            print(line)
        checks = r.verify(**kv)
        if checks:
            print("\n# 验证 %d 项" % len(checks))
            print(json.dumps(checks, ensure_ascii=False, indent=2))
        return 0
    print("recipe list|show|render")
    return 1


# ---------------------------------------------------------------- main
def main() -> int:
    ap = argparse.ArgumentParser(prog="lab", description="H3C/华为实验编排")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("recipe", help="技术模板")
    p.add_argument("action", choices=["list", "show", "render"])
    p.add_argument("tech", nargs="?")
    p.add_argument("--platform", default="comware")
    p.add_argument("--param", "-p", action="append", help="key=value，可多次")
    p.set_defaults(func=cmd_recipe)

    p = sub.add_parser("topo", help="拓扑解析/体检")
    p.add_argument("action", choices=["parse", "check"])
    p.add_argument("file")
    p.add_argument("--max-links", type=int, default=7, help="单设备连线上限（HCL 默认 7）")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_topo)

    p = sub.add_parser("explain", help="报错 → 改法")
    p.add_argument("error", nargs="+")
    p.set_defaults(func=cmd_explain)

    p = sub.add_parser("apply", help="事务下发")
    p.add_argument("plan")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--timeout", type=float, default=30)
    p.add_argument("--snapshot", action="store_true", help="下发前存 current-configuration")
    p.add_argument("--rollback", action="store_true", help="出错时按快照回滚")
    p.add_argument("--out", default=None)
    p.set_defaults(func=cmd_apply)

    p = sub.add_parser("new", help="新建实验骨架")
    p.add_argument("name")
    p.add_argument("--platform", default="hcl", choices=["hcl", "ensp"])
    p.add_argument("--dir", default=".")
    p.add_argument("--tech", default="")
    p.set_defaults(func=cmd_new)

    p = sub.add_parser("state", help="实验状态")
    p.add_argument("action", choices=["get", "set"])
    p.add_argument("--file", default="state.json")
    p.add_argument("--json", dest="json", default="{}")
    p.set_defaults(func=cmd_state)

    args = ap.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
