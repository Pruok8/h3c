# -*- coding: utf-8 -*-
"""server.py —— MCP 协议层（stdio JSON-RPC）。

P3 重构后的布局：
    core.py       公共层（配置 / 会话 / 端口 / 文本工具）
    tools_h3c.py  13 个工具的实现
    tool_defs.py  工具 schema（TOOLS）
    server.py     本文件：工具注册表 + JSON-RPC 分派 + main

协议约束不变：stdout 只输出 JSON-RPC 消息，日志一律走 stderr。
"""

from __future__ import annotations

import argparse
import json
import sys
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import core  # noqa: F401  （初始化配置/路径）
from core import (  # noqa: F401
    CONFIG, CONFIG_KEYS, CONFIRM_RE, CONFIRM_SAFE_PREFIXES, ConfigError, Console,
    ConsoleError, ConsoleTimeout, Counter, DEFAULT_DEVICES, DEFAULT_EVIDENCE_ROOT, DEFAULT_HOST,
    DEFAULT_PORTS, DEFAULT_PROTOCOL, DEFAULT_REFERENCES_DIR, DEFAULT_STATE_DIR, DESTRUCTIVE_RE, ENTRY_RULES,
    ERROR_PATTERNS, HERE, MODEL_RE, Path, READONLY_PREFIXES, SERVER_NAME,
    SERVER_VERSION, SILENT_REFUSE_RE, SKIP_AS_ENTER, STRICT_ERROR_RE, SUPPORTED_PROTOCOLS, UPTIME_RE,
    USER_VIEW_ONLY, VERSION_RE, _ACTIVITY_KEEP_LINES, _ACTIVITY_MAX_BYTES, _BOARD_KEEP_LINES, _BOARD_MAX_BYTES,
    _CONFIRM_TAIL_RE, _CONTROL_CHARS_RE, _DATE_RE, _DEVICE_LINE_RE, _ERR_LINE, _HA_PROMPT_PREFIX_RE,
    _IF_LINE_2COL_RE, _IF_LINE_RE, _IF_LINE_SPEED_RE, _NOT_ENTRY_RE, _PORT_LOCKS, _PORT_LOCKS_GUARD,
    _PROMPT, _PROMPT_END_RE, _PROMPT_FULL_RE, _PROMPT_TAIL, _Session, _activity,
    _activity_args, _activity_path, _board_event, _board_events_path, _check_errors, _check_port,
    _check_single_line, _connect, _default_ports, _error_line, _is_entry_command, _one_line,
    _port_lock, _ports_from_topology, _ports_origin, _ports_source_label, _ports_spec, _probe_identity,
    _prompt_info, _prompt_name, _read_config_file, _resolve_port, _scan_cache, _scan_for_hostname,
    _scan_lock, _silence_terminal, _stamp, _text, _to_user_view, _truncate,
    _truthy, annotations, argparse, concurrent, datetime, difflib,
    dsh_home, effective_ports, hashlib, ipaddress, json, load_config,
    log, os, re, shutil, sys, threading,
    time, traceback,
)
from tools_h3c import *  # noqa: F401,F403  （TOOL_HANDLERS 里引用各 tool_* 函数）


from tool_defs import TOOLS  # noqa: E402  （schema 已抽到 tool_defs.py）


TOOL_HANDLERS = {
    "hcl_list_devices": tool_hcl_list_devices,
    "hcl_topology": tool_hcl_topology,
    "hcl_run_command": tool_hcl_run_command,
    "hcl_get_facts": tool_hcl_get_facts,
    "hcl_apply_plan": tool_hcl_apply_plan,
    "hcl_verify": tool_hcl_verify,
    "hcl_export_configs": tool_hcl_export_configs,
    "hcl_search_memory": tool_hcl_search_memory,
    "hcl_link_watch": tool_hcl_link_watch,
    "hcl_doctor": tool_hcl_doctor,
    "hcl_cfgdiff": tool_hcl_cfgdiff,
    "hcl_lab_state": tool_hcl_lab_state,
    "hcl_report": tool_hcl_report,
    "hcl_memory_write": tool_hcl_memory_write,
}


# --------------------------------------------------------------------------
# JSON-RPC / MCP 协议
# --------------------------------------------------------------------------

def _result(msg_id, result) -> dict:
    return {"jsonrpc": "2.0", "id": msg_id, "result": result}


def _error(msg_id, code: int, message: str, data=None) -> dict:
    err = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {"jsonrpc": "2.0", "id": msg_id, "error": err}


def _negotiate_protocol(params: dict) -> str:
    """回显客户端版本；不在支持列表里则取默认（简单起见以客户端为准）。"""
    wanted = _text((params or {}).get("protocolVersion") or "").strip()
    if not wanted:
        return DEFAULT_PROTOCOL
    return wanted if wanted in SUPPORTED_PROTOCOLS else wanted


def _content(text: str) -> dict:
    return {"content": [{"type": "text", "text": text}], "isError": False}


def _content_error(text: str) -> dict:
    return {"content": [{"type": "text", "text": text}], "isError": True}


def handle_message(msg: dict) -> dict | None:
    """处理一条 JSON-RPC 消息；通知返回 None（不回复）。"""
    if not isinstance(msg, dict):
        return _error(None, -32600, "Invalid Request：不是 JSON 对象")
    msg_id = msg.get("id")
    is_notification = "id" not in msg
    method = _text(msg.get("method") or "")
    params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

    if is_notification:
        # 通知一律不回复（notifications/initialized 等）
        log("通知: %s" % (method or "?"))
        return None

    if method == "initialize":
        client = (params.get("clientInfo") or {})
        log("initialize: client=%s protocol=%s"
            % (client.get("name", "?"), params.get("protocolVersion")))
        return _result(msg_id, {
            "protocolVersion": _negotiate_protocol(params),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
        })

    if method == "ping":
        return _result(msg_id, {})

    if method == "tools/list":
        return _result(msg_id, {"tools": TOOLS})

    if method == "tools/call":
        name = _text(params.get("name") or "")
        arguments = params.get("arguments")
        if not isinstance(arguments, dict):
            arguments = {}
        handler = TOOL_HANDLERS.get(name)
        if handler is None:
            return _result(msg_id, _content_error(
                "未知工具 %r。可用工具：%s" % (name, ", ".join(sorted(TOOL_HANDLERS)))))
        started = time.monotonic()
        _activity("call", tool=name, args=_activity_args(name, arguments))
        try:
            text = handler(arguments)
            took = time.monotonic() - started
            log("tools/call %s 用时 %.1fs" % (name, took))
            head = " ".join(_text(text).split())[:300]
            _activity("done", tool=name, seconds=round(took, 2),
                      chars=len(_text(text)), head=head)
            return _result(msg_id, _content(_text(text)))
        except Exception as exc:                      # 任何异常都变成可读文本，绝不退出进程
            log("tools/call %s 异常: %s" % (name, traceback.format_exc()))
            _activity("error", tool=name, seconds=round(time.monotonic() - started, 2),
                      error="%s: %s" % (type(exc).__name__, exc))
            return _result(msg_id, _content_error(
                "工具 %s 执行失败：%s: %s" % (name, type(exc).__name__, exc)))

    if method in ("resources/list", "prompts/list", "logging/setLevel",
                  "completions/complete"):
        # 未实现的能力：给一个空结果，避免客户端直接报错
        return _result(msg_id, {} if method != "resources/list" else {"resources": []})

    return _error(msg_id, -32601, "Method not found: %s" % (method or "(空)"))


# ---------------------------- stdio 分帧 ----------------------------------

def _write_message(obj: dict) -> None:
    """stdout 只输出一行一个 JSON 对象。

    环境变量 ``H3C_MCP_DEBUG_DUMP=<文件>`` 会额外把每条响应再写一份到该文件，
    便于在没有客户端的情况下抓原始报文（正常使用不需要）。
    """
    data = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    if os.environ.get("H3C_MCP_DEBUG_DUMP"):
        try:
            with open(os.environ["H3C_MCP_DEBUG_DUMP"], "a", encoding="utf-8") as fh:
                fh.write(data + "\n")
        except Exception:
            pass
    buffer = getattr(sys.stdout, "buffer", None)
    if buffer is not None:
        buffer.write(data.encode("utf-8") + b"\n")
        buffer.flush()
    else:
        sys.stdout.write(data + "\n")
        sys.stdout.flush()


class _FrameReader:
    """从 stdin 读消息。

    * 一行一个 JSON（本服务器唯一的输出方式，也是主要输入方式）；
    * 收到 Content-Length 头模式的输入时**不崩**：跳过头部、按长度读正文，
      但本服务器不实现该模式的输出。

    实现上刻意**不走** ``sys.stdin.buffer.read()``：在 Windows 上（尤其是被
    沙箱/重定向包裹时）对匿名管道做阻塞读可能一直不返回，MCP 客户端的第一条
    ``initialize`` 就永远处理不到。这里改成对 stdin 的 **fd 做非阻塞 os.read +
    轮询**，行为稳定，也顺便能同时兼容文本/二进制两种 stdin。
    """

    POLL = 0.02

    def __init__(self, stream=None) -> None:
        self.stream = stream if stream is not None else getattr(sys.stdin, "buffer", sys.stdin)
        self.buf = b""
        self.fd: int | None = None
        self._eof = False
        try:
            self.fd = self.stream.fileno()
            os.set_blocking(self.fd, False)
            log("stdin 就绪（fd=%s，非阻塞轮询）" % self.fd)
        except Exception as exc:
            self.fd = None
            log("stdin 无法设成非阻塞（%s），退化为阻塞读" % exc)

    def _read_more(self) -> bool:
        """读一轮；返回是否读到了东西。EOF 时置 _eof。"""
        if self.fd is not None:
            try:
                chunk = os.read(self.fd, 65536)
            except BlockingIOError:
                time.sleep(self.POLL)
                return False
            except InterruptedError:
                return False
            except OSError as exc:
                log("stdin 读取失败: %s" % exc)
                self._eof = True
                return False
        else:
            try:
                chunk = self.stream.read(65536)
            except Exception as exc:
                log("stdin 读取失败: %s" % exc)
                self._eof = True
                return False
        if not chunk:
            self._eof = True
            return False
        if isinstance(chunk, str):
            chunk = chunk.encode("utf-8", "replace")
        self.buf += chunk
        return True

    def next_message(self) -> dict | None:
        while True:
            nl = self.buf.find(b"\n")
            if nl < 0:
                if self._eof:
                    if self.buf.strip():
                        line, self.buf = self.buf, b""
                        obj = self._parse_line(line)
                        if obj is not None:
                            return obj
                    return None
                self._read_more()
                continue
            raw, self.buf = self.buf[:nl], self.buf[nl + 1:]
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            low = line.lower()
            if low.startswith("content-length:"):
                try:
                    size = int(line.split(":", 1)[1].strip())
                except ValueError:
                    log("忽略无法解析的 Content-Length 头: %r" % line)
                    continue
                while len(self.buf) < size and not self._eof:
                    self._read_more()
                body, self.buf = self.buf[:size], self.buf[size:]
                try:
                    return json.loads(body.decode("utf-8", "replace"))
                except Exception as exc:
                    log("Content-Length 消息解析失败: %s" % exc)
                    continue
            obj = self._parse_line(line.encode("utf-8"))
            if obj is not None:
                return obj

    def _parse_line(self, raw: bytes):
        line = raw.decode("utf-8", "replace").strip()
        if not line:
            return None
        try:
            return json.loads(line)
        except Exception as exc:
            log("忽略无法解析的一行（不是 JSON）: %s" % exc)
            return None

    def close(self) -> None:
        pass


def serve_stdio() -> int:
    reader = _FrameReader(getattr(sys.stdin, "buffer", sys.stdin))
    log("%s v%s 已启动（stdio）；工具 %d 个" % (SERVER_NAME, SERVER_VERSION, len(TOOLS)))
    log("配置来源：%s" % CONFIG.get("config_source"))
    log("证据目录：%s；记忆库：%s" % (CONFIG["evidence_root"], CONFIG["references_dir"]))
    while True:
        try:
            msg = reader.next_message()
        except Exception as exc:
            log("读取消息异常（继续）: %s" % exc)
            continue
        if msg is None:
            log("stdin 结束，退出。")
            return 0
        try:
            response = handle_message(msg)
        except Exception:
            log("处理消息异常:\n%s" % traceback.format_exc())
            if isinstance(msg, dict) and "id" in msg:
                response = _error(msg.get("id"), -32603, "内部错误，详见 stderr")
            else:
                response = None
        if response is not None:
            try:
                _write_message(response)
            except Exception as exc:
                log("写响应失败: %s" % exc)
                return 1


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="H3C HCL 实验自动化 MCP stdio 服务器（纯标准库）")
    ap.add_argument("--list-tools", action="store_true", help="打印工具清单后退出（不进入 MCP 循环）")
    ap.add_argument("--version", action="store_true", help="打印版本后退出")
    ap.add_argument("--show-config", action="store_true",
                    help="打印生效配置（JSON）后退出；用于排查“改了配置没生效”")
    args = ap.parse_args(argv)
    if args.version:
        sys.stderr.write("%s %s\n" % (SERVER_NAME, SERVER_VERSION))
        return 0
    if args.show_config:
        visible = {k: v for k, v in CONFIG.items() if k != "ports_explicit"}
        sys.stdout.write(json.dumps(visible, ensure_ascii=False, indent=2) + "\n")
        sys.stdout.flush()
        return 0
    if args.list_tools:
        for t in TOOLS:
            sys.stderr.write("%s\n  %s\n" % (t["name"], t["description"].splitlines()[0]))
        return 0
    try:
        return serve_stdio()
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
