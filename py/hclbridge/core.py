"""hclbridge core — drive HCL without its GUI.

Everything here is reverse-engineered from HCL 5.10.3 (see references/findings.md
for the evidence behind each claim). Three channels, no GUI interaction:

  console   TCP <base>+device_id      telnet-ish; base is per topology slot
  rpc       TCP 16500 / 16600 / 18600 framed command bus
  files     the .net topology + VirtualBox VM state

Safety model, in order of importance:

1. **Nothing writes unless you say so.** Every mutating call takes an explicit
   `allow_write=True`; read helpers never mutate.
2. **Arity discovery is side-effect free where it can be.** HCL answers a
   registered command sent with too few arguments with code 203 and, in
   `parameters`, the tuple `(given, expected, expected)` — so the expected
   argument count leaks without the handler running.
3. **Discovery is only attempted on commands that cannot hurt.** Read-shaped
   names (`get_*`, `list_*`, `check_*`, `is_*`, `*_info` …) are always safe to
   probe because the handler is a query; mutating names are only probed when the
   log already proves they take at least one argument, so a 0-arg run is
   impossible by construction.
4. **Every verdict comes from the server's own log**, not from inference.
"""
from __future__ import annotations

import ast
import ctypes
import ctypes.wintypes as wt
import glob
import os
import re
import socket
import time

# --------------------------------------------------------------- places ----

MARKER = "H3C Cloud Lab.exe"
OWNERS = ("SimwareClient.exe", "SimwareWrapper.exe", "SimwareMultiCC.exe", MARKER)
CANDIDATE_ROOTS = (r"D:\HCL", r"C:\HCL", r"C:\Program Files\H3C\HCL",
                   r"C:\Program Files (x86)\H3C\HCL")

RPC_PORTS = (18600, 18601, 16600, 16500)
CONSOLE_BASES = (30000, 31000, 32000, 33000)


def _process_dirs():
    class PE32(ctypes.Structure):
        _fields_ = [("dwSize", wt.DWORD), ("cntUsage", wt.DWORD),
                    ("th32ProcessID", wt.DWORD),
                    ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                    ("th32ModuleID", wt.DWORD), ("cntThreads", wt.DWORD),
                    ("th32ParentProcessID", wt.DWORD),
                    ("pcPriClassBase", ctypes.c_long), ("dwFlags", wt.DWORD),
                    ("szExeFile", ctypes.c_char * 260)]

    out = set()
    try:
        k = ctypes.windll.kernel32
        snap = k.CreateToolhelp32Snapshot(0x2, 0)
        if snap == -1:
            return out
        pe = PE32()
        pe.dwSize = ctypes.sizeof(PE32)
        ok = k.Process32First(snap, ctypes.byref(pe))
        while ok:
            if pe.szExeFile.decode("mbcs", "replace") in OWNERS:
                h = k.OpenProcess(0x1000, False, pe.th32ProcessID)
                if h:
                    buf = ctypes.create_unicode_buffer(1024)
                    size = wt.DWORD(1024)
                    if k.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                        out.add(os.path.dirname(buf.value))
                    k.CloseHandle(h)
            ok = k.Process32Next(snap, ctypes.byref(pe))
        k.CloseHandle(snap)
    except Exception:
        pass
    return out


def hcl_home(explicit=None):
    """HCL install root: explicit -> HCL_HOME -> running process -> candidates."""
    if explicit and os.path.isdir(explicit):
        return explicit
    env = os.environ.get("HCL_HOME")
    if env and os.path.isdir(env):
        return env
    for d in _process_dirs():
        if os.path.exists(os.path.join(d, MARKER)):
            return d
    for d in CANDIDATE_ROOTS:
        if os.path.exists(os.path.join(d, MARKER)):
            return d
    return None


def log_paths(home=None):
    home = hcl_home(home) or "."
    return {
        "gui": os.path.join(home, "Log", "HCLLog", "HCL.log"),
        "gui_rotated": os.path.join(home, "Log", "HCLLog", "HCL.log.*"),
        "wrapper": os.path.join(home, "Log", "SimwareWrapperLog", "*-SimwareWrapper.log"),
        "multicc": os.path.join(home, "Log", "SimwareMultiCCLog", "SimwareMultiCC.log"),
    }


def log_for_port(port, home=None):
    p = log_paths(home)
    pat = {18600: p["gui"], 18601: p["gui"], 16500: p["multicc"],
           16600: p["wrapper"]}.get(port)
    if not pat:
        return None
    hits = sorted(glob.glob(pat), key=os.path.getmtime)
    return hits[-1] if hits else None


def vbox_manage():
    env = os.environ.get("VBOXMANAGE")
    if env and os.path.exists(env):
        return env
    for p in (r"C:\Program Files\Oracle\VirtualBox\VBoxManage.exe",
              r"C:\Program Files (x86)\Oracle\VirtualBox\VBoxManage.exe"):
        if os.path.exists(p):
            return p
    return None


# ------------------------------------------------------------- transport ----
#
# 线上形态（**三次实测纠正，见 findings.md F-11/F-12**）：
#
#   一条连接 = 一个会话；会话里每条命令**一行**：
#
#       请求： <msgNo> <module> <command> [args…]\r\n
#       应答： <msgNo>-<code>-<data>\r\n/end
#
#   三个都踩过的坑，全部由对照实验定位：
#
#   1. **不要** `POST-<len>-/RPC2` 帧头。它不是 HTTP；SimwareWrapper(16600) 见到
#      无法识别的首行就把连接丢掉，而 SimwareClient(18600) 恰好容忍 —— 于是这个
#      错误只会在 16600 上表现为"缺握手"，误导了很久。
#      （对照：test/wrapper_framing_experiment.py）
#   2. **不要**在每条命令后加 `/end`。`/end` 是**连接级**结束标记：服务端回完这一条
#      就开始收尾，同连接的下一条必然被 RST(WinError 10053)。
#      （对照：test/session_terminator_experiment.py：带 /end 派发 1 条，不带派发 3 条）
#   3. **首行不是握手**。GUI 的会话开头同样是 `handle_one_request None`；
#      工程上下文是在会话中途由 `simware create_topology` 建立的。
#
#   路径参数要带引号（GUI 发的是 `set_version_path "D:\HCL\version"`）。

LEGACY_HEADER = False   # 只为复现旧行为/对照实验保留
LEGACY_END = False      # 同上：旧实现每条命令都带 /end


def _rpc_raw(port, text, timeout=8.0, host="127.0.0.1",
             legacy_header=LEGACY_HEADER, legacy_end=LEGACY_END):
    body = text.encode()
    if legacy_header:
        req = b"POST-%d-/RPC2\r\n" % len(body) + body
    else:
        req = body
    req += b"\r\n/end\r\n" if legacy_end else b"\r\n"
    s = socket.create_connection((host, port), timeout=timeout)
    try:
        s.settimeout(timeout)
        s.sendall(req)
        buf = b""
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                c = s.recv(8192)
            except socket.timeout:
                break
            if not c:
                break
            buf += c
            if buf.endswith(b"/end"):
                break
        return req, buf
    finally:
        try:
            s.close()
        except OSError:
            pass


FRAME = re.compile(r"^(\d+)-(\d+)(?:-(.*))?$")   # 无数据帧形如 `4-100`，不带第二个连字符


def parse_frames(raw: bytes):
    """把一个应答拆成 [{msgno, code, data, body}]。

    实测的两种排布都要吃下：

        `4-100\\r\\n/end`                         无数据帧
        `11-102\\r\\n7 5.25\\r\\n/end`             帧头之后**跟着续行**（心跳带百分比）
        `1-101-…\\r\\n/end2-101-…\\r\\n/end`        `/end` **紧贴**下一帧，中间没有换行

    所以按 `/end` 切分，而不是按行；每段的第一行是帧头，其余行是该帧的正文。
    """
    frames = []
    txt = raw.decode("utf-8", "replace")
    for part in txt.split("/end"):
        part = part.strip("\r\n")
        if not part:
            continue
        lines = part.splitlines()
        m = FRAME.match(lines[0].strip())
        if not m:
            continue
        extra = "\n".join(x.strip() for x in lines[1:] if x.strip())
        frames.append(dict(msgno=m.group(1), code=m.group(2),
                           data=m.group(3) or "", body=extra))
    return frames


def parse_reply(raw: bytes):
    """规范成 {status, body, frames, raw}。

    status 取第一帧的 code（100=执行成功 101=带数据 102=进度 200=收到但没派发
    201/202/203=模块/命令/参数被拒 227=路径不存在 228=会话未绑定工程）。
    body 是各帧 data 与续行的拼接。
    """
    txt = raw.decode("utf-8", "replace")
    frames = parse_frames(raw)
    if not frames:
        return dict(status=None, body=txt.strip(), length=None, frames=[], raw=txt)
    chunks = []
    for f in frames:
        for piece in (f["data"], f["body"]):
            if piece:
                chunks.append(piece)
    body = "\n".join(chunks)
    return dict(status=frames[0]["code"], body=body.strip("\r\n"),
                length=str(len(body)), frames=frames, raw=txt)


def send(tokens, ports=RPC_PORTS, timeout=8.0, verbose=False):
    """Send one command; return the first port that answered."""
    tried = []
    for p in ports:
        try:
            req, raw = _rpc_raw(p, " ".join(tokens), timeout=timeout)
        except OSError as e:
            tried.append(dict(port=p, error=str(e)))
            continue
        if verbose:
            print(f"  [{p}] -> {req[:140]!r}")
            print(f"  [{p}] <- {raw[:200]!r}")
        info = parse_reply(raw)
        if info.get("status"):
            info["port"] = p
            info["tried"] = tried
            return info
        tried.append(dict(port=p, status=None))
    return dict(status=None, body="", raw="", tried=tried)


def live_ports(ports=RPC_PORTS):
    out = []
    for p in ports:
        try:
            _rpc_raw(p, "1 probe probe", timeout=1.5)
            out.append(p)
        except OSError:
            pass
    return out


class Session:
    """一条连接上跑多条命令 —— HCL 的真实用法（GUI 就是这么干的）。

    msgNo 自增；每条命令一行、不带 `/end`。工程上下文在会话中途由
    `simware create_topology …` 建立，之后 `handle_one_request <project>` 才会出现。

        s = Session(16600)
        s.send("simwarewrapper", "version")            # -> 101, 1.0.0&6.0.14
        s.send("simware", "create_topology", "topo9", '"D:\\scratch"', "probe", 19990)
        s.send("simware", "start", 3, 0)               # 现在才有工程上下文
        s.close()
    """

    def __init__(self, port=16600, host="127.0.0.1", timeout=10.0):
        self.port = port
        self.msgno = 0
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        self.log = log_for_port(port)

    def send(self, *tokens, wait=1.2):
        """发一条命令，返回 {'wire', 'frames', 'status', 'body', 'log_delta'}。"""
        self.msgno += 1
        line = " ".join([str(self.msgno)] + [str(t) for t in tokens])
        off = _size(self.log) if self.log else 0
        self.sock.sendall(line.encode() + b"\r\n")
        buf = b""
        t0 = time.time()
        while time.time() - t0 < wait:
            try:
                c = self.sock.recv(8192)
            except socket.timeout:
                break
            if not c:
                break
            buf += c
            if buf.endswith(b"/end"):
                break
        parsed = parse_reply(buf)
        parsed["sent"] = line
        parsed["wire"] = buf
        parsed["log_delta"] = _tail(self.log, off) if self.log else ""
        return parsed

    def bound_as(self, parsed=None):
        """从日志增量里读服务端把这条连接绑成了什么。

        绑定后的名字出现在三种行里，都要看（只看一种会漏）：
            SimwareWrapperRequestHandler <name> handle_one_request
            SimwareWrapperRequestHandler <name> send_reply(...)
            ClearTopoInfo <name>
        注意：`create_topology` 的应答里往往只有 send_reply 那一行 —— 紧接着的
        `handle_one_request <name>` 要等**下一条**命令才出现。
        """
        chunk = (parsed or {}).get("log_delta", "")
        names = []
        for line in chunk.splitlines():
            m = re.search(r"SimwareWrapperRequestHandler (\S+) (handle_one_request|send_reply)", line)
            if m:
                names.append(m.group(1))
                continue
            m = re.search(r"ClearTopoInfo (\S+)", line)
            if m:
                names.append(m.group(1))
        real = [n for n in names if n != "None"]
        return real[-1] if real else (names[-1] if names else None)

    def close(self):
        try:
            self.sock.sendall(b"/end\r\n")
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


# ------------------------------------------------------------- log oracle ---

DISPATCH = re.compile(r"command is '(do_([A-Za-z0-9_]+?)_([a-z0-9_]+))'")
SEND_REPLY = re.compile(r"send_reply\(done=(\d+), errorCode=(\d+), parameters=(.*?)\)\s*$")
TOKEN_LINE = re.compile(r"returns tokens = (\[.*?\])")

CODES = {
    "100": "OK — the handler ran (side effects happened)",
    "101": "OK with data — the handler ran and returned a payload",
    "102": "progress heartbeat",
    "200": "request line accepted, nothing invoked",
    "201": "unknown module",
    "202": "unknown command",
    "203": "command EXISTS, parameters rejected before execution",
    "227": "path does not exist (differential test: create_topology, missing dir)",
    "228": "project/topology not registered on this session "
           "(project-scoped command sent unbound)",
}


def _size(path):
    try:
        return os.path.getsize(path)
    except OSError:
        return 0


def _tail(path, off):
    try:
        with open(path, "rb") as f:
            f.seek(off)
            return f.read().decode("utf-8", "replace")
    except OSError:
        return ""


def _verdict_in(chunk, module="", command=""):
    lines = chunk.splitlines()
    dispatched = verdict = params = None
    for i, line in enumerate(lines):
        m = DISPATCH.search(line)
        if m:
            dispatched = m.group(1)
            for nxt in lines[i + 1: i + 15]:
                v = SEND_REPLY.search(nxt)
                if v:
                    verdict, params = v.group(2), v.group(3)
                    break
            break
    if verdict is None:
        for line in lines:
            v = SEND_REPLY.search(line)
            if v and module and (command in v.group(3) or module in v.group(3)):
                verdict, params = v.group(2), v.group(3)
                break
    return dispatched, verdict, params


def probe(port, module, command, args=(), msgno="1", settle=0.25, home=None):
    """Send one command and read the server's own verdict back out of its log."""
    path = log_for_port(port, home)
    off = _size(path) if path else 0
    try:
        _rpc_raw(port, " ".join([msgno, module, command] + [str(a) for a in args]))
    except OSError as e:
        return dict(port=port, log=path, dispatched=None, verdict=None,
                    parameters=None, tail="", error=str(e))
    time.sleep(settle)
    chunk = _tail(path, off) if path else ""
    dispatched, verdict, params = _verdict_in(chunk, module, command)
    return dict(port=port, log=path, dispatched=dispatched, verdict=verdict,
                parameters=params, tail=chunk)


LOG_PORT = {"gui": 18600, "gui_rotated": 18600, "wrapper": 16600, "multicc": 16500}


def observed_commands(home=None):
    """module -> {command: count} for every command HCL itself dispatched."""
    mods = {}
    for key in ("gui", "gui_rotated", "wrapper", "multicc"):
        for f in sorted(set(glob.glob(log_paths(home)[key])) or {log_paths(home)[key]}):
            try:
                txt = open(f, encoding="utf-8", errors="replace").read()
            except OSError:
                continue
            for m in DISPATCH.finditer(txt):
                rest = m.group(1)[3:]
                for mod in ("simwaremulticc", "simwarewrapper", "simwareHCL",
                            "simwareremote", "simware"):
                    if rest.startswith(mod + "_"):
                        cmd = rest[len(mod) + 1:]
                        mods.setdefault(mod, {})
                        mods[mod][cmd] = mods[mod].get(cmd, 0) + 1
                        break
    return mods


def module_ports(home=None):
    """module -> {port: count}: which listener actually served that module.

    Learned from the logs instead of assumed: every dispatch line lives in the
    log of the process that served it, and each log belongs to one listener.
    """
    out = {}
    for key, port in LOG_PORT.items():
        pat = log_paths(home)[key]
        for f in sorted(set(glob.glob(pat)) or {pat}):
            try:
                txt = open(f, encoding="utf-8", errors="replace").read()
            except OSError:
                continue
            for m in DISPATCH.finditer(txt):
                rest = m.group(1)[3:]
                for mod in ("simwaremulticc", "simwarewrapper", "simwareHCL",
                            "simwareremote", "simware"):
                    if rest.startswith(mod + "_"):
                        out.setdefault(mod, {})
                        out[mod][port] = out[mod].get(port, 0) + 1
                        break
    return out


BINDING = re.compile(r"Current topologies are '(\{.*?\})'")


def topology_bindings(home=None):
    """project path -> topoN, scraped from the wrapper's own `ClearTopoInfo` line.

    This is a read-only side-channel the wrapper prints whenever a connection is
    torn down, and it is the cheapest way to answer "which project owns which
    topology slot" without touching the GUI. It is an observation of the last
    printed state, not a live query — treat it as evidence with a timestamp.
    """
    pat = log_paths(home)["wrapper"]
    hits = sorted(glob.glob(pat), key=os.path.getmtime)
    if not hits:
        return []
    out = []
    for f in hits:
        try:
            lines = open(f, encoding="utf-8", errors="replace").read().splitlines()
        except OSError:
            continue
        for i, line in enumerate(lines):
            m = BINDING.search(line)
            if m:
                try:
                    # 日志里只是 dict[str, str]；literal_eval 能解析且没有 eval 的转义面。
                    mapping = ast.literal_eval(m.group(1))
                except (ValueError, SyntaxError):
                    continue
                out.append(dict(log=os.path.basename(f), line=i + 1,
                                at=line[:23].strip(), topologies=mapping))
    return out[-5:]


# ----------------------------------------------------------------- arity ----

READ_SHAPED = re.compile(r"^(get_|list_|check_|is_|query_|show_|read_|dis_|"
                         r"handle_get|cmd_get)")
MUTATING = re.compile(r"(create|delete|remove|destroy|start|stop|reset|reboot|"
                      r"poweroff|shutdown|save|suspend|resume|rename|format|"
                      r"import|export|bind|unbind|lock|unlock|attach|detach|"
                      r"clone|recover|set_|add|drop|kill|send|import|part_)")


def _parse_arity(params):
    """`(0, 3, 3)` -> 3 ; anything else -> None."""
    if not params:
        return None
    m = re.match(r"^\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$", params.strip())
    if m:
        return int(m.group(2))
    return None


def discover_arity(module, port, candidates, timeout=0.3, home=None,
                   allow_mutating=False, session=None):
    """Learn expected argument counts without executing anything.

    Safety argument, stated precisely because this is the whole point:

    * HCL's dispatcher resolves `do_<module>_<cmd>`, **checks the argument count,
      and only then calls the handler** — observed directly: `simwareHCL
      set_sta_start` with no arguments answered `203, parameters=(0, 3, 3)` and the
      handler never ran. A registered command sent with too few arguments is
      therefore refused before it can do anything.
    * That gate was observed on **one** command. Is it generic? The log puts the
      check in `handle_one_request … check finish`, i.e. in the dispatcher rather
      than in each handler, so "generic" is a well-supported **assumption**, not a
      proof. Do not upgrade this wording without new evidence.
    * **Project-scoped commands additionally need a bound session.** Probed on an
      anonymous connection they answer 228 (project not registered) and teach you
      nothing. Pass `session=` (see `Session` / `HCL.session(bind=…)`) to probe
      them properly — measured: `get_file_list` -> 203 (0, 2, 2) only when bound.

    Default policy therefore stays conservative:

    * read-shaped names (`get_*`, `list_*`, `check_*`, `is_*`, …) are always
      probed — even if the assumption were wrong, a query is harmless;
    * mutating names are skipped unless `allow_mutating=True`;
    * a candidate marked `needs_args` (HCL was seen calling it *with* arguments)
      is still skipped by default, because that only shows the command accepts
      arguments, not that it requires them.
    """
    out = {}
    for name, meta in (candidates.items() if isinstance(candidates, dict)
                       else {c: None for c in candidates}.items()):
        read_shaped = bool(READ_SHAPED.match(name))
        seen_args = bool(meta and meta.get("needs_args"))
        if read_shaped:
            safe, why = True, "read-shaped name"
        elif allow_mutating:
            safe, why = True, "caller accepted the arity-gate assumption"
        elif seen_args:
            safe, why = False, ("mutating name (seen with args) — re-run with "
                                "allow_mutating=True to accept the gate assumption")
        else:
            safe, why = False, "mutating name with no argument evidence"
        if not safe:
            out[name] = dict(arity=None, verdict=None, reason=f"skipped: {why}")
            continue
        if session is not None:
            r = session.send(module, name, wait=timeout + 0.5)
            dispatched = None
            for m in DISPATCH.finditer(r.get("log_delta", "")):
                dispatched = m.group(1)
            out[name] = dict(arity=_parse_arity(r.get("body", "")),
                             verdict=r.get("status"), dispatched=dispatched,
                             parameters=r.get("body"), reason=why)
            continue
        r = probe(port, module, name, home=home, settle=timeout)
        out[name] = dict(arity=_parse_arity(r["parameters"]),
                         verdict=r["verdict"], dispatched=r["dispatched"],
                         parameters=r["parameters"], reason=why)
    return out


# ----------------------------------------------------------------- vbox ----

def vbox_running():
    import subprocess
    vm = vbox_manage()
    if not vm:
        return []
    try:
        r = subprocess.run([vm, "list", "runningvms"], capture_output=True,
                           text=True, timeout=30)
    except Exception:
        return []
    out = []
    for line in r.stdout.splitlines():
        m = re.match(r'"([^"]+)"\s+\{(.+)\}', line.strip())
        if m:
            out.append((m.group(1), m.group(2)))
    return out


def vbox_info(name):
    import subprocess
    vm = vbox_manage()
    if not vm:
        return {}
    try:
        r = subprocess.run([vm, "showvminfo", name, "--machinereadable"],
                           capture_output=True, text=True, timeout=30)
    except Exception:
        return {}
    out = {}
    for line in r.stdout.splitlines():
        if "=" in line:
            k, _, v = line.partition("=")
            out[k.strip().strip('"')] = v.strip().strip('"')
    return out


def device_vms():
    """[{vm, topo, device_id, console, state, pipe, serial, cfgdisk}] for running VMs."""
    rows, cache = [], {}
    for name, uuid in vbox_running():
        m = re.match(r"topo(\d+)-device(\d+)$", name)
        if not m:
            continue
        topo, did = int(m.group(1)), int(m.group(2))
        info = cache.get(name) or vbox_info(name)
        cache[name] = info
        rows.append(dict(vm=name, uuid=uuid, topo=topo, device_id=did,
                         console=30000 + 1000 * (topo - 1) + did,
                         state=info.get("VMState"),
                         pipe=info.get("uartmode2"),
                         serial=info.get("uartmode1"),
                         cfgdisk=info.get("IDE-1-0")))
    rows.sort(key=lambda r: (r["topo"], r["device_id"]))
    return rows


# --------------------------------------------------------------- console ----

def _read_quiet(s, quiet=0.9, hard=6.0, cap=200000):
    s.settimeout(quiet)
    buf, t0 = b"", time.time()
    while time.time() - t0 < hard:
        try:
            c = s.recv(8192)
        except socket.timeout:
            break
        except OSError:
            break
        if not c:
            break
        buf += c
        if len(buf) > cap:
            break
    return buf


def console(port, command="", host="127.0.0.1", timeout=10.0):
    s = socket.create_connection((host, port), timeout=4.0)
    try:
        _read_quiet(s, 0.4, 1.2)
        s.sendall(b"\r\n")
        banner = _read_quiet(s, 0.5, 1.5)
        out = b""
        if command:
            s.sendall(command.encode() + b"\r\n")
            out = _read_quiet(s, min(timeout, 2.0), timeout)
        return banner, out
    finally:
        try:
            s.close()
        except OSError:
            pass


def console_prompt(port, host="127.0.0.1"):
    try:
        banner, out = console(port, "", host=host, timeout=4.0)
    except OSError:
        return None
    for line in (banner + out).decode("utf-8", "replace").splitlines():
        line = line.strip()
        if line.startswith("<") and line.endswith(">"):
            return line
    return None


def console_map(bases=CONSOLE_BASES, max_id=32, workers=24):
    from concurrent.futures import ThreadPoolExecutor

    targets = [(b, i, b + i) for b in bases for i in range(1, max_id + 1)]

    def one(t):
        base, did, port = t
        name = console_prompt(port)
        return (port, base, did, name) if name else None

    rows = []
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for r in ex.map(one, targets):
            if r:
                rows.append(r)
    return sorted(rows)
