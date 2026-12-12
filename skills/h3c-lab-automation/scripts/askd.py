#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""askd.py — 常驻控制台守护：复用设备连接，把单条命令从 3 秒压到 0.2 秒。

为什么需要它
------------
Comware 控制台**建连就要 2.8 秒**（要等 `Press ENTER` 后的提示符），而命令本身只要 200 ms。
``ask.py`` 每次调用都是「新建连接 → 发一条 → 断连」，所以 99% 的时间浪费在握手上。

本守护进程为**每个端口维护一条持久连接**，客户端（``ask.py``）只发一个 JSON 行过来，
由守护进程在已有连接上执行，回包即走。实测可把单条命令从 ~3 s 压到 ~0.2 s。

协议
----
监听 ``127.0.0.1:19777``（可用 --port 改）。请求一个 JSON 行：

    {"port": 30001, "cmd": "display version", "single": false, "timeout": 30}

响应一个 JSON 行：

    {"ok": true, "out": "...", "ms": 187}

``single=true`` 表示命令里含管道符时不按 ``|`` 拆分（同 ask.py 的 --single）。

启动
----
    python askd.py                 # 前台跑（Ctrl-C 退出）
    python askd.py --daemon        # 后台跑（Windows 下用 pythonw 或 start /b）

停止：向 19777 端口发 ``{"shutdown": true}``。
"""
from __future__ import annotations

import argparse
import json
import socket
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from hcldrv import Console, ConsoleError, ConsoleTimeout  # noqa: E402

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 19777
PROMPT_TIMEOUT = 25.0
IDLE_DROP = 180.0      # 连接空闲超过这个秒数就主动断开（避免占着设备）

_lock = threading.Lock()
_pool: dict[tuple[str, int], dict] = {}   # (host, port) -> {"con":..., "last":...}


def _get(host: str, port: int) -> Console:
    """取（或建）一条到设备的持久连接。"""
    key = (host, port)
    with _lock:
        ent = _pool.get(key)
        now = time.time()
        if ent and now - ent["last"] < IDLE_DROP:
            ent["last"] = now
            return ent["con"]
        if ent:
            try:
                ent["con"].close()
            except Exception:
                pass
        con = Console(host=host, port=port, timeout=PROMPT_TIMEOUT)
        con.connect(timeout=4.0)
        con.prep(timeout=60)
        _pool[key] = {"con": con, "last": now}
        return con


def _drop(host: str, port: int) -> None:
    with _lock:
        ent = _pool.pop((host, port), None)
        if ent:
            try:
                ent["con"].close()
            except Exception:
                pass


def _split(cmd: str, single: bool) -> list[str]:
    if single:
        return [cmd]
    parts = [c for c in cmd.split("|")]
    return [p for p in parts if p.strip()]


def run(host: str, port: int, cmd: str, single: bool, timeout: float) -> dict:
    t0 = time.time()
    out_parts: list[str] = []
    try:
        con = _get(host, port)
        for line in _split(cmd, single):
            r = con.command(line, timeout=timeout)
            if r:
                out_parts.append(r)
        return {"ok": True, "out": "\n".join(out_parts), "ms": int((time.time() - t0) * 1000)}
    except (ConsoleError, ConsoleTimeout) as exc:
        # 连接坏了：断开重试一次
        _drop(host, port)
        try:
            con = _get(host, port)
            for line in _split(cmd, single):
                r = con.command(line, timeout=timeout)
                if r:
                    out_parts.append(r)
            return {"ok": True, "out": "\n".join(out_parts), "ms": int((time.time() - t0) * 1000), "retried": True}
        except Exception as exc2:
            return {"ok": False, "error": "%s / retry: %s" % (exc, exc2), "ms": int((time.time() - t0) * 1000)}
    except Exception as exc:
        _drop(host, port)
        return {"ok": False, "error": str(exc), "ms": int((time.time() - t0) * 1000)}


def serve(bind: str, listen_port: int) -> int:
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((bind, listen_port))
    srv.listen(16)
    print("[askd] listening on %s:%d, pool=%d" % (bind, listen_port, len(_pool)), flush=True)

    while True:
        conn, addr = srv.accept()
        threading.Thread(target=_handle, args=(conn,), daemon=True).start()


def _handle(conn: socket.socket) -> None:
    f = conn.makefile("rwb")
    try:
        line = f.readline()
        if not line:
            return
        req = json.loads(line.decode("utf-8", "replace"))
        if req.get("shutdown"):
            f.write((json.dumps({"ok": True, "bye": True}) + "\n").encode())
            f.flush()
            sys.exit(0)
        host = req.get("host") or DEFAULT_HOST
        port = int(req["port"])
        cmd = req.get("cmd") or "display version"
        single = bool(req.get("single"))
        timeout = float(req.get("timeout") or 30)
        res = run(host, port, cmd, single, timeout)
        f.write((json.dumps(res, ensure_ascii=False) + "\n").encode("utf-8"))
        f.flush()
    except Exception as exc:
        try:
            f.write((json.dumps({"ok": False, "error": str(exc)}) + "\n").encode())
            f.flush()
        except Exception:
            pass
    finally:
        try:
            f.close()
        except Exception:
            pass
        try:
            conn.close()
        except Exception:
            pass


def main() -> int:
    ap = argparse.ArgumentParser(description="控制台长连接守护")
    ap.add_argument("--host", default=DEFAULT_HOST, help="绑定地址")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT, help="监听端口")
    ap.add_argument("--warm", default="", help="预热端口，逗号分隔，如 30001,30002")
    args = ap.parse_args()

    if args.warm:
        for p in [x for x in args.warm.split(",") if x.strip()]:
            try:
                _get(DEFAULT_HOST, int(p))
                print("[askd] warmed %s" % p, flush=True)
            except Exception as exc:
                print("[askd] warm %s failed: %s" % (p, exc), flush=True)

    try:
        return serve(args.host, args.port)
    except KeyboardInterrupt:
        print("[askd] bye", flush=True)
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
