# dsh-h3clab

> 版本 **0.10.0**。[CHANGELOG](./CHANGELOG.md)

DeepSeek Harness (DSH) 的 **H3C 实验自动化工具桥**：一个插件包提供 **24 个 DSH 原生工具**
和浏览器里的 **H3CLab 面板**：

| 工具族 | 数量 | 底层 | 干什么 |
|---|---|---|---|
| `h3c_*` | 13 | stdio MCP → `scripts/server.py` | 设备侧：配置下发、校验、记忆、报告 |
| `hcl_bridge_*` | 11 | 一次性 `python py/bridge_api.py` | HCL 控制面：端口推算、设备/VM 状态、RPC 探测、`.net` 体检 |

> **0.10.0 起 `dsh-hclbridge` 已并入本包**：只安装 `dsh-h3clab` 一个插件就够了，
> 不要再单独安装 `dsh-hclbridge`（同时装会出现 11 个同名工具）。

本包**不实现任何设备驱动**——telnet 控制台、Comware 提示符处理、拓扑解析、记忆检索
全部由 MCP 服务器（`scripts/server.py`）负责；HCL 控制面逻辑在 `py/hclbridge/`。
插件只负责启动/握手/转发/错误转译，以及**把配置变成服务器能读的 JSON**。

- 包类型：DSH Profile Bundle（`package.json` 里声明 `dsh.bundle.patch`）。
- 运行时依赖：只有 Node 内置模块；`@deepseek-ai/*` 为 peerDependencies（由 DSH 宿主提供）。
- 参考实现：`dsh-doc`（包元数据、patch、`defineTool` 用法照抄其形状）。

## 架构

```
DSH / Cordis
└── dsh-h3clab (lib/index.js: export name / inject=['tools'] / apply(ctx, config))
    ├── lib/config.js           桥接层 + 实验层 + HCL 控制面层的配置解析与校验
    │   └── writeServerConfig() 实验层 -> <DSH_HOME>/h3clab/server-config.json（内容不变不重写）
    ├── McpStdioClient          一个长生命周期实例，首次调用时懒启动
    │   └── spawn(pythonCommand, [serverPath], { stdio: ['pipe','pipe','pipe'],
    │             env: {...process.env, H3C_MCP_CONFIG: <上一步的 JSON>, PYTHONUTF8: '1'} })
    │        · JSON-RPC over stdio，**一行一个 JSON**（不做 Content-Length 分帧）
    │        · initialize -> notifications/initialized -> tools/call
    │        · stdout 只解析 JSON；stderr 转发到日志，并保留最后 20 行
    │          附在启动失败/子进程退出的错误里（不然只看到一句"退出 code=2"）
    │        · 超时/取消/子进程退出 -> kill + 让在途请求可读失败 -> 下次调用重新 spawn+握手
    │        · **单飞派发**：同一时刻只有一条请求真的写进 python（server.py 本身单线程串行）；
    │          排队请求超时只失败自己、**不会 kill 共享子进程**（0.10.0 修，旧版会打断别人的真下发）
    ├── 13 × defineTool(h3c_*)
    ├── lib/hcl-discover.js      HCL 工程探测（异步 execFile，不阻塞事件循环；显式 ports 时跳过）
    └── lib/hclbridge/          HCL 控制面（原 dsh-hclbridge，0.10.0 并入）
        ├── index.js            registerHclBridgeTools()：缺 api / 定义抛错时只告警、不拖累 h3c_*
        ├── run.js              spawn(python, ['py/bridge_api.py', tool, json]) 一次性调用
        ├── ports.js            ★ 端口**唯一证据链**（JS 解析 .net + netstat 实测；h3c_* 共用）
        ├── daemon.js           ★ 常驻 hclbridged 的客户端（绑定会话；start/stop 真下发）
        └── 11 × defineTool(hcl_bridge_*)
                                 · 只读工具（status/devices/ports/lint/bindings/observed/arity/probe）
                                 · 写工具（console/device_start/device_stop）**默认 dry-run**；
                                   start/stop 真下发需 `allow_write` + `allow_bind`（走常驻 daemon）
```

**配置只有一条通路**：插件 config → `server-config.json` → 环境变量 `H3C_MCP_CONFIG`
→ `server.py` 的 `load_config()`。不需要再手工维护 `h3c_lab_mcp.json`（但仍兼容）。
HCL 控制面那 11 个工具不经过这条通路：它们直接读插件 config（共享 `pythonCommand` 与 `netFile`）。

## 目录

```
dsh-h3clab/
  package.json             name/version/type=module/main + dsh.bundle.patch + dsh.client + peerDependencies
  cordis.patch.yml         - insert: [ - id/name: dsh-h3clab / config: {...} ]（含全部配置项注释）
  lib/index.js             Cordis host 入口：name / inject / apply / writeServerConfig / settings 覆盖
  lib/config.js            Config(schemastery) + resolveConfig + buildServerConfig（含 HCL 控制面层配置）
  lib/panel.js             ★ 面板 host 侧：/h3clab/api 路由（把面板动作转成 ctx.tools.execute）
  lib/client.js            ★ 面板 client 半边：手写 lazy-CJS bundle，注册进 settings.section；
                           中央面板是可配置的实验看板（阶段时间线/需求矩阵/分层图/限制）
  lib/mcp-client.js        ★ stdio MCP 客户端（换行 JSON-RPC、握手、超时、懒重启、**单飞派发队列**、stderr 留痕、脚本变更重载）
  lib/tools.js             13 个 h3c_* 工具定义 + DSH 名 -> MCP 名映射
  lib/hclbridge/           ★ HCL 控制面（0.10.0 从 dsh-hclbridge 并入）
    index.js               注册 11 个 hcl_bridge_* 工具；缺 api/定义抛错时只告警、不拖累 h3c_*
    run.js                 一次性 `python py/bridge_api.py <tool> <json>`：UTF-8、超时、AbortSignal
    tools.js               11 个工具定义（真 defineTool：output/presentCall/timeoutMs；失败抛错）
    ports.js               ★ 端口唯一证据链（JS 解析 .net + netstat 实测基址 + 槽位候选）
    daemon.js              ★ 常驻 hclbridged 客户端（握手 / 一行 JSON 请求 / 懒启动 / 卸载清理）
  lib/hcl-discover.js      ★ HCL 工程/控制台端口自动发现（**异步**窗口标题 + netstat；分层置信度 + 连错工程反验）
  lib/port-lock.js         ★ 控制台 per-port 进程内互斥锁（同端口串行、等锁超时给可读错误）
  lib/platform-notes.js    ★ 内置已知平台回显常量（O_INTRA / display vrrp / undo 不带编号 / M-LAG / IRF）
  py/bridge_api.py         HCL 控制面的一次性 JSON 入口（原 dsh-hclbridge）
  py/hclbridged.py         ★ 常驻 daemon 入口：绑定一次工程，之后 TCP 一行一 JSON 收命令
  py/hclbridge/daemon.py   ★ daemon 的库（bind 推导 / 协议处理 / idle 退出 / 只走 VERIFIED 命令）
  py/cli.py                HCL 控制面的命令行入口（status/devices/lint/ports…，调试用）
  py/hclbridge/            HCL 逆向出来的 RPC 总线 / 日志判定 / 拓扑解析 / 安全写策略
  scripts/server.py        随包发布的 MCP 服务器快照（node scripts/sync-all.mjs 生成）
  scripts/hcldrv.py        server.py 依赖的控制台驱动（同上）
  scripts/sync-all.mjs     ★ 三副本同步 + 一致性校验（--check）
  scripts/sync-server.mjs  只同步 server.py 的旧脚本（已废弃，转发给 sync-all）
  scripts/probe-server.ps1 真实服务器协议冒烟探针（Windows）
  test/mock-mcp-server.mjs 自测用 mock MCP 服务器（真实子进程 + stdio）
  test/mock-protocol.mjs   mock 的协议实现（与内存流 child 共用）
  test/in-process-child.mjs 受限沙箱下的内存流 child（自测回退传输）
  test/fixtures/lab.net    hcl_topology 探针用的最小 .net 拓扑
  test/fixtures/hclbridge.net  HCL 控制面 lint/ports 用的最小 .net 拓扑（格式完整）
  test/hclbridge_selftest.py  HCL 控制面离线自测（56 项，不需要 HCL）
  test/hclbridged_selftest.py 常驻 hclbridged 离线自测（87 项：bind 解析 / 协议 / TCP / idle）
  test/hclbridge-smoke.mjs    HCL 控制面冒烟（真加载 + 真跑只读工具）
  test/hclbridge-integration.test.mjs 集成验收（真 defineTool + 假 run，31 项，不 spawn python）
  test/hclbridge-daemon.test.mjs 常驻 daemon 的 JS 客户端离线测试（12 项，注入假 spawn/connect）
  test/mcp-client-queue.test.mjs 单飞派发/排队超时不误杀子进程（6 项，真 spawn mock）
  test/panel-host.test.mjs   面板 host 路由测试（假 req/res，含安全边界）
  test/panel-client.test.mjs 面板 client 半边测试（假 ModuleLoader + 假 React）
  test/hcl-discover.test.mjs 端口自动发现测试（假 runner，不碰真机）
  test/port-lock.test.mjs    互斥锁测试（串行/超时/取消/半途失败要还锁）
  test/platform-notes.test.mjs 平台回显常量测试（含断言正则不会“永远通过”）
  references/platform-echo.md 已知平台回显特性（带证据来源，写断言前先读）
  references/hclbridge-findings.md HCL 逆向的逐条证据（F-1…F-20，原 dsh-hclbridge）
  selftest.mjs             插件自测（120 项断言）
```

MCP 服务器的**真源**在同一个 git 仓库的 `mcp-server\` 目录（2026-09-30 从
`D:\DSH\NET\h3c-lab-mcp` 迁入，为的是让 `server.py` 也有版本历史），含 `server.py` 与
`test_config.py`（配置层回归，44 项）、`test_session.py`（视图状态机，28 项）、
`selftest.py`、`mockdev.py`。

## 24 个工具（13 个 `h3c_*` + 11 个 `hcl_bridge_*`）

| 工具族 | 底层 | 能力 | 安全默认 |
|---|---|---|---|
| 13 × `h3c_*` | stdio MCP → `scripts/server.py` | 设备配置/校验/记忆/报告 | 只有 `h3c_apply_plan` 改设备，且默认 dry-run |
| 11 × `hcl_bridge_*` | 一次性 `python py/bridge_api.py` | HCL 的端口/设备/VM/RPC 证据/`.net` 体检 | 写操作默认 dry-run；`probe(带 args)`/`arity(include_mutating)`/`console` 需显式 `allow_write` |

### 13 个 `h3c_*`（设备侧）

| DSH 工具 | 参数 | 副作用 | MCP 原名 |
|---|---|---|---|
| `h3c_devices` | `ports?`(int[])、**`project?`**(string，HCL 工程名，可写 `mylab20#3` 取第 3 台；配了 `netFile` 时会自动按工程路径匹配)、`model?`(bool,默认true)、`prompt_timeout?`(秒,默认25)、`workers?`(1-10,默认10) | 只读 | `hcl_list_devices` |
| `h3c_topology` | `net_file?`(string) | 只读 | `hcl_topology` |
| `h3c_run` | `port`、`command`、`timeout?`(秒,默认20)、`max_chars?`(默认4000,**截断部分落盘**) | 只读 | `hcl_run_command` |
| `h3c_facts` | `port`、`timeout?`(秒,默认30) | 只读 | `hcl_get_facts` |
| `h3c_verify` | `checklist_json`(**文件路径**)、`only?`、`timeout?`(秒,默认15)、`workers?`(1-8,默认8,**跨设备并发**) | 只读 | `hcl_verify` |
| `h3c_link_watch` | `links`(必填数组)、`timeout?`(秒,默认25) | 只读 | `hcl_link_watch` |
| `h3c_memory_search` | `keywords`、`any?`、`max?`(默认5)、`max_lines?`(默认20) | 只读 | `hcl_search_memory` |
| `h3c_apply_plan` | `plan_json`(**文件路径**)、`only?`、`save?`、`dry_run?`(**默认 true**)、`timeout?`(秒,默认60)、`workers?`(1-5)、`echo_commands?`(默认 **false**，预演不全量回显)、`verify_changed?`(默认 false，下发前后回读 current-configuration 做 diff，报"命令没生效"/"改了没保存")、`allow_destructive?`(默认 **false**，reboot/reset/format 一律拒绝) | **改设备配置** | `hcl_apply_plan` |
| `h3c_doctor` | `ports?`、`net_file?`、`probe?`(默认true)、`prompt_timeout?`(默认8)、`workers?` | 只读 | `hcl_doctor` |
| `h3c_cfgdiff` | `action`(snapshot/diff/list,默认diff)、`port?`(单台)、`ports?`+`names?`(**批量并发**)、`against?`、`timeout?`、`max_chars?`、`workers?`(1-8,默认8)、`max_lines?`(每台默认200)、`detail?`(auto/summary/changed/full)、`grep?`(正则过滤改动行) | 设备只读；本地写快照 | `hcl_cfgdiff` |
| `h3c_lab_state` | `action`(get/set/merge/delete/history)、`path?`、`data?`、`key?`、`note?` | 写本地状态文件 | `hcl_lab_state` |
| `h3c_report` | `title?`、`out?`、`sections?`、`net_file?`、`ports?`、`links?`、`checklist_json?`、`only?`、`state?`、`model?`、`prompt_timeout?`、`timeout?`、`inline?`(默认false)、`preview_lines?`(默认40) | 设备只读；本地写报告 | `hcl_report` |
| `h3c_memory_write` | `kind`(case/gotcha)、`title`、`body`、`id?`、`date?`、`tags?`、`one_line?`、`section?`、`file?`、`dry_run?`(**默认 true**) | **写记忆库** | `hcl_memory_write` |

**只有 `h3c_apply_plan` 会改设备配置。** 另外两个写工具只碰本地文件，且其中
`h3c_memory_write` 默认 `dry_run=true`（和 `h3c_apply_plan` 同一个安全口径）：

- `h3c_apply_plan` 的描述里写明"默认 dry_run 只预演"；`execute` 把缺省的 `dry_run` 归一为
  `true`，**只有显式 `dry_run: false` 才真下发**。
- `h3c_memory_write` 同理：默认只打印"将要追加什么"；真写必须 `dry_run: false`，
  且写入前会把原文件备份成 `<文件>.bak-<时间戳>`。

### 新工具解决什么

- **`h3c_doctor`** —— "为什么连不上 / 为什么改了没生效"一条命令定位：配置到底来自哪个文件、
  端口是怎么定的（配置 / 拓扑推导 / 兜底）、拓扑能不能解析、记忆库与证据/状态目录在不在、
  哪些控制台可达。实测输出见下面「实测结果」。
- **`h3c_cfgdiff`** —— 下发前后对比：`snapshot` 存一份 `display current-configuration` 基线，
  `diff` 与基线做逐行统一 diff。这是"我到底改动了什么"的唯一可信来源。
- **`h3c_lab_state`** —— 跨调用记住进度（做到第几步、哪台设备还没配），每次写入自动备份。
- **`h3c_report`** —— 把拓扑 / 设备可达性 / 链路 / 验证矩阵 / lab 状态汇成一份 Markdown 报告。
- **`h3c_memory_write`** —— 把这次踩的坑写回 `cases.md` / `gotchas.md`（自动分配 `C-00N`、
  自动往索引表插一行），形成"查记忆 → 解决 → 写回记忆"的闭环。

实现约定：

- 参数 schema 用 `@deepseek-ai/dsh-tools` 的 schema DSL 写（`required: true`、`items`、
  `enum`、`oneOf`、`default`…），输出统一为 `{ text: string }`，`output.render` 渲染成 text 块。
- 每个工具 `execute` 都有 try/catch，任何异常都转成 `h3c_xxx 调用失败：…` 的可读失败。
- 参数是**静态声明**：改动 `server.py` 的参数时必须同步 `lib/tools.js`
  （selftest 里有一条断言专门盯这个——13 个工具的参数名逐个核对，漏了就红）。

### 11 个 `hcl_bridge_*`（HCL 控制面，0.10.0 并入）

原独立插件 `dsh-hclbridge`，现在收进本包。它们**不走 MCP**：每次调用起一个
`python py/bridge_api.py <tool> <json>`，跑完即退（不留连接/僵尸/锁）。

| 工具 | 类型 | 参数要点 | 干什么 |
|---|---|---|---|
| `hcl_bridge_status` | read | `net_file?` | 安装根、活着的 RPC 端口、模块→进程、工程绑定、设备与 VM 总览 |
| `hcl_bridge_devices` | read | `net_file?` | device_id → 名称 → 控制台端口 → 是否连得上 → VM 状态 |
| `hcl_bridge_ports` | read | `net_file?`、`project?`、`bases?` | **端口唯一证据链**：JS 解析 .net + netstat 实测基址（不再调 python） |
| `hcl_bridge_lint` | read | `net_file?` / `net_files?` | `.net` 体检：id 重复/缺失、裸名冲突、链路不对称、MAC 重复…… |
| `hcl_bridge_bindings` | read | — | 工程 → topo 槽位（避免"连到别的工程的设备上"） |
| `hcl_bridge_observed` | read | — | HCL 自己派发过的命令清单（模块→命令→次数） |
| `hcl_bridge_arity` | read | `module`、`include_mutating?`、`allow_write?` | **安全**探参数个数（不带参数发命令，服务端在参数校验处拒绝） |
| `hcl_bridge_probe` | read | `module`、`command`、`args?`、`allow_write?` | 发一条 RPC 命令并读回服务端判定（默认不带参数） |
| `hcl_bridge_console` | execute | `port`(30001-33999)、`command`、`timeout?`、`allow_write?` | 在控制台端口跑一条 CLI 命令 |
| `hcl_bridge_device_start` | execute | `device_id`、`allow_write?`、`allow_bind?` | 启动设备；dry-run 只要 `allow_write`，真下发还要 `allow_bind`（常驻绑定会话） |
| `hcl_bridge_device_stop` | execute | `device_id`、`allow_write?`、`allow_bind?` | 停止设备；同上 |

**安全模型（与 `h3c_*` 对齐后的样子）：**

1. **写操作默认 dry-run**。`device_start/stop` 不带 `allow_write` 只回显
   `1 simware start <id> 0` 这样的确切命令**和它的证据来源**，不发出去。
2. **真下发需要第二道同意 `allow_bind`**：一次性 python 进程没有工程会话（`create_topology`
   握手），只会回 228。真下发改由**常驻 hclbridged** 在绑定会话上下发；而绑定会重新注册
   工程，服务端可能清理该工程的遗留 VM（未完全验证），所以必须显式 `allow_bind: true`。
3. **只发被验证过的命令**。命令表（`py/hclbridge/control.py` 的 `VERIFIED`）里每条都
   标明来源；daemon 的 `send` 也只接受表内命令并要求 `allow_write` —— 表外命令一律拒绝。
4. **`probe` 带 `args` 必须显式 `allow_write`**：不带 args 时服务端在参数校验处拒绝
   （安全）；带上 args 就可能真的执行（服务端 100）。
5. **`arity include_mutating` 也必须 `allow_write`**：它依赖「参数校验先于执行」
   这一**假设**（只在一条命令上观测到），不是证明。
6. **`console` 只放行 30001-33999 的 HCL 控制台端口**，且 `display/show/ping/...`
   之外的疑似改状态命令需要 `allow_write=true`。
7. **失败绝不伪装成功**：`ok:false`、或服务端判定没执行（`acted:false`，例如 228）时，
   工具**抛错**。

**已知边界（诚实版）：**

- **`hclbridged` 的绑定路径尚未在真机验证**（本机开发时 HCL 未运行）：代码能启动、协议与
  离线测试通过，但「真实 `create_topology` 绑定已打开工程 + bound_as 校验 + start 回 100」
  需要你在有 HCL 的机器上验一次。绑定失败会以可读错误返回（含服务端实际绑到了什么）。
- **绑定有风险**：`create_topology` 会 `tryCleanLeftVMs`，重注册一个**已在运行**的工程可能
  清理它的遗留 VM（findings 里标为未实测）。所以真下发要 `allow_write` + `allow_bind` 两道同意；
  不确定时用 HCL GUI 启动设备。
- 建设备/连线能力仍**没有**以工具形式暴露（`provision.py` / `cli.py` 留给脚本）。
- **端口证据链已统一**：`hcl_bridge_ports` 与 `h3c_devices` 现在共用 JS 的
  `hcl-discover`（netstat 实测 > 30000+id 推算），`hcl_bridge_devices` 也接收同一个
  base 并在 `port_source` 标注 `live` / `base` / `vm` / `none`。python 侧只保留 `lint`（结构体检）
  与 `devices`（控制台连测）。**端口以 netstat 实测为准**，槽位 ports 只是候选。

### HCL 工程端口自动发现（**别硬编码 `30000+id`**）

HCL **每个工程窗口分配一个不同的端口基址**：实测先开的 `lab4_ts` 是 30001+，后开的 `mylab20`
是 **31001+**。按惯例写死 `30000 + device_id` 会**连到另一个工程的设备上**——而且它**连得上**，
所以看起来一切正常（本次为定位这一点花了 20 分钟人肉排查）。

插件现在按**分层置信度**选端口，并且连上之后**反验**：

| 置信度 | 来源 | 怎么来的 |
|---|---|---|
| 100 | **显式 `ports`** | 调用方自己给的，绝不改写 |
| 80 | **netstat 实测** | `Get-Process SimwareClient` 拿工程窗口标题（`HCL - mylab20 [d:\dsh\net\lab20]`）→ `netstat -ano` 找该 PID 正在 LISTEN 的端口段 |
| 40 | **拓扑 `device_id` 推算** | `30000 + device_id`（**只是候选**，必须反验） |
| 10 | 内置兜底范围 | 既没 `ports` 也没 `netFile` |

用法：

```jsonc
// ① 按工程名（最常用）：工程名 + 可选 #N 取第 N 台
{ "project": "mylab20" }
{ "project": "mylab20#3" }      // → ports=[31003]

// ② 配了 netFile 时**自动匹配**：h3c_devices 不传 ports 也能拿到 31001-31020
{ "net_file": "D:\\DSH\\NET\\lab20\\mylab20.net" }   // 工程路径匹配 → 用该工程的端口段

// ③ 显式端口永远优先
{ "ports": [31001, 31002] }
```

`h3c_devices` 的回显末尾会给出**反验结论**（"连上了 ≠ 连对了"）：

```text
[verified]    端口来源 netstat 实测，工程 mylab20；19 台响应，主机名与拓扑一致。
[unverified]  端口来源 显式配置；5 台响应。没有拓扑期望值可比对（未配 netFile）……
[suspect]     端口来源 拓扑 device_id 推算；3 台响应，但 2 台主机名与拓扑不符 → 疑似连错工程：31001 实测 HQ-CORE1 ≠ 拓扑 BR-PE
[unreachable] 端口来源 netstat 实测，工程 mylab20；没有一台设备响应……
```

- `[verified]`：拿回显里的主机名跟拓扑（`netFile`）逐端口比对，**一致**才给；
- `[suspect]`：主机名对不上，或推算出来的端口**不在任何已发现工程的端口段里** → 明确警告；
- 发现不到工程（HCL 没开、非 Windows、命令失败）时**一律回退**到原配置逻辑，只记日志，不报错。

> 旧的「端口从拓扑推导」行为仍在（没有 `netFile`、也没有 HCL 工程窗口时的兜底）：
> 不传 `ports` 时端口仍可由服务器按 `30000 + device_id` 推导。实测本机 HCL 有 22 台设备、
> 端口一直到 30022，而旧的固定默认范围 30001-30010 只覆盖 13 台里的 8 台，会静默漏报。
> 每次 `h3c_devices` 的输出末尾都会打印一行 `端口来源：…`，说清这次用的是哪一种。

### 已知平台回显：写断言前先读

`display vrrp brief` 报 `Too many parameters`、OSPF 域内路由的 `Proto` 是 **`O_INTRA`
而不是 `OSPF`**、`undo port m-lag group` **不能带编号**、子接口必须 `vlan-type dot1q vid <n>`……

这些坑（以及 M-LAG / IRF 的字段取舍）已经固化成两处：

- **机器可读常量**：`lib/platform-notes.js` —— `ROUTE_PROTO`、`DISPLAY_COMMANDS`、
  `UNDO_WITHOUT_NUMBER`、`MLAG_FIELDS`、`IRF_COMMANDS`，还有 `routeProtoRegex('ospf','isis')`
  直接生成验收清单里的断言正则；
- **带证据的文档**：[`references/platform-echo.md`](./references/platform-echo.md)（每条都写明证据来源与实测端口）。

```js
import { routeProtoRegex, DISPLAY_COMMANDS } from 'dsh-h3clab/lib/platform-notes.js'
routeProtoRegex('ospf')   // 'O(?:_INTRA|_INTER|_ASE2?|_SPF)'  ← 别再写死 OSPF
DISPLAY_COMMANDS.VRRP     // 'display vrrp'
```

### 控制台 per-port 互斥（并行作业的安全绳）

HCL 的控制台是**单条 TCP 流**：同一个端口上两个会话会互相看到对方的输出。所以每个
console port 都有一把**进程内互斥锁**：同一端口的 `h3c_apply_plan` / `h3c_run` / `h3c_verify`
/ `h3c_cfgdiff` / `h3c_link_watch` … **串行执行**，不同端口照旧并行。

- 锁键从**最终参数**算：`h3c_run` 用 `port`；`h3c_apply_plan` 读计划文件取 `devices[].port`
  （没写 port 的设备锁**设备名**）；`h3c_verify` 读清单取 `checks[].port`；`h3c_devices` 用补全后的 `ports`；
- 一次调用涉及多个端口时，**按键排序后依次申请** —— 从根上避免 "A 等 B、B 等 A" 的死锁；
- 等锁超时（默认 `portLockWaitMs: 120000`）给出可读错误：
  `等锁超时：控制台端口 31008 正被另一次调用占用（占用者：h3c_apply_plan 端口 31008 已持有 12.4 秒；已等待 120.0 秒）`；
- 作用范围：**同一个 DSH 宿主进程内的所有 agent 共享同一把锁**（并行作业的各 teammate 正好在同一个进程里），
  跨进程（另一个 DSH 窗口 / 直接用 python 调 MCP）不在锁范围内，仍需按端口归属人工约定；
- 配置项 `portLockEnabled: false`、`portLockWaitMs: 0` 等价于关掉锁（只在调试"锁是不是卡住了"时用）。

### 并发模型：调用之间串行，一次调用内部按工具并发

插件只跟**一个**长生命周期的 python 子进程通信，而 `server.py` 的 stdio 循环是
"读一行 → 处理 → 回一行"，所以**多个工具调用之间是排队串行的**（哪怕同时发出去）。
但**单次调用内部**按工具并发：

| 工具 | 多设备并发 | 上限 |
|---|---|---|
| `h3c_devices` | ✅ | `workers` 默认 10 |
| `h3c_doctor` | ✅ | 默认 10 |
| `h3c_link_watch` | ✅（本端 + 对端端口并集） | `min(10, 端口数)` |
| `h3c_apply_plan` | ✅ | `workers` 默认 4，上限 5 |
| `h3c_verify` | ✅ **跨设备**（同端口内串行、复用一条连接） | `workers` 默认 8，上限 8 |
| `h3c_cfgdiff` | ✅ 批量（`ports` + `names`） | `workers` 默认 8，上限 8 |
| `h3c_report` | ❌ 逐小节串行调上面这些工具 | — |

`h3c_verify` 的"同端口内串行"是故意的：同一端口的多个检查项复用一条连接，
比并发开多条更省，也更不容易踩 HCL 控制台的并发怪癖。

### 性能（真机受控对比）

**优化前 vs 优化后**（旧版 `server.py` 从 git 现场取出，同一会话、同一批设备、几分钟内）：

| 场景 | 旧版 | 新版 | 加速 |
|---|---|---|---|
| `h3c_verify`（6 台 / 12 项） | 16.20 s | **2.80 s** | **5.79×** |
| `h3c_cfgdiff snapshot`（6 台） | 16.81 s（6 次调用） | **2.82 s**（1 次调用） | **5.96×** |
| `h3c_devices`（6 端口） | 2.68 s | 2.69 s | 0.99×（该路径未改动，是**对照组**） |

**新版内部对照（同一份代码，只改 `workers`）**——证明收益来自并发而非环境波动：

| | `workers=1` | `workers=8` | |
|---|---|---|---|
| `h3c_verify` | 16.56 s | **2.80 s** | 5.92× |
| `h3c_cfgdiff` | 16.63 s | **2.82 s** | 5.90× |

并发后主要成本从"所有台之和"变成"最慢那一台"。自己复现（**只读，不改设备配置**）：

```powershell
cd ..\dsh-h3c-lab\mcp-server
python bench_compare.py --ports 30001,30006,30009,30014,30015,30016   # 旧版从 git 取出对比
python bench_tools.py   --ports 30001,30006,30009,30014,30015,30016 --repeat 2
```

### token 控制

工具的输出会进模型上下文，所以几处会把上下文灌爆的地方做了限制（**数据不丢，只是落到文件**）。

**项目实战里每次配置都是大变更**，所以这里的目标不是"小改动免费"，而是：
**默认不让模型看见它已经有的、或不需要的东西**；数据一律落盘，要什么按需取。

**项目场景实测**（`bench_tokens.py --project`，13 台设备，换算假设 4 字符 ≈ 1 token）：

| 场景 | 0.2.0 | 现在 | 降幅 |
|---|---|---|---|
| `h3c_apply_plan` dry-run 预演一次计划 | 7167 字符 | **1719** | **-76%** |
| `h3c_cfgdiff` 批量，每台改 60 行 | 11426 | **1681** | **-85%** |
| `h3c_cfgdiff` 批量，每台改 300 行 | 45252 | **1694** | **-96%** |
| 单台 diff，改 10000 行 | 119176 | **2460** | **-98%** |

换算：**13 台每台改 300 行的整批复查，从约 11.3k token 降到约 0.42k token。**

**固定开销实测**（`bench_tokens.py`，换算假设 4 字符 ≈ 1 token）：

*固定开销——每轮请求都要带上的工具 schema*

| | 0.2.0 | 现在 | |
|---|---|---|---|
| 完整 schema | 10217 字符 | 10187 字符 | ≈0% |

> 说明白一点：这一版又加了 3 个参数（`echo_commands`/`detail`/`grep`），把上一版压缩
> 出来的收益吃了回去。**13 个工具的文档化参数约 2.5k token/轮就是地板**，再压要牺牲
> 可用性。所以省 token 的功夫全在输出侧。

*输出——真正的大头，随调用规模增长*

| 场景 | 0.2.0 | 现在 | 降幅 |
|---|---|---|---|
| `h3c_cfgdiff` diff，500 行 | 5670 | 2454 | 57% |
| `h3c_cfgdiff` diff，2000 行 | 23173 | 2458 | **89%** |
| `h3c_cfgdiff` diff，10000 行 | 119176 | 2460 | **98%** |
| `h3c_report`（topology 小节） | 2940 | 1718 | **42%** |

复现：

```powershell
cd ..\dsh-h3c-lab\mcp-server
python bench_tokens.py --project --lines 2000 --old-rev b24e5a9   # b24e5a9 = 0.2.0
python bench_tokens.py --lines 500,2000,10000 --net-file D:\NET\...\xxx.net
```

各开关：

| 位置 | 行为 |
|---|---|
| `h3c_apply_plan` 预演 | **默认不回显整份计划**（那是你自己写的文件）。只给逐台条数 + 每台前 3 条抽样 + 预检（破坏性命令 / 会自动答 Y / 未给 port）。要全量传 `echo_commands=true` |
| `h3c_cfgdiff` 的 diff | `detail`（默认 `auto`）：**单台**给统一 diff，**批量**给逐台摘要。`changed` 只列改动行；`summary` 只有增删行数；`grep="isis\|bgp"` 只看某几处。`max_lines` 每台上限 200。**完整 diff 一律落盘**，路径整批只给一次 |
| `h3c_run` | `max_chars` 默认 4000，**截断时完整回显落盘并给路径**。更省的做法是用设备自带管道：`display current-configuration \| include bgp` |
| `h3c_report` | 默认只回路径 + 行数/字节 + 前 40 行预览；要全文传 `inline: true` |
| `h3c_memory_search` | `max_lines` 默认每节 20 行 |

## GUI 面板（客户端半边）

插件占**三个座位**：

| 座位 | 在哪 | 做什么 |
|---|---|---|
| `sidebar.panellist` | **侧边栏图标**（H3CLab） | 点一下打开下面的实验看板 |
| `main`（key = `h3clab`） | 中央面板 | **H3CLab 实时操作（可视化为先）**：指标带（设备/命令/需求/断言/限制 + 阶段进度）、9 个建设阶段的时间线（目标 → 做了什么 → 关键证据，状态色区分「已完成 / 配置完成但受平台限制」）、16 条需求矩阵、网络分层图、平台限制清单；**原始流水默认收起**，底部实时条显示「工具调用 N 条 · 证据文件」，点「展开原始流水」才回到左流水/右回显的两栏视图。2 s 刷新、可暂停 |
| `settings.section` | 设置 → H3CLab | 5 个页签的操作面板（下表） |

> 看板内容来自 `lib/client.js` 里的 `LAB` 常量（阶段/需求/分层/限制都是它）——
> 换一个实验只改这一处，页面本身仍然不碰设备。

> `main` 的 key 必须等于 `sidebar.panellist` 的 id —— 官方对 `main` 的说明就是
> "Central panel selected by sidebar entry id"，自测里有断言盯着这一致性。

设置页里的 5 个页签：

| 页签 | 做什么 |
|---|---|
| 设备 | 调 `h3c_devices`，渲染成表格（端口 / 主机名 / 型号 / 状态），显示「N/M 台可达」与**端口来源**；可临时填端口、可开关读型号 |
| 链路 | 填本端/对端端口与接口，调 `h3c_link_watch`，渲染成表（本端状态、对端、phy/proto） |
| 计划下发 | 选计划文件 → **预演（dry-run）**；确认无误后**手输 `REAL`** 才能点「真下发」 |
| 记忆库 | 调 `h3c_memory_search`，带 `any` 与 `max` |
| 配置 | 编辑 `netFile` / `ports` / `devices` / `evidenceRoot` / `referencesDir` / `stateDir`，保存即生效 |

**交付物：实验做完之后（0.11.0）**：面板页脚点「生成交付物」（或跑
`node scripts/deliver-cli.mjs`），会产出同一个目录：
`configs/<设备>.cfg`（原样可粘回设备）、`configs/<设备>.annotated.cfg`（逐段中文注释）、
`实验报告.md` / `实验报告.html` / `实验报告.docx`（概述 / 设备清单 / 地址规划 / 需求对照 /
阶段证据 / 验证结果 / 逐台要点 / 限制 / 交付清单）、`配置说明/<设备>.docx`（每台的 Word 配置说明）、
`验证报告.txt`、`export.json`。Word 输出需要 `python-docx`（DSH 自带运行时已内置；
也可 `pip install python-docx` 或设 `H3CLAB_DOCX_PYTHON` 指定解释器），找不到时自动跳过、不报错。
`--from-dir <目录>` 可以拿已保存的配置离线重建，不碰设备。

**看板的数据从哪来（0.10.6）**：三层。
① **运行日志自动生成** —— `server.py` 每次真实下发/验收往 `<stateDir>/board-events.jsonl`
追加一条结构化事件（每台设备几条命令、几个报错、有没有 save、验收几过几挂），面板
`GET /h3clab/api/board` 把它变成「建设阶段」卡片 + 顶部指标，**不需要任何人写文案**；
② **`<stateDir>/lab-board.json`（人工声明，可选）** —— 标题 / 需求矩阵 / 网络分层 / 平台限制
这些"日志推不出来的语义"写在这里，面板 2s 轮询、保存即生效，不用改代码；
③ 内置 `LAB` 常量只做兜底。页头有「看板数据：…」标签，直接告诉你当前用的是哪一种。

**实时操作的数据从哪来**：MCP 服务器为每次工具调用追加一行到
`<stateDir>/activity.jsonl`；每次下发的逐条命令 + 回显落在
`<evidenceRoot>/<时间戳>/<设备>.txt`。面板 host 路由 `GET /h3clab/api/activity`
把两者的尾部一起返回。只想在浏览器里看、不想重启 DSH 的话，
`scripts/live_view.py` 是个独立小页面（同两份数据源，只用标准库）。

**「正在执行哪条命令」从哪来**（0.10.2）：`server.py` 在真正下发/查询时，会把
`$ <命令>` **先写后执行**到 `<evidenceRoot>/<时间戳>/live-<设备>.txt`，每写一行立刻
flush；面板 host 路由 `GET /h3clab/api/live` 只认 `live-` 前缀的文件、每个文件只读
**尾部 32KB**、目录扫描结果缓存 400ms，所以客户端按 **100ms** 轮询也只是本地读几个小
文件（最多 12 台 × 32KB ≈ 每秒几十 KB），不会明显吃 CPU。多台并发下发时，看板顶部
按最近更新排序给出设备选择器（`跟随最新` + 每台一个 chip：名称 / 端口 / 第几条），
点哪个看哪个。

> 实时操作台的三个刷新档位在页面上就能切（100ms / 300ms / 1s / 2s），也能暂停；
> 数据只在被选中的那台设备上渲染，页面上限 12 台。

> **客户端 bundle 的改动需要刷新页面或重启 DSH**：`patchReload: live` 管的是 host 半边；
> 客户端 bundle 只在 `pnpm run dev:web` 跑着的时候才热更。`server.py` 的改动则要等
> MCP 的 python 子进程重启（保存一次面板设置就会重启它，或直接重启 DSH）。

### 为什么是这个形状

浏览器里的 cordis Context **没有 `ctx.tools`**，面板不能直接调工具。官方一等公民
（Typert / API Gateway）需要改 DSH 自身装配并跑代码生成器，profile bundle 插件做不到。
所以走 host 的 `webServer`：host 注册一条同源 prefix 路由，面板 `fetch` 它，
host 再用 `ctx.tools.execute` 去跑 `h3c_*` 工具（本机已装的 `dsh-super-injector` 同款做法）。

```
lib/client.js  --fetch /h3clab/api/call-->  lib/panel.js  --ctx.tools.execute-->  h3c_* 工具
```

安全边界（都有断言盯着）：

- 面板**只能调本插件的 `h3c_*` 工具**，不做通用工具代理（白名单之外的请求 403）。
- `h3c_apply_plan` 真下发必须带 `confirm: "REAL"`，且界面上要求**手输 REAL** 才解锁按钮。
- 请求体上限 1 MB；工具抛异常返回结构化失败，不会 500。

### 配置编辑的优先级

面板保存的是**面板覆盖**，写在 `<生成的 server-config.json 同目录>/settings.json`：

```
面板设置 > profile 的 cordis.patch.yml 配置 > 内置默认值
```

保存后会重写服务器配置 JSON 并**重启 python 子进程**，下一次工具调用生效——**不必重启 DSH**。
点「清除面板覆盖」即回到 profile 配置。

### 生效条件（重要）

| 改动 | 生效方式 |
|---|---|
| `lib/client.js` | 客户端 HMR 会热替换（**不用重启、不用刷新页面**） |
| `package.json`（含 `dsh.client`）、`lib/index.js`、`cordis.patch.yml` | **必须重启 DSH**（pkgMeta 与层栈在启动时缓存） |

也就是说：**第一次装上面板要重启一次 DSH**；之后只改面板界面就即时生效。

## 配置

全部配置项都在插件 config 里；`cordis.patch.yml` 已给默认值，**在 profile 的
`cordis.patch.yml` 里按 id 覆盖即可**（与 dsh-doc 完全一样的写法），
或者直接在 GUI 面板的「配置」页签里改（面板覆盖优先级更高）。

```yaml
- id: dsh-h3clab
  config:
    # ---- 桥接层 ----
    pythonCommand: python
    serverPath: ''
    toolCallTimeoutMs: 240000
    serverName: h3clab
    # ---- 实验层（转交 server.py）----
    host: 127.0.0.1
    ports: []
    devices: {}
    netFile: ''
    evidenceRoot: ''
    referencesDir: ''
    serverConfigPath: ''
    stateDir: ''
    env: {}
    # ---- HCL 控制面层（原 dsh-hclbridge，0.10.0 并入）----
    hclBridgeEnabled: true
    hclHome: ''
    bridgeApiPath: ''
    bridgeTimeoutMs: 60000
    bridgeDaemonIdleMs: 600000
```

| 键 | 默认 | 说明 |
|---|---|---|
| `pythonCommand` | `python` | 也可以是 `py` 或绝对路径 |
| `serverPath` | 包内 `scripts/server.py` | 相对路径按**包根目录**解析 |
| `toolCallTimeoutMs` | `240000` | 单次 MCP 调用超时；超时会 kill python 子进程 |
| `serverName` | `h3clab` | 只用于日志 |
| `host` | `127.0.0.1` | 设备控制台主机；**默认只连本机，绝不扫局域网** |
| `ports` | `[]` | 留空 => 从 `netFile` 推导；连 `netFile` 也没配才用内置兜底 |
| `devices` | `{}` | `{设备名: 端口}`；给按主机名寻址的工具用 |
| `netFile` | `''` | HCL 拓扑 `.net` 路径。**刻意不给默认值**，见下 |
| `evidenceRoot` | `<DSH_HOME>\h3clab\evidence` | 证据落盘根目录，**不再写进插件安装目录** |
| `referencesDir` | `<DSH_HOME>\skills\h3c-lab-automation\references` | `h3c_memory_search` 的检索目录 |
| `serverConfigPath` | `<DSH_HOME>\h3clab\server-config.json` | 上面几项被写成 JSON 放在哪 |
| `stateDir` | `<DSH_HOME>\h3clab` | 配置快照（`h3c_cfgdiff`）与 lab 状态文件放哪；面板覆盖写在同目录的 `settings.json` |
| `env` | `{}` | 额外注入 python 子进程的环境变量（如 `H3C_MCP_DEBUG_DUMP`） |
| `hclBridgeEnabled` | `true` | 关掉只注册 13 个 `h3c_*`（最小安装/隔离排查用） |
| `hclHome` | `''` | HCL 安装根；留空 => python 侧运行时解析。**刻意不给默认值**（机器相关） |
| `bridgeApiPath` | 包内 `py/bridge_api.py` | HCL 控制面入口；相对路径按**包根目录**解析 |
| `bridgeTimeoutMs` | `60000` | 单次 `hcl_bridge_*` 调用超时；超时会 kill python 子进程 |
| `bridgeDaemonIdleMs` | `600000` | 常驻 `hclbridged` 空闲退出时间；写设备期间保持绑定会话 |

`pythonCommand` 与 `netFile` 是**两层共享**的：13 个 `h3c_*` 与 11 个 `hcl_bridge_*`
用同一个 python、同一个默认拓扑，不需要各配一份。

`<DSH_HOME>` = `$DSH_HOME`，没设就是 `~/.dsh`。相对路径一律按**包根目录**解析。

### 为什么不给 `netFile` 默认值

`D:\NET` 下有**十几个不同实验**的 `.net`。旧实现会"取 mtime 最新的那个"——
换了实验就会把 A 套的设备表贴到 B 套的验证结论上，**猜错比报错危险得多**。
现在未配置时 `h3c_topology` 直接报错，并在错误里给出两种修法（传参 / 配置）。

### 排查"改了配置没生效"

```powershell
# 看 python 侧最终读到的配置（含 config_source：来自哪个文件还是内置默认值）
python scripts\server.py --show-config
python scripts\server.py --version        # 版本
python scripts\server.py --list-tools     # 工具清单
```

约定：`H3C_MCP_CONFIG` 指向的文件**不存在或解析失败 = 直接报错退出（code 2）**，
绝不静默回落到别的配置。手工兜底的 `<本目录>\h3c_lab_mcp.json` 坏了则只告警。

## 安装

**只装这一个包。** 0.10.0 起 `dsh-hclbridge` 已并入本包，不需要再单独安装
（两个都装会出现 11 个同名 `hcl_bridge_*` 工具）。

```powershell
# 1) 先打包服务器快照（把上游 server.py 同步进来）
node scripts/sync-all.mjs

# 2) 装进 profile（web profile 用 CLI；desktop profile 只能手工，见下）
dsh plugin --profile web add D:\DSH\NET\dsh-h3clab
```

从旧版升级（曾经单独装过 `dsh-hclbridge`）时，profile 里要删三处：

```diff
  "dependencies": {
    "dsh-h3clab": "link:D:/DSH/NET/dsh-h3clab",
-   "dsh-hclbridge": "link:D:/DSH/NET/h3clab-bridge"
  },
  "dsh": { "profile": { "bundles": [
    "dsh-h3clab",
-   "dsh-hclbridge"
  ] } } }
```

再删掉 `profiles\<name>\node_modules\dsh-hclbridge` 这个 junction（不删也不致命，
但留着容易误以为它在生效），然后**重启 DSH**。原来写在 `dsh-hclbridge` 名下的
配置（`hclHome` 等）挪到 `dsh-h3clab` 的 config 里即可。

## 三副本同步

`server.py` 在同一工作区里存在三份，`sync-all` 是唯一的同步与校验入口：

```powershell
node scripts/sync-all.mjs              # 同步（只写有变化的文件）
node scripts/sync-all.mjs --check      # 只校验；有漂移退 2（适合接进 CI / 提交前跑）
```

| 副本 | 路径 | 角色 |
|---|---|---|
| ① 源 | `..\dsh-h3c-lab\mcp-server\server.py` | 真源，带 `test_config.py` / `test_session.py`，在 git 仓库里 |
| ② 插件快照 | `<插件包>\scripts\server.py` | 随包发布、DSH 实际运行的那份（活副本在 `D:\DSH\NET\dsh-h3clab`） |
| ③ 仓库副本 | `D:\DSH\NET\dsh-h3c-lab\dsh-h3clab\` | git 里发布出去的那份 |

`sync-all.mjs` 在**两种**位置都能跑：插件活副本里（做 ①②③），或仓库内的插件副本里
（此时跳过 ②→③，因为它自己就是 ③）。`selftest.mjs` 里还有一条断言直接比对 ① 与 ②，
漂移了测试就红。

## 自测与验证

```powershell
node selftest.mjs                        # 插件自测：120 项（含面板 host+client/CSRF、异步端口发现、互斥锁、24 工具注册）
node test/hclbridge-integration.test.mjs # 集成验收：真 defineTool + 假 run，31 项（不 spawn python）
node test/hclbridge-daemon.test.mjs      # 常驻 hclbridged 的 JS 客户端：12 项（注入假 spawn/connect）
node test/hclbridge-smoke.mjs            # HCL 控制面冒烟：真 defineTool + 真跑只读工具（需 python）
node test/mcp-client-queue.test.mjs      # 单飞派发/排队超时不误杀共享 python：6 项（真 spawn mock）
python test/hclbridge_selftest.py        # HCL 控制面离线自测：56 项（不需要 HCL）
python test/hclbridged_selftest.py       # 常驻 daemon 离线自测：87 项（bind 解析/协议/TCP/idle）
cd ..\dsh-h3c-lab\mcp-server
python test_config.py                    # 配置层回归：45 项
python test_labtools.py                  # 13 个工具离线回归：139 项（含 CRLF 注入回归）
python test_session.py                   # 视图状态机：181 项
python selftest.py                       # 上游服务器自测
python bench_tools.py --ports 30001,30006,30009,30014,30015,30016   # 真机只读基准
python verify_plan_loop.py --ports 30014,30015,30016 --names R2,模拟终端,FTP服务器  # 真机闭环
powershell -File ..\..\dsh-h3clab\scripts\probe-server.ps1   # 真实 server.py 的协议冒烟
```

### 实测结果（0.10.0，2026-10-17，本机）

```
node selftest.mjs                        -> 120 通过 / 0 失败（真实子进程 + pipe stdio）
node test/hclbridge-integration.test.mjs -> 31 通过 / 0 失败（真 defineTool + 假 run）
node test/hclbridge-daemon.test.mjs      -> 12 通过 / 0 失败（假 spawn/connect）
node test/hclbridge-smoke.mjs            -> 14 通过 / 0 失败（24 工具注册 + ports/lint/bindings + dry-run 计划）
node test/mcp-client-queue.test.mjs      -> 6 通过 / 0 失败（真 spawn mock）
python test/hclbridge_selftest.py        -> 56 通过 / 0 失败
python test/hclbridged_selftest.py       -> 87 通过 / 0 失败
python test_labtools.py（上游）           -> 139 通过 / 0 失败（含 14 条 CRLF 注入回归）
```

### 实测结果（2026-09-30，本机）

```
node selftest.mjs                -> 56 通过 / 0 失败（真实子进程 + pipe stdio；含 20 项面板断言）
python test_config.py            -> 45 通过 / 0 失败
python test_labtools.py          -> 94 通过 / 0 失败
python test_session.py           -> 44 通过 / 0 失败
                                 合计 239 项
node scripts/sync-all.mjs --check-> 一致（25 个文件全部相同）
```

**插件 B 新增能力（2026-10-15，本机真机实测）**：

```
node selftest.mjs                -> 105 通过 / 0 失败
                                   （其中 18 项端口自动发现、18 项 per-port 互斥、8 项平台回显）
真机探测                          -> mylab20（pid=17580）控制台端口 31001-31020 实测发现成功；
                                   同一个进程里另有 HCL 内部通道 18601，已被启发式排除
反验                              -> 31001 上实测主机名为 BR-PE，与 mylab20.net 的 device_id=1 一致 → [verified]
平台回显复核                      -> display vrrp brief 报 % Too many parameters（31001/31018 各复现一次）；
                                   display vrrp → "VRRP4 is not configured."；
                                   Proto 列实测到 IS_L2（31005）与 O_INTRA / O_ASE2（见 lab20/t2-report.md）
```

**性能基准**（`bench_tools.py`，真机只读，含 `workers=1` 串行对照）：

```
hcl_verify（6 台 / 12 项）          并发 2.83 s   串行 16.09 s
hcl_cfgdiff snapshot（6 台）        并发 2.87 s   串行 16.27 s
```

**真机闭环验证**（`verify_plan_loop.py`，会改配置但自动还原）：

单台（R3 / 30022）：

```
步骤 1  基线快照             R3 249 行 / 2177 字节，sha1=da36fa9f5a12
步骤 2  dry-run 预演         明确说明"不会碰设备"
步骤 3  真下发（dry_run=false）R3 下发 3 条 报错 0
步骤 4  与基线 diff          +2 行：description H3CLAB-VERIFY-DO-NOT-KEEP
步骤 5  反向命令还原          R3 下发 3 条 报错 0
步骤 6  再 diff              ✅ 0 差异（完全恢复原状）
判定                         4/4 PASS
```

多台并发（R2 / 模拟终端 / FTP服务器）：

```powershell
python verify_plan_loop.py --ports 30014,30015,30016 --names R2,模拟终端,FTP服务器
```

```
步骤 3  真下发（workers=默认 4）  3 台，合计报错 0，耗时 2.8 秒
步骤 4  逐台 diff                三台各自 +2 行 description
步骤 5  反向命令还原              3 台，合计报错 0，耗时 2.8 秒
步骤 6  逐台再 diff              三台全部 0 差异
判定                             12/12 PASS
```

> 面板的 20 项断言是在 Node 里用**假 ModuleLoader + 假 React** 跑的：能验证外壳格式、
> 导出契约、注册到哪个 slot、5 个页签能否渲染、切页、以及设备页真的去 fetch 了 host 路由；
> **不能**替代"重启 DSH 看真身"。首次装上面板请重启一次 DSH 确认。

真机（HCL 已启动，拓扑 `hcl_2015.net`）：

```
h3c_devices(22 个推导端口) -> 13 台 UP：30001/2/6/7/8 (S6850)、30009/13/17 (S5820V2-54QS-GE)、
                              30010/14/15/16/22 (MSR36-20)
                              9 台 DOWN：30003/4/5/11/12/18/19/20/21（AP/PC/Phone/AC 模拟器，HCL 不开控制台）
h3c_topology(net_file=…)   -> 22 台设备、25 条连线
h3c_run(30001, display version) -> 759 字符真实回显
h3c_link_watch(30001 GE1/0/1 <-> 30006 GE1/0/1) -> 本端 UP / 对端 UP
h3c_facts(30001)           -> 主机名 H3C、型号 S6850、Comware 7.1.070
h3c_doctor(probe=true)     -> 13/22 台可达；主动报出"设备名映射为空"与"所有主机名都是 H3C"
h3c_cfgdiff(snapshot,30001)-> 633 行 / 6111 字节，sha1=adc3c4818116
h3c_cfgdiff(diff,30001)    -> 与刚存的基线 0 差异（✅ 配置一致）
h3c_report(topology,state) -> 写出 3139 字节的 Markdown 报告
```

**两个必须知道的实测现象**：

1. **所有设备的主机名都是默认值 `H3C`**（S6850/MSR36-20 都一样）。因此
   *按主机名寻址*（`_scan_for_hostname`）在实机上基本不可用——需要用 `port` 或配置 `devices`。
2. `h3c_link_watch` 输出里的"对端名字"来自**配置的 `devices` 映射**，不是实测值。
   内置默认映射是**另一套 lab**（PE1/SW1/SW3-IRF1/…），所以在 `hcl_2015` 上会把
   端口 30006 标成 `SW3-IRF1`，而该设备实测主机名是 `H3C`。**不要把这一列当实测值用**，
   除非你在 `devices` 里配了与当前 lab 一致的名字。（这条正在修，见"已知限制"）

## 安全声明

- **只有 `h3c_apply_plan` 会改设备配置**，且默认 `dry_run: true`（只预演）；
  真下发必须显式 `dry_run: false`。其余 12 个工具在 `server.py` 侧对设备都是只读的
  （`h3c_run` 有只读命令白名单，由 `server.py` 实现）。
- 两个工具写**本地**文件：`h3c_lab_state`（状态 JSON）与 `h3c_memory_write`（记忆库）。
  两者写入前都会备份成 `<文件>.bak-<时间戳>`；`h3c_memory_write` 默认 `dry_run: true`。
  `h3c_cfgdiff` 会往 `<stateDir>/snapshots/` 写快照文件，`h3c_report` 会往证据目录写报告。
- 面板 API（`/h3clab/api`）**自己校验同源**：`Origin` 必须与 `Host` 一致（或缺失）、
  `Sec-Fetch-Site` 不得为 `cross-site`、POST 必须带 `Content-Type: application/json`
  （跨站表单因此打不进来）。面板白名单**只有 5 个工具**（`h3c_devices` / `h3c_topology` /
  `h3c_link_watch` / `h3c_memory_search` / `h3c_apply_plan`）：`h3c_report` /
  `h3c_lab_state` / `h3c_memory_write` 这类带任意路径写参数的工具**不开放**给面板；
  真下发 `h3c_apply_plan` 还要求 `confirm: "REAL"`。请求体上限 1 MB。
  ★ 0.10.0 修：此前 DSH 的 webServer 并不替插件路由鉴权，README 里"依赖会话 Cookie"
  的说法不成立（同类插件都该自己补这层）。
- **控制台命令必须是单行**：`h3c_run` / `apply_plan` 计划 / `h3c_verify` 清单里的命令含
  `\r`、`\n` 或任意 C0 控制字符时**直接拒绝**（不做清洗——清洗会变成另一条命令）。
  这堵的是「白名单只看首 token，命令里塞 `\r\nreboot` 就能注入」的洞。
- 命中 `DESTRUCTIVE_RE` 的命令（`reboot`、`reset saved-configuration`、`format`、
  `restore factory`）**拒绝下发并明确报错**，绝不自动答 `Y`。
- 子进程只执行你配置的 `pythonCommand` + `serverPath`；环境变量继承当前进程并强制
  `PYTHONIOENCODING=utf-8` / `PYTHONUTF8=1`（避免 Windows cp936 乱码）。
- 子进程 stdout 只用于 JSON-RPC 解析；stderr 逐行进 DSH 日志（debug），并保留最后 20 行
  附在失败信息里。
- **超时、调用被取消、子进程退出都会 kill python 子进程**：正在进行的设备命令会被中断，
  设备侧可能停在命令中途——这是"宁可断连也不静默"的取舍，重建连接由下一次调用负责。
- **11 个 `hcl_bridge_*` 的安全边界**：写操作（`device_start/stop`）默认 dry-run；
  `hcl_bridge_probe` 带 `args`、`hcl_bridge_arity` 的 `include_mutating`、
  `hcl_bridge_console` 的疑似改状态命令，都必须显式 `allow_write=true`；
  `console` 只接受 `30001-33999` 的 HCL 控制台端口；`bridge_api.py` 返回
  `ok:false` 或服务端判定 `acted:false` 时工具抛错，不伪装成功。
- HCL 控制面工具会把 `net_file` / `hcl_home` 原样交给 python；不要指向不可信的
  文件/目录（`hclHome` 只用于定位 HCL 安装、日志与进程）。
- 本插件不做鉴权、不做沙箱、不校验目标设备：工具的能力边界 = `server.py` 与
  `py/bridge_api.py` 本身。**不要把 `serverPath` / `bridgeApiPath` 指向不可信的脚本。**
- 不实现 Content-Length 分帧（只发/只按换行分隔解析）；服务器反向请求统一回 `-32601`；
  不提供 MCP resources / prompts。

## 已知限制

1. **插件有两份副本**：活副本 `D:\DSH\NET\dsh-h3clab`（profile 里的 junction 指向它）与
   仓库副本 `D:\DSH\NET\dsh-h3c-lab\dsh-h3clab`。改完必须跑 `node scripts/sync-all.mjs`，
   否则仓库里是旧的。
2. 参数是静态声明：`server.py` 参数变化需手工同步 `lib/tools.js`（selftest 有断言兜底）。
3. 单实例、单子进程：所有工具调用共用一个 python 进程，服务器串行处理。
   0.10.0 起客户端**单飞派发**（同一时刻只有一条请求写进 python）：排队请求的超时从入队
   起算，超时只失败自己、**不会 kill 共享子进程**；已派发请求超时仍会 kill 并让队列失败。
   代价是多工具并发时后来者可能更早报「排队超时」——这与 server.py 单线程的真实行为一致。
4. `h3c_run` 的 `timeout` 语义是"秒"，与 `toolCallTimeoutMs`（毫秒，客户端）不同。
5. 参数名 `plan_json` / `checklist_json` 虽然叫 `*_json`，但 `server.py` 读的是**文件路径**
   （不是内联 JSON 文本）；工具描述里已写明"PATH"，请传绝对路径。
6. 为保持描述简短，只暴露了每个工具的主参数；`server.py` 若有新增参数需同步 `lib/tools.js`。
7. **真机刚启动时主机名/型号可能是瞬态值**：HCL 加载 startup-config 之前，设备提示符是默认的
   `H3C`。刚点"启动"就去 `h3c_devices`，拿到的身份信息可能不准，等配置加载完再探一次。
8. **面板只验证到"离线可跑"**：20 项断言用假 ModuleLoader + 假 React 跑通了外壳格式、
   导出契约、slot 注册、5 个页签渲染、切页与 fetch 路径；真实 React 渲染与真实 Slot 挂载
   需要重启 DSH 后才能确认。
9. `h3c_memory_write` 只**追加**到已有文件，不会新建知识库；`gotcha` 不指定 `section`
   时会落在文件末尾最后那个 `## 分类` 之下（会提示是哪个分类）。
10. **控制台命令必须是单行**：`h3c_run` / `apply_plan` / `h3c_verify` 里含 CR/LF 或控制字符
    的命令会被拒绝（0.10.0 安全修复）。`hcldrv.Console.command()` 本身仍原样发送——以后新增
    「用户字符串直接写控制台」的入口必须自己调用 `_check_single_line()`。
11. **`hclbridged` 真机绑定路径未验证**：代码与离线测试通过，但真实工程绑定、start/stop 回 100
    需要真机 HCL 验一次；绑定有清理遗留 VM 的风险（见「11 个 hcl_bridge_*」的已知边界）。
12. **端口证据链已统一**（0.10.0）：`hcl_bridge_ports` 不再调 python，和 `h3c_devices` 共用
    `hcl-discover` 的实测/推算逻辑；`hcl_bridge_devices` 接收同一个 base 并在 `port_source`
    标注来源。python 侧只剩 `lint`（结构体检）与 `devices`（控制台连测）。
13. HCL 控制面**只支持 Windows**（用 `ctypes.wintypes` 读进程/日志）；非 Windows 上
    `h3c_*` 工具仍可用，11 个 `hcl_bridge_*` 会失败。

## 本机安装现状（2026-09-30）

桌面 GUI 用的是 **`desktop` profile**，而 `dsh plugin --profile desktop` 会被 CLI 拒绝
（*"profile desktop is managed exclusively by the Electron application"*），只能手工安装：

```powershell
# 1) 链接插件（junction，等价于 pnpm 的 link: 依赖）
cmd /c mklink /J "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-h3clab" "D:\DSH\NET\dsh-h3clab"
# 2) desktop 的 package.json：dependencies 加 "dsh-h3clab": "link:D:/DSH/NET/dsh-h3clab"，
#    dsh.profile.bundles 追加 "dsh-h3clab"
# 3) 完全退出并重启桌面应用（插件按 profile 层栈在启动时加载，刷新页面不够）
```

`web` profile 里也装了一份，供 `dsh web --profile web` 使用。两处都是 junction，
改 `D:\DSH\NET\dsh-h3clab` 源码即同时生效。

**0.10.0 起**：`web` profile 只装 `dsh-h3clab` 一个包；原来单独安装的 `dsh-hclbridge`
已从 `dependencies` 与 `dsh.profile.bundles` 里移除（它的 11 个工具已并入本包，
同时装会出现同名工具）。`desktop` profile 本来就只装本包，重启后即获得 24 个工具。

### `hcl_apply_plan` 的视图与确认行为

`server.py` 的下发路径用**显式视图状态机**（`_Session`）处理 HCL 上的三类坑：

| 之前的坑 | 现象 | 现在的行为 |
|---|---|---|
| 无子视图深度跟踪 | `ospf→area→network`、`interface→属性` 整批错位，命令全报 `% Unrecognized`（其实一条没错） | 进块命令先归位系统视图；`ospf→area` 这类**同族嵌套**原地进（`NEST_KINDS`）；普通配置命令留在当前视图；`quit` 只退一级 |
| `[Y/N]` 只报警告不应答 | `port link-mode route`、部分 `undo` 静默不生效 | **白名单式自动应答**：命令前缀命中 `CONFIRM_SAFE_PREFIXES` 才答 `Y`；可用设备级 `"auto_confirm": false` 关闭 |
| 错误正则过宽 | `does not exist` / `is not allowed` 等正常回显被当真报错 | 分两套：`STRICT_ERROR_RE` 只用于**视图状态决策**，宽松 `ERROR_PATTERNS` 仍用于**给人看的报告** |

进块判定用 `ENTRY_RULES`（视图名 + 精确头部 + 否定词）而不是简单前缀表，因为
`ospf 1`（进进程视图）与 `ospf timer hello 3`（留在原视图）前两个单词相同。

#### 真机抓到的严重缺陷（2026-09-30 修复）

破坏性测试（真下发 → 验证 → 还原）在 R3 上第一次跑就翻车：`interface GigabitEthernet0/0`
和 `description …` 全部 `% Unrecognized command`。证据文件显示：

- `### 下发前提示符: H3C` —— 状态机认为**已经在系统视图**，于是 `system-view` 一次都没发；
  可设备其实在用户视图 `<H3C>`。
- 证据里还有一整段 `Press ENTER to get started.` 登录横幅 —— `to_user()` 把控制台
  **一路 `quit` 到登出**了。

两个 bug 同一个根因：**用提示符的名字判视图**。HCL 出厂配置下所有设备都叫 `H3C`，
而 `<H3C>`（用户视图）与 `[H3C]`（系统视图）**名字完全一样**；再加上
`_prompt_name()` 返回的是裸名字（不含括号），`to_user()` 里 `p.startswith("<")`
这个判断永远为假、`to_system()` 又"第一次看到提示符就假定已在系统视图"。

现在**只看提示符的括号**（`_prompt_info()` 返回 `(名字, 'user'|'system')`），
并显式发 `system-view`。修复后同一台设备的闭环验证全部 PASS。

**为什么 28 项离线测试没抓到**：`test_session.py` 的假控制台是**视图无关**的
（任何视图都接受任何命令），而且测试都手动把 `host, sub` 设成 `2` 再调 `run()`，
从来没走过"进对视图"这条路。现在假控制台会按视图拒绝命令、并模拟用户视图 `quit` 登出，
断言也从 28 项增加到 44 项。

离线自测（不需要 HCL）：`cd ..\dsh-h3c-lab\mcp-server; python test_session.py`，44 项。

真机闭环（会改设备配置，但会自动还原）：

```powershell
cd ..\dsh-h3c-lab\mcp-server
python verify_plan_loop.py --port 30022 --name R3 --interface GigabitEthernet0/0
# 基线快照 → dry-run 预演 → 真下发 → diff 应出现新增行 → 反向还原 → 再 diff 应为 0 差异
```

## 大型实验的并行作业纪律（20 台设备级别）

这套工具是为**单台/少量设备**调着顺手的，但真做几十台规模的实验时，
**串行做会把大部分时间浪费在等设备重启上**。踩过一次之后固化成纪律：

### 1. 先切分，再开工 —— 按"设备组"切，不按"阶段"切

一个 20 台实验的正确切法：

| 作业者 | 设备 | 边界 |
|---|---|---|
| T1 | 3 组 IRF 成员（6 台） | 只配堆叠，不碰三层 |
| T2 | 数据中心 5 台（M-LAG/VRRP/VRF） | |
| T3 | 运营商 4 台（ISIS/MPLS/iBGP） | |
| T4 | 总部出口 + 分部 5 台（VRRP/BGP/VPN） | |

**切分原则**：写作用域必须**互不重叠**。同一个控制台端口被两个人同时下发会互相踩。
按阶段切（"所有人先配二层、再配三层"）反而会让所有人抢同一批设备。

### 2. 卡住就地交接，不要死等

IRF 合并、设备重启这类步骤一次要等 1-2 分钟。
**不要盯着它等** —— 把它交给一个作业者继续排查，自己（或其它作业者）立刻推进别的设备组。
本次实测：IRF 卡了 4 轮（`port group interface` 静默失败 → 口停在 ADM → 重新激活 → 仍未合并），
如果串行等，这 40 分钟里其它 14 台一个字都配不了。

### 3. 每步都要"验证输出"，不要信"0 报错"

这是这个插件最重要的教训。**`0 报错` 不等于生效**。已经踩到过的静默失效：

| 现象 | 真相 |
|---|---|
| `m-lag system-mac` 无报错 | 命令要求 `[Y/N]` 但不在白名单 → **静默丢弃** |
| `port group interface` 无报错 | 设备回 `Please shutdown the current interface first.`（不带 `%`）→ **没绑定** |
| 堆叠口 `undo shutdown` 后无报错 | 口是 `DOWN` 而非 `ADM`，但 IRF Link 仍是 DOWN |

现在引擎会把 `Please ... first/before` 这类提示**报成失败**（`SILENT_REFUSE_RE`），
但更根本的做法是：**每步都用 `display` 回读真实状态**，而不是看工具的总计。

### 4. 计划要幂等、可重跑

并行作业时很容易出现"两个人先后碰了同一台设备"，所以每份计划都要能重复下发而不出错。
用 `build_plan.py` 那类生成器，并且注意**显式 `save force` 的顺序**
（`reboot` 之前必须已经保存，否则成员号之类的改动会丢）。

### 5. 端口基址先探测，别硬编码

HCL 同时开多个工程时，**每个工程窗口有自己的端口基址**（第一个 30001+，第二个 31001+）。
硬编码 `30000 + id` 会连到**另一个工程**的设备上去——而且**连得上**，所以看起来像成功。

现在这步是**插件自己做的**：`h3c_devices` 支持 `project: "mylab20"`；配了 `netFile` 时会按
工程路径自动匹配端口段，并在回显末尾给出 `[verified]` / `[suspect]` **反验**结论。
手工排查手段（探测失败时用）：`Get-Process SimwareClient` 看窗口标题 +
`netstat -ano` 看该 PID 监听哪些端口。细节见前面「HCL 工程端口自动发现」。

### 6. **测试先行** —— 先写验收清单，再派任务

这是 20 台实验里**最便宜的一条改进**。当时的顺序是"先派单配置 → 全部做完 → 才写验收清单"，
而验收清单一写出来就**立刻暴露了 3 个阻塞级设计缺口**（站点 PE 缺 MPLS、分部设计与对端对不上、
口径矛盾）—— 这些本该在派单当天就发现，结果拖到最后一刻返工。

**正确顺序**：

```
设计 → 写验收清单（哪怕断言暂时跑不通）→ 用清单反查设计有没有洞 → 派任务 → 配置 → 跑清单
```

验收清单的成本约 10 分钟，但它会**强制你把每条需求翻译成"可观测的期望值"**，
这个翻译过程本身就能照出设计里的洞。反过来，配置做完再写清单，就等于**用实现去迁就需求**。

### 7. 任务书必须显式写"每条链路的两端各归谁"

本次有两个缺口都源于同一件事：**我只写了"你负责哪几台设备"，没写"这条链路的两端分别归谁"**。

| 缺口 | 表现 |
|---|---|
| 站点 PE 的 MPLS | 任务书里漏写 → 四个 PE 一台都没配 → 端到端 VPN 打不通 |
| ISP 客户侧 EBGP | 我写"客户侧由别人做"，但没说"别人"是谁 → 两边都以为对方会做 |

**所以任务书里要有一张"链路 → 两端归属"的表**，而不是只列设备清单。
最省事的做法是让任务书写在**结构化事实源**上（见下条），由数据生成而不是手写。

### 8. 设计事实要有**唯一来源**，不要写三遍

本次出现 3 处互相矛盾的设计（`172.17.30.0/24` 属于哪个 VPN、分部 VLAN 是 /30 还是 /29、
BR-SW 到底有没有三层），根因是**同一事实写在 `DESIGN.md`、任务书、验收清单三个地方**——
三份都是"我的意图"，没有一份是**可校验的数据**。

**改法**：把地址/接口/VPN 归属做成结构化数据（`lab20/facts.json` 那种），
然后**计划、任务书、验收清单全部从它生成**，并加一致性自检：

- 同一条链路两端必须都登记且互指
- 同一 L2 段不得出现两个不同设备的同网段 IP
- 同一设备不得出现两个相同 OSPF 进程号（跨 VRF 也必须唯一）
- 每台设备引用的接口必须在链路表里出现（防止"配了一个没连线的口"）

★ 自检要**按名字断言，不要按数量断言**。本次生成拓扑时用的断言是"多线对数量 == 3"，
被另外 3 对凑够了数，于是**整对缺失的堆叠链路照样通过自检**，直到 IRF 合并不上才发现。
（同类教训：`routeProtoRegex` 第一版把整组写成可选，光秃秃一个 `O` 也命中 = 断言永远通过。）

---

## 变更记录

见 [CHANGELOG.md](./CHANGELOG.md)。当前版本 **0.10.0**（自测里有一条断言盯着
`package.json` 的 `version` 与 CHANGELOG 最新版本一致，防止漂移）。
0.10.0 的主题：把 `dsh-hclbridge` 整体并入本包（单包安装、24 个工具），并顺手修掉
「工具定义缺 output 导致真实 DSH 加载失败」「失败伪装成功」「面板 API 无 CSRF 防线」等问题。

## 相关

DSH 自带通用 MCP 桥 `@deepseek-ai/dsh-mcp-client`（工具名形如 `mcp__<serverName>__<tool>`，
按 YAML 行配置即可）。本包与它的区别：固定 `h3c_*` 工具名、显式静态参数 schema、
中文错误转译与超时策略。同一份 `scripts/server.py` 可以直接接过去。
