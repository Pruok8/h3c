#!/usr/bin/env python3
"""ensp_topo.py - eNSP（华为 VRP）拓扑/设备发现，与 HCL 的 net2map.py 对称。

两种模式，互相补足：

1. **端口扫描（默认，不依赖文件）**：eNSP 每台带 CLI 的设备在 `127.0.0.1:2000` 起暴露一个
   telnet 控制台（**不是 HCL 的 30001+**）。扫一段端口、连上去读 `display version`，
   从回显里认出型号与角色（AC / AP / SW / Router）。拓扑没保存成 .topo 时这是唯一可行的方法。

2. **解析 .topo（给了文件才走）**：eNSP 工程是 XML，从中取设备（name/model/id）与连线（from/to）。
   `.topo` 只在用户"保存"过之后才存在，所以默认不做。

用法::

    python ensp_topo.py                          # 扫 2000-2010
    python ensp_topo.py --range 2000-2100        # 扫大一点
    python ensp_topo.py --json                   # JSON 输出，便于其它脚本消费
    python ensp_topo.py --topo D:\\lab\\ZN.topo   # 解析工程文件（设备 + 连线）

输出（表格）::

    端口   设备名   型号/版本                        角色
    2000   AC1     AC6605 V200R007C10SPC300          AC
    2001   AP-1    AP3030DN FIT V200R007C10SPC300    AP

退出码：0 正常；1 参数错误；3 一个设备都没发现（eNSP 没启动 / 设备没启动）。
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    from hcldrv import Console, ConsoleError, ConsoleTimeout  # 复用同一套 telnet 层
except Exception as exc:  # pragma: no cover
    print("无法导入 hcldrv：%s" % exc, file=sys.stderr)
    raise SystemExit(1)

# 型号 → 角色。按顺序匹配，先命中先用。
_ROLE_RULES = [
    (re.compile(r"\b(AC6605|AC6005|AC6805)\b", re.I), "AC"),
    (re.compile(r"\b(AP\d{4}DN|AP\d{4}|WA\d{4})\b", re.I), "AP"),
    (re.compile(r"\b(S\s?\d{4}|S\d{4})\b", re.I), "SW"),
    (re.compile(r"\b(AR\s?\d{3,4}|NE\d{2,4}|USG\d+)\b", re.I), "Router"),
]
_VERSION = re.compile(r"VRP \(R\) software, Version\s+[^\r\n]+", re.I)
_MODEL = re.compile(r"\(([A-Z][A-Z0-9\-]+)\s+V\d{3}R\d{3}[^)]*\)")


def classify(text: str) -> tuple[str, str]:
    """从 display version 回显里取 (型号, 角色)。"""
    model = ""
    m = _MODEL.search(text)
    if m:
        model = m.group(1)
    if not model:
        for rule, _role in _ROLE_RULES:
            mm = rule.search(text)
            if mm:
                model = mm.group(1)
                break
    role = "?"
    for rule, name in _ROLE_RULES:
        if rule.search(model or text):
            role = name
            break
    return model, role


def probe_port(port: int, timeout: float = 2.0) -> dict | None:
    con = Console(port=port, timeout=max(timeout, 3.0))
    try:
        con.connect(timeout=timeout)
        con.prep(timeout=20)
    except (ConsoleError, ConsoleTimeout, OSError):
        try:
            con.close()
        except Exception:
            pass
        return None
    try:
        out = con.command("display version", timeout=8.0)
    except (ConsoleError, ConsoleTimeout):
        out = getattr(sys.exc_info()[1], "transcript", "") or ""
    finally:
        try:
            con.close()
        except Exception:
            pass
    if not out or "VRP" not in out and "Huawei" not in out:
        return None
    model, role = classify(out)
    ver = ""
    vm = _VERSION.search(out)
    if vm:
        ver = vm.group(0).split("Version", 1)[-1].strip()
    # 设备名：优先 sysname（提示符里的 <NAME>），拿不到就用型号
    name = ""
    pm = re.search(r"<([^>\r\n]{1,40})>", out)
    if pm:
        name = pm.group(1).strip()
    return {"port": port, "name": name, "model": model, "role": role, "version": ver}


def scan(lo: int, hi: int, workers: int = 1) -> list[dict]:
    found = []
    for p in range(lo, hi + 1):
        dev = probe_port(p)
        if dev:
            found.append(dev)
    return found


def parse_topo(path: Path) -> dict:
    """解析 eNSP 的 .topo（XML）。字段名做了容错，不同版本叫法不同。"""
    raw = path.read_bytes()
    # 有些版本是 zip 包，尽量兼容
    if raw[:2] == b"PK":
        import zipfile, io
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            names = [n for n in z.namelist() if n.lower().endswith(".xml") or n.lower().endswith(".topo")]
            if not names:
                raise SystemExit("zip 里没有 xml/topo 成员：%s" % z.namelist()[:5])
            raw = z.read(names[0])
    root = ET.fromstring(raw)
    devices, links = [], []

    def attr(el, *names, default=""):
        for n in names:
            v = el.get(n)
            if v:
                return v
        return default

    for el in root.iter():
        tag = el.tag.split("}")[-1].lower()
        if tag in ("device", "node", "host"):
            name = attr(el, "name", "sysname", "label")
            model = attr(el, "model", "type", "deviceModel", "product")
            did = attr(el, "id", "uid", "uuid")
            if name or model:
                devices.append({"id": did, "name": name, "model": model})
        elif tag in ("link", "cable", "connection"):
            a = attr(el, "from", "src", "source", "fromId", "srcDevice")
            b = attr(el, "to", "dst", "dest", "toId", "dstDevice")
            pa = attr(el, "fromPort", "srcPort", "fromInterface", "portA")
            pb = attr(el, "toPort", "dstPort", "toInterface", "portB")
            if a or b:
                links.append({"a": a, "a_port": pa, "b": b, "b_port": pb})
    return {"file": str(path), "devices": devices, "links": links}


def print_table(devs: list[dict]) -> None:
    if not devs:
        print("没有发现 eNSP 设备控制台。检查：eNSP 是否启动、拓扑里的设备是否点了启动、"
              "端口范围是否要用 --range 放宽（eNSP 从 2000 起，顺序按设备启动）")
        return
    w = max(len(str(d.get("name") or "")), 6)
    print("%-6s %-*s %-34s %s" % ("端口", w, "设备名", "型号 / 版本", "角色"))
    for d in devs:
        spec = " ".join(x for x in (d.get("model"), d.get("version")) if x)
        print("%-6s %-*s %-34s %s" % (d["port"], w, d.get("name") or "-", spec[:34], d.get("role")))


def main() -> int:
    ap = argparse.ArgumentParser(add_help=True, description="eNSP 拓扑/设备发现")
    ap.add_argument("--range", dest="rng", default="2000-2010",
                    help="端口范围，形如 2000-2100（默认 2000-2010）")
    ap.add_argument("--topo", help="eNSP 工程文件（*.topo）")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    args = ap.parse_args()

    result: dict = {"platform": "eNSP", "devices": [], "links": []}

    if args.topo:
        p = Path(args.topo)
        if not p.exists():
            print("找不到工程文件：%s" % p, file=sys.stderr)
            return 1
        topo = parse_topo(p)
        result["topo"] = topo
        print("# 工程文件：%s" % topo["file"])
        print("# 设备 %d 台，连线 %d 条" % (len(topo["devices"]), len(topo["links"])))
        for d in topo["devices"]:
            print("  %-10s %-18s id=%s" % (d["name"] or "-", d["model"] or "-", d["id"] or "-"))
        for l in topo["links"]:
            print("  link %s(%s) <-> %s(%s)" % (l["a"], l["a_port"], l["b"], l["b_port"]))

    try:
        lo_s, hi_s = args.rng.split("-")
        lo, hi = int(lo_s), int(hi_s)
    except ValueError:
        print("--range 需要形如 2000-2100", file=sys.stderr)
        return 1
    if hi < lo or hi - lo > 500:
        print("端口范围不合法（hi>=lo，且跨度<=500）", file=sys.stderr)
        return 1

    devs = scan(lo, hi)
    result["devices"] = devs

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print()
        print_table(devs)

    return 0 if devs else 3


if __name__ == "__main__":
    raise SystemExit(main())
