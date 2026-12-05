"""按规格重建一个 HCL 工程 —— 全程走 RPC，不点 GUI。

每一个命令形态都不是猜的，而是从 GUI 自己在 wrapper 日志里留下的调用里抄的
（见 references/findings.md F-18）：

    create       arity 15
      simware create <name> <id> 0 2100 <mem> 600 "<ifaces>" <udp> <mac> <vmdk> 1 0
      "<ifaces>" 形如 {0:(3,'GE_0/0'),1:(3,'GE_0/1'),…}，**键就是接口名尾号**
    delete       arity 2    simware delete <id> 0
    start/stop   arity 2    simware start|stop <id> 0
    create_udp   arity 7    simware create_udp <dev> 0 <ifno> <udp> 127.0.0.1 <peer_udp> 1
    export_file  arity 5    simware export_file <dev> 0 <guest-path> <len> <host-path>
    normal_close arity 1    simware normal_close True|False

创建一台设备的三个"型号参数"（内存 / 磁盘镜像 / 接口表）也来自同一批实测调用，
所以同一型号的设备在别的工程里能一模一样地再造出来。
"""
from __future__ import annotations

import random
import re

# 接口类型编号（来自 deviceInfo.ini 的 PHY_PORT_VALUE，与实测 create 调用一致）
PHY_GE, PHY_XGE, PHY_FGE, PHY_SER, PHY_MGE = 3, 4, 5, 56, 1


def _s68xx_ifaces():
    m = {0: (PHY_MGE, "M-GE_0/0")}
    for i in range(1, 49):
        m[i] = (PHY_GE, f"GE_0/{i}")
    for i in range(49, 53):
        m[i] = (PHY_XGE, f"XGE_0/{i}")
    m[53] = (PHY_FGE, "FGE_0/53")
    m[54] = (PHY_FGE, "FGE_0/54")
    return m


def _msr36_ifaces():
    return {
        0: (PHY_GE, "GE_0/0"), 1: (PHY_GE, "GE_0/1"), 2: (PHY_GE, "GE_0/2"),
        3: (PHY_SER, "Ser_1/0"), 4: (PHY_SER, "Ser_2/0"),
        5: (PHY_SER, "Ser_3/0"), 6: (PHY_SER, "Ser_4/0"),
        7: (PHY_GE, "GE_5/0"), 8: (PHY_GE, "GE_5/1"),
        9: (PHY_GE, "GE_6/0"), 10: (PHY_GE, "GE_6/1"),
    }


# 型号 -> 创建参数。内存与磁盘镜像取自实测 create 调用。
MODEL_PROFILES = {
    "MSR36-20": dict(mem=384, vmdk="msr36_b75.vmdk", ifaces=_msr36_ifaces(),
                     slot="MSR36 384"),
    "S6850": dict(mem=512, vmdk="s6850_b70.vmdk", ifaces=_s68xx_ifaces(),
                  slot="S5800 512"),
    "S5820V2-54QS-GE": dict(mem=512, vmdk="s5800_b75.vmdk", ifaces=_s68xx_ifaces(),
                            slot="S5800 512"),
}


def iface_map_string(model: str) -> str:
    """生成与 GUI 完全相同形式的接口表字符串。"""
    prof = MODEL_PROFILES[model]
    items = ",".join(f"{k}:({t},'{n}')" for k, (t, n) in sorted(prof["ifaces"].items()))
    return "{" + items + "}"


def ifno_of(model: str, iface: str):
    """接口名 -> ifno。实测规律：ifno 就是接口名尾号，这里按表查更稳。"""
    for k, (t, n) in MODEL_PROFILES[model]["ifaces"].items():
        if n == iface:
            return k
    m = re.search(r"(\d+)$", iface)
    return int(m.group(1)) if m else None


def make_mac(device_id: int, rnd: random.Random) -> str:
    """实测形式：`9a-XX-XX-XX-<id:02x>-00`。"""
    return (f"9a-{rnd.randrange(256):02x}-{rnd.randrange(256):02x}-"
            f"{rnd.randrange(256):02x}-{device_id:02x}-00")


def spec_from(path: str) -> dict:
    """把已有工程的设备/连线结构克隆成一份建站规格。"""
    from . import topology

    topo = topology.read(path)
    devs = {}
    for sec, d in topo["devices"].items():
        model = sec.rsplit(" ", 1)[0]
        name = d["bare"]
        if model not in MODEL_PROFILES:
            raise ValueError(f"no profile for model '{model}' (device {name})")
        devs[name] = dict(model=model, id=d["device_id"],
                          mac=d["mac"], links={})
    for src, si, peer, pi in topo["links"]:
        s = devs.get(src.rsplit(" ", 1)[-1])
        if s is not None:
            s["links"][si] = [peer, pi]
    return dict(devices=devs, source=path)


def plan(spec: dict, udp_base=20000, link_udp_base=21000):
    """把规格编译成待发命令序列（纯计算，不联网），便于先审后发。"""
    devs = spec["devices"]
    calls = []
    for name, d in sorted(devs.items(), key=lambda kv: kv[1]["id"]):
        prof = MODEL_PROFILES[d["model"]]
        calls.append(dict(step="create", device=name, id=d["id"],
                          tokens=["simware", "create", name, str(d["id"]), "0", "2100",
                                  str(prof["mem"]), "600", iface_map_string(d["model"]),
                                  str(udp_base + d["id"]), d["mac"], prof["vmdk"],
                                  "1", "0"]))
    seen, udp = set(), link_udp_base
    for name, d in sorted(devs.items(), key=lambda kv: kv[1]["id"]):
        for intf, (peer, peer_intf) in sorted(d["links"].items()):
            key = tuple(sorted([f"{name}:{intf}", f"{peer}:{peer_intf}"]))
            if key in seen:
                continue
            seen.add(key)
            if peer not in devs:
                continue
            a = ifno_of(d["model"], intf)
            b = ifno_of(devs[peer]["model"], peer_intf)
            calls.append(dict(step="link", device=name, id=d["id"], intf=intf,
                              peer=peer, peer_intf=peer_intf,
                              tokens=["simware", "create_udp", str(d["id"]), "0",
                                      str(a), str(udp), "127.0.0.1", str(udp + 1), "1"]))
            calls.append(dict(step="link", device=peer, id=devs[peer]["id"],
                              intf=peer_intf, peer=name, peer_intf=intf,
                              tokens=["simware", "create_udp", str(devs[peer]["id"]), "0",
                                      str(b), str(udp + 1), "127.0.0.1", str(udp), "1"]))
            udp += 2
    return calls


def provision(hcl, spec, bind, calls=None, start=False, on_step=None, stop_on_error=True,
              skip_ids=()):
    """执行建站计划。

    `bind` 是 create_topology 的四个参数（topo/path/project/udp）—— 必须先绑定，
    否则每条工程相关命令都只会回 228。

    **成功码是 100 或 101**：`create` 实测回 `101` 并带回设备自己的控制台管道名
    （`('\\\\.\\pipe\\topo2-device1', False)`），只认 100 会把它当成失败。

    失败即停：把那条命令与服务端判定原样抛出来，不继续往下堆 —— 半成品工程比失败更难收拾。
    """
    calls = calls if calls is not None else plan(spec)
    OK = ("100", "101")
    done, failed = [], None
    with hcl.session(bind=bind) as s:
        for i, c in enumerate(calls, 1):
            if c.get("id") in skip_ids:
                continue
            r = s.send(*c["tokens"])
            code = r.get("status")
            rec = dict(index=i, step=c["step"], device=c.get("device"), id=c.get("id"),
                       intf=c.get("intf"), sent=r["sent"], code=code,
                       body=r.get("body", "")[:160])
            done.append(rec)
            if on_step:
                on_step(rec)
            if code not in OK:
                failed = rec
                if stop_on_error:
                    break
        if failed is None and start:
            ids = sorted(d["id"] for d in spec["devices"].values() if d["id"] not in skip_ids)
            for did in ids:
                r = s.send("simware", "start", did, 0)
                rec = dict(index=len(done) + 1, step="start", device=str(did), id=did,
                           sent=r["sent"], code=r.get("status"),
                           body=r.get("body", "")[:160])
                done.append(rec)
                if on_step:
                    on_step(rec)
                if rec["code"] not in OK and stop_on_error:
                    failed = rec
                    break
    return dict(ok=failed is None, failed=failed, steps=done,
                created=sum(1 for d in done if d["step"] == "create" and d["code"] in OK),
                linked=sum(1 for d in done if d["step"] == "link" and d["code"] in OK),
                started=sum(1 for d in done if d["step"] == "start" and d["code"] in OK))
