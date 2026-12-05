"""hclbridge — control HCL (H3C Cloud Lab) without its GUI.

Public API:

    from hclbridge import HCL, topology

    hcl = HCL(net_file=r"D:\\NET\\lab20\\mylab20.net")
    hcl.report()                       # install root, rpc ports, devices, VMs
    hcl.devices()                      # id -> name -> console port -> VM state
    hcl.exec(30001, "display version") # console CLI
    hcl.start_device(3, allow_write=True)
    topology.lint(path)                # offline .net lint
"""
from . import core, control, topology  # noqa: F401
from .control import BridgeError, HCL, VERIFIED  # noqa: F401

__all__ = ["HCL", "BridgeError", "VERIFIED", "core", "control", "topology"]
__version__ = "0.1.0"
