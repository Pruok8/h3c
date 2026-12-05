"""`.net` topology handling: read, lint, port map, and (experimental) emit.

Format facts this depends on, all measured (see references/findings.md):

* a device section is ``[[<model> <name>]]`` but link values use the **bare
  name** — ``GE_0/0 = HQ-CORE1 GE_0/1`` for ``[[S6850 HQ-CORE1]]``;
* ``[[NOTE n]]`` / ``[[SHAPE n]]`` are annotations, not devices;
* the header carries ``version``, ``[vbox <host>:<port>]`` and ``workingdir``;
* ``device_id`` drives the console port: ``base + device_id`` with
  ``base = 30000 + 1000*(topo_index-1)``.
"""
from __future__ import annotations

import re

SECTION = re.compile(r"\s*\[\[(.+?)\]\]\s*$")
HEADSEC = re.compile(r"^\s*\[([^\[]+)\]\s*$")
KV = re.compile(r"^\s*([A-Za-z_][\w./\-]*)\s*=\s*(.+?)\s*$")
ANNOT = re.compile(r"^\s*(NOTE|SHAPE)\s+(\d+)$")
SCALAR = re.compile(r"^(version|workingdir|udp|device_id|bridge_mac|slot\d*|"
                    r"x|y|z|type|width|height|border_color|border_style|text|font)$")
IFACE = re.compile(r"[/_]")


def read(path):
    devices, links, notes = {}, [], []
    header, cur = {}, None
    for raw in open(path, encoding="utf-8", errors="replace"):
        line = raw.rstrip("\n")
        m = HEADSEC.match(line)
        if m:
            key = m.group(1).strip()
            header.setdefault("vbox" if key.lower().startswith("vbox") else "extra", key)
            cur = None
            continue
        m = SECTION.match(line)
        if m:
            name = m.group(1).strip()
            if ANNOT.match(name):
                notes.append(name)
                cur = None
                continue
            cur = name
            devices[name] = dict(name=name, device_id=None, model=None,
                                 interfaces={}, layout={}, mac=None, slot=None)
            continue
        m = KV.match(line)
        if not m:
            continue
        key, val = m.group(1), m.group(2)
        if cur is None:
            if key in ("version", "workingdir", "udp"):
                header[key] = val
            continue
        if SCALAR.match(key):
            if key == "device_id":
                devices[cur]["device_id"] = int(val)
            elif key in ("x", "y", "z"):
                devices[cur]["layout"][key] = val
            elif key == "bridge_mac":
                devices[cur]["mac"] = val
            elif key.startswith("slot"):
                devices[cur]["slot"] = val
            continue
        parts = val.split()
        if len(parts) == 2 and IFACE.search(key):
            devices[cur]["interfaces"][key] = (parts[0], parts[1])
            links.append((cur, key, parts[0], parts[1]))

    for name in devices:
        devices[name]["bare"] = name.rsplit(None, 1)[-1]
    return dict(header=header, devices=devices, links=links, notes=notes)


def device_ids(path):
    """device_id -> '<model> <name>' (what the console port formula keys on)."""
    return {d["device_id"]: d["name"] for d in read(path)["devices"].values()
            if d["device_id"] is not None}


def ports(path, base=30000):
    """device_id -> console port, for the topology slot that owns `base`."""
    return {did: base + did for did in sorted(device_ids(path))}


def lint(path):
    """Return (topo, problems); problem = (level, subject, why)."""
    topo = read(path)
    devs, links = topo["devices"], topo["links"]
    problems, ids, bare, macs = [], {}, {}, {}

    for name, d in devs.items():
        if d["device_id"] is None:
            problems.append(("E", name, "missing device_id"))
        elif d["device_id"] in ids:
            problems.append(("E", name,
                             f"device_id {d['device_id']} already used by {ids[d['device_id']]}"))
        else:
            ids[d["device_id"]] = name
        if d["bare"] in bare:
            problems.append(("E", name, f"bare name '{d['bare']}' also used by {bare[d['bare']]}"))
        else:
            bare[d["bare"]] = name
        if not d["mac"]:
            problems.append(("W", name, "missing bridge_mac"))
        elif d["mac"] in macs:
            problems.append(("E", name, f"bridge_mac {d['mac']} also on {macs[d['mac']]}"))
        else:
            macs[d["mac"]] = name

    if not topo["header"].get("workingdir"):
        problems.append(("W", "<file>", "no workingdir"))
    vbox_key = topo["header"].get("vbox", "")
    if not vbox_key.lower().startswith("vbox "):
        problems.append(("E", "<header>",
                         f"endpoint section must read '[vbox host:port]', got '[{vbox_key}]'"))

    for src, si, peer, pi in links:
        target = bare.get(peer)
        if target is None:
            problems.append(("E", f"{src} {si}", f"peer name '{peer}' matches no device"))
            continue
        back = devs[target]["interfaces"].get(pi)
        if back is None:
            problems.append(("E", f"{src} {si} -> {peer} {pi}",
                             f"asymmetric: {peer} has no interface {pi}"))
        elif back[0] != src.rsplit(None, 1)[-1] or back[1] != si:
            problems.append(("E", f"{src} {si} -> {peer} {pi}",
                             f"asymmetric: {peer} {pi} points at {back[0]} {back[1]}"))

    for name, d in devs.items():
        if not d["interfaces"]:
            problems.append(("W", name, "no links (isolated device)"))
    return topo, problems


# --------------------------------------------------------------- emit -----

MAC_TEMPLATE = "9a-{0}-{1}-{2}-{4:02x}-00"


def emit(spec, path=None):
    """Render a .net from a plain dict spec — EXPERIMENTAL, unverified.

    `spec` = {name: {"model": "MSR36-20", "id": 1, "links": {intf: "PEER INTF"}}}
    plus optional `vbox`, `workingdir`, `udp`.

    Only the *shape* is proven (the same shape HCL writes back on every project
    load). Whether HCL will **open** a hand-written file has not been tested —
    that requires taking over the running GUI's project, which is not something a
    script should do unasked. Treat the output as a candidate: validate it with
    `lint()`, then load it in HCL yourself.
    """
    vbox = spec.get("vbox", "127.0.0.1:16600")
    working = spec.get("workingdir", "")
    udp = spec.get("udp", 10000)
    # 这些是文件的元数据键，不是设备（`seed` 只用来让 MAC 可复现）
    META = ("vbox", "workingdir", "udp", "seed")
    devices = {k: v for k, v in spec.items() if k not in META}

    # 头部必须是 `[vbox <host>:<port>]` —— 少了 `vbox ` 前缀 HCL 认不出端点
    # （实测：真实文件写的是 `[vbox 127.0.0.1:16600]`）
    if not vbox.lower().startswith("vbox"):
        vbox = f"vbox {vbox}"

    out = ["version = 5.10.3", f"[{vbox}]", f"    workingdir = {working}",
           f"    udp = {udp}", ""]
    import random
    rnd = random.Random(spec.get("seed", 0x5EED))
    for name, d in sorted(devices.items(), key=lambda kv: kv[1].get("id", 0)):
        model = d.get("model", "MSR36-20")
        did = d.get("id")
        out.append(f"    [[{model} {name}]]")
        out.append(f"        device_id = {did}")
        mac = d.get("mac") or MAC_TEMPLATE.format(
            f"{rnd.randrange(256):02x}", f"{rnd.randrange(256):02x}",
            f"{rnd.randrange(256):02x}", did, did)
        out.append(f"        bridge_mac = {mac}")
        out.append(f"        slot0 = {d.get('slot0', 'MSR36 384')}")
        for intf, peer in d.get("links", {}).items():
            out.append(f"        {intf} = {peer}")
        out.append("        x = 0.0")
        out.append("        y = 0.0")
        out.append("        z = 5.0")
        out.append("")
    text = "\n".join(out).rstrip() + "\n"
    if path:
        open(path, "w", encoding="utf-8", newline="\r\n").write(text)
    return text
