#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""probe_syntax.py — 下发前用 `?` 探一层，把「试错」变成「探测」。

动机
----
今天有两次整批重跑，都是因为语法点不确定（`qos policy` vs `traffic policy`、
`ipv6 enable` 到底要不要）。与其「写完 40 条再整批试」，不如先花 2 秒问设备。

用法::

    # 探一个上下文
    python probe_syntax.py 30001 "system-view|interface Bridge-Aggregation 1|link-aggregation ?"

    # 批量探（每条一行，空行忽略）
    python probe_syntax.py 30001 --file probes.txt

    # 只关心某个关键字是否出现
    python probe_syntax.py 30001 "system-view|qos ?" --expect classifier
    python probe_syntax.py 30001 "system-view|qos policy x" --expect classifier --json

退出码：0 = 探测成功且（若给了 --expect）关键字命中；1 = 未命中或连接失败。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from hcldrv import Console, ConsoleError, ConsoleTimeout  # noqa: E402

# `?` 的帮助输出是 "  <token>   <描述>" 形式
_TOK = re.compile(r"^\s{2,}([A-Za-z0-9_<>\[\]/-]+)\s{2,}(.+)$", re.MULTILINE)


def probe(host: str, port: int, script: str, timeout: float = 20.0) -> dict:
    con = Console(host=host, port=port, timeout=timeout)
    con.connect(timeout=4.0)
    con.prep(timeout=timeout)
    # 先归位到用户视图，避免上一次会话留在 [xxx] 里
    try:
        m = re.search(r"[<\[][^>\]]*[>\]]", con.text or "")
        if m and m.group(0).startswith("["):
            con.command("return", timeout=timeout)
    except Exception:
        pass

    transcript = []
    tokens: list[str] = []
    for line in [x for x in script.split("|") if x.strip()]:
        try:
            out = con.command(line, timeout=timeout)
        except ConsoleTimeout as exc:
            out = exc.transcript
        transcript.append("$ %s\n%s" % (line, out or ""))
        for tok, desc in _TOK.findall(out or ""):
            tokens.append(tok)
    return {"tokens": tokens, "transcript": "\n".join(transcript)}


def main() -> int:
    ap = argparse.ArgumentParser(description="下发前语法探测")
    ap.add_argument("port", type=int)
    ap.add_argument("script", nargs="?", default="", help="要探测的命令串（| 分隔）")
    ap.add_argument("--file", default=None, help="从文件读命令串，一行一条")
    ap.add_argument("--expect", default=None, help="期望出现的 token（子串匹配）")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--timeout", type=float, default=20.0)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    scripts: list[str] = []
    if args.file:
        scripts = [ln.strip() for ln in Path(args.file).read_text(encoding="utf-8").splitlines() if ln.strip()]
    elif args.script:
        scripts = [args.script]
    else:
        print(__doc__)
        return 1

    rc = 0
    results = []
    for sc in scripts:
        try:
            r = probe(args.host, args.port, sc, args.timeout)
        except (ConsoleError, ConsoleTimeout) as exc:
            print("连接/执行失败：%s" % exc)
            return 1
        hit = True if not args.expect else any(args.expect.lower() in t.lower() for t in r["tokens"])
        results.append({"script": sc, "tokens": r["tokens"], "hit": hit})
        if args.json:
            continue
        print("$ %s" % sc)
        if r["tokens"]:
            for t in r["tokens"]:
                print("    %s" % t)
        else:
            print("    (没有解析到候选命令，原始输出见下)")
            print("\n".join("      " + ln for ln in r["transcript"].splitlines()[:12]))
        if args.expect:
            print("    → 期望 %r：%s" % (args.expect, "命中" if hit else "**未命中**"))
        if not hit:
            rc = 1

    if args.json:
        print(json.dumps(results, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
