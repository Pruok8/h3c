#!/usr/bin/env python3
"""hclbridge CLI 鈥?no-GUI control of HCL.

    python cli.py status                       # what is up, where, on which port
    python cli.py devices [--net FILE]         # id -> name -> console -> VM state
    python cli.py ports <lab.net>              # offline: device_id -> console port
    python cli.py lint <lab.net> [--json]      # offline topology lint
    python cli.py observed                     # commands HCL itself dispatched
    python cli.py arity <module> [--limit N]   # SAFE arity discovery (no execution)
    python cli.py probe <module> <cmd> [args]  # one call + the server's verdict
    python cli.py console <port> "cmd"         # console CLI (read what you type)
    python cli.py start <device_id> --allow-write
    python cli.py stop  <device_id> --allow-write
    python cli.py emit <spec.json> <out.net>   # EXPERIMENTAL topology writer

Writes are refused unless `--allow-write` is given. `status`/`devices`/`ports`/
`lint`/`observed`/`arity` never change anything.
"""
from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hclbridge import core, control, topology  # noqa: E402


def out(obj, as_json=True):
    if as_json:
        print(json.dumps(obj, ensure_ascii=False, indent=2, default=str))
    else:
        print(obj)


def cmd_status(a):
    h = control.HCL(home=a.hcl_home or None, net_file=a.net, dry_run=not a.allow_write)
    out(h.report())


def cmd_devices(a):
    h = control.HCL(home=a.hcl_home or None, net_file=a.net, dry_run=not a.allow_write)
    rows = h.devices()
    if a.json:
        out(rows)
        return 0
    print(f"{'id':>3}  {'name':<28} {'console':>7}  {'live':<5} {'vm_state':<8} sysname")
    for r in rows:
        print(f"{r['device_id']:>3}  {str(r['name'])[:28]:<28} {str(r['console_port']):>7}  "
              f"{'yes' if r['console_live'] else 'no':<5} {str(r['vm_state'])[:8]:<8} "
              f"{r['sysname'] or ''}")
    return 0


def cmd_ports(a):
    ids = topology.device_ids(a.net_file)
    bases = [int(x) for x in a.bases.split(",") if x]
    print(f"file: {a.net_file}   devices: {len(ids)}")
    for did in sorted(ids):
        row = "  ".join(f"{b + did}" for b in bases)
        print(f"{did:>3}  {ids[did]:<30} {row}")
    return 0


def cmd_lint(a):
    worst = 0
    report = {}
    for path in a.net_files:
        topo, problems = topology.lint(path)
        errs = [p for p in problems if p[0] == "E"]
        warns = [p for p in problems if p[0] == "W"]
        report[path] = dict(header=topo["header"], devices=len(topo["devices"]),
                            links=len(topo["links"]), notes=len(topo["notes"]),
                            errors=[list(p) for p in errs],
                            warnings=[list(p) for p in warns], ok=not errs)
        if not a.json:
            print(f"=== {path}")
            print(f"    devices {len(topo['devices'])}  links {len(topo['links'])}  "
                  f"notes {len(topo['notes'])}  workingdir {topo['header'].get('workingdir', '(missing)')}")
            for lvl, who, why in problems:
                print(f"    [{lvl}] {who}: {why}")
            print(f"    {'PASS' if not errs else 'FAIL'}  ({len(errs)} error, {len(warns)} warning)")
        worst = max(worst, 1 if errs else 0)
    if a.json:
        out(report)
    return worst


def cmd_observed(a):
    h = control.HCL(home=a.hcl_home or None)
    mods = h.observed()
    if a.json:
        out(mods)
        return 0
    for mod in sorted(mods):
        print(f"### {mod}  ({len(mods[mod])} commands)")
        for c, n in sorted(mods[mod].items(), key=lambda kv: -kv[1]):
            print(f"   {n:>4}x  {c}")
    return 0


def cmd_arity(a):
    h = control.HCL(home=a.hcl_home or None)
    mods = h.observed()
    cands = {}
    if a.commands:
        cands = {c: dict(needs_args=True) for c in a.commands}
    else:
        for c, n in mods.get(a.module, {}).items():
            cands[c] = dict(needs_args=True)   # seen in real traffic (with args)
        for c in (a.extra.split(",") if a.extra else []):
            if c:
                cands.setdefault(c, dict(needs_args=False))
    res = h.arity(a.module, cands, allow_mutating=a.include_mutating)
    if a.json:
        out(res)
        return 0
    probed = [c for c, r in res.items() if r.get("verdict") or r.get("arity")]
    skipped = [c for c, r in res.items() if not (r.get("verdict") or r.get("arity"))]
    print(f"module {a.module}   candidates {len(res)}   probed {len(probed)}   "
          f"skipped {len(skipped)}")
    for name in sorted(res):
        r = res[name]
        mark = {None: "-", "203": "EXISTS", "100": "RAN!", "202": "unknown",
                "201": "unknown-module"}.get(r.get("verdict"), r.get("verdict"))
        line = f"  {name:<42} arity={str(r.get('arity')):<5} {mark}"
        if str(r.get("reason", "")).startswith("skipped"):
            line += "   (not probed)"
        print(line)
    if skipped:
        print(f"\n{len(skipped)} commands were not probed 鈥?that is the safe default:")
        print("  the arity gate is observed on one command and assumed generic.")
        print("  Re-run with --include-mutating only if you accept that assumption here.")
    return 0
    return 0


def cmd_bindings(a):
    h = control.HCL(home=a.hcl_home or None)
    rows = h.bindings()
    if not rows:
        print("no binding line found in the wrapper log yet "
              "(the wrapper prints it when a connection is torn down)")
        return 0
    for r in rows:
        print(f"{r['at']}  {r['log']}:{r['line']}  {r['topologies']}")
    return 0


def cmd_probe(a):
    h = control.HCL(home=a.hcl_home or None)
    port = h._pick(a.module)
    r = core.probe(port, a.module, a.command, a.args, home=h.home)
    r["routed_to_port"] = port
    r["routing_source"] = core.module_ports(h.home).get(a.module, {}) or "fallback"
    out(r)
    return 0


def cmd_console(a):
    h = control.HCL(home=a.hcl_home or None)
    out(h.exec(a.port, a.command, timeout=a.timeout))
    return 0


def cmd_start(a):
    h = control.HCL(home=a.hcl_home or None)      # write_policy=refuse
    out(h.start_device(a.device_id, allow_write=a.allow_write))
    return 0


def cmd_stop(a):
    h = control.HCL(home=a.hcl_home or None)
    out(h.stop_device(a.device_id, allow_write=a.allow_write))
    return 0


def cmd_emit(a):
    spec = json.load(open(a.spec, encoding="utf-8"))
    text = topology.emit(spec, a.out_path)
    print(f"wrote {len(text)} bytes to {a.out_path}")
    topo, problems = topology.lint(a.out_path)
    errs = [p for p in problems if p[0] == "E"]
    print(f"lint: {'PASS' if not errs else 'FAIL'} "
          f"({len(errs)} error, {len(problems) - len(errs)} warning)")
    for lvl, who, why in problems:
        print(f"  [{lvl}] {who}: {why}")
    print("NOTE: the file shape is proven; HCL accepting a hand-written file is "
          "NOT verified 鈥?load it yourself.")
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--hcl-home", default="")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("status")
    p.add_argument("--net", default="")
    p.add_argument("--allow-write", action="store_true")
    p.set_defaults(fn=cmd_status)

    p = sub.add_parser("devices")
    p.add_argument("--net", default="")
    p.add_argument("--json", action="store_true")
    p.add_argument("--allow-write", action="store_true")
    p.set_defaults(fn=cmd_devices)

    p = sub.add_parser("ports")
    p.add_argument("net_file")
    p.add_argument("--bases", default="30000,31000,32000")
    p.set_defaults(fn=cmd_ports)

    p = sub.add_parser("lint")
    p.add_argument("net_files", nargs="+")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_lint)

    p = sub.add_parser("observed")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_observed)

    p = sub.add_parser("arity")
    p.add_argument("module")
    p.add_argument("commands", nargs="*")
    p.add_argument("--extra", default="", help="extra candidate names, comma separated")
    p.add_argument("--include-mutating", action="store_true",
                   help="accept the arity-gate assumption and probe write-shaped names")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_arity)

    p = sub.add_parser("probe")
    p.add_argument("module")
    p.add_argument("command")
    p.add_argument("args", nargs="*")
    p.add_argument("--allow-write", action="store_true")
    p.set_defaults(fn=cmd_probe)

    p = sub.add_parser("console")
    p.add_argument("port", type=int)
    p.add_argument("command", nargs="?", default="")
    p.add_argument("--timeout", type=float, default=10.0)
    p.set_defaults(fn=cmd_console)

    for name, fn in (("start", cmd_start), ("stop", cmd_stop)):
        p = sub.add_parser(name)
        p.add_argument("device_id", type=int)
        p.add_argument("--allow-write", action="store_true")
        p.set_defaults(fn=fn)

    p = sub.add_parser("bindings", help="project -> topoN, as the wrapper last printed it")
    p.set_defaults(fn=cmd_bindings)

    p = sub.add_parser("emit")
    p.add_argument("spec")
    p.add_argument("out_path")
    p.set_defaults(fn=cmd_emit)

    a = ap.parse_args()
    if a.hcl_home:
        os.environ["HCL_HOME"] = a.hcl_home
    try:
        return a.fn(a) or 0
    except control.BridgeError as e:
        print(f"refused: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

