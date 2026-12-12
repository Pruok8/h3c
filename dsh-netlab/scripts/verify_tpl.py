#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""verify_tpl.py — 断言模板生成器：把「我想验什么」翻译成不会误判的 expect / expect_not。

为什么需要它
------------
手写 `expect` 有两个反复踩的坑：

1. **子串陷阱**：`expect: ["0.0% packet loss"]` 会把 `100.0% packet loss` 判成 PASS。
2. **对齐空格**：`Root type           : Primary root` 里有 11 个空格，拷错一个就 FAIL。

本模块把常见验证封装成函数，生成的 dict 直接塞进 checklist 的 checks 里：

    from verify_tpl import ping_ok, text_has, text_lacks, state_is

    checks = [
        {"id": "PING", "port": 30005, "name": "R1", **ping_ok("10.10.0.254")},
        {"id": "MLAG", "port": 30001, "name": "CORE1",
         **text_has("Peer-link interface state", "UP")},
        {"id": "DOWN",  "port": 30001, "name": "CORE1",
         **text_lacks("Vlan-interface10")},
    ]

也支持命令行：

    python verify_tpl.py ping 10.10.0.254
    python verify_tpl.py has "Peer-link interface state" UP
    python verify_tpl.py lacks Vlan-interface10
"""
from __future__ import annotations

import json
import sys

# 丢包判据：任何"100% 丢包 / 请求超时"都必须让 PASS 失效
_FAIL_SIGNS = [
    r"100\.0% packet loss",
    r"100% packet loss",
    r"Request time out",
    r"Request timeout",
    r"Destination host unreachable",
    r"Destination net unreachable",
    r"Time out",
]


def ping_ok(target: str, count: int = 3, timeout: float = 45) -> dict:
    """「能 ping 通」的完整断言：正向看 packet loss，反向排除 100% / 超时。"""
    return {
        "cmd": "ping -c %d %s" % (count, target),
        "desc": "能 ping 通 %s" % target,
        "expect": [r"packet loss"],
        "expect_not": _FAIL_SIGNS,
        "timeout": timeout,
    }


def ping_fail(target: str, count: int = 3, timeout: float = 45) -> dict:
    """「应该 ping 不通」的负向断言（用于隔离/ACL 验证）。"""
    return {
        "cmd": "ping -c %d %s" % (count, target),
        "desc": "应当 ping 不通 %s" % target,
        "expect": [r"100\.0% packet loss|100% packet loss|Request time out"],
        "timeout": timeout,
    }


def text_has(*patterns: str, desc: str = "", cmd: str = "") -> dict:
    """要求这些片段**全部出现**。多词片段会自动用 `.*` 连接，避免被空格数坑到。

    text_has("Peer-link interface state", "UP")
      → expect: ["Peer-link interface state.*UP"]
    """
    if len(patterns) == 1:
        regs = [patterns[0]]
    else:
        regs = [r".*".join(patterns)]
    out = {"expect": regs}
    if desc:
        out["desc"] = desc
    if cmd:
        out["cmd"] = cmd
    return out


def text_lacks(*patterns: str, desc: str = "", cmd: str = "") -> dict:
    """要求这些片段**一个都不出现**（负向验证）。"""
    out = {"expect_not": list(patterns)}
    if desc:
        out["desc"] = desc
    if cmd:
        out["cmd"] = cmd
    return out


def state_is(field: str, value: str, desc: str = "", cmd: str = "") -> dict:
    """字段级断言：`field.*value`（字段与值之间允许任意空白/冒号）。"""
    reg = r"%s\s*[:\s]\s*%s" % (field.replace(" ", r"\s*"), value)
    out = {"expect": [reg]}
    if desc:
        out["desc"] = desc
    if cmd:
        out["cmd"] = cmd
    return out


def count_at_least(pattern: str, n: int, desc: str = "", cmd: str = "") -> dict:
    """计数型断言（如 "Full" 至少出现 3 次）—— 生成一条正则，要求至少 n 行命中。

    实现方式：用 `(?s)` 包住，要求 pattern 后跟至少 n-1 次任意内容再命中。
    """
    reg = r"(?s)" + (r".*?".join(["%s" % pattern] * n))
    out = {"expect": [reg]}
    if desc:
        out["desc"] = desc
    if cmd:
        out["cmd"] = cmd
    return out


# ---------- 命令行 ----------

def _cli(argv: list[str]) -> int:
    if not argv:
        print(__doc__)
        return 1
    kind = argv[0]
    if kind == "ping" and len(argv) >= 2:
        print(json.dumps(ping_ok(argv[1]), ensure_ascii=False, indent=2))
    elif kind == "pingfail" and len(argv) >= 2:
        print(json.dumps(ping_fail(argv[1]), ensure_ascii=False, indent=2))
    elif kind == "has" and len(argv) >= 2:
        print(json.dumps(text_has(*argv[1:]), ensure_ascii=False, indent=2))
    elif kind == "lacks" and len(argv) >= 2:
        print(json.dumps(text_lacks(*argv[1:]), ensure_ascii=False, indent=2))
    elif kind == "state" and len(argv) >= 3:
        print(json.dumps(state_is(argv[1], argv[2]), ensure_ascii=False, indent=2))
    elif kind == "count" and len(argv) >= 3:
        print(json.dumps(count_at_least(argv[1], int(argv[2])), ensure_ascii=False, indent=2))
    else:
        print(__doc__)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli(sys.argv[1:]))
