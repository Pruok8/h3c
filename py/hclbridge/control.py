"""HCL control API built only on *verified* commands.

Every command in `VERIFIED` was observed in HCL's own logs with its exact
argument shape, or was confirmed by an arity probe. Anything not in the table is
refused rather than guessed — a wrong guess with the right arity executes.

    VERIFIED shape                      observed
    simware start <device_id> 0         20x in SimwareWrapper.log
    simware stop  <device_id> 0         20x
    simware create_udp <dev> 0 <ifno> <udp> 127.0.0.1 <peer_udp> 1   120x
    simware get_file_list               dispatched by the GUI
    simware export_file                 dispatched by the GUI (arity unproven)

`allow_write=True` is required for anything that is not a query. The result of
every call carries the server-side verdict from the log oracle, so a caller can
tell "it ran" (100) from "it exists but refused" (203) from "no such command" (202).
"""
from __future__ import annotations

import json
import os

from . import core

# module, argument template, arity, evidence
VERIFIED = {
    "start": dict(module="simware", arity=2, args=lambda i: [i, 0],
                  source="observed 20x: simware start <id> 0"),
    "stop": dict(module="simware", arity=2, args=lambda i: [i, 0],
                 source="observed 20x: simware stop <id> 0"),
    "create_udp": dict(module="simware", arity=7,
                       args=lambda dev, ifno, udp, peer_udp, ip="127.0.0.1":
                       [dev, 0, ifno, udp, ip, peer_udp, 1],
                       source="observed 120x: simware create_udp <dev> 0 <ifno> <udp> <ip> <peer_udp> 1"),
    "get_file_list": dict(module="simware", arity=2,
                          source="arity probed in a bound session: 203 -> (0, 2, 2)"),
    "export_file": dict(module="simware", arity=None,
                        source="dispatched 15x by the GUI (arity unproven)"),
    # --- 会话握手（实测自 GUI 自己的流量，见 findings.md F-11/F-12）----------------
    "set_version_path": dict(module="simware", arity=1,
                             args=lambda p: [f'"{p}"'],
                             source='observed 3x: simware set_version_path "D:\\HCL\\version"'),
    "create_topology": dict(module="simware", arity=4,
                            args=lambda topo, path, project, udp:
                            [topo, f'"{path}"', project, udp],
                            source='observed 3x: simware create_topology topo1 "d:\\dsh\\net\\lab20b" mylab20b 10000'
                                   " —— 这一条会把连接绑到工程名，是取得工程上下文的唯一途径"),
    "set_hcl_tcp": dict(module="simware", arity=1,
                        source="observed 3x: simware set_hcl_tcp 18600"),
    "set_hcl_normal_close": dict(module="simware", arity=1,
                                 source="observed 4x: simware set_hcl_normal_close True"),
}

QUERY = {"get_file_list"}
# 只是把连接绑上工程、本身不改实验状态；但仍归入"需要显式目标"的一类
HANDSHAKE = {"set_version_path", "create_topology", "set_hcl_tcp", "set_hcl_normal_close"}
BINDING = "create_topology"


class BridgeError(RuntimeError):
    pass


class HCL:
    """No-GUI control of one HCL instance.

    `write_policy` decides what happens when a caller asks for a state-changing
    command without `allow_write=True`:

      "refuse"   (default) raise BridgeError — right for a human at a CLI, who
                 should be told off rather than half-served;
      "dry-run"  return the exact command that *would* be sent and send nothing —
                 right for a plugin/tool layer that wants to show a plan.

    Unverified commands raise in both modes: guessing an argument shape is not a
    policy question, it is how you accidentally start someone's VMs.
    """

    def __init__(self, home=None, net_file=None, wrapper_port=16600,
                 dry_run=False, write_policy="refuse"):
        self.home = core.hcl_home(home)
        if not self.home:
            raise BridgeError("HCL install root not found (set HCL_HOME)")
        self.net_file = net_file
        self.wrapper_port = wrapper_port
        self.dry_run = dry_run
        self.write_policy = write_policy

    # ---------------------------------------------------------------- reads --

    def devices(self, base=None):
        """Merged device view: .net identity + VBox state + live console port.

        0.10.0: `base` (拓扑槽位基址，例如 30000/31000) 由 JS 侧的端口证据链
        （hcl-discover：netstat 实测 > 推算）传进来；没有活控制台时用它补出
        「这台设备**应该**在哪个端口」，并在 `port_source` 里写明来源。
        """
        vms = {v["device_id"]: v for v in core.device_vms()}
        consoles = {}
        for port, base_, did, name in core.console_map():
            consoles[did] = (port, name)
        rows = []
        if self.net_file and os.path.exists(self.net_file):
            from . import topology
            ids = topology.device_ids(self.net_file)
        else:
            ids = {}
        try:
            base_num = int(base) if base is not None else None
        except (TypeError, ValueError):
            base_num = None
        for did in sorted(set(ids) | set(vms)):
            vm = vms.get(did, {})
            con = consoles.get(did)
            if con is not None:
                console_port, port_source = con[0], "live"
            elif base_num:
                console_port, port_source = base_num + did, "base"
            else:
                console_port = vm.get("console")
                port_source = "vm" if console_port else "none"
            rows.append(dict(
                device_id=did,
                name=ids.get(did) or (vm.get("vm")),
                console_port=console_port,
                port_source=port_source,
                console_live=bool(con),
                sysname=con[1] if con else None,
                vm=vm.get("vm"),
                vm_state=vm.get("state"),
                serial_file=vm.get("serial"),
            ))
        return rows

    def live_ports(self):
        return core.live_ports()

    def observed(self):
        return core.observed_commands(self.home)

    # ------------------------------------------------------------- sessions --

    def session(self, bind=None, port=None, timeout=10.0):
        """Open a session, optionally running the GUI's binding handshake.

        `bind` (all four required — they are the four arguments of
        `simware create_topology`, measured from the GUI's own traffic)::

            dict(topo="topo1", path=r"d:\\dsh\\net\\lab20b",
                 project="mylab20b", udp=10000)

        **Why binding is a separate, explicit act.** `create_topology` logs
        `tryCleanLeftVMs` server-side. Re-registering a topology that is *already
        running* may clean up VMs belonging to it, and there is no evidence yet
        that it is safe. So nothing here binds implicitly: you name the topology
        you want, and the safe default is a throwaway one.

        Project-scoped commands (`simware start/stop/get_file_list/…`) answer 228
        on an unbound session; only handshake and `simwarewrapper *` commands work
        unbound.
        """
        s = core.Session(port or self.wrapper_port, timeout=timeout)
        if not bind:
            return s
        need = {"topo", "path", "project", "udp"}
        missing = need - set(bind)
        if missing:
            s.close()
            raise BridgeError(f"bind needs {sorted(need)}; missing {sorted(missing)}")
        s.send("simware", "set_version_path", f'"{os.path.join(self.home, "version")}"')
        r = s.send("simware", "create_topology", bind["topo"],
                   f'"{bind["path"]}"', bind["project"], bind["udp"])
        bound = s.bound_as(r)
        if bound != bind["project"]:
            s.close()
            raise BridgeError(
                f"binding failed: server bound the session to {bound!r}, "
                f"expected {bind['project']!r} (see the wrapper log)")
        return s

    def arity(self, module, commands, allow_probe=True, allow_mutating=False, bind=None):
        if not allow_probe:
            return {c: dict(arity=None, reason="probe disabled") for c in commands}
        port = self._pick(module)
        if bind:
            with self.session(bind=bind) as s:
                return core.discover_arity(module, port, list(commands),
                                           home=self.home, session=s,
                                           allow_mutating=allow_mutating)
        return core.discover_arity(module, port, list(commands), home=self.home,
                                   allow_mutating=allow_mutating)

    # --------------------------------------------------------------- writes --

    def _pick(self, module):
        """Which listener serves this module — learned from the logs, not assumed.

        A module can be served by a different process than you expect, and the
        command tables differ per process: the same wire shape that answers on
        18600 can be dropped on 16600. So route by evidence: count how many times
        each listener actually *dispatched* that module.
        """
        table = core.module_ports(self.home)
        ports = table.get(module) or {}
        if ports:
            return max(ports.items(), key=lambda kv: kv[1])[0]
        # nothing observed yet: pick the listener the module plausibly belongs to
        for port, mods in ((18600, ("simwareHCL",)),
                           (16600, ("simware", "simwarewrapper", "simwareremote")),
                           (16500, ("simwaremulticc",))):
            if module in mods:
                return port
        return self.wrapper_port

    def bindings(self):
        """project -> topoN as the wrapper last printed it (read-only side channel)."""
        return core.topology_bindings(self.home)

    def call(self, command, *args, allow_write=False, timeout=30.0, msgno="1"):
        spec = VERIFIED.get(command)
        if not spec:
            raise BridgeError(
                f"'{command}' is not a verified command; refusing to guess "
                f"(guessing an argument shape runs it). Known: {sorted(VERIFIED)}")
        module = spec["module"]
        tokens = [msgno, module, command] + [str(a) for a in args]
        wanted_write = command not in QUERY

        if wanted_write and not allow_write:
            if self.write_policy == "dry-run":
                return dict(dry_run=True, would_send=" ".join(tokens),
                            evidence=spec["source"],
                            note="write_policy=dry-run; nothing was sent")
            raise BridgeError(
                f"'{command}' changes state; pass allow_write=True "
                f"(evidence: {spec['source']})")
        if wanted_write and self.dry_run:
            return dict(dry_run=True, would_send=" ".join(tokens),
                        evidence=spec["source"],
                        note="dry_run=True; nothing was sent")
        port = self._pick(module)
        r = core.probe(port, module, command, [str(a) for a in args],
                       settle=0.4, home=self.home)
        return dict(port=port, sent=" ".join(tokens), verdict=r["verdict"],
                    parameters=r["parameters"], dispatched=r["dispatched"],
                    acted=r["verdict"] == "100",
                    meaning=core.CODES.get(r["verdict"], ""))

    def start_device(self, device_id, allow_write=False, **kw):
        return self.call("start", *VERIFIED["start"]["args"](int(device_id)),
                         allow_write=allow_write, **kw)

    def stop_device(self, device_id, allow_write=False, **kw):
        return self.call("stop", *VERIFIED["stop"]["args"](int(device_id)),
                         allow_write=allow_write, **kw)

    def file_list(self, **kw):
        """Query-shaped: safe to call without allow_write."""
        return self.call("get_file_list", **kw)

    # -------------------------------------------------------------- console --

    def exec(self, port, command, timeout=10.0):
        banner, out = core.console(port, command, timeout=timeout)
        return dict(banner=banner.decode("utf-8", "replace"),
                    output=out.decode("utf-8", "replace"))

    def report(self):
        """One-call overview. Keep this the single source for both the CLI and
        bridge_api, so they can never disagree about the shape of 'status'."""
        devs = self.devices()
        return dict(home=self.home, net_file=self.net_file,
                    rpc_ports=self.live_ports(),
                    module_ports=core.module_ports(self.home),
                    bindings=core.topology_bindings(self.home)[-3:],
                    devices=devs,
                    device_count=len(devs),
                    console_live=sum(1 for d in devs if d["console_live"]),
                    vm_running=sum(1 for d in devs if d["vm_state"] == "running"),
                    vms=core.device_vms())
