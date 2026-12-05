# 平台知识库索引

本目录按**厂商/模拟器**分库。一个平台一套命令、一套端口段、一套坑，互不干扰。

| 平台 | 模拟器 | 控制台 | 设备 | 目录 |
|---|---|---|---|---|
| H3C / Comware V7 | HCL（H3C Cloud Lab） | `127.0.0.1:30001+` | S6850 / S5820V2-54QS-GE / MSR36-20 / WX5540H-HCL / WA6320-HCL | [`h3c/`](./h3c/) |
| 华为 / VRP V200R007 | eNSP | `127.0.0.1:2000+` | AC6605 / AC6005 / AP3030DN / S5700 / AR | [`huawei/`](./huawei/) |

## 判定顺序（拿到拓扑先做这一步）

1. 有 `*.net` 文件、端口 `30001+`、设备是 S68xx/MSR36 → **H3C**
2. 有 `*.topo` 或工程未保存、端口 `2000+`、设备是 AC6605/AP3030DN → **华为**
3. 都没有 → 先 `ensp_topo.py --range 2000-2100` 扫一遍（华为），再 `hcl_ports.py`（H3C）

## 工具对应

| 能力 | H3C（HCL） | 华为（eNSP） |
|---|---|---|
| 拓扑/设备发现 | `net2map.py <lab>.net` / `hcl_ports.py` | **`ensp_topo.py`**（端口扫描或解析 `.topo`） |
| 单条命令 / 语法查询 | `ask.py <port> "…"` | `ask.py <port> --yes "…"`（AC 会弹 `[Y/N]`） |
| 批量下发 + 回读 | `hcl_lab.py plan.json --apply` | 暂无（用 `ask.py` 逐段下发） |
| 验证矩阵 | `verify.py checklist.json` | 暂无（同 H3C 思路，命令不同） |
| 平台坑库 | `h3c/` | `huawei/` |

> 端口段**绝不通用**：`h3c_devices` / `h3c_run` / `hcl_bridge_console` 只认 30001-33999；
> eNSP 上直接用 `ask.py <port>`（telnet 层通用）。
