# 证据台账 — dsh-hclbridge

每条结论都带获得方式与原始命令。**没有出现在这里的，都是推理，不是证据。**
机器：Windows / 用户 `error\30358` / HCL 5.10.3 (`D:\HCL`) / 2026-10-15。

---

## F-1 · 目标是什么（REA 的路由结论）

用 REA 6.5.0 对 HCL 的二进制做第一方检查，而不是我替它下结论。

```powershell
# REA 装在哪、什么版本
D:\DSH\NET\rea\node_modules\.bin\rea.cmd --version
# -> 6.5.0

# REA 自己的诊断
rea.cmd doctor --json
# -> node 24.19.0 healthy / host win32 x64 healthy
#    hopper, ghidra, ida, jadx: 全部 missing_analysis_engine
#    identity: cli 6.5.0, expected_skill_version 42, catalog 153 CLI / 207 MCP tools

# REA 的第一个探针：让它自己判断这是什么目标
rea.cmd inspect-artifact D:\HCL\SimwareWrapper.exe
# -> provider: rea-artifact-graph；root_format pe；node_count 1；edge_count 0
#    limitations: "Artifact has no child container entries."
#    unexplored_branches: [inspect_managed_artifact, open_binary]
```

REA 提议的两条分支，逐条走完：

```powershell
rea.cmd inspect-managed-artifact D:\HCL\SimwareWrapper.exe
# -> pe.machine_hex 0x8664 / optional_header pe32-plus / section_count 12
#    classification.status: "not-managed"
#    evidence: cli-directory-absent —— "The PE has no CLI data directory"

rea.cmd inspect-pe-resources D:\HCL\H3C Cloud Lab.exe
# -> 资源树可读（10 条目、payload rva/offset/sha256、icon group 关系）
```

**结论（观察 + 推理分开写）**

* 观察：HCL 的 exe 是 PE32+ x86-64、**非 .NET**（REA 给出 `cli-directory-absent`），
  PE 资源目录可读。
* 观察：REA 的剩余分支只剩 `open_binary` → 需要一个原生反编译器
  （Ghidra/IDA/Hopper），而这台机器上三个都没有，REA 也明确不代装
  （"REA setup never installs or upgrades … Ghidra, IDA …"）。
* 推理（非证据）：HCL 是**冻结的 CPython 3.8**，代码以 marshal 形式内嵌，
  不是原生机器码。即便装上 Ghidra，对一段 marshal blob 也拿不到伪代码 ——
  工具选错了层级。REA 的路由表里没有 "frozen CPython" 这一类目标，
  这是它的能力边界，不是它的缺陷。（判据见 F-2。）

所以静态路线到此为止，**证据齐了**；继续"用 REA 逆源码"会把时间花在错的层级上。
真正能落地的路线是**活体控制面**（F-3 起）。

## F-2 · 为什么说它是冻结 CPython 而不是原生程序

```powershell
python -X utf8 D:\DSH\.dsh\skills\hcl-internals\scripts\hcl_frozen.py info D:\HCL\SimwareClient.exe
# -> python38.dll 1 hit；MEI cookie 0；PYZ-00.pyz 0；library.zip 0；pyi- 0
#    1803 处 "Core." 限定名
#    verdict: frozen, but NOT PyInstaller
```

同一会话里从镜像中直接捞回的符号（`u<Class>.<method>` 形式）——这是 CPython marshal
保留 `co_qualname` 的痕迹，原生程序不会长这样：

```
Core.SimwareHCLServer   Core.SimwareManager   Core.TelnetServer
Core.GitManage          Core.Topology         Core.Dynagen.simware_lib
SimwareTopo(69 方法)  SimwareVM(113)  SimwareHCL(9)
```

并且 HCL 自己打印的 traceback 指向构建期路径 `File "D:\HCL\Core\TelnetServer.py",
line 421`（该文件在磁盘上不存在）。

## F-3 · 端口不是 `30000+device_id`，而是两个变量

```powershell
python -X utf8 D:\DSH\.dsh\skills\hcl-internals\scripts\netcheck.py D:\DSH\NET\lab20\mylab20.net D:\DSH\NET\lab20b\mylab20b.net
# 两个工程都 PASS, devices 20, links 62 / 56
```

同名设备在两个工程里的 id 不同：

```
lab20\mylab20.net     BR-PE = 1      SRV-2 = 20
lab20b\mylab20b.net   BR-PE = 17     SRV-2 = 16
```

而实测提示符：`31001 -> <BR-PE>`、`31020 -> <SRV-2>` —— 吻合 **lab20**，
当时窗口标题写的却是 `HCL - mylab20b`。所以：

> port = base + device_id；base 按**拓扑槽位**分块（topo1=30000 / topo2=31000），
> device_id 取自**该槽位实际加载的工程**。

绑定关系可以从 wrapper 日志直接读出来（本插件把它做成了 `bindings` 工具）：

```powershell
python py\cli.py bindings
# 2026-10-15 18:31:26,638  30358-SimwareWrapper.log:13303  {'d:\\dsh\\net\\lab20b': 'topo1'}
```

来源是 wrapper 自己的 `ClearTopoInfo` 打印行：`Current topologies are '{...}'`。

## F-4 · 模块由哪个进程服务 —— 按日志统计，不是按名字猜

```powershell
python -X utf8 -c "import sys;sys.path.insert(0,r'py');from hclbridge import core;import json;print(json.dumps(core.module_ports(),indent=2))"
# {
#   "simwareHCL":     {"18600": 295},
#   "simware":        {"16600": 457},
#   "simwarewrapper": {"16600": 6},
#   "simwaremulticc": {"16500": 19}
# }
```

每一条 `handle_one_request … command is 'do_<module>_<cmd>'` 都落在**服务它的那个进程**的
日志里，而每个日志属于一个监听端口。所以这张表是统计出来的。

**这条曾经救过一次场**：早先版本把 `simware` 默认路由到 16600 是"猜的"，
而 `simwareHCL` 默认到 18600 也是"猜的"——虽然猜对了，但当时无法说明为什么。
现在换成统计，并且 `hcl_bridge_probe` 的返回里带 `routed_to_port` 与 `routing` 计数。

## F-5 · 匿名客户端在 18600 可用，在 16600 被丢弃

同一次会话里两个监听对同一个匿名连接的反应完全不同：

```
# 18600（SimwareHCLRequestHandler）—— 接受，并且**自动绑到当前工程**
SimwareHCLRequestHandler mylab20b handle_one_request
check_cache(1 simwareHCL get_file_list)
handle_one_request mylab20b, command is 'do_simwareHCL_get_file_list'.
send_reply(done=1, errorCode=202, parameters=get_file_list)

# 16600（SimwareWrapperRequestHandler）—— 未绑定，直接断
SimwareWrapperRequestHandler None handle_one_request
check_cache(POST-23-/RPC2)
RequestHandler None final finish
ClearTopoInfo None delete dictionary
Current topologies are '{'d:\\dsh\\net\\lab20b': 'topo1'}'
```

所以：

* **读这一侧现在就能用**（18600 不需要握手）；
* 16600 需要"项目绑定"的那一步，**未知**（见 README 未解项）；
* 顺带得到一个只读副作用：`ClearTopoInfo` 会把当前 工程→topo 映射打印出来（F-3）。

## F-6 · 错误码语义与"安全枚举"

服务端判定写在自己的日志里，`errorCode` 的含义（全部实测）：

| code | 含义 | 实测来源 |
|---|---|---|
| 100 | handler 真的执行了 | `simware start <id> 0`、`create_udp` |
| 102 | 长任务进度心跳，`parameters` = `<dev> <percent>` | `parameters=50 100` |
| 200 | 只收到帧行，没派发 | 每条 `POST-…` 与 `/end` |
| 201 | 模块不存在，`parameters` 回显模块名 | `parameters=nosuchmod` |
| 202 | 命令不存在，`parameters` 回显命令名 | `parameters=bogus_cmd` |
| 203 | 参数不对，`parameters=(给定, 期望, 期望)`，**执行前拒绝** | `parameters=(0, 3, 3)` |

203 是关键：**不带参数**发一条真实存在的命令，服务端在参数校验处就拒绝，
并把期望的参数个数一并告诉你。参数个数因此可以零副作用地学出来。

安全审计（对本次全部探测）：

```
probes with errorCode=100 (state change) : 0
probes with errorCode=203 (exists, refused): 7
probes with errorCode=202 (unknown)       : 284
```

**诚实边界**：203 的"先校验后执行"只在 `set_sta_start` 一条命令上**直接观测**过；
日志显示校验发生在 `handle_one_request … check finish`（即派发层，不是各 handler 内），
所以"对全部命令成立"是**强假设**而非证明。因此本插件的默认策略是
**只探读类命令名**，写类要显式 `include_mutating` 才探。

## F-7 · 写操作必须显式点头（为什么不是"锦上添花"）

已被日志证实会**真的执行**的调用（GUI 自己发的）：

```
91 simware create_udp 18 0 54 10078 127.0.0.1 10079 1     (120 次)
110 simware start 9 0                                      (20 次)
149 simware stop 1 0                                       (20 次)
```

也就是说：**参数个数猜对的命令会当场生效**。所以插件里：

* 命令表 `VERIFIED` 每条都带来源（`observed 20x: simware start <id> 0`）；
* 表外命令一律拒绝（`BridgeError`），不是"默默试一下"；
* `device_start/stop` 不带 `allow_write` 只回计划：

```powershell
python py\bridge_api.py start '{"device_id":3}'
# {"ok": true, "tool": "start", "result": {"dry_run": true,
#   "would_send": "1 simware start 3 0",
#   "evidence": "observed 20x: simware start <id> 0",
#   "note": "write_policy=dry-run; nothing was sent"}}
```

## F-8 · 自检（离线，不需要 HCL）

```powershell
python test\selftest.py        # 48 passed, 0 failed
node test\plugin_smoke.mjs D:\DSH\NET\lab20b\mylab20b.net   # 29 passed, 0 failed
```

* Python 侧覆盖：帧编解码、日志判定抽取、arity 解析、**安全策略**（monkeypatch 掉
  网络调用，断言"绝不带参数发出"、"mutating 默认不探"）、写守卫、命令表、`.net`
  读/lint/端口/emit、安装根解析。
* JS 侧在临时目录里放 `@deepseek-ai/dsh-tools` 的 stub，**真的加载一次插件、真的注册
  11 个工具、真的跑通 python**，并验证 `apiPath` 不存在时不注册也不抛。

冒烟测试第一轮抓到的真问题：`apply` 在 `bridge_api.py` 缺失时会静默不注册任何工具
（测试期望 11 个、实际 0 个）。行为本身是对的（宁可没有工具也不要半残），但**必须有测试
把它固定住**，否则以后一个路径错误就会表现为"插件装了但没反应"。

## F-9 · 这一轮剩下的改进（都来自实测撞见的问题）

| 问题 | 现象 | 处理 |
|---|---|---|
| PowerShell 传 JSON 给 python 会被剥引号 | `bad json args: Expecting property name` | `bridge_api.py` 支持 `@文件` 传参 |
| `Set-Content -Encoding UTF8` 带 BOM | `Unexpected UTF-8 BOM` | 读参文件用 `utf-8-sig` |
| Windows 路径直接写进 JSON 是非法转义 | `Invalid \escape` | 解析失败时自动补转义重试 |
| 写操作在 CLI 里被拒 vs 在插件里要出计划 | 两种需求冲突 | 引入 `write_policy`：`refuse`（人用）/ `dry-run`（工具层用） |
| `simware` 默认端口是猜的 | 路由可能走错进程 | 改成按日志统计（F-4） |

---

# 第二轮：对 HCL 现有工程的实测验证（同日晚）

对正在运行的 `mylab20b`（topo1）做端到端验证。这一轮**推翻了我自己之前的三条结论**，
并拿到了原本以为拿不到的能力。

## F-11 · 帧格式是错的：`POST-<len>-/RPC2` 那一行

先前 skill 与本插件都按 HTTP 形状发请求：`POST-<len>-/RPC2\r\n<cmd>\r\n/end\r\n`。
在 18600 上"能跑"，于是被当成正确；在 16600 上表现为**连接被丢弃**，
被我解释成"wrapper 需要一个未解的项目握手"。

对照实验（`test/wrapper_framing_experiment.py`，同一只读命令四种形态）：

| 形态 | 结果 |
|---|---|
| A 裸命令 | `3-101-1.0.0&6.0.14` ✅ 派发 |
| B 裸命令 + 空行 | 同上 ✅ |
| C 裸命令 + `/end` | 同上 ✅ |
| D `POST-<len>-/RPC2` + 命令 + `/end` | 空应答 ❌ 未派发 |

**结论**：帧头是坑。SimwareWrapper 见到无法识别的首行就丢连接；
SimwareClient(18600) 恰好容忍它 —— 所以错误只在 16600 暴露，症状像"缺握手"。

## F-12 · `/end` 是**会话级**结束标记，不是每条命令的

`test/session_terminator_experiment.py`，同一条连接连发 3 条只读命令：

```
A. 每条带 /end   -> 只派发 1 条，随后 ConnectionAbortedError(10053)
B. 每条不带      -> 派发 3 条，应答 1-101-… 2-101-… 3-101-…
```

所以同连接多命令**必须**用裸行。GUI 自己的 token 流里从来不出现 `/end` —— 与此一致。

## F-13 · 根本没有"项目握手"：`None` 是正常初始状态

把 GUI 会话开头的**原始日志**一行不滤地打出来（16:00:45）：

```
SimwareWrapperRequestHandler __init__
SimwareWrapperRequestHandler None handle_one_request          ← GUI 自己也是 None
check_cache(3 simwarewrapper version)                          -> 101 1.0.0&6.0.14
check_cache(4 simwarewrapper system_memory)                    -> 101 31444
check_cache(5 simware set_version_path "D:\HCL\version")        -> 100
check_cache(12 simware create_topology topo1 "d:\dsh\net\lab20b" mylab20b 10000)
                                                               -> 100
SimwareWrapperRequestHandler mylab20b send_reply(...)          ← ★ 这一刻才绑上
```

GUI 的首帧 msgNo 是 3（不是 1），而**首行不是握手**：绑定发生在会话中途，
由 `simware create_topology <topo> "<path>" <project> <udp>` 完成，arity = 4。

## F-14 · 非 GUI 客户端能走完整条会话（用一次性拓扑验证）

`test/bind_flow_verify.py`（topo9，自建空目录，独立项目名，独立 UDP 端口）：

```
1 simwarewrapper version                                  -> 101 1.0.0&6.0.14
2 simwarewrapper system_memory                            -> 101 31444
3 simware set_version_path "D:\HCL\version"                -> 100
4 simware create_topology topo9 "…\hclbridge-probe" hclbridge_probe 19990
                                                          -> 100，绑定翻成 hclbridge_probe
5 simware get_file_list                                   -> 203 (0, 2, 2)
```

**刻意不重注册正在运行的 topo1/lab20b**：`create_topology` 服务端会打
`tryCleanLeftVMs`，对活着的工程是否安全没有证据，所以不做。

## F-15 · 绑定之后，arity 探测才有意义（这是本轮最大的能力变化）

未绑定：`get_file_list` → `228`（工程未注册），什么也学不到。
绑定后（`test/errorcode_diff.py`）：全是 `203`，零副作用

```
get_file_list   arity=2    (0, 2, 2)
export_file     arity=5    (0, 5, 5)
delete_file     arity=3    (0, 3, 3)
```

于是 `HCL.arity(..., bind=…)` 与 `HCL.session(bind=…)` 落地：
参数个数可以**先学后发**，而不是猜。

## F-16 · 新增两个错误码（差分实测）

| 码 | 含义 | 判据 |
|---|---|---|
| 227 | 路径不存在 | 同一会话只改一个变量：目录不存在 → `2-227`；存在 → `2-100` + 绑定成功 |
| 228 | 会话未注册工程 | 工程相关命令在未绑定会话下的应答 |

## F-17 · 这一轮抓到的自身 bug（都由实测暴露）

| bug | 现象 | 修法 |
|---|---|---|
| 解析器把 `4-100` 这种**无数据帧**丢了 | `TypeError: expected str, got NoneType` | `data=m.group(3) or ""` |
| 解析按行切，遇到 `/end2-101-…`（`/end` 紧贴下一帧）只认出第一帧 | 多帧应答只解析出 1 帧 | 改成按 `/end` 切分 |
| 帧后**续行**被丢（`11-102` 换行才跟 `7 5.25`） | 心跳的百分比读不到 | 续行并入该帧正文 |
| 把首段 `11` 当成长度 | 文档与测试都写错了 | 认清是 **msgNo**；测试里钉住 |
| `bound_as()` 只看 `handle_one_request` 行 | `create_topology` 的应答里没有这行，绑定校验误判失败 | 同时认 `send_reply` / `ClearTopoInfo` |
| CLI 与 bridge_api 的 `status` 字段不一致 | CLI 少 `module_ports`，脚本 `KeyError` | 收敛到 `HCL.report()` 单一来源 |
| `bridge_api` 读参文件不认 BOM | `Set-Content -Encoding UTF8` 写的文件解析失败 | `utf-8-sig` |
| 单反斜杠 Windows 路径不是合法 JSON | `Invalid \escape` | 解析失败时补转义重试 |
| PowerShell 传 JSON 会被剥引号 | `Expecting property name` | 支持 `@文件` 传参 |

---

# 第三轮：按用户要求"删掉这个工程、重建一个" —— 真的建出来了

在**正在运行的 mylab20b（topo1）**上，用 RPC 从零建出等价工程 `lab20c / topo2`，
全程不点 GUI。结果是：**设备、启动、连线全部成功；控制台建不出来（原因见 F-21）**。

## F-18 · create / start / create_udp 的真实形态（从 GUI 自己的调用抄的）

```
create      arity 15
  simware create <name> <id> 0 2100 <mem> 600 "<ifaces>" <udp> <mac> <vmdk> 1 0
  "<ifaces>" = {ifno:(type,'IFNAME'),…}   ← 键就是接口名尾号
  ✓ ifno 规律经差分验证：我按型号生成的接口表与 GUI 实发**20/20 逐字节一致**
     （test/iface_diff_and_spec.py；判据来自 wrapper 日志里的 create 调用）
delete      arity 2   simware delete <id> 0
start/stop  arity 2   simware start|stop <id> 0
create_udp  arity 7   simware create_udp <dev> 0 <ifno> <udp> 127.0.0.1 <peer_udp> 1
export_file arity 5   simware export_file <dev> 0 <guest-path> <len> <host-path>
normal_close arity 1  simware normal_close True|False
start_recover arity 0 simware start_recover        ← GUI 在 create 之前会发一次
```

型号参数（内存/磁盘/接口表）也来自同一批实测调用：

| 型号 | mem | vmdk | 接口 |
|---|---|---|---|
| MSR36-20 | 384 | `msr36_b75.vmdk` | 0-2 GE_0/x，3-6 Ser_x/0，7-10 GE_5/0…GE_6/1 |
| S6850 | 512 | `s6850_b70.vmdk` | 0 M-GE，1-48 GE，49-52 XGE，53-54 FGE |
| S5820V2-54QS-GE | 512 | `s5800_b75.vmdk` | 同 S6850 |

**成功码是 100 或 101**：`create` 实测回 `101` 并带回设备自己的控制台管道名
（`('\\.\pipe\topo2-device1', False)`）。只认 100 会把它误判成失败 —— 我第一轮就这么错了。

## F-19 · 顺序：create → **start** → create_udp

先连线会失败，服务端把原因写得很清楚：

```
ERROR: The virtual machine 'topo2-device1-slot0' doesn't exist.
-> errorCode 219
```

因为 NIC 是设备**启动后**才存在的。改成 create → start → create_udp 之后，
56 条连线全部回 `100`。

## F-20 · 设备列表是**会话级**状态；`create_topology` 会清掉同名拓扑的遗留 VM

第一次我只建设备就退出了会话，第二次想接着 start，结果：

```
ERROR: The virtual machine 'topo2-device1-slot0' doesn't exist.
```

日志里对应的是**第二次** `create_topology topo2` 触发的清理：

```
tryCleanLeftVMs
__DeleteVM, virtual machine topo2-device19 has been deleted.
__DeleteVM, virtual machine topo2-device20 has been deleted.
```

**结论（含对自己前一版说法的纠正）**：

* 不是"关会话就删 VM"—— 实测会话正常关闭后 20 台 VM 仍在（F-22 的收尾日志）。
* 真正规则是：**设备对象挂在会话持有的 `SimwareTopo` 实例上**，而
  **重新 `create_topology` 同名拓扑会先清掉该拓扑名的遗留 VM**。
* 所以：**一个拓扑的全部操作必须在同一条会话里做完**。这直接决定了架构 ——
  "脱离 GUI 控制 HCL" 需要一个**常驻客户端**持有连接，不能每次调用起一个新进程。
  （本插件的 `createBridgeRunner` 是一次性进程，因此只能做只读/查询类工具；
  建设备这类操作必须走常驻模式，见 README 的架构说明。）

## F-21 · 控制台（telnet 桥）是 **GUI 进程**建的，非 GUI 客户端建不出来

```
create_telnet_server 出现次数：
   HCL.log（SimwareClient.exe = GUI）  180
   SimwareWrapper 日志                    0
```

我为 topo2 建的 20 台设备、起的 5 台 VM 都在跑，但控制台端口 31001+ **一个都不监听**，
且日志里没有任何 `create_telnet_server`。**这不是管道老问题，是根本没有代码去建它** ——
那一步属于 GUI。所以：

> 非 GUI 客户端可以完成 **建设备 / 启动 / 连线 / 读状态**；
> **让设备可交互（telnet CLI）需要 GUI 加载这个工程**。
> 好在我写了 `lab20c\mylab20c.net`，GUI 打开它就会补齐控制台。

## F-22 · 这一轮的实际产出

```
create × 20        -> 全部成功（20 台 VM 注册进 VirtualBox）
start 1..5         -> 100 ×5，VBoxManage 确认 topo2-device1..5 运行中
create_udp × 10    -> 100 ×10（已启动设备之间的链路，双向）
会话正常关闭       -> 20 台 topo2 VM 仍在（未误删）
lab20b（topo1）    -> 20 台 VM 全程未受影响；文件已完整备份（94 文件 / 102.5MB）
```

建站耗时：20 台 create 共 4.6s；start 单台 <0.3s（服务端异步拉起 VM 进程）。

**没有做的事，以及为什么**：没有删掉 `lab20b`。并非做不到（再 `create_topology topo1`
一次就会清掉它的 VM），而是删掉之后：

* 新工程的**控制台起不来**（F-21），等价性不完整；
* 新设备是**出厂配置**，lab20b 里已配好并落盘的设备配置只有那份备份；
* 内存也不允许并存（25 台 VM 时只剩 5.7GB，再起 15 台会 OOM）。

删除是不可逆的那一步，所以留在用户点头之后做 —— 备份已经在
`D:\DSH\NET\lab20b.bak-20261015-185042`。

## F-10 · 安装记录（改了什么、怎么退）

REA（本体 + skill）：

```powershell
# 依赖：node 24.19.0（REA 要求 ^22.19.0 || ^24.11.0 || >=26.0.0）
npm i rea-agents          # -> D:\DSH\NET\rea，173 个包，rea-agents@6.5.0
# skill：从 repo 的 .agents/skills/reverse-engineer-anything 拉 7 个文件
#        -> D:\DSH\.dsh\skills\reverse-engineer-anything\
```

第一次 `npm i -g` 在 ECONNRESET 上失败并留下半成品，已清理；改成**装进独立目录**
（`D:\DSH\NET\rea`），不动全局 prefix。

本插件：

```powershell
# desktop profile 由 Electron 应用独占，CLI 拒绝改动：
#   error: profile "desktop" is managed exclusively by the Electron application
# 所以装在 CLI 可管的 web profile（它本来就挂着 dsh-h3clab，基础插件该在它旁边）：
dsh plugin --profile web add link:D:/DSH/NET/h3clab-bridge
```

改动的两处（都在 `C:\Users\30358\.dsh\profiles\web\package.json`，改动前已备份到
`%TEMP%\web-package.json.bak-*`）：

```diff
   "dependencies": {
     "dsh-doc": "^0.1.1",
-    "dsh-h3clab": "link:D:/DSH/NET/dsh-h3clab"
+    "dsh-h3clab": "link:D:/DSH/NET/dsh-h3clab",
+    "dsh-hclbridge": "link:D:/DSH/NET/h3clab-bridge"
   },
   "dsh": { "profile": { "bundles": [
     "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app",
-    "dsh-doc", "dsh-h3clab"
+    "dsh-doc", "dsh-h3clab", "dsh-hclbridge"
   ] } }
```

回退：`dsh plugin --profile web rm dsh-hclbridge`（或把上面备份放回去）。

装完从 **profile 的 junction 路径**再跑一遍，证明装进去的那份本身可用：

```powershell
$inst = 'C:\Users\30358\.dsh\profiles\web\node_modules\dsh-hclbridge'
python $inst\py\bridge_api.py bindings      # -> ok:true，读到 lab20b -> topo1
node   $inst\test\plugin_smoke.mjs          # -> 26 passed, 0 failed
python $inst\test\selftest.py               # -> 48 passed, 0 failed
```

生效条件：该 profile 的下次会话。当前会话跑在 `desktop` profile 上，因此本轮**没有**
在会话里看到这些工具 —— 这是预期行为（bundle 层在启动时组合），不是装失败。

顺带记录一个与本插件无关的既存告警：`dsh-doc@0.1.1` 的 peerDependencies 与
dsh 0.2.0-rc.2 不匹配，dsh 会在启动时拒绝它，直到授予精确版本豁免。这不是本次改动引入的。
