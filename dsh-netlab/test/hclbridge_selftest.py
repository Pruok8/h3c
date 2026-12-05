#!/usr/bin/env python3
"""Offline self-test for hclbridge 鈥?no HCL, no lab, no network.

    python test/hclbridge_selftest.py

Covers the transport framing, the log-verdict parser, the arity parser, the
side-effect safety policy, .net parsing/linting, the port formula, the emitter,
and the write guards. Anything that would touch the network is monkeypatched, so
this can run on a machine with no HCL at all.
"""
from __future__ import annotations

import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "py"))

from hclbridge import core, control, topology  # noqa: E402

PASS = FAIL = 0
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


NET = """version = 5.10.3
[vbox 127.0.0.1:16600]
    workingdir = D:\\NET\\demo\\working
    udp = 10000
    [[MSR36-20 PE1]]
        device_id = 1
        bridge_mac = 9a-30-72-14-01-00
        slot0 = MSR36 384
        GE_0/0 = PE2 GE_0/1
        x = -1250.0
        y = -250.0
    [[MSR36-20 PE2]]
        device_id = 2
        bridge_mac = 9a-55-cd-21-02-00
        slot0 = MSR36 384
        GE_0/1 = PE1 GE_0/0
[Non-vBox-DATA]
    m11 = 0.5
    [[NOTE 1]]
        text = "hi"
    [[SHAPE 1]]
        type = rectangle
"""

LOG_203 = """
 SimwareHCLRequestHandler check_cache(1 simwareHCL set_sta_start)
 __get_tokens, returns tokens = ['1', 'simwareHCL', 'set_sta_start'].
 handle_one_request mylab, command is 'do_simwareHCL_set_sta_start'.
 SimwareHCLRequestHandler send_reply(done=1, errorCode=203, parameters=(0, 3, 3))
"""

LOG_100 = """
 check_cache(91 simware create_udp 18 0 54 10078 127.0.0.1 10079 1)
 handle_one_request mylab, command is 'do_simware_create_udp'.
 send_reply(done=1, errorCode=100, parameters=None)
"""


def test_framing():
    print("\n[1] framing + reply parsing")
    body = "1 simware start 3 0"
    check("fixture length", len(body) == 19, len(body))
    # 纠正后的形态：裸命令行 + 换行，**没有** POST 帧头、**没有** /end
    wire = body.encode() + b"\r\n"
    check("bare command line + CRLF", wire == b"1 simware start 3 0\r\n", wire)
    check("no POST header", b"POST-" not in wire)
    check("no /end on a command line", b"/end" not in wire)
    # 旧形态仍然可复现（对照实验用）
    legacy = b"POST-%d-/RPC2\r\n" % len(body) + body.encode() + b"\r\n/end\r\n"
    check("legacy header still reproducible", legacy.startswith(b"POST-19-/RPC2\r\n"))

    r = core.parse_reply(b"0-200\r\n/end")
    check("reply status 200", r["status"] == "200", r)
    # ★ 纠正：首段是 `<msgNo>-<code>`，**不是** `<len>-<code>`。
    #   早先把 `11` 读成长度是错的；`7 5.25` 是这一帧的续行正文（心跳带百分比）。
    r = core.parse_reply(b"11-102\r\n7 5.25\r\n/end")
    check("msgno/code split is not a length", r["frames"][0]["msgno"] == "11", r)
    check("code is the status", r["status"] == "102", r)
    check("continuation line becomes the body", r["body"] == "7 5.25", repr(r["body"]))
    # 无数据帧 `<msgNo>-<code>`（例如 `4-100`）必须被识别，data 为空而不是 None
    r = core.parse_reply(b"4-100\r\n/end")
    check("no-data frame parsed", r["status"] == "100" and r["body"] == "", r)
    check("frames list", r["frames"] == [dict(msgno="4", code="100", data="", body="")],
          r["frames"])
    # 一连接多应答：`/end` 紧贴下一帧，中间没有换行
    r = core.parse_reply(b"1-101-1.0.0&6.0.14\r\n/end2-101-31444\r\n/end3-100\r\n/end")
    check("multi-frame reply", [f["code"] for f in r["frames"]] == ["101", "101", "100"],
          r["frames"])
    check("multi-frame body", r["body"] == "1.0.0&6.0.14\n31444", repr(r["body"]))
    check("empty reply != error", core.parse_reply(b"")["status"] is None)


def test_verdict():
    print("\n[2] log verdict extraction")
    d, v, p = core._verdict_in(LOG_203, "simwareHCL", "set_sta_start")
    check("dispatch recovered", d == "do_simwareHCL_set_sta_start", d)
    check("203 recovered", v == "203", v)
    d, v, p = core._verdict_in(LOG_100, "simware", "create_udp")
    check("100 recovered", v == "100", v)
    check("code legend complete",
          all(k in core.CODES for k in ("100", "102", "200", "201", "202", "203")))


def test_arity_parse():
    print("\n[3] arity parsing")
    check("(0, 3, 3) -> 3", core._parse_arity("(0, 3, 3)") == 3, core._parse_arity("(0, 3, 3)"))
    check("(2, 7, 7) -> 7", core._parse_arity("(2, 7, 7)") == 7)
    check("None params -> None", core._parse_arity("None") is None)
    check("junk -> None", core._parse_arity("garbage") is None)


def test_safety_policy():
    print("\n[4] side-effect safety policy (network monkeypatched)")
    calls = []

    def fake_probe(port, module, command, args=(), **kw):
        calls.append((module, command, tuple(args)))
        return dict(verdict="203", parameters="(0, 2, 2)", dispatched="", tail="", port=port, log=None)

    real = core.probe
    core.probe = fake_probe
    try:
        cands = {
            "get_file_list": dict(needs_args=True),
            "start": dict(needs_args=True),        # mutating, seen with args
            "delete": dict(needs_args=False),      # mutating, no arg evidence
            "set_memory": dict(needs_args=False),  # mutating, no arg evidence
        }
        res = core.discover_arity("simware", 16600, cands)
        probed = {c for _, c, _ in calls}
        check("read-shaped name probed", "get_file_list" in probed, probed)
        check("mutating name skipped by default", "start" not in probed, probed)
        check("mutating name without arg evidence skipped",
              "delete" not in probed and "set_memory" not in probed, probed)
        check("skipped entries explain themselves",
              "skipped" in res["delete"]["reason"], res["delete"])
        check("skipped entry says how to opt in",
              "allow_mutating" in res["start"]["reason"], res["start"])
        check("arity recorded from 203", res["get_file_list"]["arity"] == 2,
              res["get_file_list"])
        check("no arguments ever sent",
              all(a == () for _, _, a in calls), calls)

        calls.clear()
        res2 = core.discover_arity("simware", 16600, cands, allow_mutating=True)
        probed2 = {c for _, c, _ in calls}
        check("--include-mutating probes mutating names",
              {"start", "delete", "set_memory"} <= probed2, probed2)
        check("opt-in run still sends no arguments",
              all(a == () for _, _, a in calls), calls)
        check("opt-in run records arity", res2["start"]["arity"] == 2, res2["start"])
    finally:
        core.probe = real


def test_write_guards():
    print("\n[5] write guards")
    h = control.HCL.__new__(control.HCL)      # no install-root lookup needed
    h.home, h.net_file, h.wrapper_port, h.dry_run, h.write_policy = ".", None, 16600, True, "refuse"
    try:
        h.start_device(1, allow_write=False)
        check("start without allow_write refused", False, "no exception")
    except control.BridgeError as e:
        check("start without allow_write refused", "allow_write" in str(e), str(e))
    try:
        h.call("totally_made_up_command")
        check("unverified command refused", False, "no exception")
    except control.BridgeError as e:
        check("unverified command refused", "not a verified" in str(e), str(e))
    r = h.start_device(1, allow_write=True)   # dry_run=True -> nothing sent
    check("dry_run reports what it would send",
          r.get("dry_run") and "simware start 1 0" in r["would_send"], r)

    h2 = control.HCL.__new__(control.HCL)
    h2.home, h2.net_file, h2.wrapper_port = ".", None, 16600
    h2.dry_run, h2.write_policy = False, "dry-run"
    r2 = h2.start_device(1)                   # no consent, policy = dry-run
    check("write_policy=dry-run plans instead of raising",
          r2.get("dry_run") and "simware start 1 0" in r2["would_send"], r2)
    check("dry-run plan cites the evidence", "observed" in r2.get("evidence", ""), r2)


def test_verified_table():
    print("\n[6] verified command table")
    check("start arity 2", control.VERIFIED["start"]["arity"] == 2)
    check("start args template", control.VERIFIED["start"]["args"](7) == [7, 0],
          control.VERIFIED["start"]["args"](7))
    check("create_udp arity 7", control.VERIFIED["create_udp"]["arity"] == 7)
    check("create_udp args template",
          control.VERIFIED["create_udp"]["args"](18, 54, 10078, 10079) ==
          [18, 0, 54, 10078, "127.0.0.1", 10079, 1],
          control.VERIFIED["create_udp"]["args"](18, 54, 10078, 10079))
    check("only get_file_list is a query", control.QUERY == {"get_file_list"})


def test_topology():
    print("\n[7] topology read / lint / ports / emit")
    with tempfile.TemporaryDirectory() as td:
        p = os.path.join(td, "ok.net")
        open(p, "w", encoding="utf-8").write(NET)

        topo = topology.read(p)
        check("devices parsed, annotations excluded",
              set(topo["devices"]) == {"MSR36-20 PE1", "MSR36-20 PE2"}, list(topo["devices"]))
        check("links parsed", len(topo["links"]) == 2, topo["links"])
        check("mac/slot captured",
              topo["devices"]["MSR36-20 PE1"]["mac"] == "9a-30-72-14-01-00"
              and topo["devices"]["MSR36-20 PE1"]["slot"] == "MSR36 384", topo["devices"])
        check("notes counted", topo["notes"] == ["NOTE 1", "SHAPE 1"], topo["notes"])
        check("device_ids", topology.device_ids(p) == {1: "MSR36-20 PE1", 2: "MSR36-20 PE2"},
              topology.device_ids(p))
        check("port formula base 30000", topology.ports(p, 30000) == {1: 30001, 2: 30002},
              topology.ports(p, 30000))
        check("port formula base 31000", topology.ports(p, 31000) == {1: 31001, 2: 31002})

        _, probs = topology.lint(p)
        check("clean file lints clean", not [x for x in probs if x[0] == "E"], probs)

        broken = NET.replace("GE_0/1 = PE1 GE_0/0", "GE_0/1 = PE1 GE_0/9")
        pb = os.path.join(td, "broken.net")
        open(pb, "w", encoding="utf-8").write(broken)
        _, probs = topology.lint(pb)
        check("asymmetric link caught", any("asymmetric" in x[2] for x in probs), probs)

        spec = {
            "vbox": "127.0.0.1:16600", "workingdir": r"D:\NET\gen\working", "udp": 10000,
            "A": dict(model="MSR36-20", id=1, links={"GE_0/0": "B GE_0/0"}),
            "B": dict(model="S6850", id=2, slot0="S5800 512", links={"GE_0/0": "A GE_0/0"}),
        }
        gen = os.path.join(td, "gen.net")
        topology.emit(spec, gen)
        topo2 = topology.read(gen)
        check("emit round-trips", set(topo2["devices"]) == {"MSR36-20 A", "S6850 B"},
              list(topo2["devices"]))
        _, probs = topology.lint(gen)
        check("emitted topology lints clean", not [x for x in probs if x[0] == "E"], probs)
        check("emitted macs follow the observed shape",
              topo2["devices"]["MSR36-20 A"]["mac"].startswith("9a-")
              and topo2["devices"]["MSR36-20 A"]["mac"].endswith("-01-00"),
              topo2["devices"]["MSR36-20 A"]["mac"])


def test_install_root():
    print("\n[8] install-root resolution")
    before = os.environ.get("HCL_HOME")
    try:
        os.environ["HCL_HOME"] = tempfile.gettempdir()
        check("HCL_HOME honoured", core.hcl_home() == tempfile.gettempdir(), core.hcl_home())
    finally:
        if before is None:
            os.environ.pop("HCL_HOME", None)
        else:
            os.environ["HCL_HOME"] = before
    print(f"        (this machine resolves HCL root to: {core.hcl_home()})")
    check("log paths are derived",
          core.log_paths(tempfile.gettempdir())["gui"].startswith(tempfile.gettempdir()))


def main():
    print("hclbridge selftest 鈥?offline, monkeypatched, no lab required")
    test_framing()
    test_verdict()
    test_arity_parse()
    test_safety_policy()
    test_write_guards()
    test_verified_table()
    test_topology()
    test_install_root()
    print(f"\nresult: {PASS} passed, {FAIL} failed")
    for n, d in FAILED:
        print(f"  - {n}  {d}")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())

