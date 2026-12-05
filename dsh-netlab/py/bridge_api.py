#!/usr/bin/env python3
"""bridge_api.py — one-shot JSON entry for plugin hosts (no MCP, no daemon).

    python bridge_api.py <tool> [json-args]

Every tool prints a single JSON object on stdout and exits 0 on success, 2 on a
refused write, 1 on an error. Tool names map 1:1 to the DSH tools the plugin
registers, so the JS side stays a dumb transport.

Tools
    status | devices | ports | lint | bindings | observed | arity | probe
    | console | start | stop | topologies | selftest

Writes (`start`, `stop`) require {"allow_write": true} in the args object; the
default is a dry run that says what it *would* send.
"""
from __future__ import annotations

import json
import os
import re
import sys
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hclbridge import core, control, topology  # noqa: E402

# console 工具只放行「读状态/导航」形态的命令；其余命令必须显式 allow_write。
# 这不是完整白名单（真正的写策略仍由 h3c_apply_plan 承担），目的是把
# 「模型手滑把 console 当配置通道」这一常见误用挡在默认路径之外。
_READ_ONLY_CLI = re.compile(
    r"^\s*(?:display|show|ping|tracert|traceroute|dir|more|screen-length|terminal|"
    r"quit|return|system-view)\b",
    re.IGNORECASE,
)


def _cli_is_read_only(command):
    return bool(_READ_ONLY_CLI.match(command or ""))


def _err(msg, code):
    print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False))
    return code


def main(argv):
    if len(argv) < 2:
        return _err("usage: bridge_api.py <tool> [json-args]", 2)
    tool = argv[1]
    args = {}
    if len(argv) > 2 and argv[2].strip():
        raw = argv[2]
        # `@path` reads the JSON from a file: avoids every shell's quoting rules
        if raw.startswith("@"):
            try:
                # utf-8-sig: PowerShell's Set-Content -Encoding UTF8 writes a BOM
                raw = open(raw[1:], encoding="utf-8-sig").read()
            except OSError as e:
                return _err(f"cannot read args file: {e}", 2)
        try:
            args = json.loads(raw)
        except json.JSONDecodeError as e:
            # Windows paths typed with single backslashes are not valid JSON.
            # Retry with the stray backslashes escaped rather than failing.
            import re
            fixed = re.sub(r'(?<!\\)\\(?![\\"/bfnrtu])', r"\\\\", raw)
            try:
                args = json.loads(fixed)
            except json.JSONDecodeError:
                return _err(f"bad json args: {e} "
                            f"(hint: JSON needs \\\\ for Windows paths, or use / )", 2)
    if not isinstance(args, dict):
        return _err("args must be a JSON object", 2)

    home = args.get("hcl_home") or None
    if home:
        os.environ["HCL_HOME"] = home
    net = args.get("net_file") or None

    try:
        if tool == "status":
            h = control.HCL(home=home, net_file=net)
            payload = h.report()

        elif tool == "devices":
            h = control.HCL(home=home, net_file=net)
            # 0.10.0：base 由 JS 侧端口证据链（hcl-discover：netstat 实测 > 推算）传入，
            # 没有活控制台时用它补出设备"应该"在的端口，并标注 port_source。
            payload = h.devices(base=args.get("base"))

        elif tool == "topologies":
            payload = dict(bindings=core.topology_bindings(home))

        elif tool == "ports":
            if not net:
                return _err("ports needs net_file", 2)
            ids = topology.device_ids(net)
            bases = args.get("bases") or [30000, 31000, 32000]
            payload = {
                "file": net,
                "devices": [dict(device_id=i, name=ids[i],
                                 ports={str(b): b + i for b in bases})
                            for i in sorted(ids)],
            }

        elif tool == "lint":
            files = args.get("net_files") or ([net] if net else [])
            if not files:
                return _err("lint needs net_file or net_files", 2)
            out = {}
            for f in files:
                topo, problems = topology.lint(f)
                errs = [p for p in problems if p[0] == "E"]
                out[f] = dict(header=topo["header"],
                              devices=len(topo["devices"]),
                              links=len(topo["links"]),
                              notes=len(topo["notes"]),
                              errors=[list(p) for p in errs],
                              warnings=[list(p) for p in problems if p[0] == "W"],
                              ok=not errs)
            payload = out

        elif tool == "bindings":
            payload = core.topology_bindings(home)

        elif tool == "observed":
            payload = core.observed_commands(home)

        elif tool == "arity":
            h = control.HCL(home=home)
            module = args.get("module")
            if not module:
                return _err("arity needs module", 2)
            include_mutating = bool(args.get("include_mutating"))
            # 0.10.0：include_mutating 依赖「参数校验先于执行」这一**假设**，可能真执行
            # 0 参写命令；必须显式 allow_write 才能承担这个风险。
            if include_mutating and not args.get("allow_write"):
                return _err("arity with include_mutating can probe mutating command names "
                            "(the 'arity check precedes the handler' rule is an assumption, "
                            "not a proof); pass allow_write=true to accept that risk", 2)
            cmds = args.get("commands") or None
            seen = {c: dict(needs_args=True)
                    for c in (cmds or core.observed_commands(home).get(module, {}))}
            payload = h.arity(module, seen, allow_mutating=include_mutating)

        elif tool == "probe":
            module, command = args.get("module"), args.get("command")
            if not module or not command:
                return _err("probe needs module and command", 2)
            extra = args.get("args") or []
            h = control.HCL(home=home)
            port = h._pick(module)
            # 0.10.0：带 args 的 probe 会把命令真发出去（verdict 100 = 已执行）。
            # 不带 args 时服务端在参数校验处拒绝，安全；带 args 必须显式 allow_write。
            if extra and not args.get("allow_write"):
                return _err("probe with args sends the command for real (verdict 100 = executed); "
                            "omit args to probe safely, or pass allow_write=true to accept it", 2)
            r = core.probe(port, module, command, extra, home=h.home)
            r = {k: v for k, v in r.items() if k != "tail"}
            r["routed_to_port"] = port
            r["routing"] = core.module_ports(home).get(module, {})
            r["meaning"] = core.CODES.get(r.get("verdict"), "")
            payload = r

        elif tool == "console":
            port = args.get("port")
            if not port:
                return _err("console needs port", 2)
            try:
                port_num = int(port)
            except (TypeError, ValueError):
                return _err(f"console port must be an integer, got {port!r}", 2)
            # 0.10.0：只允许 HCL 控制台端口段，避免把「任意本机 TCP 写通道」暴露给模型。
            if not 30001 <= port_num <= 33999:
                return _err(f"console port {port_num} is outside the HCL console range "
                            f"30001-33999; use hcl_bridge_devices / hcl_bridge_ports to find it", 2)
            command = str(args.get("command", ""))
            # 只读命令直接放行；疑似会改状态的命令必须显式 allow_write。
            if not _cli_is_read_only(command) and not args.get("allow_write"):
                return _err("console command looks state-changing; pass allow_write=true "
                            "(configuration changes should go through h3c_apply_plan, which "
                            "defaults to dry-run)", 2)
            h = control.HCL(home=home)
            payload = h.exec(port_num, command,
                             timeout=float(args.get("timeout", 10.0)))

        elif tool in ("start", "stop"):
            dev = args.get("device_id")
            if dev is None:
                return _err(f"{tool} needs device_id", 2)
            allow = bool(args.get("allow_write"))
            # no consent -> show the plan; consent -> send it
            h = control.HCL(home=home, dry_run=False,
                            write_policy="refuse" if allow else "dry-run")
            fn = h.start_device if tool == "start" else h.stop_device
            payload = fn(int(dev), allow_write=allow)

        elif tool == "selftest":
            import subprocess
            # 0.10.0 并入 dsh-h3clab 后，离线自测在 test/hclbridge_selftest.py。
            st = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                              "test", "hclbridge_selftest.py")
            r = subprocess.run([sys.executable, st], capture_output=True, text=True)
            payload = dict(exit_code=r.returncode,
                           tail=r.stdout.strip().splitlines()[-1:])

        else:
            return _err(f"unknown tool '{tool}'", 2)

    except control.BridgeError as e:
        return _err(str(e), 2)
    except Exception:
        print(json.dumps({"ok": False, "error": traceback.format_exc(limit=3)},
                         ensure_ascii=False))
        return 1

    print(json.dumps({"ok": True, "tool": tool, "result": payload},
                     ensure_ascii=False, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
