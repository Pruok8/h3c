"""ask.py - 向设备控制台问命令语法 / 下发短命令序列（原样打印每条命令的回显）。

用途：不确定某条命令的确切写法时，别猜，直接问设备。Comware/VRP 的 `?` 会在你
敲空格后立刻打印帮助，然后回车会报"不完整命令"——那行报错是正常的，忽略即可。

用法::

    python ask.py 30008 "system-view|drni ?"                    # HCL（Comware），| 分隔多条
    python ask.py 2000  "system-view|sysname AC|vlan batch 99"  # eNSP（VRP），端口 2000 起
    python ask.py 2000 --single "display current-configuration | include vlan"
    python ask.py 2000 --yes "system-view|save"

开关：

* `--single` / `-1`：整条作为一个命令发送，**不做 `|` 分割** —— 用于需要管道
  （`display xxx | include yyy`）的场合，这是 `|` 既是分隔符又是管道的经典冲突。
* `--yes` / `-y`：遇到 `[Y/N]`、`(y/n)`、`Continue?` 这类确认提示时自动回 `y`
  并继续。`save`、`reboot`、`forward-mode`、`ap-group`、`channel`、`undo capwap
  source interface` 在 H3C/华为上都可能弹确认；不加这个开关就会卡在提示符上
  等超时（表现是"命令没回显 + 后面全乱"）。
* `--timeout N`：单条命令等待秒数，默认 8。

退出码：0 正常；2 连接失败。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from hcldrv import Console, ConsoleError, ConsoleTimeout, _PROMPT   # noqa: E402

# save / reboot / forward-mode / ap-group / channel / undo capwap source ... 都会弹这个
_CONFIRM = re.compile(r"\[Y/N\]|\[y/n\]|\(y/n\)|\(Y/N\)|Continue\s*\?", re.IGNORECASE)


def _split_args(argv):
    port = None
    single = False
    auto_yes = False
    timeout = 8.0
    rest = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--single", "-1"):
            single = True
        elif a in ("--yes", "-y"):
            auto_yes = True
        elif a == "--timeout":
            i += 1
            timeout = float(argv[i])
        elif a.startswith("-"):
            pass
        elif port is None:
            port = int(a)
        else:
            rest.append(a)
        i += 1
    return port, " ".join(rest), single, auto_yes, timeout


def _try_askd(port, script_text, single, timeout):
    """优先走常驻守护（连接复用，单条 ~0.2 s）。守护没起就返回 None 让调用方降级直连。"""
    import json
    import socket
    try:
        s = socket.create_connection(("127.0.0.1", 19777), timeout=2.0)
        s.settimeout(timeout + 10)
        req = {"port": port, "cmd": script_text, "single": single, "timeout": timeout}
        s.sendall((json.dumps(req, ensure_ascii=False) + "\n").encode("utf-8"))
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
        s.close()
        res = json.loads(buf.decode("utf-8", "replace").strip() or "{}")
        if not res.get("ok"):
            print("[askd] 失败：%s —— 降级直连" % res.get("error"))
            return None
        print("[askd] %d ms" % res.get("ms", 0))
        print(res.get("out", ""))
        return 0
    except Exception:
        return None


def main() -> int:
    port, script_text, single, auto_yes, timeout = _split_args(sys.argv[1:])
    if port is None or not script_text:
        print(__doc__)
        return 1

    # 守护优先：一条连接反复用，单条命令 3 s -> 0.2 s。
    # 带确认提示的命令（save/reboot/...）不走守护，交给下面的直连逻辑处理 y/n。
    if not auto_yes and not _CONFIRM.search(script_text):
        rc = _try_askd(port, script_text, single, timeout)
        if rc is not None:
            return rc

    script = [script_text] if single else script_text.split("|")

    con = Console(port=port, timeout=20.0)
    try:
        con.connect(timeout=3.0)
        con.prep(timeout=60)
    except (ConsoleError, ConsoleTimeout) as exc:
        print("连接失败：%s: %s" % (type(exc).__name__, exc))
        return 2

    # 控制台会话的视图状态会跨连接保持，必须先归位到用户视图，
    # 否则"某条命令不识别"其实是视图不对。要进系统视图请在 script 里显式写。
    match = _PROMPT.search(con.text)
    view = match.group(0).strip() if match else "?"
    print("当前提示符: %s" % view)
    if view.startswith("["):
        try:
            con.command("return", timeout=20)
            print("已 exit 到用户视图")
        except (ConsoleError, ConsoleTimeout):
            pass

    try:
        for line in script:
            line = line.strip()
            if not line:
                continue
            print("\n$ %s" % line)
            try:
                out = con.command(line, timeout=timeout)
                print(out)
                tail = out
            except ConsoleTimeout as exc:
                # `?` 帮助后、或命令弹确认框时，都等不到提示符
                tail = exc.transcript[-1500:]
                print("[已收到，未等到提示符]")
                print(tail)
                if not _CONFIRM.search(tail):
                    continue

            if auto_yes and _CONFIRM.search(tail):
                print("[检测到确认提示，自动回 y]")
                try:
                    print(con.command("y", timeout=max(timeout, 15.0)))
                except ConsoleTimeout as exc2:
                    tail2 = exc2.transcript[-1200:]
                    print("[确认后仍未等到提示符]")
                    print(tail2)
                    if _CONFIRM.search(tail2):
                        try:
                            print(con.command("y", timeout=max(timeout, 15.0)))
                        except (ConsoleError, ConsoleTimeout):
                            pass
                except ConsoleError:
                    pass
    finally:
        con.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
