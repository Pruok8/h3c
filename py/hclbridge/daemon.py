"""hclbridge.daemon — 常驻 HCL 控制面（解决「一次性进程留不住绑定会话」的问题）。

为什么需要它（references/hclbridge-findings.md F-20 / README「架构要求：必须常驻」）：

    设备对象挂在**会话持有的** `SimwareTopo` 上；`simware start/stop/get_file_list`
    这类工程相关命令在**未绑定**会话上只回 `228`。而 `bridge_api.py` 每次工具调用都起
    一个新 python 进程，连接随调用消失 —— 所以写操作永远拿不到工程上下文。

本模块把「绑定一次、之后在长连接上发多条命令」做成一个常驻进程：

    python py/hclbridged.py --net-file D:\\DSH\\NET\\lab20b\\mylab20b.net --allow-bind

设计取舍：
  * 启动时**最多绑定一次**（`--allow-bind`），之后只在这条会话上发命令；
  * stdout 只输出**一行**握手 JSON，其余日志一律 stderr（插件侧按行读握手）；
  * TCP 监听 `127.0.0.1:0`，一行一个 JSON 请求/响应，单线程串行处理；
  * idle 超时 / `close` action / SIGTERM 都优雅退出（关闭会话，服务端随后清理拓扑）。

安全（与 `control.py` 同语义）：
  * `send` 只允许 `control.VERIFIED` 表内的命令，表外一律拒绝（命令表每条都带来源）；
  * 写命令（不在 `control.QUERY` 里的，含 `HANDSHAKE` 命令）必须 `allow_write=true`；
  * 参数只接受标量，并拒绝 CR/LF/NUL —— wire 是按行协议，绝不允许参数里塞第二行；
  * 不把客户端的 module/args 原样透传：module 必须与 VERIFIED 表一致，arity 必须匹配。

真实绑定路径尚未在真机验证（审查时 HCL 未运行、没有 H3C/Simware 进程）；
离线测试见 `test/hclbridged_selftest.py`，真机部分标「待真机验证」。
"""
from __future__ import annotations

import json
import os
import socket
import sys
import threading
import time

from . import control, core, topology

__all__ = [
    "ACTIONS",
    "BindError",
    "DEFAULT_IDLE_TIMEOUT",
    "DEFAULT_UDP",
    "MAX_LINE_BYTES",
    "RequestError",
    "decode_request",
    "emit_failure",
    "emit_handshake",
    "handle_line",
    "handle_request",
    "log_line",
    "normalize_path",
    "resolve_bind",
    "serve",
]

# ---------------------------------------------------------------- constants --

#: 支持的 action；`send` 之外的三个都是只读/控制类。
ACTIONS = ("ping", "send", "status", "close")

#: 默认 idle 超时（秒）：无请求就优雅退出，避免留下没人管的会话。
DEFAULT_IDLE_TIMEOUT = 600.0

#: bind 需要的 udp 默认值（.net header 里没写时）。
DEFAULT_UDP = 10000

#: 单行请求上限；超过就报错并断开，防止半行 JSON 无限吃内存。
MAX_LINE_BYTES = 1024 * 1024

#: 单次 `Session.send` 的等待窗口（秒）；daemon 比探针稍宽松，可用请求里的 wait 覆盖。
DEFAULT_WAIT_S = 2.0
MIN_WAIT_S = 0.2
MAX_WAIT_S = 30.0

#: 单个参数 token 的长度上限。
MAX_TOKEN_CHARS = 512


class BindError(RuntimeError):
    """绑定解析/建立失败（可读信息，直接给用户看）。"""


class RequestError(RuntimeError):
    """协议层请求非法（缺字段、命令不在表内、没 allow_write 等）。"""


# ---------------------------------------------------------------- logging ----

def log_line(stream, message):
    """写一行 stderr 日志；日志失败绝不影响服务。"""
    try:
        stream.write(f"hclbridged: {message}\n")
        stream.flush()
    except (AttributeError, OSError, ValueError):
        pass


def _write_json_line(stream, payload):
    stream.write(json.dumps(payload, ensure_ascii=False) + "\n")
    try:
        stream.flush()
    except (AttributeError, OSError, ValueError):
        pass


def emit_handshake(stream, port, bound=False, bind=None):
    """输出唯一一行 stdout 握手（成功）。字段与插件侧约定一致。"""
    _write_json_line(stream, {
        "ok": True,
        "port": int(port),
        "pid": os.getpid(),
        "bound": bool(bound),
        "bind": bind,
    })


def emit_failure(stream, error):
    """输出唯一一行 stdout 握手（失败）；调用方随后以退出码 2 退出。"""
    _write_json_line(stream, {"ok": False, "error": str(error)})


# ------------------------------------------------------------ bind resolve --

def normalize_path(path):
    """Windows 下比较日志里的工程路径：忽略大小写与斜杠差异。"""
    return os.path.normcase(os.path.normpath(os.path.abspath(str(path))))


def _header_udp(net_path):
    """读 .net header 的 udp；没有返回 None（由调用方用 DEFAULT_UDP）。"""
    try:
        header = topology.read(net_path).get("header", {})
    except Exception as exc:  # noqa: BLE001 - 解析失败要给可读错误，不是 traceback
        raise BindError(f"cannot parse {net_path}: {exc}") from exc
    raw = header.get("udp")
    if raw is None or str(raw).strip() == "":
        return None
    try:
        return int(str(raw).strip().strip('"'))
    except ValueError as exc:
        raise BindError(f"bad udp value {raw!r} in {net_path}") from exc


def _find_topo(home, path):
    """在 wrapper 日志的 bindings 里找 path 对应的 topoN（最新一条优先）。"""
    target = normalize_path(path)
    try:
        entries = core.topology_bindings(home)
    except OSError:
        return None
    for entry in reversed(list(entries or [])):
        topologies = entry.get("topologies") if isinstance(entry, dict) else None
        if not isinstance(topologies, dict):
            continue
        for mapped_path, topo in topologies.items():
            if normalize_path(mapped_path) == target:
                return str(topo)
    return None


def _bindings_summary(home):
    """把现有 bindings 压成一行可读文本，用于报错时给提示。"""
    try:
        entries = core.topology_bindings(home) or []
    except OSError:
        return "unavailable"
    pairs = []
    for entry in entries[-3:]:
        topologies = entry.get("topologies") if isinstance(entry, dict) else None
        if not isinstance(topologies, dict):
            continue
        for mapped_path, topo in topologies.items():
            pairs.append(f"{mapped_path} -> {topo}")
    return "; ".join(pairs) if pairs else "none recorded yet"


def resolve_bind(net_file, home=None, bind_json=None, udp=None):
    """把 `.net` 推导成 `create_topology` 的四个参数。

    规则（task-8）：
      * path    = `.net` 所在目录
      * project = `.net` 文件名词干
      * topo    = `core.topology_bindings(home)` 里该 path 对应的 `topoN`
      * udp     = `.net` header 的 `udp`（默认 10000）

    `bind_json`（JSON 字符串或 dict）可显式覆盖任意一项；`udp=` 是 CLI 的显式覆盖。
    优先级：bind_json > 显式 udp > .net header > DEFAULT_UDP。

    @returns dict(topo, path, project, udp)
    @raises BindError 找不到绑定 / 文件不存在 / JSON 非法 / udp 越界
    """
    if not net_file:
        raise BindError("--net-file is required to resolve a binding")
    net_path = os.path.abspath(str(net_file))
    if not os.path.isfile(net_path):
        raise BindError(f".net file not found: {net_path}")

    override = {}
    if bind_json:
        if isinstance(bind_json, dict):
            override = dict(bind_json)
        else:
            try:
                override = json.loads(str(bind_json))
            except json.JSONDecodeError as exc:
                raise BindError(f"--bind-json is not valid JSON: {exc}") from exc
            if not isinstance(override, dict):
                raise BindError("--bind-json must be a JSON object")

    path = os.path.abspath(str(override.get("path") or os.path.dirname(net_path)))
    project = str(override.get("project") or os.path.splitext(os.path.basename(net_path))[0])

    if override.get("udp") is not None:
        udp_value = override["udp"]
    elif udp is not None:
        udp_value = udp
    else:
        udp_value = _header_udp(net_path)
        if udp_value is None:
            udp_value = DEFAULT_UDP
    try:
        udp_value = int(udp_value)
    except (TypeError, ValueError) as exc:
        raise BindError(f"bad udp value {udp_value!r}") from exc
    if not 1 <= udp_value <= 65535:
        raise BindError(f"udp must be 1..65535, got {udp_value}")

    topo = override.get("topo")
    if not topo:
        topo = _find_topo(home, path)
        if not topo:
            raise BindError(
                f"no topology slot bound to {path}: the wrapper log has no matching "
                f"ClearTopoInfo line yet. Open this project in the HCL GUI first "
                f"(or pass --bind-json with an explicit topo). "
                f"Known bindings: {_bindings_summary(home)}")

    return {"topo": str(topo), "path": path, "project": project, "udp": udp_value}


# ------------------------------------------------------- request validation --

def _token(value):
    """校验一个 wire token：标量、非空、无 CR/LF/NUL、长度受限。"""
    if value is None or isinstance(value, (dict, list, tuple)):
        raise RequestError("'args' entries must be scalars (string/number/bool)")
    text = str(value)
    if text == "":
        raise RequestError("'args' entries may not be empty")
    if "\r" in text or "\n" in text or "\x00" in text:
        raise RequestError(
            "arguments may not contain CR/LF/NUL: the HCL wire is line based, "
            "so an embedded newline would inject a second command")
    if len(text) > MAX_TOKEN_CHARS:
        raise RequestError(f"argument too long ({len(text)} > {MAX_TOKEN_CHARS} chars)")
    return text


def _wait_seconds(raw):
    if raw is None:
        return DEFAULT_WAIT_S
    try:
        value = float(raw)
    except (TypeError, ValueError) as exc:
        raise RequestError(f"'wait' must be a number, got {raw!r}") from exc
    return max(MIN_WAIT_S, min(MAX_WAIT_S, value))


def _command_tokens(request):
    """把 `send` 请求变成合法 tokens（只走 VERIFIED 表，不透传）。"""
    command = request.get("command")
    if not isinstance(command, str) or command.strip() == "":
        raise RequestError("'send' needs 'command' (a verified command name)")
    command = command.strip()

    spec = control.VERIFIED.get(command)
    if spec is None:
        raise RequestError(
            f"{command!r} is not a verified command; refusing to guess "
            f"(guessing an argument shape runs it). Known: {sorted(control.VERIFIED)}")

    module = request.get("module")
    if module is not None and module != spec["module"]:
        raise RequestError(
            f"module {module!r} does not serve {command!r}; expected {spec['module']!r}")

    raw_args = request.get("args")
    if raw_args is None:
        raw_args = []
    if not isinstance(raw_args, list):
        raise RequestError("'args' must be an array of scalars")
    args = [_token(item) for item in raw_args]

    arity = spec.get("arity")
    if arity is not None and len(args) != arity:
        raise RequestError(
            f"{command!r} takes {arity} argument(s) (evidence: {spec['source']}), "
            f"got {len(args)}")

    if command not in control.QUERY and request.get("allow_write") is not True:
        raise RequestError(
            f"{command!r} changes state; pass allow_write=true "
            f"(evidence: {spec['source']})")

    return [spec["module"], command] + args


def _do_send(request, session):
    tokens = _command_tokens(request)
    result = session.send(*tokens, wait=_wait_seconds(request.get("wait")))
    status = result.get("status")
    if status is None:
        raise RequestError(
            "no reply from HCL on the persistent session (it may be closed); "
            "restart hclbridged")
    sent = result.get("sent")
    if not isinstance(sent, str) or sent == "":
        sent = " ".join(str(token) for token in tokens)
    body = result.get("body") or ""
    return {
        "sent": sent,
        "status": str(status),
        "body": body,
        # 与 control.call 的 `acted = (verdict == "100")` 保持同一语义：
        # 100 = 服务端执行成功；101 = 执行且带数据（create 实测回 101，见 findings F-18），
        # 原样放在 status 里由调用方判断，不在这里算作 acted。
        "acted": str(status) == "100",
    }


# --------------------------------------------------------------- pure API ---

def _ok(request_id, result):
    return {"id": request_id, "ok": True, "result": result}


def _error(request_id, message):
    return {"id": request_id, "ok": False, "error": str(message)}


def _ping(state):
    started = state.get("started_at")
    started = float(started) if started is not None else time.time()
    return {
        "bound": bool(state.get("bound")),
        "bind": state.get("bind"),
        "uptime_s": round(max(0.0, time.time() - started), 3),
    }


def _status(state):
    home = state.get("home")
    if home:
        rpc_ports = core.live_ports()
        bindings = core.topology_bindings(home)
    else:
        rpc_ports, bindings = [], []
    return {
        "home": home,
        "rpc_ports": rpc_ports,
        "bindings": bindings,
        "bound": bool(state.get("bound")),
        "bind": state.get("bind"),
    }


def handle_request(request, session, state=None):
    """纯函数式的请求处理：返回响应 dict，预期错误都翻成 `ok:false`。

    测试直接喂假 session 调它（见 test/hclbridged_selftest.py）。
    `state` 是 daemon 的共享状态：
        {"bind": dict|None, "bound": bool, "started_at": float,
         "home": str|None, "close": bool}
    `close` action 会把 `state["close"]` 置 True，服务循环据此退出。
    """
    state = state if isinstance(state, dict) else {}
    if not isinstance(request, dict):
        return _error(None, "request must be a JSON object")

    request_id = request.get("id")
    action = request.get("action")
    try:
        if action == "ping":
            return _ok(request_id, _ping(state))
        if action == "status":
            return _ok(request_id, _status(state))
        if action == "send":
            return _ok(request_id, _do_send(request, session))
        if action == "close":
            state["close"] = True
            return _ok(request_id, {"closing": True})
        return _error(
            request_id,
            f"unknown action {action!r} (expected one of: {' | '.join(ACTIONS)})")
    except (RequestError, control.BridgeError) as exc:
        return _error(request_id, str(exc))
    except OSError as exc:
        return _error(request_id, f"session error: {exc}")


def decode_request(line):
    """把一行文本解析成请求 dict；坏 JSON/非对象抛 RequestError。"""
    try:
        request = json.loads(line)
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise RequestError(f"bad json: {exc}") from exc
    if not isinstance(request, dict):
        raise RequestError("request must be a JSON object")
    return request


def handle_line(line, session, state=None, stderr=None):
    """连接层的一行入口：任何输入都不能让进程崩溃。"""
    stderr = stderr if stderr is not None else sys.stderr
    try:
        request = decode_request(line)
    except RequestError as exc:
        return _error(None, str(exc))
    try:
        return handle_request(request, session, state)
    except Exception as exc:  # noqa: BLE001 - 协议层兜底，先保活再报告
        log_line(stderr, f"internal error while handling a request: {exc!r}")
        return _error(request.get("id"), f"internal error: {exc}")


# ------------------------------------------------------------ TCP serving ---

def _serve_connection(conn, session, state, idle_timeout, stop_event, stderr):
    """处理一条连接：一行一个 JSON，可连续发多条；idle 到点就返回。"""
    conn.settimeout(1.0)
    buffer = b""
    while not state.get("close") and not stop_event.is_set():
        deadline = float(state.get("last_activity") or time.time()) + idle_timeout
        remaining = deadline - time.time()
        if remaining <= 0:
            return
        conn.settimeout(max(0.05, min(1.0, remaining)))
        try:
            chunk = conn.recv(65536)
        except socket.timeout:
            continue
        except OSError:
            return
        if not chunk:
            return
        buffer += chunk
        while b"\n" in buffer:
            raw_line, buffer = buffer.split(b"\n", 1)
            text = raw_line.decode("utf-8", "replace").strip()
            if text == "":
                continue
            response = handle_line(text, session, state, stderr)
            state["last_activity"] = time.time()
            try:
                conn.sendall(
                    (json.dumps(response, ensure_ascii=False) + "\n").encode("utf-8"))
            except OSError:
                return
            if state.get("close") or stop_event.is_set():
                return
        if len(buffer) > MAX_LINE_BYTES:
            response = _error(None, f"request line too long (max {MAX_LINE_BYTES} bytes)")
            state["last_activity"] = time.time()
            try:
                conn.sendall(
                    (json.dumps(response, ensure_ascii=False) + "\n").encode("utf-8"))
            except OSError:
                pass
            return


def serve(session, *, bind=None, bound=False, home=None,
          idle_timeout=DEFAULT_IDLE_TIMEOUT, stop_event=None,
          stdout=None, stderr=None, started_at=None, host="127.0.0.1"):
    """监听 127.0.0.1:0，输出握手，然后按行服务请求，直到 close/idle/stop。

    `session` 需要提供 `send(*tokens, wait=...) -> dict` 与 `close()`；
    真实场景是 `core.Session`，测试里是假对象。
    @returns 进程退出码（正常路径一律 0）
    @raises OSError 监听失败（调用方负责报错退出）
    """
    stdout = stdout if stdout is not None else sys.stdout
    stderr = stderr if stderr is not None else sys.stderr
    stop_event = stop_event if stop_event is not None else threading.Event()
    idle_timeout = float(idle_timeout)
    now = time.time()
    state = {
        "bind": bind,
        "bound": bool(bound),
        "home": home,
        "started_at": float(started_at) if started_at is not None else now,
        "last_activity": now,
        "close": False,
    }

    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind((host, 0))
        server.listen(8)
        port = server.getsockname()[1]
    except OSError:
        server.close()
        raise

    emit_handshake(stdout, port, state["bound"], bind)
    log_line(stderr, f"listening on {host}:{port} (bound={state['bound']}, "
                     f"idle_timeout={idle_timeout:g}s, pid={os.getpid()})")

    reason = "unknown"
    try:
        while True:
            if state["close"]:
                reason = "close action received"
                break
            if stop_event.is_set():
                reason = "stop requested"
                break
            deadline = float(state["last_activity"]) + idle_timeout
            remaining = deadline - time.time()
            if remaining <= 0:
                reason = f"idle timeout ({idle_timeout:g}s without a request)"
                break
            server.settimeout(max(0.05, min(1.0, remaining)))
            try:
                conn, _addr = server.accept()
            except socket.timeout:
                continue
            except OSError:
                reason = "listener closed"
                break
            try:
                _serve_connection(conn, session, state, idle_timeout, stop_event, stderr)
            finally:
                try:
                    conn.close()
                except OSError:
                    pass
    finally:
        try:
            session.close()
        except Exception:  # noqa: BLE001 - 关会话失败不能改变退出码
            pass
        try:
            server.close()
        except OSError:
            pass
        log_line(stderr, f"closing: {reason}")
    return 0
