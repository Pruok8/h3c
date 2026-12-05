#!/usr/bin/env python3
"""server.py - H3C HCL 实验自动化工具的 MCP（Model Context Protocol）stdio 服务器。

把已有的 H3C/HCL 自动化能力（telnet 控制台驱动、.net 拓扑解析、下发引擎、
验证矩阵、记忆检索、链路巡检）包装成 MCP 工具，让支持 MCP 的客户端
（Claude Desktop / Cursor / 其它 agent）直接调用。

设计约束（重要）
----------------
* **只用 Python 3 标准库**，不依赖 mcp / pydantic / requests 等第三方包，
  MCP 协议本身是手写的。
* **stdout 只输出 JSON-RPC 消息**（一行一个 JSON 对象）；所有日志走 stderr。
  客户端按行解析 stdout，多打一个字符都会让它解析失败。
* 兼容两种分帧：一行一个 JSON（本服务器只发这种）；收到 Content-Length 头
  模式的消息时也不崩（会被忽略并给出可读提示），但不去实现它。
* 每个工具调用都在 try/except 里，任何异常都变成 ``isError: true`` 的文本，
  **绝不让服务器进程退出**。
* 只连 127.0.0.1 上的 HCL 控制台，不扫描局域网。

用法::

    python server.py                 # 以 stdio 方式跑 MCP 服务器
    python selftest.py               # 子进程自测（协议 + 真实工具调用）

配置覆盖：见 CONFIG 段（``h3c_lab_mcp.json`` 或环境变量 H3C_MCP_CONFIG）。
"""

from __future__ import annotations

import argparse
import concurrent.futures
import difflib
import hashlib
import ipaddress
import json
import os
import re
import shutil
import sys
import threading
import time
import traceback
from collections import Counter
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from hcldrv import Console, ConsoleError, ConsoleTimeout, _PROMPT, _PROMPT_TAIL  # noqa: E402

# --------------------------------------------------------------------------
# 常量 / 配置
# --------------------------------------------------------------------------

SERVER_NAME = "h3c-hcl-mcp"
SERVER_VERSION = "1.1.0"
DEFAULT_PROTOCOL = "2024-11-05"
SUPPORTED_PROTOCOLS = ("2024-11-05", "2025-03-26", "2025-06-18")

HERE = Path(__file__).resolve().parent
DEFAULT_HOST = "127.0.0.1"          # 只连本机，绝不扫局域网

#: 兜底探测端口。**只有在既没配 ports、也没配 net_file 时才会用到**：
#: 正常情况下端口由拓扑 .net 的 device_id 推导（控制台端口 = 30000 + device_id）。
DEFAULT_PORTS = list(range(30001, 30011))


def dsh_home() -> Path:
    """DSH 主目录：优先 `$DSH_HOME`，其次 `~/.dsh`。

    刻意不再写死 `C:\\Users\\<某个人>\\.dsh` —— 换机器/换用户名就会静默失效。
    """
    env = (os.environ.get("DSH_HOME") or "").strip()
    return Path(env) if env else (Path.home() / ".dsh")


#: 记忆（skill 里的知识库）默认位置；可被配置项 references_dir 覆盖。
DEFAULT_REFERENCES_DIR = dsh_home() / "skills" / "h3c-lab-automation" / "references"

#: 证据文件根目录默认值（每次调用一个时间戳子目录）；可被配置项 evidence_root 覆盖。
#: 刻意**不放在包内**：插件安装目录是发行物，不该被运行时写脏，
#: 卸载/升级插件也不该把证据一起带走。
DEFAULT_EVIDENCE_ROOT = dsh_home() / "h3clab" / "evidence"

#: 状态目录默认值：配置快照（hcl_cfgdiff）与 lab 状态文件（hcl_lab_state）都放这里。
#: 可被配置项 state_dir 覆盖。
DEFAULT_STATE_DIR = dsh_home() / "h3clab"


class ConfigError(Exception):
    """配置错误。必须让用户看见，绝不静默回落到默认值。"""


def log(msg: str) -> None:
    """日志一律走 stderr —— stdout 是 JSON-RPC 的专用通道。

    ★ 必须定义在 ``CONFIG = load_config()`` **之前**：load_config 内部会调它，
      否则一旦存在配置文件，就会在 import 期 NameError 崩掉整个服务器。
    """
    sys.stderr.write("[h3c-hcl-mcp] %s\n" % msg)
    sys.stderr.flush()


#: 操作流水（JSON Lines）。给"实时操作窗口"用：每一条工具调用都记一行，
#: 外部页面 tail 它就能实时看到 agent 在干什么。
_ACTIVITY_MAX_BYTES = 2 * 1024 * 1024
_ACTIVITY_KEEP_LINES = 800


def _activity_path() -> Path:
    try:
        root = Path(CONFIG["state_dir"])
    except Exception:
        root = Path.home() / ".dsh" / "h3clab"
    return root / "activity.jsonl"


def _activity(kind: str, **fields) -> None:
    """追加一条操作流水。**绝不因为写日志失败而影响主流程。**"""
    try:
        path = _activity_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_file() and path.stat().st_size > _ACTIVITY_MAX_BYTES:
            keep = path.read_text(encoding="utf-8", errors="replace").splitlines()
            path.write_text("\n".join(keep[-_ACTIVITY_KEEP_LINES:]) + "\n", encoding="utf-8")
        rec = {"ts": datetime.now().strftime("%Y-%m-%d %H:%M:%S"), "kind": kind}
        rec.update(fields)
        with path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception:
        pass


#: 看板事件（面板据此**自动**生成"建设阶段 / 指标"，不再依赖手写常量）。
#: 与 activity.jsonl 的区别：activity 记"工具调用"，这里记"业务结果"（每台设备几条命令、
#: 几个报错、有没有 save、验收几过几挂），面板直接能画。
_BOARD_MAX_BYTES = 2 * 1024 * 1024
_BOARD_KEEP_LINES = 800


def _board_events_path() -> Path:
    try:
        root = Path(CONFIG["state_dir"])
    except Exception:
        root = Path.home() / ".dsh" / "h3clab"
    return root / "board-events.jsonl"


def _board_event(kind: str, **fields) -> None:
    """追加一条看板事件。**绝不因为写日志失败而影响主流程。**"""
    try:
        path = _board_events_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_file() and path.stat().st_size > _BOARD_MAX_BYTES:
            keep = path.read_text(encoding="utf-8", errors="replace").splitlines()
            path.write_text("\n".join(keep[-_BOARD_KEEP_LINES:]) + "\n", encoding="utf-8")
        rec = {"ts": datetime.now().strftime("%Y-%m-%d %H:%M:%S"), "kind": kind}
        rec.update(fields)
        with path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception:
        pass


def _activity_args(name: str, arguments: dict) -> str:
    """把工具参数压成一行可读摘要（别把整个计划塞进流水）。"""
    try:
        if name in ("hcl_apply_plan", "hcl_verify") and "plan_json" in arguments:
            return "plan=%s dry_run=%s" % (arguments.get("plan_json"),
                                           arguments.get("dry_run", True))
        if name == "hcl_verify" and "checklist_json" in arguments:
            return "checklist=%s" % arguments.get("checklist_json")
        txt = json.dumps(arguments, ensure_ascii=False)
        return txt if len(txt) <= 220 else txt[:220] + "…"
    except Exception:
        return ""


#: 只读白名单：只有这些开头的命令允许通过 hcl_run_command。
READONLY_PREFIXES = ("display", "show", "ping", "tracert", "traceroute")

#: Comware 报错长相（与 skill 的 hcl_lab.py 对齐；要求里点名的 4 类一定在内）。
ERROR_PATTERNS = [
    re.compile(r"%\s*Unrecognized command", re.I),
    re.compile(r"%\s*Wrong parameter", re.I),
    re.compile(r"%\s*Incomplete command", re.I),
    re.compile(r"%\s*Too many parameters", re.I),
    re.compile(r"%\s*Ambiguous command", re.I),
    re.compile(r"%\s*Unmatched", re.I),
    re.compile(r"%\s*Not enough", re.I),
    re.compile(r"%\s*Please input", re.I),
    re.compile(r"^\s*Error:", re.I | re.M),
    re.compile(r"^\s*Can't\b", re.I | re.M),
    re.compile(r"^\s*Failed\b", re.I | re.M),
    re.compile(r"^\s*Invalid\b", re.I | re.M),
    re.compile(r"Permission denied", re.I),
    re.compile(r"\bis not allowed\b", re.I),
    re.compile(r"\bdoes not exist\b", re.I),
    re.compile(r"\bnot supported\b", re.I),
]

CONFIRM_RE = re.compile(r"\[Y/N\]|\(y/n\)|\[yes/no\]", re.I)
#: 交互确认提示（Comware 形如 "Continue? [Y/N]:"，句尾不一定有冒号）。
_CONFIRM_TAIL_RE = re.compile(r"(?:Continue|Are you sure|confirm)[^\r\n]*\[[Yy]\s*/\s*[Nn]\]\s*:?\s*$",
                              re.I | re.M)
SKIP_AS_ENTER = {"system-view", "system view"}
_ERR_LINE = re.compile(r"^\s*%\s*\S+", re.MULTILINE)

#: ★ 严格报错判定：只认"确定的失败"，用于**视图状态决策**。
#: 宽松的 ERROR_PATTERNS 仍用于**生成给人看的问题清单**——里面有
#: `does not exist` / `is not allowed` 这类正常回显也会出现的词，拿它做状态决策会误判。
STRICT_ERROR_RE = re.compile(
    r"%\s*(?:Unrecognized|Wrong|Incomplete|Ambiguous|Too many|Invalid|Not supported|"
    r"Unmatched|Not enough|Please input)\b"
    r"|\bError:"
    r"|This subnet overlaps"
    r"|\bnot enough memory\b",
    re.I)

#: 可自动应答 Y 的命令前缀（白名单！）。Comware 很多子视图确认都不带 `%`，
#: 不答就静默不生效；但 reboot / reset saved-configuration 这类绝不能盲答 Y。
#: ★ `save` 留在这里只是**兜底**：真正下发用的一律是 `save force`，它本身**免交互**
#:   （netmiko 的 Comware 驱动就是 `save_config(cmd="save force", confirm=False)`，
#:   见 `_apply_one_device`）。裸 `save`（老版本会问 "Are you sure? [Y/N]"）才需要这条。
CONFIRM_SAFE_PREFIXES = (
    "save", "port link-mode", "undo interface", "undo port", "undo link-aggregation",
    "undo port-security", "interface ", "vlan ", "undo vlan", "shutdown", "undo shutdown",
    "port access", "port trunk", "port hybrid", "port default", "undo stp", "stp ",
    "reset counters", "reset arp", "undo nqa", "nqa ", "undo mad", "mad ",
    # ★ `m-lag system-mac` / `system-number` / `system-priority` 都会问
    #   "Changing the system MAC address might flap the peer link ... Continue? [Y/N]"。
    #   漏掉这一条时它们会被**静默丢弃**（见 _Session.run 里的说明），实测导致两台交换机的
    #   M-LAG 系统 MAC 不一致、peer-link 永远收不到正确的 DRCPDU。
    "m-lag ",
    # IRF 相关：`irf member <n> renumber` / `irf-port-configuration active` 也会确认。
    "irf member", "irf-port-configuration",
)
#: 命中这些字样时**拒绝下发**并明确报错，不猜、不盲答。
DESTRUCTIVE_RE = re.compile(
    r"\b(reboot|reset\s+saved-configuration|reset\s+saved|format|delete\s+/unreserved"
    r"|restore\s+factory|factory-reset)\b", re.I)

#: **用户视图专有**命令前缀。这些命令只能在 `<host>` 下执行，进系统视图反而会
#: `% Unrecognized`。★ 实测踩到：重做实验要先恢复出厂，`reset saved-configuration`
#: 和 `reboot` 被引擎的 "非进视图命令先 to_system()" 规则塞进系统视图，
#: 两条全部报 Unrecognized —— 而它们恰恰是清空设备唯一的手段。
USER_VIEW_ONLY = (
    "reboot", "reset saved-configuration", "schedule reboot",
    "startup saved-configuration", "save", "format", "fixdisk",
    "boot-loader", "install", "archive",
    "tftp ", "ftp ", "scp ",
    "dir", "copy ", "move ", "delete ", "rename ", "mkdir ", "rmdir ", "more ",
    "reset counters", "reset arp", "reset logbuffer", "reset session",
    # 注意：**不要**把 display/show 放进来 —— `display this` 之类必须在当前视图里执行，
    # 强行归位到用户视图反而会把它弄坏。读命令的归位由 hcl_run_command 单独处理。
)

#: 打开新配置子视图的命令。
#: ★ 为什么不用简单的 startswith 前缀表：`ospf 1`（进进程视图）与
#: `ospf timer hello 3`（接口级命令，留在原视图）前两个单词完全相同；
#: `nqa entry a b`（进视图）与 `nqa schedule a b`（留在原视图）同理。
#: 这里用"视图名 + 精确头部"匹配，并对已知的**子命令词**做否定。
ENTRY_RULES: tuple[tuple[str, tuple[str, ...], tuple[str, ...]], ...] = (
    # (视图关键字, 可以进入的头部, 明确不是进入块的头部)
    ("interface", ("interface ",), ()),
    ("ospf", ("ospf ",), ("ospf timer", "ospf bfd", "ospf cost", "ospf network-type",
                          "ospf authentication-mode", "ospf dr-priority",
                          "ospf mtu-enable", "ospf trans-delay", "ospf peer",
                          "ospf fast-reroute", "ospf hello")),
    ("area", ("area ",), ()),
    ("acl", ("acl ",), ()),
    ("vlan", ("vlan ",), ()),
    ("nqa", ("nqa entry",), ("nqa schedule", "nqa statistics", "nqa reaction")),
    ("line", ("line ",), ()),
    ("policy-based-route", ("policy-based-route ",), ()),
    ("route-policy", ("route-policy ",), ("route-policy ",)),  # permit/deny node 即视图
    ("time-range", ("time-range ",), ()),
    ("rip", ("rip ",), ()),
    ("local-user", ("local-user ", "local-user"), ()),
    ("dhcp", ("dhcp server ip-pool", "dhcp server pool"), ()),
    ("ip-pool", ("ip pool ",), ()),
    ("domain", ("domain ",), ()),
    ("radius", ("radius ",), ()),
    ("hwtacacs", ("hwtacacs",), ()),
    ("irf-port", ("irf-port ",), ()),
    # ★ 2026-10-10 lab4_ts 实测补上：BGP / ISIS / address-family / ip vpn-instance
    #   都是"打开新子视图"的命令，但 TABLE 里一直没有它们。后果是：它们出现在某个
    #   子视图（如接口视图）之后时，引擎**不会先退回系统视图**，命令就发到了错误的
    #   视图里 —— 报 `% Unrecognized`，而 BGP 邻居、ISIS 进程整段静默失效。
    #   当时是靠手工在计划里插了 30 多处 `system-view` 归位标记绕过去的。
    ("bgp", ("bgp ",), ()),
    ("isis", ("isis ",), ("isis enable", "isis cost", "isis circuit-type",
                          "isis circuit-level", "isis silent", "isis timer",
                          "isis small-hello", "isis authentication-mode",
                          "isis peer-ip", "isis bfd", "isis csnp-interval",
                          "isis lsp-interval", "isis mesh-group", "isis up-down",
                          "isis protocol-state", "isis topology", "isis tag")),
    ("address-family", ("address-family ",), ()),
    ("ip-vpn-instance", ("ip vpn-instance ",), ()),
    ("wlan", ("wlan ",), ()),
    ("ap", ("ap ",), ()),
    ("ipsec", ("ipsec ",), ()),
    ("ike", ("ike ",), ()),
    ("virtual-template", ("virtual-template ",), ()),
    ("control-plane", ("control-plane",), ()),
    ("attack-defense", ("attack-defense",), ()),
    ("aaa", ("aaa",), ()),
)


#: 这些命令"长得像进入子视图，其实不是"——同一个关键字在不同视图里含义不同。
#: `ospf 1 area 0.0.0.0` 是最典型也最坑的一条：它是**接口视图**下"在本接口上使能 OSPF
#: 并加入区域"的命令。若被当成"进入 ospf 进程视图"，引擎会先 `to_system()` 退回系统视图，
#: 于是这条命令发到了系统视图里 —— 报错，且接口上**根本没使能 OSPF**（静默失效：
#: 配置看起来"下发成功"，但邻居起不来）。ENTRY_RULES 的后缀否定表覆盖不到这种
#: "关键字 + 数字 + 另一个关键字"的形状，所以单独用正则挡掉。
_NOT_ENTRY_RE = re.compile(r"^ospf\s+\d+\s+area\s+", re.I)


def _is_entry_command(cmd: str) -> bool:
    """该命令是否打开一个新的配置子视图（见上方 ENTRY_RULES 的说明）。"""
    s = cmd.strip()
    if _NOT_ENTRY_RE.match(s):
        return False
    for _key, heads, negs in ENTRY_RULES:
        for head in heads:
            if s.startswith(head):
                if any(s == n or s.startswith(n + " ") for n in negs):
                    return False
                return True
    return False


#: ★ Comware 有一类"命令**没生效**"的提示**不带 `%`**，极易被当成成功：
#:     $ port group interface FortyGigE1/0/53
#:     Please shutdown the current interface first.
#:   实际 `display irf configuration` 里 IRF-Port 仍是 `disable` —— 工具报 **0 报错**，
#:   但整组 IRF 永远合并不起来。这种"静默失效"比报错更难查，必须当成失败报出来。
#:   只认"Please ... first/before"这种带顺序条件的整句；`Please wait...`
#:   （`save` 的正常输出）必须排除。
SILENT_REFUSE_RE = re.compile(
    r"(?m)^\s*Please\s+(?!wait\b)[^\n]*?\b(first|before)\b[^\n]*$", re.I)


def _error_line(out: str, strict: bool = False) -> str | None:
    """从回显里挑出第一条真报错（strict=True 时用严格判定，供状态决策）。"""
    for line in (out or "").splitlines():
        if strict:
            if STRICT_ERROR_RE.search(line):
                return line.strip()
        elif any(p.search(line) for p in ERROR_PATTERNS):
            return line.strip()
    # 不带 % 的整段类报错（例如 "This subnet overlaps with another interface!"）
    if strict:
        m = STRICT_ERROR_RE.search(out or "")
        if m:
            return m.group(0).strip()
    # 不带 % 的"命令没生效"提示（见 SILENT_REFUSE_RE）。这条**两种模式都要判**。
    m = SILENT_REFUSE_RE.search(out or "")
    if m:
        return "命令未生效（设备提示）：%s" % m.group(0).strip()
    return None

MODEL_RE = re.compile(r"(?m)^\s*H3C\s+(\S+)\s+uptime is")
VERSION_RE = re.compile(r"Version\s+([0-9][0-9A-Za-z.\-]*)")
UPTIME_RE = re.compile(r"(?m)^\s*\S+\s+uptime is\s+(.+?)\s*$")
_DEVICE_LINE_RE = re.compile(r"^\s*(\d+)\s+(\S+)\s+(.+?)\s*$")
_DATE_RE = re.compile(r"(?m)^\s*(\d{1,2}:\d{2}:\d{2}\s+\S+\s+\S+\s+\S+\s+\d{4})")
# display interface brief 的一行：接口 | Link | Protocol | IP（L2 口第 3 列是 Speed）
_IF_LINE_RE = re.compile(
    r"^(?P<intf>[A-Za-z][A-Za-z0-9.\-/]*\d(?:/\d+)*(?:\.\d+)?)\s+"
    r"(?P<phy>UP|DOWN|ADM|DOWN\(ADM\))\s+"
    r"(?P<link>UP|DOWN|ADM|UP\([a-z]+\)|DOWN\([a-z]+\)|ADM\([a-z]+\))"
    r"(?:\s+(?P<ip>\S+))?\s*$")
# 有些设备的 brief 只给两列（接口 + Link），协议列缺省；另有 Speed/Duplex 两列
_IF_LINE_2COL_RE = re.compile(
    r"^(?P<intf>[A-Za-z][A-Za-z0-9.\-/]*\d(?:/\d+)*(?:\.\d+)?)\s+"
    r"(?P<phy>UP|DOWN|ADM|DOWN\(ADM\))\s*$")
_IF_LINE_SPEED_RE = re.compile(
    r"^(?P<intf>[A-Za-z][A-Za-z0-9.\-/]*\d(?:/\d+)*(?:\.\d+)?)\s+"
    r"(?P<phy>UP|DOWN|ADM|DOWN\(ADM\))\s+"
    r"(?P<link>\S+)\s+(?P<speed>\S+)")

#: 设备清单默认值。
#:
#: ★ 刻意留空。过去这里写死了**另一套 lab** 的名字表（PE1/SW1/SW3-IRF1/…）：
#: 在 hcl_2015 那套拓扑上，它会把端口 30006 标成 `SW3-IRF1`，而该设备实测主机名是
#: `H3C` —— 一个"配置名"被摆在"实测名"的位置上展示，比不显示更危险。
#: 设备名天然属于某一个具体 lab，只能由配置项 `devices` 提供，
#: 或在调用/计划里显式写 `port`。
DEFAULT_DEVICES: dict[str, int] = {}

#: 配置文件里允许出现的键。出现别的键只告警，不报错（向前兼容）。
CONFIG_KEYS = ("host", "ports", "devices", "net_file", "evidence_root",
               "references_dir", "state_dir")


def _check_port(value) -> int:
    """校验一个控制台端口号；不合法抛 ValueError（由调用方转成 ConfigError）。"""
    try:
        port = int(value)
    except (TypeError, ValueError):
        raise ValueError("不是整数: %r" % (value,))
    if not 1 <= port <= 65535:
        raise ValueError("超出合法范围 1-65535: %r" % (value,))
    return port


def _read_config_file(path: Path, strict: bool) -> dict:
    """读一个 JSON 配置文件。

    宽容 BOM：Windows 记事本 / ``Set-Content -Encoding UTF8`` / ``Out-File`` 都会写
    UTF-8 BOM，而 ``encoding="utf-8"`` 读它会直接 JSONDecodeError（实测踩过）。
    ``utf-8-sig`` 两种都能读。
    """
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except Exception as exc:
        if strict:
            raise ConfigError("H3C_MCP_CONFIG 指向的配置文件无法解析：%s -> %s" % (path, exc))
        log("配置读取失败（忽略）：%s -> %s" % (path, exc))
        return {}
    if not isinstance(data, dict):
        if strict:
            raise ConfigError("H3C_MCP_CONFIG 指向的文件顶层必须是 JSON 对象：%s" % path)
        log("配置顶层不是 JSON 对象（忽略）：%s" % path)
        return {}
    log("已加载配置：%s" % path)
    return data


def _ports_source_label(conf: dict) -> str:
    """用一句人话说明"端口是从哪来的"。

    刻意不调用 ``_ports_spec``：那个函数定义在本文件后面，而 load_config 在
    import 期就执行，调用它会再现一次 NameError。
    """
    if conf.get("ports_explicit"):
        shown = "、".join(str(p) for p in conf["ports"][:12])
        more = "" if len(conf["ports"]) <= 12 else " …共 %d 个" % len(conf["ports"])
        return "配置项 ports（%s%s）" % (shown, more)
    if conf.get("net_file"):
        return "拓扑 %s 的 device_id（控制台端口 = 30000 + device_id）" % conf["net_file"]
    return "内置兜底范围（既没配 ports、也没配 net_file）"


def load_config() -> dict:
    """读配置。优先级：

    1. 环境变量 ``H3C_MCP_CONFIG`` 指向的文件 —— 由 dsh-h3clab 插件自动生成并传入。
       **显式指定却读不到/读不懂 = 直接报错**，绝不静默回落：否则"改了配置没生效"
       会变成最难查的一类问题。（旧实现在这里既会静默回落，又会因调用未定义的
       ``log()`` 直接 NameError 崩掉。）
    2. ``<本目录>/h3c_lab_mcp.json``，其次 ``<cwd>/h3c_lab_mcp.json`` —— 手工配置兜底；
       这类文件坏了只告警，不拖垮服务器。

    返回的 dict 额外带两个诊断字段：``ports_explicit``（ports 是否来自显式配置）
    与 ``config_source``（配置实际来自哪里）。
    """
    explicit = (os.environ.get("H3C_MCP_CONFIG") or "").strip()
    cfg: dict = {}
    source = "(内置默认值)"
    if explicit:
        path = Path(explicit)
        if not path.is_file():
            raise ConfigError(
                "H3C_MCP_CONFIG 指向的配置文件不存在：%s\n"
                "  （该变量由 dsh-h3clab 插件自动设置；若你手工设过，请改正或取消它。）" % path)
        cfg = _read_config_file(path, strict=True)
        source = str(path)
    else:
        for path in (HERE / "h3c_lab_mcp.json", Path.cwd() / "h3c_lab_mcp.json"):
            if path.is_file():
                cfg = _read_config_file(path, strict=False)
                source = str(path)
                break

    conf: dict = {
        "host": DEFAULT_HOST,
        "ports": list(DEFAULT_PORTS),
        "ports_explicit": False,
        "devices": dict(DEFAULT_DEVICES),
        "references_dir": str(DEFAULT_REFERENCES_DIR),
        "evidence_root": str(DEFAULT_EVIDENCE_ROOT),
        "state_dir": str(DEFAULT_STATE_DIR),
        "config_source": source,
    }

    unknown = sorted(set(cfg) - set(CONFIG_KEYS))
    if unknown:
        log("配置里有无法识别的键（已忽略）：%s" % ", ".join(unknown))

    if "devices" in cfg:
        if not isinstance(cfg["devices"], dict):
            raise ConfigError("devices 必须是 {设备名: 端口} 形式的 JSON 对象")
        devices: dict[str, int] = {}
        for key, value in cfg["devices"].items():
            try:
                devices[str(key)] = _check_port(value)
            except ValueError as exc:
                raise ConfigError("devices[%s] 不合法：%s" % (key, exc))
        conf["devices"] = devices

    if cfg.get("ports"):
        if not isinstance(cfg["ports"], list):
            raise ConfigError("ports 必须是端口号数组，例如 [30001, 30002]")
        ports: list[int] = []
        for value in cfg["ports"]:
            try:
                ports.append(_check_port(value))
            except ValueError as exc:
                raise ConfigError("ports 里有不合法项：%s" % exc)
        conf["ports"] = sorted(set(ports))
        conf["ports_explicit"] = True

    if cfg.get("host"):
        conf["host"] = str(cfg["host"]).strip()

    for key in ("references_dir", "evidence_root", "state_dir", "net_file"):
        value = cfg.get(key)
        if isinstance(value, str) and value.strip():
            conf[key] = value.strip()

    log("配置来源：%s；host=%s；端口来源：%s"
        % (source, conf["host"], _ports_source_label(conf)))
    return conf


try:
    CONFIG = load_config()
except ConfigError as exc:
    # 配置错了就不启动：让插件把这条消息原样带回给调用方，
    # 好过带着错配置去连设备、再让人猜"为什么改了没生效"。
    sys.stderr.write("[h3c-hcl-mcp] 配置错误：%s\n" % exc)
    raise SystemExit(2)


# --------------------------------------------------------------------------
# 通用小工具
# --------------------------------------------------------------------------

def _text(value) -> str:
    return str(value)


def _one_line(text: str, limit: int = 70) -> str:
    """把多行回显压成一行，便于单行输出。"""
    for line in (text or "").splitlines():
        line = line.strip()
        if line:
            return line[:limit]
    return "(空输出)"


#: 单行命令里不允许出现的字符：C0 控制字符 + DEL。
#: ★ 安全边界（2026-10-17 实修）：``Console.command()`` 把整串原样写进控制台，
#:   命令里只要带 ``\r``/``\n`` 就等于**追加了第二条命令**。旧实现的白名单只看
#:   首个 token，于是 ``display version\r\nreboot\r\nY`` 既能通过"只读"白名单，
#:   又能把 ``reboot`` 和确认 ``Y`` 一起送进设备（dsh-h3clab 审查 P1-4）。
#:   这里在任何写控制台之前直接**拒绝**，而不是替换成空格 —— 替换只会让原字符串
#:   变成另一条命令，属于"看似修好、实际更隐蔽"的改法。
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")


def _check_single_line(command: str) -> str | None:
    """校验一条要写进控制台的命令是否确实是"单行、无控制字符"。

    返回 ``None`` 表示合法；否则返回可直接给调用方看的拒绝原因。
    覆盖所有**用户可控**的写控制台入口：``hcl_run_command``、``hcl_verify``
    的清单命令、``hcl_apply_plan`` 的逐条命令与验证命令。

    ★ 不做"清洗"：把 CR 换成空格会改变命令语义（`display a b`），所以只能拒绝。
    """
    text = _text(command)
    if "\r" in text or "\n" in text:
        return ("拒绝执行：命令里包含换行/回车（CR/LF），一次调用只允许**单条**命令。\n"
                "  换行会把后面的内容当成第二条命令直接写进设备"
                "（例如 `display version\\r\\nreboot\\r\\nY` 会把设备重启掉）。\n"
                "  要下发多条配置请用 hcl_apply_plan（JSON 计划里每条命令单独一个字符串）。")
    match = _CONTROL_CHARS_RE.search(text)
    if match is not None:
        return ("拒绝执行：命令里包含控制字符 U+%04X（只接受可打印的单行命令）。\n"
                "  控制字符会被控制台当成额外按键，等价于命令注入；请删掉后重试。"
                % ord(match.group(0)))
    return None


def _check_errors(text: str) -> list[str]:
    """检出 Comware 报错行。"""
    hits: list[str] = []
    for line in (text or "").splitlines():
        for pattern in ERROR_PATTERNS:
            if pattern.search(line):
                hits.append(line.strip())
                break
    return hits


def _to_user_view(con: Console, timeout: float) -> None:
    """控制台视图状态跨连接保持；先归位用户视图，避免"命令不识别"其实是视图不对。"""
    match = _PROMPT.search(con.text)
    if match and match.group(0).strip().startswith("["):
        try:
            con.command("return", timeout=timeout)
        except (ConsoleError, ConsoleTimeout):
            pass


def _silence_terminal(con: Console, timeout: float = 15.0) -> None:
    """关掉本控制台的日志输出。

    LACP 超时、接口 up/down 这类 ``%日志`` 会被插进回显里把提示符冲散，
    导致 ``command()`` 等不到提示符而超时。
    """
    try:
        in_sys = _PROMPT.search(con.text) and _PROMPT.search(con.text).group(0).strip().startswith("[")
        if in_sys:
            con.command("return", timeout=timeout)
        con.command("undo terminal monitor", timeout=timeout)
    except (ConsoleError, ConsoleTimeout):
        pass


def _truthy(value, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    return _text(value).strip().lower() in ("1", "true", "yes", "y", "on")


def _truncate(text: str, limit: int) -> tuple[str, bool]:
    if limit is None or limit <= 0 or len(text) <= limit:
        return text, False
    return text[:limit], True


def _stamp() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S")


def _connect(port: int, timeout: float = 25.0, connect_timeout: float = 3.0,
             prep_timeout: float = 60.0) -> Console:
    """连上一台 HCL 控制台并等到可用提示符；失败时保证 socket 已关闭。"""
    con = Console(host=CONFIG["host"], port=int(port), timeout=timeout)
    try:
        con.connect(timeout=connect_timeout)
        con.prep(timeout=prep_timeout)
    except Exception:
        con.close()
        raise
    return con


#: 带括号的完整提示符。**判定视图必须看括号**：`<...>` 是用户视图，`[...]` 是系统视图
#: 或配置子视图。不能比名字——HCL 出厂配置下所有设备都叫 H3C，而且用户视图与系统视图的
#: 名字完全一样（`<H3C>` vs `[H3C]`），只比名字必然判错。
#:
#: ★ 末尾同样用 `_PROMPT_TAIL`：异步日志（`%Oct 15 ... PING/6/...`）会**紧贴在提示符后面**，
#:   用 `[ \t]*$` 锚定就认不出提示符，视图判定会误报成 None。与 `hcldrv._PROMPT` 同源。
_PROMPT_FULL_RE = re.compile(
    r"([<\[])((?![Yy]\s*/\s*[Nn])[^<>\[\]\r\n]{1,64})([>\]])" + _PROMPT_TAIL)

#: H3C 防火墙双机热备（RBM = Remote Backup Management）时提示符里会多出 `RBM_.` 前缀
#: （形如 `<RBM_.F1000>` / `[RBM_.F1000-ospf-1]`），主备切换后前缀又会消失。
#: netmiko 的 Comware 驱动专门做这件事：
#:     ``prompt = re.sub(r"^RBM_.", "", prompt, flags=re.M)   # Strip off any leading RBM_. characters for firewall HA``
#: 不剥掉的话，同一台设备在两种形态下会被当成"名字变了"：`_Session.host` 学到的名字
#: 对不上，子视图判定（`name.startswith(host + "-")`）就会整批错位。
_HA_PROMPT_PREFIX_RE = re.compile(r"^RBM_\.", re.I)


def _prompt_info(con: Console) -> tuple[str | None, str | None]:
    """返回 (提示符里的名字, 视图类型)。

    视图类型：``'user'``（`<...>` 用户视图）/ ``'system'``（`[...]` 系统视图或子视图）
    / ``None``（当前回显里没有提示符，例如正卡在登录横幅）。

    名字会剥掉防火墙 HA 的 `RBM_.` 前缀（见 `_HA_PROMPT_PREFIX_RE`），
    这样 `[RBM_.F1000]` 与 `[F1000]` 是同一台设备、同一套子视图命名。
    """
    match = _PROMPT_FULL_RE.search(con.text)
    if not match:
        return None, None
    name = _HA_PROMPT_PREFIX_RE.sub("", match.group(2))
    return name, ("user" if match.group(1) == "<" else "system")


def _prompt_name(con: Console) -> str | None:
    """提示符里的名字（不含括号）。"""
    return _prompt_info(con)[0]


#: 只取"提示符本体"（不含名字分组）的版本。与 `_PROMPT` / `_PROMPT_FULL_RE` 同源：
#: 末尾一律用 `_PROMPT_TAIL`，免得以后有人拿它去匹配"提示符后面粘了异步日志"的文本，
#: 又踩一遍行尾锚定的坑（本次假红的根因）。
_PROMPT_END_RE = re.compile(r"([<\[](?:[^<>\[\]\r\n]{0,64})[>\]])" + _PROMPT_TAIL)


class _Session:
    """带**视图状态机**的控制台会话。

    为什么需要它（实测教训）：HCL 控制台 (1) 跨 telnet 会话保持 CLI 视图、
    (2) 子视图里 `quit` 只退一级，(3) 很多确认提示不带 `%` 且不应答就静默不生效。
    只按"每条命令后等提示符"下发，会在 `ospf→area→network`、`interface→属性`
    这类嵌套上整批错位（命令全报 `% Unrecognized`，其实一条没错）。
    """

    def __init__(self, con: Console):
        self.con = con
        self.sub = 0                      # 2 = 系统视图；>=3 = 配置子视图
        self.host: str | None = None
        self._auto_confirm = False         # 见下面的 property：两层标志必须同步
        self.refused: list[str] = []       # 因破坏性被拒绝下发的命令
        #: 调用方显式授权后放行的破坏性命令（reboot 等）。默认绝不放行。
        self.allow_destructive = False
        self.destructive_done: list[str] = []

    @property
    def auto_confirm(self) -> bool:
        """是否白名单式自动应答 [Y/N]。

        ★ 这个标志必须**同时**作用于两层，否则会出很隐蔽的坑：
          * `Console.auto_confirm` → `hcldrv.read_until()` 里遇到 `[Y/N]` 问句**就地答 Y**，
            命令立刻生效、提示符正常返回（快且可靠）；
          * `_Session.auto_confirm` → `run()` 里的白名单式补偿。
        以前 `__init__` 只设了 Session 层（`self.auto_confirm = False`），
        Console 层永远是 False，于是 `wait_prompt()` 等不到提示符（提示符正则刻意
        排除 `[Y/N]`），只能**干等到超时**（默认 60 秒/条），确认结果全靠超时尾巴上的
        正则匹配。实测后果：`m-lag system-mac/number/priority` 三条被静默丢弃，
        两台交换机的 M-LAG 系统 MAC 不一致、peer-link 永远收不到正确的 DRCPDU。
        """
        return self._auto_confirm

    @auto_confirm.setter
    def auto_confirm(self, value: bool) -> None:
        self._auto_confirm = bool(value)
        try:
            self.con.auto_confirm = bool(value)
        except Exception:                  # 假 Console（测试替身）可能不接受
            pass

    # ---- 连接与归位 --------------------------------------------------
    def _wake(self, rounds: int = 4) -> bool:
        """确保看到的是真提示符（而不是登录横幅 / "Press ENTER to get started"）。

        ★ 不再要求"名字不是 H3C"：出厂配置下设备就叫 H3C，那时看到的是**真提示符**；
          用名字去筛会永远等不到，反而把后续视图判断带偏。
        """
        for _ in range(rounds):
            if _prompt_info(self.con)[1] is not None:
                return True
            self.con.send_raw(b"\r")
            time.sleep(0.6)
            try:
                self.con.read_until([_PROMPT], timeout=4)
            except Exception:
                pass
        return _prompt_info(self.con)[1] is not None

    def _in_subview(self) -> bool:
        name, kind = _prompt_info(self.con)
        return bool(kind == "system" and self.host and name and name.startswith(self.host + "-"))

    def to_system(self, timeout: float = 30.0) -> None:
        """从任意视图回到系统视图（必要时连退多级子视图）。

        ★ 实测踩过的坑（2026-09-30，hcl_2015 拓扑）：旧实现是"第一次看到提示符就认为
          已经在系统视图"，于是用户视图 `<H3C>` 被当成系统视图 `[H3C]`，`system-view`
          一次都没发；整批配置命令在用户视图下发，全部 `% Unrecognized command`。
          HCL 出厂配置下**所有**设备都叫 H3C，所以这个坑是必踩的。
          现在只用提示符括号判定视图，并显式发 `system-view`。
        """
        for _ in range(12):
            name, kind = _prompt_info(self.con)
            if kind is None:
                self._wake()
                continue
            if name and not self.host:
                self.host = name
            if kind == "user":
                try:
                    self.con.command("system-view", timeout=timeout)
                except (ConsoleError, ConsoleTimeout):
                    pass
                self._wake()
                new_name, new_kind = _prompt_info(self.con)
                if new_kind == "system":
                    if new_name:
                        self.host = new_name
                    self.sub = 2
                    return
                continue
            # kind == "system"：可能是系统视图，也可能是某个配置子视图
            if self.host and name and name.startswith(self.host + "-"):
                try:
                    self.con.command("quit", timeout=timeout)
                except (ConsoleError, ConsoleTimeout):
                    pass
                self.sub = max(2, self.sub - 1)
                continue
            self.sub = 2
            return
        # 兜底：至少如实反映当前视图，不谎报"已在系统视图"
        self.sub = 2 if _prompt_info(self.con)[1] == "system" else 0

    def to_user(self, timeout: float = 30.0) -> None:
        """回到用户视图（跑 verify / 交给下一条命令前用）。

        ★ 旧实现判断 `p.startswith("<")`，但 `_prompt_name` 返回的是**裸名字**（不含括号），
          这个条件永远为假 —— 于是它会连发 14 次 `quit`，把控制台一路登出到
          "Press ENTER to get started."（实测证据里就留下了这段登录横幅）。
          现在同样只看提示符括号。
        """
        for _ in range(14):
            name, kind = _prompt_info(self.con)
            if kind is None:
                self._wake()
                continue
            if kind == "user":
                if name and not self.host:
                    self.host = name
                self.sub = 0
                return
            try:
                self.con.command("quit", timeout=timeout)
            except (ConsoleError, ConsoleTimeout):
                pass
            self._wake()
        self.sub = 0

    def silence_logs(self, timeout: float = 15.0) -> None:
        """关掉本控制台的日志输出（LACP/接口 up-down 日志会把提示符冲散）。"""
        self.to_user(timeout)
        try:
            self.con.command("undo terminal monitor", timeout=timeout)
        except (ConsoleError, ConsoleTimeout):
            pass

    def prepare(self, timeout: float = 30.0) -> None:
        """连上后的标准动作：关终端日志 → 归位到系统视图（顺带记住主机名）。"""
        self.silence_logs(timeout)
        self.to_system(timeout)

    # ---- 下发 --------------------------------------------------------
    def _say(self, cmd: str, timeout: float) -> str:
        try:
            return self.con.command(cmd, timeout=timeout)
        except ConsoleTimeout as exc:
            return (exc.transcript or "")[-300:]

    #: Comware 允许"在父视图里直接进子视图"的嵌套命令。例如：
    #:   [HX-ospf-1] 下 `area 0.0.0.1`  → [HX-ospf-1-area-0.0.0.1]
    #:   这两个提示符都以 `-ospf-` 开头，所以"同族"时**不要**先退回系统视图，
    #:   否则会把 OSPF 进程视图弹掉，后面 network/import-route 全部落错地方（实测踩过）。
    NEST_KINDS = ("ospf", "bgp", "isis", "rip", "mpls", "vlan", "acl", "ipsec")

    #: 这些进入命令在"父视图里再进一层"时**不能**先退回系统视图，否则会落错地方。
    #:   area / network      → 在 [X-ospf-1] 下再进区域/网络
    #:   address-family      → 在 [X-bgp-default] 下进地址族
    #:   ip vpn-instance     → 在 [X-bgp-default] 下进 BGP-VPN 实例（**不是**系统视图的 VRF！）
    #: 少了最后两条，`bgp → ip vpn-instance → address-family` 这条链会被弹回系统视图，
    #: `import-route ospf 1` 就落进了系统级 VRF 而不是 BGP 里 —— 配置看着全下发成功，
    #: 但 BGP 表里什么都没有（lab4_ts 实测）。
    NESTED_OPENERS = ("area ", "network ", "address-family ", "ip vpn-instance ")

    def _same_family(self, cmd: str) -> bool:
        """下一条命令是否要把当前子视图再往深一层（而不是换一个视图块）。"""
        p = _prompt_name(self.con) or ""
        return any(("-" + k) in p for k in self.NEST_KINDS)

    def run(self, cmd: str, timeout: float = 60.0) -> tuple[str, str | None]:
        """下发一条配置命令，返回 (回显, 真报错或 None)。

        视图规则：
          * 普通配置命令 → **留在当前视图**（`ospf→area→network` 必须如此）；
          * 打开新子视图的命令 → 若是同一父视图下的嵌套则原地进，否则先退回系统视图；
          * `quit` → 只退一级。
        """
        line = cmd.strip()
        # ★ 计划文件是调用方写的：单条命令里混进 CR/LF，等于把后面的内容当成
        #   第二条命令送进设备（与 hcl_run_command 同一个注入面）。这里按**单行**
        #   语义拒绝；`.strip()` 之后的尾随空白仍按原有行为规范化。
        bad = _check_single_line(line)
        if bad:
            return "", bad
        if DESTRUCTIVE_RE.search(line):
            if not self.allow_destructive:
                self.refused.append(line)
                return "", ("拒绝下发破坏性命令（需人工确认）：%s\n"
                            "  确实要做就在本次调用里显式传 allow_destructive=true。" % line)
            self.destructive_done.append(line)

        if line.lower() in SKIP_AS_ENTER:
            self.to_system(timeout)
            return "（已确保处于系统视图）", None

        # ★ 用户视图专有命令必须退回用户视图再发。以前这里没有分支，
        #   `reset saved-configuration` / `reboot` 会被下面的规则送进系统视图 →
        #   两条都 `% Unrecognized` → 设备根本清不掉（重做实验时实测踩到）。
        if line.lower().startswith(USER_VIEW_ONLY):
            _to_user_view(self.con, timeout)
            out_uv = self._say(line, timeout)
            err_uv = _error_line(out_uv, strict=True)
            if CONFIRM_RE.search(out_uv) or _CONFIRM_TAIL_RE.search(out_uv):
                if self.auto_confirm and (line.startswith(CONFIRM_SAFE_PREFIXES)
                                          or (self.allow_destructive
                                              and bool(DESTRUCTIVE_RE.search(line)))):
                    out_uv += "\n" + self._say("Y", timeout)
                    err_uv = _error_line(out_uv, strict=True)
                else:
                    err_uv = err_uv or ("命令要求 [Y/N] 确认，但不在自动应答白名单内，"
                                        "**未生效**：%s" % line)
            return out_uv, err_uv

        if line == "quit":
            if self.sub > 2:
                self._say("quit", timeout)
                self.sub -= 1
            return "", None

        if _is_entry_command(line):
            if (self._in_subview() and line.startswith(self.NESTED_OPENERS)
                    and self._same_family(line)):
                pass                     # 同族嵌套：留在当前子视图里继续进
            else:
                self.to_system(timeout)
        elif _prompt_info(self.con)[1] != "system":
            # 不在系统视图（用户视图 / 看不到提示符）→ 先归位再发。
            # ★ 旧实现这里判断 `_prompt_name(...).startswith("<")`，而 `_prompt_name` 返回的是
            #   裸名字，条件永远为假 —— 于是用户视图下的普通配置命令**不会**先归位。
            self.to_system(timeout)

        out = self._say(line, timeout)
        err = _error_line(out, strict=True)

        # 受控自动应答：只对白名单命令答 Y。
        # ★ `allow_destructive=true` 时，**本次授权过的破坏性命令**也允许自动答 Y ——
        #   否则会出现一个死结：`reset saved-configuration` 被 DESTRUCTIVE_RE 挡住要授权，
        #   授权之后它又问 [Y/N]，而它不在白名单里 → 答不了 Y → 命令根本没执行
        #   （只会报"未生效"）。授权是调用方显式给的，就该一路放行到确认。
        if CONFIRM_RE.search(out) or _CONFIRM_TAIL_RE.search(out):
            approved = line.startswith(CONFIRM_SAFE_PREFIXES) or (
                self.allow_destructive and bool(DESTRUCTIVE_RE.search(line)))
            if self.auto_confirm and approved:
                out += "\n" + self._say("Y", timeout)
                err = _error_line(out, strict=True)
            else:
                # ★ 这里以前只在 auto_confirm=False 时才报警。结果是：命令**要求 [Y/N] 确认、
                #   又不在白名单里**时，既没答 Y、也没报错 —— 命令静默失效，而调用方以为
                #   下发成功了。实测踩到：`m-lag system-mac` 被这样丢掉，两台交换机的 M-LAG
                #   系统 MAC 不一致，peer-link 一直收不到正确的 DRCPDU，白查了很久。
                #   宁可报"未生效"，也绝不静默。
                err = err or ("命令要求 [Y/N] 确认，但不在自动应答白名单内，**未生效**：%s" % line)

        if _is_entry_command(line) and not err:
            self.sub += 1
        return out, err


def _ports_from_topology() -> list[int]:
    """从已配置的拓扑 .net 推导控制台端口：``30000 + device_id``。

    这才是"默认端口"的正解：既不用猜、也不用把某一个 lab 的端口表写死在内置默认值里。
    找不到拓扑或解析不出设备时返回空列表，由调用方回落。
    """
    # 延迟导入：parse_net/_find_net_file 属网表解析，住在 tools_h3c.py；
    # 本函数只在"推导端口"时被调用，那时 tools_h3c 已经加载完，不会形成循环导入。
    from tools_h3c import _find_net_file, parse_net

    path = _find_net_file(None)
    if path is None:
        return []
    try:
        devs = parse_net(path)
    except Exception as exc:                            # 拓扑坏了不该拖垮探测
        log("从拓扑推导端口失败（忽略）：%s -> %s" % (path, exc))
        return []
    return sorted({int(d.port) for d in devs.values() if getattr(d, "port", None)})


def effective_ports() -> list[int]:
    """本次进程实际使用/扫描的端口列表。

    优先级：**显式配置的 ports** > **从拓扑 net_file 推导** > **内置兜底范围**。
    """
    if CONFIG.get("ports_explicit"):
        return list(CONFIG["ports"])
    derived = _ports_from_topology()
    return derived if derived else list(CONFIG["ports"])


def _ports_origin() -> str:
    """给工具输出用的"这些端口是从哪来的"一句话说明。"""
    if CONFIG.get("ports_explicit"):
        return "配置项 ports"
    from tools_h3c import _find_net_file      # 延迟导入，同 _ports_from_topology
    path = _find_net_file(None)
    if path is not None and _ports_from_topology():
        return "拓扑 %s 的 device_id" % path
    return "内置兜底范围 %s —— 既没配 ports 也没配 netFile" % _ports_spec(list(CONFIG["ports"]))


def _default_ports(raw) -> list[int]:
    """解析工具入参 ``ports``；没给（或给的值全非法）就回落到 effective_ports()。"""
    if raw is not None:
        if isinstance(raw, (int, str)):
            raw = [raw]
        out: list[int] = []
        for item in raw:
            try:
                out.append(int(item))
            except (TypeError, ValueError):
                continue
        if out:
            return out
    return effective_ports()


def _resolve_port(entry: dict) -> tuple[int | None, str | None]:
    """把一条链路/设备描述解析成端口：优先 port，其次按 devices 映射，最后扫端口找主机名。"""
    if entry.get("port") is not None:
        try:
            return int(entry["port"]), None
        except (TypeError, ValueError):
            return None, "port 不是整数: %r" % entry.get("port")
    name = _text(entry.get("name") or "").strip()
    if name:
        for dev, port in (CONFIG.get("devices") or {}).items():
            if dev.lower() == name.lower():
                return int(port), None
        found = _scan_for_hostname(name)
        if len(found) == 1:
            return found[0], None
        if len(found) > 1:
            # ★ 绝不"随便挑一台"：重名时挑第一台 = 随机给一台设备下发配置。
            return None, ("主机名 %r 在 %d 个端口上同时存在（%s），无法确定是哪一台。\n"
                          "  请改传 port，或在配置的 devices 里给它一个明确端口。\n"
                          "  提示：HCL 出厂配置下**所有**设备提示符都是默认的 H3C，重名很常见。"
                          % (name, len(found), _ports_spec(found)))
        return None, "找不到主机名为 %r 的设备控制台（已扫描 %s）" % (
            name, _ports_spec(effective_ports()))
    return None, "既没有 port 也没给出可识别的设备名"


def _ports_spec(ports: list[int]) -> str:
    """把端口列表写成人读的形式。

    刻意区分「连续区间」与「稀疏列表」：不可达端口常常是 30003/30004/30005/30011…
    这种稀疏集合，折叠成 `30003-30021（共 9 个）` 会让人以为中间那些也在探测范围里。
    """
    if not ports:
        return "(空)"
    ordered = sorted(ports)
    if len(ordered) == 1:
        return str(ordered[0])
    contiguous = ordered[-1] - ordered[0] + 1 == len(ordered)
    if contiguous:
        return "%d-%d" % (ordered[0], ordered[-1]) if len(ordered) <= 8 \
            else "%d-%d（共 %d 个）" % (ordered[0], ordered[-1], len(ordered))
    if len(ordered) <= 8:
        return "、".join(str(p) for p in ordered)
    return "%s …（共 %d 个）" % ("、".join(str(p) for p in ordered[:6]), len(ordered))


_scan_cache: dict[str, list[int]] = {}
_scan_lock = threading.Lock()

#: ---------------------------------------------------------------------------
#: 控制台 **per-port 互斥**
#: ---------------------------------------------------------------------------
#: ★ 为什么需要（2026-10-15 实测教训）：一个 HCL 控制台（一个 TCP 端口）是**独占资源**。
#:   两条命令同时占用同一条控制台时，它们会互相吃对方的回显：A 等到的"提示符"可能是
#:   B 那条命令的，于是 A 读到 B 的输出、或者干脆等不到自己的提示符而超时。
#:   症状正是"偶发 60–90s 超时、workers 调小无效、单跑正常" —— 因为问题不在并发度，
#:   而在**同一端口被重复进入**。
#:   老实现只保证"一个端口一个线程"（verify 内部按端口分组），但**工具之间**没有互斥：
#:   同时跑 verify + run + apply_plan 就会踩。这里补上进程级 per-port 锁。
_PORT_LOCKS: dict[int, threading.Lock] = {}
_PORT_LOCKS_GUARD = threading.Lock()


def _port_lock(port: int) -> threading.Lock:
    """取某个控制台端口的进程级互斥锁（不存在则创建）。"""
    with _PORT_LOCKS_GUARD:
        lock = _PORT_LOCKS.get(int(port))
        if lock is None:
            lock = threading.Lock()
            _PORT_LOCKS[int(port)] = lock
        return lock


def _scan_for_hostname(name: str) -> list[int]:
    """按提示符主机名扫端口，返回**全部**同名端口（升序）。

    返回列表而不是单个端口，是因为实机上真的会重名：HCL 出厂配置下所有设备的
    提示符都是默认的 ``H3C``。老实现是"命中即返回第一台"，等于随机挑一台设备
    去下发配置——这类错误在实验室里极难排查。
    """
    key = name.strip().lower()
    if not key:
        return []
    with _scan_lock:
        if key in _scan_cache:
            return list(_scan_cache[key])
    ports = effective_ports()
    found: list[int] = []
    if ports:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(10, max(1, len(ports)))) as pool:
            futures = {pool.submit(_probe_identity, p, False): p for p in ports}
            for fut in concurrent.futures.as_completed(futures):
                try:
                    info = fut.result()
                except Exception:
                    continue
                if info and (info.get("hostname") or "").strip().lower() == key:
                    found.append(int(info["port"]))
    found.sort()
    with _scan_lock:
        _scan_cache[key] = list(found)
    return found


# --------------------------------------------------------------------------
# 设备探测（hcl_list_devices / hcl_get_facts 的底座）
# --------------------------------------------------------------------------

def _probe_identity(port: int, want_model: bool = True,
                    prompt_timeout: float = 25.0) -> dict:
    """探测一个端口的身份；连不上返回 reachable=False 的记录，不抛异常。"""
    info = {"port": int(port), "hostname": None, "model": None, "state": "DOWN",
            "error": None, "auto_config_breaks": 0}
    con = Console(host=CONFIG["host"], port=int(port))
    try:
        con.connect(timeout=3.0)
    except OSError as exc:
        info["error"] = "%s: %s" % (type(exc).__name__, exc)
        con.close()
        return info
    except Exception as exc:
        info["error"] = "%s: %s" % (type(exc).__name__, exc)
        con.close()
        return info
    try:
        con.prep(timeout=prompt_timeout)
        info["hostname"] = _prompt_name(con)
        info["auto_config_breaks"] = con.auto_config_breaks
        info["state"] = "UP"
        if want_model:
            try:
                out = con.command("display version", timeout=30)
                match = MODEL_RE.search(out)
                info["model"] = match.group(1) if match else None
            except ConsoleTimeout:
                info["error"] = "display version 超时（控制台可用，型号未知）"
    except (ConsoleError, ConsoleTimeout) as exc:
        info["error"] = "%s: %s" % (type(exc).__name__, exc)
    except Exception as exc:
        info["error"] = "%s: %s" % (type(exc).__name__, exc)
    finally:
        con.close()
    return info


