#!/usr/bin/env python3
"""hclbridged 离线自测 —— 不需要真 HCL、不建任何设备、不碰真实进程。

    python test/hclbridged_selftest.py

覆盖：
  [1] 模块可导入 + 两个新文件 py_compile
  [2] bind 解析（包内只读 fixture + 假 bindings；覆盖优先级 / 找不到绑定 / 坏 JSON / 坏 udp）
  [3] `daemon.handle_request` 纯函数（假 session：ping / status / send / close / 各类拒绝）
  [4] 行解析（坏 JSON / 非对象 / 未知 action / 内部错误兜底）
  [5] 端到端 TCP（假 session + 本地回环，验证握手与按行协议；回环不可用则 SKIP）
  [6] idle-timeout 与 stop_event 的优雅退出

真实绑定路径（`HCL.session(bind=...)` → create_topology → bound_as 校验）需要 HCL
在跑，本次审查时 HCL 未运行，标「待真机验证」——本测试只覆盖到 `session` 边界为止。
"""
from __future__ import annotations

import io
import json
import os
import py_compile
import socket
import sys
import tempfile
import threading
import time

# 测试可能在包目录里跑：不写 .pyc（不产生额外未跟踪文件）。
sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_ROOT = os.path.abspath(os.path.join(HERE, ".."))
PY_DIR = os.path.join(PKG_ROOT, "py")
sys.path.insert(0, PY_DIR)

from hclbridge import core, daemon  # noqa: E402

PASS = 0
FAIL = 0
SKIP = 0
FAILED = []


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  PASS  {name}")
    else:
        FAIL += 1
        FAILED.append((name, detail))
        print(f"  FAIL  {name}   {detail}")


def skip(name, detail=""):
    global SKIP
    SKIP += 1
    print(f"  SKIP  {name}   {detail}")


# ------------------------------------------------------------------ fixtures --

#: 绑定参数的「期望形状」样本（仅用于断言，不是真实工程）。
BIND = {"topo": "topo1", "path": os.path.join("D:\\", "lab", "demo"),
        "project": "mylab20b", "udp": 10000}


class FakeSession:
    """假 session：记录调用、返回可配置的结果，绝不联网。"""

    def __init__(self, status="100", fail_send=None):
        self.calls = []
        self.closed = False
        self.status = status
        self.fail_send = fail_send

    def send(self, *tokens, wait=1.2):
        self.calls.append({"tokens": tokens, "wait": wait})
        if self.fail_send is not None:
            raise self.fail_send
        return {
            "status": self.status,
            "sent": "7 " + " ".join(str(token) for token in tokens),
            "body": "",
            "log_delta": "",
            "wire": b"",
            "frames": [],
        }

    def close(self):
        self.closed = True


def _writable_base():
    """找一个**能直接写文件**的目录（只用于 py_compile 的缓存输出）。

    普通机器上就是系统 temp；受限环境（DSH 沙箱会把系统 temp 与包内子目录
    标成不可写，但允许在工作区根目录直接写文件）回退到包目录的上一级。
    bind 解析测试不依赖写文件，用包内只读 fixture，所以这里失败只影响 py_compile。
    """
    candidates = [
        os.environ.get("HCLBRIDGED_SELFTEST_TMP") or "",
        tempfile.gettempdir(),
        os.path.dirname(PKG_ROOT),
    ]
    for base in candidates:
        if not base:
            continue
        try:
            os.makedirs(base, exist_ok=True)
            probe = os.path.join(base, f".hclbridged-probe-{os.getpid()}")
            with open(probe, "w", encoding="utf-8") as handle:
                handle.write("ok")
            os.remove(probe)
            return base
        except OSError:
            continue
    return None


def make_state(**overrides):
    state = {
        "bind": dict(BIND),
        "bound": True,
        "started_at": time.time() - 2.5,
        "home": None,
        "close": False,
    }
    state.update(overrides)
    return state


def error_of(response):
    return str(response.get("error") or "")


def _explode(home=None):
    """给「本不该被调用」的依赖用：调用即失败。"""
    raise AssertionError("topology_bindings should not be called in this case")


# ---------------------------------------------------------------- [1] import --

def test_imports_and_compile(writable_base):
    print("\n[1] import + py_compile")
    check("daemon.handle_request 可调用", callable(getattr(daemon, "handle_request", None)))
    check("daemon.resolve_bind 可调用", callable(getattr(daemon, "resolve_bind", None)))
    check("daemon.serve 可调用", callable(getattr(daemon, "serve", None)))
    check("ACTIONS 形状", daemon.ACTIONS == ("ping", "send", "status", "close"), daemon.ACTIONS)
    check("DEFAULT_UDP / DEFAULT_IDLE_TIMEOUT",
          daemon.DEFAULT_UDP == 10000 and daemon.DEFAULT_IDLE_TIMEOUT == 600.0,
          (daemon.DEFAULT_UDP, daemon.DEFAULT_IDLE_TIMEOUT))

    for index, relative in enumerate(("py/hclbridge/daemon.py", "py/hclbridged.py")):
        source = os.path.join(PKG_ROOT, relative)
        ok, detail = True, ""
        try:
            with open(source, encoding="utf-8") as handle:
                compile(handle.read(), source, "exec")
        except SyntaxError as exc:  # 语法错误在任何环境下都必须 FAIL
            ok, detail = False, str(exc)
        check(f"语法编译 {relative}", ok, detail)

        if writable_base is None:
            skip(f"py_compile {relative}", "没有可写目录")
            continue
        cache = os.path.join(writable_base, f".hclbridged-compile-{os.getpid()}-{index}.pyc")
        try:
            py_compile.compile(source, cfile=cache, doraise=True)
            compiled, compile_detail = True, ""
        except PermissionError as exc:  # 受限环境禁止写缓存：不当作代码问题
            compiled, compile_detail = False, f"(sandbox) {exc}"
        except py_compile.PyCompileError as exc:
            compiled, compile_detail = False, str(exc)
        finally:
            try:
                os.remove(cache)
            except OSError:
                pass
        if compiled:
            check(f"py_compile {relative}", True)
        else:
            skip(f"py_compile {relative}", compile_detail)


# ------------------------------------------------------------- [2] bind 解析 --

def test_resolve_bind():
    print("\n[2] bind 解析（包内只读 fixture + 假 bindings，不写文件）")
    net_path = os.path.join(HERE, "fixtures", "lab.net")
    if not os.path.isfile(net_path):
        skip("bind 解析", f"fixture 不存在: {net_path}")
        return
    demo = os.path.dirname(net_path)
    project = os.path.splitext(os.path.basename(net_path))[0]

    real_bindings = core.topology_bindings
    real_read = daemon.topology.read

    def fake_read(path):
        return {"header": {"udp": "10000"}}

    daemon.topology.read = fake_read

    def fake_bindings(home=None):
        return [{
            "log": "30358-SimwareWrapper.log",
            "line": 13303,
            "at": "2026-10-15 18:31:26,638",
            "topologies": {demo: "topo1"},
        }]

    core.topology_bindings = fake_bindings
    try:
        bind = daemon.resolve_bind(net_path, home="C:/fake/hcl")
        check("topo 从 bindings 推导", bind["topo"] == "topo1", bind)
        check("path = .net 所在目录",
              daemon.normalize_path(bind["path"]) == daemon.normalize_path(demo), bind)
        check("project = 文件名词干", bind["project"] == project, bind)
        check("udp 来自 header", bind["udp"] == 10000, bind)

        # 日志里的路径大小写/斜杠不同也要能匹配（Windows normcase）。
        def fake_bindings_upper(home=None):
            return [{"log": "x", "line": 1, "at": "t",
                     "topologies": {demo.upper(): "topo3"}}]

        core.topology_bindings = fake_bindings_upper
        bind_case = daemon.resolve_bind(net_path, home="C:/fake/hcl")
        check("路径大小写不敏感匹配", bind_case["topo"] == "topo3", bind_case)

        core.topology_bindings = fake_bindings
        bind_json = daemon.resolve_bind(
            net_path, home="C:/fake/hcl",
            bind_json='{"topo": "topo2", "udp": 20000, "project": "other"}')
        check("bind-json 覆盖 topo", bind_json["topo"] == "topo2", bind_json)
        check("bind-json 覆盖 udp", bind_json["udp"] == 20000, bind_json)
        check("bind-json 覆盖 project", bind_json["project"] == "other", bind_json)
        check("bind-json 不改默认 path",
              daemon.normalize_path(bind_json["path"]) == daemon.normalize_path(demo),
              bind_json)

        bind_udp = daemon.resolve_bind(net_path, home="C:/fake/hcl", udp=12345)
        check("--udp 显式覆盖 header", bind_udp["udp"] == 12345, bind_udp)

        core.topology_bindings = lambda home=None: []  # 没有任何绑定
        try:
            daemon.resolve_bind(net_path, home="C:/fake/hcl")
            missing = None
        except daemon.BindError as exc:
            missing = str(exc)
        check("找不到绑定 → 可读错误", missing is not None)
        check("错误里提示先用 GUI 打开工程",
              missing is not None and "GUI" in missing, missing)
        check("错误里带上已知 bindings 概况",
              missing is not None and "Known bindings" in missing, missing)

        core.topology_bindings = lambda home=None: [{"log": "x", "line": 1, "at": "t",
                                                     "topologies": {demo: "topo9"}}]
        daemon.topology.read = lambda path: {"header": {}}
        bind_default = daemon.resolve_bind(net_path, home="C:/fake/hcl")
        check("header 无 udp → 默认 10000", bind_default["udp"] == 10000, bind_default)

        daemon.topology.read = lambda path: {"header": {"udp": "20000"}}
        bind_header = daemon.resolve_bind(net_path, home="C:/fake/hcl")
        check("header udp 读取", bind_header["udp"] == 20000, bind_header)

        daemon.topology.read = lambda path: {"header": {"udp": "not-a-number"}}
        try:
            daemon.resolve_bind(net_path, home="C:/fake/hcl")
            bad_udp_header = None
        except daemon.BindError as exc:
            bad_udp_header = str(exc)
        check("header udp 非法 → 可读错误", bad_udp_header is not None, bad_udp_header)

        def boom_read(path):
            raise ValueError("bad file")

        daemon.topology.read = boom_read
        try:
            daemon.resolve_bind(net_path, home="C:/fake/hcl")
            bad_header = None
        except daemon.BindError as exc:
            bad_header = str(exc)
        check(".net 解析失败 → 可读错误",
              bad_header is not None and "cannot parse" in bad_header, bad_header)
        daemon.topology.read = fake_read

        for bad_json in ("{not json", "[1,2]"):
            try:
                daemon.resolve_bind(net_path, home="C:/fake/hcl", bind_json=bad_json)
                bad = None
            except daemon.BindError as exc:
                bad = str(exc)
            check(f"坏 bind-json 被拒（{bad_json[:8]}…）", bad is not None, bad)

        for bad_udp in (0, 70000):
            try:
                daemon.resolve_bind(net_path, home="C:/fake/hcl",
                                    bind_json=json.dumps({"udp": bad_udp}))
                bad = None
            except daemon.BindError as exc:
                bad = str(exc)
            check(f"udp 越界被拒（{bad_udp}）", bad is not None, bad)

        # bind-json 自带 topo 时不该再去查 bindings（这里让 bindings 直接抛异常验证）。
        core.topology_bindings = _explode
        bind_explicit = daemon.resolve_bind(
            net_path, home="C:/fake/hcl", bind_json='{"topo": "topo7"}')
        check("bind-json 给定 topo 时不查 bindings", bind_explicit["topo"] == "topo7", bind_explicit)

        try:
            daemon.resolve_bind(os.path.join(HERE, "fixtures", "nope.net"), home="C:/fake/hcl")
            missing_file = None
        except daemon.BindError as exc:
            missing_file = str(exc)
        check("不存在的 .net → 可读错误",
              missing_file is not None and "not found" in missing_file, missing_file)
    finally:
        core.topology_bindings = real_bindings
        daemon.topology.read = real_read


# ------------------------------------------------------- [3] handle_request --

def test_handle_request():
    print("\n[3] handle_request（纯函数 + 假 session）")
    session = FakeSession()
    state = make_state()

    ping = daemon.handle_request({"id": 1, "action": "ping"}, session, state)
    check("ping ok", ping.get("ok") is True and ping.get("id") == 1, ping)
    check("ping 回 bound/bind",
          ping["result"]["bound"] is True and ping["result"]["bind"] == BIND, ping)
    check("ping 回 uptime_s", ping["result"]["uptime_s"] >= 2.0, ping)

    unbound = daemon.handle_request({"id": 2, "action": "ping"}, session,
                                    make_state(bound=False, bind=None))
    check("未绑定时 ping bound=false",
          unbound["result"]["bound"] is False and unbound["result"]["bind"] is None, unbound)

    status = daemon.handle_request({"id": 3, "action": "status"}, session, make_state())
    check("status ok（home=None 不探测）",
          status.get("ok") is True and status["result"]["home"] is None, status)
    check("status 只读字段齐全",
          set(status["result"]) == {"home", "rpc_ports", "bindings", "bound", "bind"},
          status["result"])

    real_live, real_bindings = core.live_ports, core.topology_bindings
    core.live_ports = lambda ports=core.RPC_PORTS: [16600]
    core.topology_bindings = lambda home=None: [{"topologies": {"D:/lab/demo": "topo1"}}]
    try:
        status2 = daemon.handle_request({"id": 4, "action": "status"}, session,
                                        make_state(home="C:/fake/hcl"))
        check("status 回 home/rpc_ports/bindings",
              status2["result"]["home"] == "C:/fake/hcl"
              and status2["result"]["rpc_ports"] == [16600]
              and status2["result"]["bindings"], status2)
    finally:
        core.live_ports, core.topology_bindings = real_live, real_bindings

    sent = daemon.handle_request(
        {"id": 5, "action": "send", "module": "simware", "command": "start",
         "args": ["3", "0"], "allow_write": True}, session, make_state())
    check("send(start, allow_write) ok", sent.get("ok") is True, sent)
    check("send 走 VERIFIED 表（module 来自表）",
          session.calls and session.calls[-1]["tokens"] == ("simware", "start", "3", "0"),
          session.calls)
    check("send 回 sent/status/body/acted",
          set(sent["result"]) == {"sent", "status", "body", "acted"}
          and sent["result"]["status"] == "100" and sent["result"]["acted"] is True,
          sent["result"])
    check("send 的 sent 带 msgNo", "simware start 3 0" in sent["result"]["sent"],
          sent["result"]["sent"])

    denied_session = FakeSession()
    denied = daemon.handle_request(
        {"id": 6, "action": "send", "command": "start", "args": ["3", "0"]},
        denied_session, make_state())
    check("未 allow_write 的写命令被拒", denied.get("ok") is False, denied)
    check("拒绝理由提到 allow_write", "allow_write" in error_of(denied), denied)
    check("被拒时没有发出任何命令", denied_session.calls == [], denied_session.calls)

    query = daemon.handle_request(
        {"id": 7, "action": "send", "command": "get_file_list",
         "args": ["a", "b"]}, FakeSession(), make_state())
    check("QUERY 命令无需 allow_write", query.get("ok") is True, query)

    handshake = daemon.handle_request(
        {"id": 8, "action": "send", "command": "set_version_path",
         "args": ['"D:\\\\HCL\\\\version"']}, FakeSession(), make_state())
    check("HANDSHAKE 命令按写处理（需 allow_write）",
          handshake.get("ok") is False and "allow_write" in error_of(handshake), handshake)

    unknown = daemon.handle_request(
        {"id": 9, "action": "send", "command": "create_udp", "args": []},
        FakeSession(), make_state())
    check("arity 不符被拒", unknown.get("ok") is False and "takes 7" in error_of(unknown),
          unknown)

    unknown_cmd = daemon.handle_request(
        {"id": 10, "action": "send", "command": "rm_rf", "args": []},
        FakeSession(), make_state())
    check("表外命令被拒",
          unknown_cmd.get("ok") is False and "not a verified command" in error_of(unknown_cmd),
          unknown_cmd)

    wrong_module = daemon.handle_request(
        {"id": 11, "action": "send", "module": "simwareHCL", "command": "start",
         "args": ["3", "0"], "allow_write": True}, FakeSession(), make_state())
    check("module 与表不一致被拒",
          wrong_module.get("ok") is False and "does not serve" in error_of(wrong_module),
          wrong_module)

    injection = daemon.handle_request(
        {"id": 12, "action": "send", "command": "start", "args": ["3\nstart 1 0"],
         "allow_write": True}, FakeSession(), make_state())
    check("参数里塞换行被拒",
          injection.get("ok") is False and "CR/LF" in error_of(injection), injection)

    mapping = daemon.handle_request(
        {"id": 13, "action": "send", "command": "start",
         "args": [{"a": 1}, 0], "allow_write": True}, FakeSession(), make_state())
    check("非标量参数被拒",
          mapping.get("ok") is False and "scalars" in error_of(mapping), mapping)

    empty = daemon.handle_request(
        {"id": 14, "action": "send", "command": "start", "args": ["", 0],
         "allow_write": True}, FakeSession(), make_state())
    check("空参数被拒",
          empty.get("ok") is False and "may not be empty" in error_of(empty), empty)

    no_reply = daemon.handle_request(
        {"id": 15, "action": "send", "command": "start", "args": ["3", "0"],
         "allow_write": True}, FakeSession(status=None), make_state())
    check("session 无应答 → ok:false（不再假装成功）",
          no_reply.get("ok") is False and "no reply" in error_of(no_reply), no_reply)

    oserr = daemon.handle_request(
        {"id": 16, "action": "send", "command": "start", "args": ["3", "0"],
         "allow_write": True},
        FakeSession(fail_send=OSError("connection reset")), make_state())
    check("session OSError → ok:false",
          oserr.get("ok") is False and "session error" in error_of(oserr), oserr)

    bad_action = daemon.handle_request({"id": 17, "action": "reboot"}, session, make_state())
    check("未知 action 被拒",
          bad_action.get("ok") is False and "unknown action" in error_of(bad_action),
          bad_action)

    close_state = make_state()
    closing = daemon.handle_request({"id": 18, "action": "close"}, session, close_state)
    check("close 回应 closing", closing.get("ok") is True
          and closing["result"].get("closing") is True, closing)
    check("close 置 state['close']", close_state.get("close") is True, close_state)

    non_object = daemon.handle_request(["not", "an", "object"], session, make_state())
    check("非对象请求被拒",
          non_object.get("ok") is False and "JSON object" in error_of(non_object), non_object)


# ------------------------------------------------------------------ [4] lines --

def test_line_layer():
    print("\n[4] 行解析 / handle_line")
    session = FakeSession()
    state = make_state()

    decoded = daemon.decode_request('{"id": 1, "action": "ping"}')
    check("decode_request 正常 JSON", decoded.get("action") == "ping", decoded)

    for bad_line in ("{not json", "[1, 2]", "42"):
        try:
            daemon.decode_request(bad_line)
            raised = None
        except daemon.RequestError as exc:
            raised = str(exc)
        check(f"坏输入抛 RequestError（{bad_line[:10]}）", raised is not None, raised)

    response = daemon.handle_line("{not json", session, state)
    check("handle_line 坏 JSON → ok:false",
          response.get("ok") is False and "bad json" in error_of(response), response)

    response = daemon.handle_line('{"id": 5, "action": "nope"}', session, state)
    check("handle_line 未知 action → ok:false",
          response.get("ok") is False and "unknown action" in error_of(response), response)

    internal = daemon.handle_line(
        '{"id": 6, "action": "send", "command": "start", "args": ["3", "0"], "allow_write": true}',
        FakeSession(fail_send=RuntimeError("boom")), state, stderr=io.StringIO())
    check("handle_line 兜住内部异常（不崩）",
          internal.get("ok") is False and "internal error" in error_of(internal), internal)
    check("内部异常仍是同一 id", internal.get("id") == 6, internal)

    ok_line = daemon.handle_line('{"id": 7, "action": "ping"}', session, state)
    check("handle_line 正常请求链路", ok_line.get("ok") is True, ok_line)


# -------------------------------------------------------------------- [5] TCP --

def _read_line(stream):
    line = stream.readline()
    if not line:
        raise RuntimeError("connection closed before a response line")
    return json.loads(line.decode("utf-8"))


def test_tcp_end_to_end():
    print("\n[5] 端到端 TCP（假 session + 本地回环）")
    out, err = io.StringIO(), io.StringIO()
    session = FakeSession()
    stop_event = threading.Event()
    result = {}
    bind = dict(BIND)

    def run_server():
        try:
            result["code"] = daemon.serve(
                session, bind=bind, bound=True, home=None, idle_timeout=5.0,
                stop_event=stop_event, stdout=out, stderr=err)
        except BaseException as exc:  # noqa: BLE001 - 线程里必须留下原因
            result["error"] = repr(exc)

    thread = threading.Thread(target=run_server, name="hclbridged-selftest", daemon=True)
    thread.start()

    deadline = time.time() + 3.0
    while time.time() < deadline and not out.getvalue():
        time.sleep(0.01)

    handshake_lines = out.getvalue().strip().splitlines()
    check("stdout 只有一行握手", len(handshake_lines) == 1, handshake_lines)
    handshake = json.loads(handshake_lines[0]) if handshake_lines else {}
    check("握手字段 ok/port/pid/bound/bind",
          handshake.get("ok") is True
          and isinstance(handshake.get("port"), int)
          and handshake["port"] > 0
          and isinstance(handshake.get("pid"), int)
          and handshake.get("bound") is True
          and handshake.get("bind") == bind, handshake)

    sock = None
    try:
        port = handshake.get("port")
        if not port:
            raise OSError("no handshake port")
        sock = socket.create_connection(("127.0.0.1", port), timeout=3.0)
        reader = sock.makefile("rb")
        sock.sendall(
            b'{"id": 1, "action": "ping"}\n'
            b'{"id": 2, "action": "send", "module": "simware", "command": "start", '
            b'"args": ["3", "0"], "allow_write": true}\n')
        first = _read_line(reader)
        second = _read_line(reader)
        check("TCP ping ok", first.get("ok") is True and first.get("id") == 1, first)
        check("TCP send ok/acted/status",
              second.get("ok") is True and second["result"]["status"] == "100"
              and second["result"]["acted"] is True, second)
        check("TCP 同一连接可连发多条",
              "simware start 3 0" in second["result"]["sent"], second["result"]["sent"])

        sock.sendall(b'{"id": 3, "action": "close"}\n')
        third = _read_line(reader)
        check("TCP close 回应 closing",
              third.get("ok") is True and third["result"].get("closing") is True, third)
        reader.close()
    except OSError as exc:
        skip("本地回环不可用，跳过 TCP 段", exc)
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass
        stop_event.set()
        thread.join(5.0)

    check("服务线程已退出", not thread.is_alive(), result)
    check("serve 退出码 0", result.get("code") == 0, result)
    check("退出后 session 已关闭", session.closed is True, session.closed)
    check("stderr 记录退出原因", "close action" in err.getvalue(), err.getvalue())


# ------------------------------------------------------------- [6] idle/stop --

def test_idle_and_stop():
    print("\n[6] idle-timeout / stop_event 优雅退出")
    out, err = io.StringIO(), io.StringIO()
    session = FakeSession()
    started = time.time()
    code = daemon.serve(session, bound=False, home=None, idle_timeout=0.3,
                        stop_event=threading.Event(), stdout=out, stderr=err)
    elapsed = time.time() - started
    check("idle 退出码 0", code == 0, code)
    check("idle 在超时附近退出", 0.2 <= elapsed <= 3.0, round(elapsed, 3))
    check("idle 在 stderr 记原因", "idle timeout" in err.getvalue(), err.getvalue())
    check("idle 关闭 session", session.closed is True)
    check("idle 仍有握手", len(out.getvalue().strip().splitlines()) == 1, out.getvalue())

    out2, err2 = io.StringIO(), io.StringIO()
    session2 = FakeSession()
    stop_event = threading.Event()
    stop_event.set()  # 模拟启动即收到 SIGTERM
    code2 = daemon.serve(session2, bound=False, home=None, idle_timeout=5.0,
                         stop_event=stop_event, stdout=out2, stderr=err2)
    check("stop_event 退出码 0", code2 == 0, code2)
    check("stop_event 在 stderr 记原因", "stop requested" in err2.getvalue(), err2.getvalue())
    check("stop_event 关闭 session", session2.closed is True)


# -------------------------------------------------------------------- main ----

def main():
    print("hclbridged selftest — 离线，不依赖真 HCL")
    writable_base = _writable_base()
    if writable_base is None:
        print("  SKIP  没有可直接写文件的目录：py_compile 段跳过（其余照跑）")
    test_imports_and_compile(writable_base)
    test_resolve_bind()
    test_handle_request()
    test_line_layer()
    test_tcp_end_to_end()
    test_idle_and_stop()

    print(f"\nresult: {PASS} passed, {FAIL} failed, {SKIP} skipped")
    for name, detail in FAILED:
        print(f"  - {name}  {detail}")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
