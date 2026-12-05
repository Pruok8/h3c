#!/usr/bin/env python3
"""hclbridged.py — 常驻 HCL 控制面入口（给插件/脚本当「长连接 + 绑定会话」用）。

    python py/hclbridged.py --net-file <abs .net> [--hcl-home <dir>] [--udp <n>]
                            [--allow-bind] [--idle-timeout 600] [--bind-json '<json>']

为什么需要常驻（references/hclbridge-findings.md F-20、README「架构要求：必须常驻」）：
设备对象挂在会话持有的 `SimwareTopo` 上；`simware start/stop` 这类工程相关命令在
未绑定会话上只回 228。一次性 `bridge_api.py` 进程做不到写操作，本进程把绑定会话留住，
之后在本地 socket 上接受多条命令。

stdout 只输出**一行**握手 JSON（其余日志一律 stderr）：
    成功: {"ok": true, "port": <ephemeral>, "pid": ..., "bound": true|false, "bind": {...}}
    失败: {"ok": false, "error": "..."}   并以退出码 2 结束

握手之后的协议（TCP 127.0.0.1:<port>，一行一个 JSON，`\\n` 分隔）：
    {"id":1,"action":"ping"}                      -> {"id":1,"ok":true,"result":{"bound":..,"bind":..,"uptime_s":..}}
    {"id":2,"action":"send","module":"simware","command":"start",
     "args":["3","0"],"allow_write":true}         -> {"id":2,"ok":true,"result":{"sent":..,"status":..,"body":..,"acted":..}}
    {"id":3,"action":"status"}                    -> 安装根 / RPC 端口 / bindings / 是否绑定（只读）
    {"id":4,"action":"close"}                     -> 回应后优雅退出
    未知 action / 坏 JSON                         -> {"id":..,"ok":false,"error":".."}，进程不崩

默认**不绑定**（安全）：不带 `--allow-bind` 时只开一条未绑定会话（工程相关命令会回 228，
但 ping/status/send 仍能用于不需要工程上下文的命令）。带 `--allow-bind` 时按
`.net` 目录 + 文件名词干 + wrapper 日志绑定推导 topo/project/udp；`--bind-json` / `--udp`
可显式覆盖。绑定失败会给出可读原因（含服务端实际绑到了什么）并以非零码退出。

真实绑定路径尚未在真机验证（审查时 HCL 未运行、没有 H3C/Simware 进程）；
离线测试：`python test/hclbridged_selftest.py`。
"""
from __future__ import annotations

import argparse
import os
import signal
import sys
import threading

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hclbridge import control, core, daemon  # noqa: E402

DESCRIPTION = "Persistent HCL control-plane daemon (bound session + line-JSON over TCP)."


def build_parser():
    """命令行：与 task-8 约定一致（字段/默认值不要随意改，插件侧按它写）。"""
    parser = argparse.ArgumentParser(
        prog="hclbridged.py",
        description=DESCRIPTION,
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__)
    parser.add_argument(
        "--net-file", required=True,
        help="HCL 工程 .net 拓扑（绝对路径）；用来推导绑定与状态")
    parser.add_argument(
        "--hcl-home", default="",
        help="HCL 安装根；留空 => HCL_HOME -> 运行中进程 -> 候选目录")
    parser.add_argument(
        "--udp", type=int, default=None,
        help=f"create_topology 的 udp（显式覆盖 .net header；默认 header 或 {daemon.DEFAULT_UDP}）")
    parser.add_argument(
        "--allow-bind", action="store_true",
        help="启动时绑定工程（危险：create_topology 可能清理同名拓扑的遗留 VM；默认不绑定）")
    parser.add_argument(
        "--idle-timeout", type=float, default=daemon.DEFAULT_IDLE_TIMEOUT,
        help=f"无请求多久后优雅退出，秒（默认 {daemon.DEFAULT_IDLE_TIMEOUT:g}）")
    parser.add_argument(
        "--bind-json", default="",
        help='显式覆盖绑定参数，JSON 对象，例如 \'{"topo":"topo2","udp":20000}\'')
    return parser


def parse_args(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if not (args.idle_timeout > 0):
        parser.error("--idle-timeout must be > 0")
    return args


def _force_utf8():
    """stdout/stderr 固定 UTF-8：插件侧按 UTF-8 读握手与日志。"""
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name, None)
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError, OSError):
            # 已被重定向成不可重配置的对象：保持原样，不阻塞启动。
            pass


def _install_signals(stop_event, stderr=None):
    """SIGTERM/SIGINT -> 优雅退出（Windows 上 SIGTERM 依赖投递方式，尽力而为）。"""
    stderr = stderr if stderr is not None else sys.stderr

    def _handler(signum, _frame):
        daemon.log_line(stderr, f"signal {signum} received; shutting down")
        stop_event.set()

    for name in ("SIGTERM", "SIGINT"):
        signum = getattr(signal, name, None)
        if signum is None:
            continue
        try:
            signal.signal(signum, _handler)
        except (OSError, ValueError, RuntimeError):
            # 非主线程/不支持的平台：忽略，idle-timeout 仍然生效。
            pass


def main(argv=None):
    args = parse_args(argv)
    _force_utf8()
    stop_event = threading.Event()
    _install_signals(stop_event)

    if args.bind_json and not args.allow_bind:
        daemon.log_line(sys.stderr,
                        "warning: --bind-json is ignored without --allow-bind")

    try:
        home = core.hcl_home(args.hcl_home or None)
        if not home:
            raise daemon.BindError(
                "HCL install root not found: pass --hcl-home, set HCL_HOME, "
                "or start the HCL GUI once (its process image is used as a hint)")
        bind = (daemon.resolve_bind(args.net_file, home=home,
                                    bind_json=args.bind_json or None, udp=args.udp)
                if args.allow_bind else None)
        hcl = control.HCL(home=home, net_file=os.path.abspath(args.net_file))
        session = hcl.session(bind=bind) if bind else hcl.session()
    except Exception as exc:  # noqa: BLE001 - 启动失败统一成握手错误 + 退出码 2
        message = str(exc) or exc.__class__.__name__
        if isinstance(exc, OSError):
            # 最常见：HCL GUI 没开 / wrapper 没监听 16600。原始 WinError 不够可读。
            message = f"cannot reach HCL's RPC listener (is the HCL GUI running?): {message}"
        daemon.log_line(sys.stderr, f"startup failed: {message}")
        daemon.emit_failure(sys.stdout, message)
        return 2

    bound = bind is not None
    try:
        return daemon.serve(
            session,
            bind=bind,
            bound=bound,
            home=home,
            idle_timeout=args.idle_timeout,
            stop_event=stop_event,
            stdout=sys.stdout,
            stderr=sys.stderr)
    except OSError as exc:
        daemon.log_line(sys.stderr, f"socket error: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
