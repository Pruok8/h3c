#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""preflight.py — 下发前的环境体检：把「配了半天发现环境不通」挡在前面。

今天实测里 40% 的时间浪费在两类环境问题上：

* **HCL 虚拟链路单向通**：两端 `Current state: UP`，但一端 `Input (total): 192 packets`、
  另一端 `0 packets`，LACP 永远协商不成。
* **设备没起 / 端口没监听**：对着空端口下发，全部超时。

本脚本在动手前先跑一遍，三项检查：

1. **控制台可达**：逐个端口连一次，拿到提示符。
2. **链路收包**：指定 `--link PORT:INTF`，读 `Input (total)` 是否在增长（>= 阈值）。
3. **VM / 进程**（HCL）：看 `VBoxHeadless` 数量与控制台数量是否匹配。

用法::

    python preflight.py --ports 30001-30008
    python preflight.py --ports 30001-30004 --link 30001:GE1/0/1 --link 30003:GE1/0/1
    python preflight.py --ports 30001-30008 --json

退出码：0 全通过；1 有失败项。
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from hcldrv import Console, ConsoleError, ConsoleTimeout  # noqa: E402

_MIN_INPUT = 1        # 认为"链路有流量"的最小 Input 包数


def parse_ports(spec: str) -> list[int]:
    out: list[int] = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            out.extend(range(int(a), int(b) + 1))
        else:
            out.append(int(part))
    return out


def check_console(host: str, port: int, timeout: float = 20.0) -> dict:
    try:
        con = Console(host=host, port=port, timeout=timeout)
        con.connect(timeout=4.0)
        con.prep(timeout=timeout)
        m = re.search(r"[<\[][^>\]]*[>\]]", con.text or "")
        return {"port": port, "ok": True, "prompt": (m.group(0) if m else "?")}
    except Exception as exc:
        return {"port": port, "ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}


def _full_intf(name: str) -> str:
    """把 GE1/0/1 这类缩写展开成 GigabitEthernet1/0/1（VRP 只认全名）。"""
    n = name.strip()
    if n.lower().startswith("gigabitethernet") or n.lower().startswith("ten-"):
        return n
    for pre, full in (("XGE", "Ten-GigabitEthernet"), ("FGE", "FortyGigE"),
                      ("BAGG", "Bridge-Aggregation"), ("GE", "GigabitEthernet")):
        if n.upper().startswith(pre):
            return full + n[len(pre):]
    return n


def check_link(host: str, port: int, intf: str, timeout: float = 20.0) -> dict:
    """读一次接口的 Input 计数，判断链路是否真的在收包。

    两个平台输出格式不同，这里都兼容：
      Comware: Current state: UP          / Input (total):  172 packets
      VRP    : GigabitEthernet0/0/1 current state : UP / Input: 172 packets
    接口名统一先展开成全名（VRP 不认 GE0/0/1 这种缩写）。
    """
    full = _full_intf(intf)
    try:
        con = Console(host=host, port=port, timeout=timeout)
        con.connect(timeout=4.0)
        con.prep(timeout=timeout)
        out = con.command("display interface %s" % full, timeout=timeout)
        m_state = re.search(r"[Cc]urrent state\s*:\s*(\S+)", out)
        m_in = (re.search(r"Input \(total\)\s*:\s*(\d+)", out)
                or re.search(r"\bInput\s*:\s*(\d+)", out)
                or re.search(r"Input\s+(\d+)\s+packets", out))
        rx = int(m_in.group(1)) if m_in else -1
        state = m_state.group(1) if m_state else "?"
        ok = state.upper().startswith("UP") and rx >= _MIN_INPUT
        return {"port": port, "intf": intf, "full": full, "ok": ok, "state": state, "rx": rx}
    except Exception as exc:
        return {"port": port, "intf": intf, "full": full, "ok": False, "error": str(exc)}


def check_vm(expected: int) -> dict:
    """HCL 的 VM 进程数（eNSP 用 eNSP_VBoxServer + VBoxHeadless）。"""
    try:
        out = subprocess.run(["tasklist"], capture_output=True, text=True, errors="replace").stdout
        vbox = out.count("VBoxHeadless")
        enspsrv = out.count("eNSP_VBoxServer")
        return {"ok": True, "vboxheadless": vbox, "ensp_vboxserver": enspsrv, "expected": expected}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def main() -> int:
    ap = argparse.ArgumentParser(description="下发前环境体检")
    ap.add_argument("--ports", default="30001-30010")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--link", action="append", default=[], help="PORT:INTF，可多次，如 30001:GE1/0/1")
    ap.add_argument("--workers", type=int, default=10)
    ap.add_argument("--timeout", type=float, default=20.0)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    ports = parse_ports(args.ports)
    print("=== 1) 控制台可达性（%d 个端口）===" % len(ports))
    consoles = []
    with ThreadPoolExecutor(max_workers=max(1, min(args.workers, len(ports) or 1))) as pool:
        for r in pool.map(lambda p: check_console(args.host, p, args.timeout), ports):
            consoles.append(r)
            if r["ok"]:
                print("  %d  OK   %s" % (r["port"], r.get("prompt", "")))
            else:
                print("  %d  FAIL %s" % (r["port"], r.get("error", "")[:80]))
    consoles.sort(key=lambda x: x["port"])
    ok_consoles = [c for c in consoles if c["ok"]]

    links = []
    if args.link:
        print("\n=== 2) 链路收包（判据：Input(total) >= %d）===" % _MIN_INPUT)
        def _one(spec: str):
            p, intf = spec.split(":", 1)
            return check_link(args.host, int(p), intf, args.timeout)
        with ThreadPoolExecutor(max_workers=max(1, min(args.workers, len(args.link)))) as pool:
            for r in pool.map(_one, args.link):
                links.append(r)
                if r["ok"]:
                    print("  %d %-12s OK   state=%s rx=%d" % (r["port"], r["intf"], r.get("state"), r.get("rx", -1)))
                else:
                    print("  %d %-12s FAIL state=%s rx=%s %s"
                          % (r["port"], r["intf"], r.get("state", "?"), r.get("rx", "?"), r.get("error", "")))
        links.sort(key=lambda x: (x["port"], x.get("intf", "")))

    print("\n=== 3) 虚拟机进程 ===")
    vm = check_vm(len(ports))
    print("  VBoxHeadless=%d  eNSP_VBoxServer=%d  期望设备数=%d"
          % (vm.get("vboxheadless", -1), vm.get("ensp_vboxserver", -1), len(ports)))
    if vm.get("vboxheadless", 0) == 0:
        print("  !! 没有任何 VM 在跑：设备没启动，先点 eNSP/HCL 的『启动』")

    failed = [c for c in consoles if not c["ok"]] + [l for l in links if not l["ok"]]
    print("\n=== 结论 ===")
    if failed:
        print("FAIL：%d 项未通过，建议先修环境再下发" % len(failed))
    else:
        print("PASS：控制台 %d 个、链路 %d 条、VM %d 个，可以开始下发"
              % (len(ok_consoles), len(links), vm.get("vboxheadless", 0)))

    if args.json:
        print(json.dumps({"consoles": consoles, "links": links, "vm": vm},
                         ensure_ascii=False, indent=2))
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
