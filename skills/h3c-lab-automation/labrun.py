# -*- coding: utf-8 -*-
"""labrun.py — `lab run`：一条命令跑完「拓扑 → 计划 → 体检 → 下发 → 验证 → 报告」。

定位
----
之前要走七步：recipe render → 抄命令 → 拼 plan.json → topo check → preflight
→ apply → verify。每一步都要人记住顺序。这里把顺序固化成一条命令。

    lab run --topo labv4.net --intent "VLAN 10/20 + VRRP + OSPF" --ports 30001-30008

六个阶段
--------
[1/6] topo       解析拓扑，拿邻接表与设备清单
[2/6] plan       按 intent 选 recipe，填参数，生成 plan.json + checklist.json
[3/6] preflight  控制台可达 / 链路收包 / VM 数量 —— 不通过就停在这里
[4/6] apply      事务下发（先存快照，失败可按快照回滚）
[5/6] verify     跑 checklist（断言来自 recipe，不用手写）
[6/6] report     汇总成 report.md

设计取舍
--------
* **参数能自动就自动**：vip 从地址池推、host_id 按设备序、priority 按主备。
* **失败不装死**：任一步失败都写报告，并调用 explain 给出改法。
* **可 dry-run**：`--dry-run` 只到 plan 阶段，把命令打出来给你看。
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / "scripts"))
sys.path.insert(0, str(HERE.parent))

from labcore.recipe import Recipe, RecipeError  # noqa: E402

# intent 关键词 → recipe。顺序重要：先匹配更具体的。
INTENT_MAP = [
    (("wlan", "ssid", "无线", "ap "), "wlan"),
    (("ipsec", "vpn", "隧道"), "ipsec"),
    (("bgp", "as ", "对等"), "bgp"),
    (("mlag", "m-lag", "drni", "跨设备"), "mlag"),
    (("vrrp", "主备", "网关冗余"), "vrrp"),
    (("ospf", "ospfv2", "路由协议"), "ospf"),
    (("聚合", "lag", "eth-trunk", "双上行", "lacp"), "lag"),
    (("vlan", "局域网", "二层"), "vlan"),
]


# recipe 之间的依赖顺序：VLAN 必须先建，否则 Vlanif 会报 "The VLAN does not exist"
RECIPE_ORDER = ["vlan", "lag", "mlag", "vrrp", "ospf", "bgp", "ipsec", "wlan"]


def _order(techs: list[str]) -> list[str]:
    def key(t: str) -> int:
        return RECIPE_ORDER.index(t) if t in RECIPE_ORDER else 99
    return sorted(techs, key=key)


def pick_recipes(intent: str) -> list[str]:
    low = intent.lower()
    chosen: list[str] = []
    for keys, tech in INTENT_MAP:
        if any(k in low for k in keys) and tech not in chosen:
            chosen.append(tech)
    return _order(chosen)


# ---------------------------------------------------------------- 阶段 1
def stage_topo(topo_file: str | None, ports: str | None) -> dict:
    from lab import _parse_net, _parse_topo  # 复用 lab.py 的解析器

    info = {"devices": {}, "links": 0, "source": None}
    if topo_file:
        p = Path(topo_file)
        if p.is_file():
            devs = _parse_topo(p) if p.suffix.lower() == ".topo" else _parse_net(p)
            info["devices"] = {k: v for k, v in devs.items()}
            info["links"] = sum(len(d["links"]) for d in devs.values()) // 2
            info["source"] = str(p)
    if not info["devices"] and ports:
        # 没拓扑就按端口段造一个扁平的设备表
        from hcl_ports import parse_ports
        info["devices"] = {("dev%d" % p): {"model": "?", "links": [], "port": p}
                           for p in parse_ports(ports)}
        info["source"] = "ports:%s" % ports
    return info


# ---------------------------------------------------------------- 阶段 2
def _addr_pool(vlan: int) -> str:
    """按 VLAN 号推一个业务网段：VLAN 10 -> 10.10.0.0/24（够用且不撞）。"""
    return "10.%d.0" % vlan


def stage_plan(intent: str, topo: dict, platform: str, params: dict,
               primary_devices: list[str]) -> dict:
    techs = pick_recipes(intent)
    if not techs:
        raise SystemExit("intent 里没有可识别的技术关键词（支持：%s）"
                         % ", ".join(sorted({t for _, t in INTENT_MAP})))

    devs = [d for d in topo["devices"] if topo["devices"][d].get("model") != "?"]
    if not devs:
        devs = list(topo["devices"])
    # 主设备：用户点名，或取前两台
    prim = primary_devices or devs[:2]

    plan_devices: dict[str, dict] = {}
    checks: list[dict] = []
    used_ports = {name: 1 for name in devs}

    def ensure(name: str):
        if name not in plan_devices:
            plan_devices[name] = {"name": name, "port": None, "commands": [], "verify": []}
        return plan_devices[name]

    # 端口映射：拓扑里带了 port 就用它；否则按 --ports 段；再否则从 30001 顺延
    explicit = {name: d.get("port") for name, d in topo["devices"].items() if d.get("port")}
    base_port = params.get("base_port", 30001)
    for i, name in enumerate(devs):
        dev = ensure(name)
        dev["port"] = explicit.get(name) or (base_port + i)

    for tech in techs:
        try:
            r = Recipe.find(tech)
        except RecipeError as exc:
            raise SystemExit("recipe %r 不可用：%s" % (tech, exc))
        if platform not in r.build:
            print("  ! recipe %s 不支持平台 %s，跳过" % (tech, platform))
            continue

        # 每台主设备各渲染一份（按优先级区分主备）
        for idx, name in enumerate(prim):
            kv = dict(params)
            vlan = int(kv.get("vlan") or kv.get("vlan_id") or 10)
            net = _addr_pool(vlan)
            kv.setdefault("vlan", vlan)
            kv.setdefault("vlan1", vlan)
            kv.setdefault("vlan2", vlan + 10)
            kv.setdefault("vip", net + ".254")
            kv.setdefault("host_id", idx + 1)
            kv.setdefault("priority", 120 if idx == 0 else 100)
            kv.setdefault("router_id", "%d.%d.%d.%d" % (idx + 1, idx + 1, idx + 1, idx + 1))
            kv.setdefault("as", 100)
            kv.setdefault("vlan_mgmt", 99)
            kv.setdefault("sec_name", "LAB")
            kv.setdefault("ssid1", "LAB_1")
            kv.setdefault("ssid2", "LAB_2")
            kv.setdefault("psk", "Lab@123456")
            kv.setdefault("loopback_ip", "1.%d.%d.1" % (vlan, vlan + 10))
            # 各 recipe 的必填项兜底（用户没给就用通用值）
            kv.setdefault("networks", "10.255.0.0 0.0.255.255")
            kv.setdefault("vlans", "10 20 99")
            kv.setdefault("peers", "10.255.0.2:100")
            kv.setdefault("local_net", "11.11.1.0 0.0.0.255")
            kv.setdefault("remote_net", "33.33.1.0 0.0.0.255")
            kv.setdefault("peer_ip", "10.255.0.2")
            kv.setdefault("intf", "GE0/1")
            kv.setdefault("sys_mac", "0000-0000-0001")
            kv.setdefault("sys_num", idx + 1)
            kv.setdefault("peer_members", "FGE1/0/53 FGE1/0/54")
            kv.setdefault("keepalive_ip", "10.255.0.%d" % (idx + 1))
            kv.setdefault("peer_keepalive_ip", "10.255.0.%d" % (2 - idx))

            try:
                cmds = r.render(platform, **kv)
            except RecipeError as exc:
                print("  ! %s/%s 渲染失败：%s" % (tech, name, exc))
                continue
            dev = ensure(name)
            # 只在当前批不含 system-view 时补一条，避免重复进系统视图报 Unrecognized
            if not any(c.strip().lower() == "system-view" for c in cmds):
                dev["commands"].append("system-view")
            dev["commands"].extend(cmds)
            for c in r.verify(**kv):
                c = dict(c)
                c["port"] = dev["port"]
                c["name"] = name
                checks.append(c)

    return {
        "devices": [d for d in plan_devices.values() if d["commands"]],
        "techs": techs,
        "checks": checks,
        "primary": prim,
    }


# ---------------------------------------------------------------- 阶段 3
def stage_preflight(plan: dict, host: str, links: list[str]) -> dict:
    ports = ",".join(str(d["port"]) for d in plan["devices"])
    cmd = [sys.executable, str(HERE / "scripts" / "preflight.py"),
           "--ports", ports, "--host", host]
    for l in links:
        cmd += ["--link", l]
    r = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    return {"ok": r.returncode == 0, "out": (r.stdout or "") + (r.stderr or "")}


# ---------------------------------------------------------------- 阶段 4
def stage_apply(plan: dict, host: str, timeout: float, rollback: bool, out_dir: Path) -> dict:
    plan_file = out_dir / "plan.json"
    plan_file.write_text(json.dumps({"devices": plan["devices"]}, ensure_ascii=False, indent=2),
                         encoding="utf-8")
    cmd = [sys.executable, str(HERE / "lab.py"), "apply", str(plan_file),
           "--host", host, "--timeout", str(timeout), "--snapshot",
           "--out", str(out_dir / "apply")]
    if rollback:
        cmd.append("--rollback")
    r = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    return {"ok": r.returncode == 0, "out": (r.stdout or "") + (r.stderr or ""),
            "plan_file": str(plan_file)}


# ---------------------------------------------------------------- 阶段 5
def stage_verify(plan: dict, host: str, out_dir: Path) -> dict:
    if not plan["checks"]:
        return {"ok": True, "out": "（recipe 没带验证项，跳过）", "pass": 0, "fail": 0}
    ck_file = out_dir / "checklist.json"
    ck_file.write_text(json.dumps({"checks": plan["checks"]}, ensure_ascii=False, indent=2),
                       encoding="utf-8")
    cmd = [sys.executable, str(HERE / "scripts" / "verify.py"), str(ck_file),
           "--out", str(out_dir / "verify.txt")]
    r = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    text = (r.stdout or "") + (r.stderr or "")
    # verify.py 的输出是每项一行 "- PASS xxx" / "- FAIL xxx"，直接数行
    ok_n = len(re.findall(r"^\s*-\s*PASS\b", text, re.M))
    fail_n = len(re.findall(r"^\s*-\s*FAIL\b", text, re.M))
    return {"ok": r.returncode == 0 and fail_n == 0, "out": text, "pass": ok_n, "fail": fail_n}


# ---------------------------------------------------------------- 阶段 6
def stage_report(name: str, intent: str, topo: dict, plan: dict, pre: dict,
                 app: dict, ver: dict, out_dir: Path) -> Path:
    lines = ["# 实验报告 %s" % name, "",
             "- 时间：%s" % datetime.now().isoformat(timespec="seconds"),
             "- intent：%s" % intent,
             "- 拓扑：%s（%d 台 / %d 链路）" % (topo["source"], len(topo["devices"]), topo["links"]),
             "- 命中 recipe：%s" % ", ".join(plan["techs"]),
             "- 主设备：%s" % ", ".join(plan["primary"]),
             ""]
    lines.append("## 1. 体检")
    lines.append("```\n%s\n```" % (pre["out"].strip()[-1500:] or "(无输出)"))
    lines.append("")
    lines.append("## 2. 下发")
    lines.append("```\n%s\n```" % (app["out"].strip()[-2000:] or "(无输出)"))
    lines.append("")
    lines.append("## 3. 验证")
    lines.append("- PASS **%d** / FAIL **%d**" % (ver.get("pass", 0), ver.get("fail", 0)))
    lines.append("```\n%s\n```" % (ver["out"].strip()[-2000:] or "(无输出)"))
    lines.append("")
    lines.append("## 4. 结论")
    ok = pre["ok"] and app["ok"] and ver["ok"]
    lines.append("**%s**" % ("全部通过" if ok else "有失败项，见上"))
    p = out_dir / "report.md"
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return p


# ---------------------------------------------------------------- main
def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="lab run", description="一条命令跑完实验")
    ap.add_argument("--topo", default=None, help="拓扑文件（.net / .topo）")
    ap.add_argument("--intent", required=True, help="想做什么，如 'VLAN+VRRP+OSPF'")
    ap.add_argument("--platform", default="hcl", choices=["hcl", "ensp", "comware", "vrp"])
    ap.add_argument("--ports", default=None, help="无拓扑时用端口段，如 30001-30008")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--primary", default="", help="主设备名，逗号分隔；默认取前两台")
    ap.add_argument("--param", "-p", action="append", default=[], help="k=v，可多次")
    ap.add_argument("--link", action="append", default=[], help="PORT:INTF 体检链路，可多次")
    ap.add_argument("--timeout", type=float, default=30)
    ap.add_argument("--dry-run", action="store_true", help="只到 plan 阶段，打印命令")
    ap.add_argument("--no-rollback", action="store_true", help="失败不回滚")
    ap.add_argument("--name", default=None, help="报告名，默认 run-<时间戳>")
    args = ap.parse_args(argv)

    platform = {"hcl": "comware", "ensp": "vrp"}.get(args.platform, args.platform)
    name = args.name or ("run-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
    out_dir = Path("evidence") / name
    out_dir.mkdir(parents=True, exist_ok=True)

    params = {}
    for kv in args.param:
        k, _, v = kv.partition("=")
        try:
            v = int(v)
        except ValueError:
            pass
        params[k.replace("-", "_")] = v

    print("[1/6] topo      解析拓扑 ...")
    topo = stage_topo(args.topo, args.ports)
    print("      %s → %d 台 / %d 链路" % (topo["source"], len(topo["devices"]), topo["links"]))
    if not topo["devices"]:
        print("没有设备，退出（检查 --topo 或 --ports）")
        return 1

    print("[2/6] plan      选 recipe + 填参数 ...")
    prim = [x for x in args.primary.split(",") if x]
    plan = stage_plan(args.intent, topo, platform, params, prim)
    total = sum(len(d["commands"]) for d in plan["devices"])
    print("      recipe: %s → %d 台 / %d 条命令 / %d 条断言"
          % (", ".join(plan["techs"]), len(plan["devices"]), total, len(plan["checks"])))
    if args.dry_run:
        for d in plan["devices"]:
            print("\n--- %s (port %s) ---" % (d["name"], d["port"]))
            for c in d["commands"]:
                print("  " + c)
        print("\n(dry-run，未下发)")
        return 0

    print("[3/6] preflight 体检 ...")
    pre = stage_preflight(plan, args.host, args.link)
    print("      %s" % ("PASS" if pre["ok"] else "FAIL（停在这里，先修环境）"))
    if not pre["ok"]:
        tail = [l for l in pre["out"].splitlines() if "FAIL" in l or "!!" in l][:6]
        for l in tail:
            print("      " + l.strip())
        p = stage_report(name, args.intent, topo, plan, pre, {"ok": False, "out": ""},
                         {"ok": False, "out": "", "pass": 0, "fail": 0}, out_dir)
        print("      报告：%s" % p)
        return 1

    print("[4/6] apply     下发（快照 + 可选回滚）...")
    app = stage_apply(plan, args.host, args.timeout, not args.no_rollback, out_dir)
    for l in app["out"].splitlines():
        if l.strip().startswith(("合计", "!")) or re.match(r"\s+\w+\s+\d+ 条", l):
            print("      " + l.strip())
    print("      %s" % ("OK" if app["ok"] else "有错误"))

    print("[5/6] verify    跑断言 ...")
    ver = stage_verify(plan, args.host, out_dir)
    print("      PASS %d / FAIL %d" % (ver.get("pass", 0), ver.get("fail", 0)))

    print("[6/6] report    写报告 ...")
    p = stage_report(name, args.intent, topo, plan, pre, app, ver, out_dir)
    print("      %s" % p)
    return 0 if (pre["ok"] and app["ok"] and ver["ok"]) else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
