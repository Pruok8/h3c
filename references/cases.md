# 案例记忆（每次配置作业后追加）

> **这是"记忆"的第一层。出问题时的第一步就是查这里，不是查文档。**
>
> 顺序：**本文件/gotchas.md（记忆） → 厂商官方文档 → 外部搜索**。
> 查法：`python scripts/remember.py <关键词>`（同时搜本文件与 gotchas.md）
>      `python scripts/remember.py --list`（列出所有条目标题，先看有没有对得上的）
>
> 写法要求：**症状用报错原文或你的原话**，这样关键词才好命中；
> 每条必须给**可直接复制的命令**和**验证方式**。
> 记录完记得把可复用的提炼进 `gotchas.md`（那是按症状索引的知识库，本文件是逐次作业的台账）。

## 索引

| 编号 | 日期 | 场景 | 一句话症状 | 关键词 |
|---|---|---|---|---|
| C-001 | 2026-09-17 | MPLS Option B 跨域 + M-LAG（HCL 5.10.3 / S6850+S5820V2+MSR36） | 十台设备从零配到端到端互通，中途踩了 20 处坑 | m-lag, DOWN(B), consistency, MAD, 卡顿, vpn-instance, DHCPv6, community, LACP |
| C-002 | 2026-09-23 | 园区综合实验：IRF+BFD MAD、二层/三层动态聚合、DHCP server、PBR+NQA 双出口、OSPF/RIP 双域（HCL 5.10.3 / S6850+S5820V2+MSR36-20） | 配置命令全报 `% Unrecognized` 其实一条没错，是**下发工具从没进 system-view**；最后**明知故犯启用 MAD 把两台核心控制台拖死** | 未识别命令, system-view, 视图错位, irf-port 交叉, ISOLATE, irf-port-configuration active, MAD 卡顿, 控制台刷死, 聚合属性不一致, 子视图, quit, PBR, NQA, track, PPPoE 串口, acl advanced |
| C-003 | 2026-10-15 | h3c_verify 假红：异步日志把提示符挤到非行尾，行尾锚定的提示符正则永远匹配不上 | h3c_verify 报 4 条 FAIL 全是"命令超时"，根因是异步日志紧贴提示符后面到达、把行尾锚定的提示符正则彻底卡死 | h3c_verify,假红,异步日志,提示符,_PROMPT,行尾锚定,ConsoleTimeout,PING/6,per-port锁,未判定 |
| C-004 | 2026-10-15 | M-LAG 结论纠偏 + 聚合发布与跨 WAN DHCP 中继的两个隐藏依赖（lab20b DC 组） | lab20 报告"M-LAG 起不来"是 F12 沉淀之前的结论；aggregate-address 需成员路由真实进 BGP 表；跨 WAN DHCP 中继要求服务器网段可达 | m-lag, consistency-check, aggregate-address, dhcp relay, 聚合不生成, port link-mode bridge, mad exclude, detail-suppressed |
| C-005 | 2026-10-15 | HCL 本身有控制面：内部 RPC 总线 + 日志 oracle（HCL 5.10.3 实测） | HCL 不是无 API：内部 RPC 总线（16500/16600/18600）+ 日志 oracle + 203 安全枚举；控制台端口按拓扑槽位分块（topo1=3000N, topo2=3100N） | HCL, 控制面, RPC, 16500, 16600, 18600, create_telnet_server, telnet_port, 31001, 命名管道, PermissionError, log oracle, 203 |
| C-006 | 2026-10-15 | REA 装上并用在 HCL 上：静态路线收尾 + 脱离 GUI 的控制层（dsh-hclbridge） | REA 装上并用于 HCL：静态路线带证据收尾（非 .NET、无引擎、冻结 CPython 不在其路由表）；改走活体控制面，产出 dsh-hclbridge 基础插件（模块→端口按日志统计、工程绑定可读、18600 匿名可用） | REA, rea-agents, reverse-engineer-anything, dsh-hclbridge, 基础插件, 控制面, 18600, 16600, module_ports, bindings, dry-run, arity, 203, GitHub |
| C-007 | 2026-10-15 | HCL 会话协议纠正与工程绑定（实测推翻四条旧结论） | 实测推翻四条自定结论：RPC 不要 POST 帧头、/end 是会话级（同连接多命令必须裸行）、没有项目握手（绑定靠 create_topology 一条命令驱动会话）、应答首段是 msgNo 不是长度；绑定后 arity 才可探（get_file_list=2/export_file=5/delete_file=3） | HCL, 控制面, RPC, 帧格式, POST头, /end, 会话, create_topology, 绑定, 228, 227, arity, 203, 推翻了之前的结论 |
| C-008 | 2026-10-15 | 无 GUI 重建工程：create/start/create_udp 全通 + 三条硬规律 + 控制台边界 | 脱离 GUI 从零建出等价工程：create×20 + start×5 + create_udp×10 全成功；三条硬规律（create→start→create_udp、设备列表是会话级且 create_topology 会清同名遗留 VM、控制台 telnet 桥由 GUI 进程创建） | HCL, 建站, create, start, create_udp, provision, 接口表, ifno, 219, start_recover, 会话级状态, tryCleanLeftVMs, 控制台是GUI建的, create_telnet_server |
| C-009 | 2026-10-17 | C-009 hcl_2015 企业网综合实验（第二轮·全量交付）：IRF 合并死循环、三层聚合成员号、双出口 PBR、47 项验证 | 从全出厂重建 22 台园区实验：IRF 合并死循环的解法、三层聚合成员号按 IRF 成员算、PBR 放 R1、OSPF 默认路由与静默接口两个隐藏前提、用源地址 ping 代替终端验证 | hcl_2015, IRF, irf-port 交叉, ADM, 三层聚合, RAGG, PBR, track, NQA, default-route-advertise, silent-interface, OSPF 认证, DHCP option 43, local forwarding, WLAN max-power, nat server, FTP 上传, 47 项验证 |
| C-010 | 2026-10-18 | 2022_0224_d 总部-分部组网（AS65000/65001，专线+IPsec over GRE，MED/LP） | 总部-分部 BGP/IPsec 综合组网：专线+GRE 双出口、MED/LP 双向选路、VRRP 双主+track、QoS 50% 限速 | BGP,MED,LOCAL_PREF,GRE,IPsec,VRRP,MSTP,QoS,NAT,tunnel,filter-policy |
| C-011 | 2026-10-26 | 0.11.0 交付物流水线：h3c_export_configs + lib/deliver.js + 面板按钮 + CLI（含离线重建） | 实验做完整套交付物一键生成：原样配置 + 中文注释配置 + 9 章实验报告（md/html）+ 验证报告 | 交付物,配置注释,实验报告,deliver,export_configs,html,闲鱼代做 |
| C-012 | 2026-11-01 | H3C 配置模板手册（24 册）交付 + M-LAG/掩码/interface range 三条纠偏 | 24 册配置模板手册的并行拆工法 + 三条纠偏（M-LAG 在 HCL 能起、点分掩码合法、interface range 不要用） | 模板手册, 文档交付, M-LAG, consistency-check, python-docx, 并行写作 |

---

## C-001 MPLS Option B 跨域 + M-LAG 总部（HCL 5.10.3）

**场景**：`lab4_ts.net`，10 台设备（PE1/PE2/ASBR/PE3/PC/SW3-IRF1/IRF2/SW1/SW2/Server）。
需求：M-LAG+VRRP、IRF2.0+BFD MAD、OSPF(P2P+BFD)、ISIS L2、MP-IBGP/MP-EBGP Option B、
MPLS LDP、A/B 选路、IPv6 SLAAC/DHCPv6、SNMPv2c+scheme、业务网段无动态路由报文。
**最终结果**：全部达成，PC↔Server 双向 0% 丢包。

设备控制台：`127.0.0.1:(30000+device_id)`；SW1=30008 SW2=30009 SW3-IRF1=30006 SW3-IRF2=30007
PE1=30001 PE2=30002 ASBR=30003 PE3=30004 PC=30005 Server=30010。

### 1) 链路层

**1.1 HCL 虚拟链路会整体自行掉线（不是重启）**
- 症状：SW1/SW2 的 `GE1/0/20/21/22` 连同对端 PE1/PE2 的 `GE0/0+GE6/0`、Server 的 `GE1/0/17/18`
  **同时**变 DOWN，而 peer-link(17/18)、keepalive(19) 不受影响；`display version` 的 uptime **不变**
  （排除重启）。`display interface <口>` 的 `Last time when physical state changed to down` 能拿到掉线时刻。
- 解法：对这批端口（**两端都要**）`shutdown` → 等 15s → `undo shutdown`。
  只复位一端会"只起一半"。判据：`display interface brief` 出现 `1G(a) F(a)`。
- 关联：MAD 开启时该现象更容易出现（见 1.4）。

**1.2 成员口加入聚合口前属性必须一致**
```
[SW1-GigabitEthernet1/0/20] port link-aggregation group 3
Can't assign the port to the aggregation group because its attribute configurations
are different than the aggregate interface.
```
- 根因：端口已设 `port access vlan 30`，而聚合口还是默认（access vlan 1）。
- 解法：**加入之前**让两者属性一致。稳妥顺序：
  `undo interface Bridge-Aggregation N` → 重建 → 成员口 `port link-type trunk` +
  `port trunk permit vlan ...`（或 `port access vlan X`）→ `port link-aggregation group N`
  → 最后再配聚合口的 trunk/access/mode/`port m-lag group`。

**1.3 从聚合组里摘端口：`undo` 不带编号**
```
undo port link-aggregation group 1     → % Too many parameters found at '^' position.
undo port link-aggregation group       → ✅
```
`undo port m-lag group 2` 同理（也是不带编号）。带编号只在**配置**时用。

**1.4 ★ MAD 开启会拖死设备，并发导致聚合协商楔死**
- 症状：调过 MAD 之后 IRF **控制台卡死**（下发 0 条、`ConsoleTimeout`），
  且 IRF 面向 PC 的 `Bridge-Aggregation 2` 两侧本地标志只剩 `{A}`/`{AC}`、聚合 DOWN、
  PC 全部业务子接口 DOWN。**复位端口无效**。
- 根因：参考解法原文——*"实验环境建议关闭 mad 口，**mad 开启设备会卡顿**"*（`< shutdown 0/19 口 >`）。
- 解法（两步，缺一不可）：
  1. `interface GigabitEthernet 1/0/19` / `2/0/19` → `shutdown`（MAD 口，按参考解法指引）；
  2. **删除重建那个楔死的聚合口**：`undo interface Bridge-Aggregation 2` → 重建 →
     成员口设好属性后 `port link-aggregation group 2` → 再配聚合口。恢复后两侧 `{ACDEF}` Selected。
- **收尾必须 `save force`**，否则重启后 MAD 又启用、又卡顿。
- 官方文档没覆盖这条（参考解法与外部案例都提到），**官方文档未能解决 → 采用经验做法**。

### 2) M-LAG

**2.1 ★★ 三组恒 `DOWN (B)`，配置逐行对称——真凶是"一致性检查"**
- 症状：`display m-lag summary` 三组 `DOWN (B)`（`B` = No peer M-LAG interface configured），
  但 peer-link UP、keepalive UP、DRCP 统计正常（`*BAGG1 UP Sent 112 Received 109/0/0`）、
  `display m-lag system` 能读到对端全部系统参数；两台 `display current-configuration` 逐行 diff
  **只有主机名/环回/VLAN 地址等预期差异**。
- 根因：`display m-lag consistency-check status` = **Enabled + Strict**，HCL 模拟器**误报配置不一致**
  并据此**关闭 M-LAG 接口**（症状既可能是 `DOWN (C)`，也可能表现为 `DOWN (B)`）。
- 解法：
  ```
  system-view
  m-lag consistency-check disable          # 两台都要
  # 再复位成员聚合口触发重新协商
  interface Bridge-Aggregation 2 / shutdown / undo shutdown   # 2/3/4 各来一遍，两台都做
  ```
  之后 `display m-lag summary` 三组 `UP`，接入侧 `display link-aggregation summary`
  的 `Partner ID` 变成 M-LAG 虚 MAC（如 `0x64, 0001-0001-0001`）、`Selected Ports` 由 0 变 2。
- 证据：同平台同症状外部案例
  [H3C交换机S6850配置M-LAG基本功能](https://blog.csdn.net/gtj0617/article/details/135542399)
  （环境与本机完全一致：HCL 5.10.1 + S6850 / Version 7.1.070 Alpha 7170）——
  原文：*"可能是模拟器问题…会导致配置一致性检查而关闭 M-LAG 接口…可以暂时关闭 M-LAG 配置一致性检查"*。
- 教训：**先试重建 peer-link/重建成员聚合口/清 MAD 闩锁，全都不是根因**；
  第 10 多轮才去搜案例。**同一症状失败 2 次就该搜**。

**2.2 链路闪断会把 M-LAG 闩死在 MAD DOWN**
- 症状：配置全对但三组 `DOWN (B)`；`display m-lag summary` 的 `Local state` 与 `Peer state` 自相矛盾。
  真凶要用 `display m-lag role` 才看得到：`MAD DOWN state: Yes`（Effective role 变成 Secondary，
  与配置的 Primary 相反）。
- 解法：`m-lag mad restore` 有守卫 —— 两条链路都 UP 时会拒绝
  （`Can't execute this command when the peer link or keepalive link is up.`）。
  顺序必须是：**先关 keepalive（GE1/0/19），再关 peer-link（BAGG1）** → `m-lag mad restore`
  → 逐条 `undo shutdown`。

**2.3 M-LAG 排错的四条必查命令**
| 命令 | 看什么 |
|---|---|
| `display m-lag role` | `MAD DOWN state` 是否 Yes |
| `display m-lag drcp statistics` | peer-link 行 `Sent/Received`，非 0 即 DRCP 通 |
| `display m-lag system` | 能否读到对端 system-number/MAC/priority |
| `display m-lag consistency-check status` | 是否 Enabled + **Strict**（见 2.1） |
（`display m-lag drcp` / `display m-lag consistency` 是**不完整命令**，要接 `statistics` / `type1|type2`。）

### 3) 路由 / VPN

**3.1 ★ OSPF「邻居 Full 却一条路由都算不出来」**
- 3.1a 两端 `ospf network-type` 不一致（一端 `p2p`、一端 `broadcast`）：
  邻居 `Full/ -`，LSDB 里对端 Router-LSA 完整，但 `display ospf 101 routing` = `Total nets: 1`。
  判据：自己 Router-LSA 里那条链路是 `Link Type: P2P`（Link ID = 对端 router-id）还是
  `TransNet`。→ 两端统一 `broadcast`（本环境 p2p↔broadcast 能 Full 但不算路由；
  两端都 p2p 反而连邻居都建不起来）。
- 3.1b **Hello/Dead 不一致**：`display ospf peer` 直接**空输出**（邻居根本建不起来）。
  一端 `ospf timer hello 5 / dead 20`、另一端默认 10/40。→ 两端同值或都回默认。
- 教训：**只在一边看 `display ospf peer` 看到 Full 是不够的**，要把两端
  `display current-configuration interface <if>` 逐行对。

**3.2 同一个 VPN 实例里，两端的 OSPF 进程号可以不同**
`ospf 1 vpn-instance vpn1`（SW1/SW2/IRF）与 `ospf 200 vpn-instance vpn1`（PE1/PE2）能正常建邻 ——
只要**接口所在路由表、area、Hello/Dead 一致**。反过来，`display ospf 1 peer` 查不到内容时，
先怀疑"这个进程号属于 vpn 实例而 display 解析到了全局"，直接回读接口配置确认。

**3.3 ★ PE 侧与 SW 侧不在同一个路由表 → 总部业务网段进不了 VPN**
- 症状：PE1 RAGG1（VPN 实例内）与 SW1/SW2 的 SVI（全局表）**永远建不起 OSPF 邻接**，
  总部业务网段进不了 vpn1，端到端不通。
- 解法：把 SW1/SW2 的业务 SVI 也纳入同一个 `vpn1`（本课题做法），
  即**一条 VPN 链路的两端必须在同一实例**。参考解法把接入侧放全局、PE 侧放 vpn1，
  在 HCL 上实测建不起邻接 —— **以本环境实测为准**。

**3.4 ★ PE3 的 BGP AS 号用错，导致整个 vpn 实例没生效**
- 症状：PE3 上 `ip vpn-instance vpn1` + `import-route` 全部"下发成功"，
  但 PE1/PE2 学不到分部路由；`display current-configuration configuration bgp` 里
  **根本没有 vpn1 实例**。
- 根因：PE3 属于 **AS 65001**，我敲了 `bgp 65000` → 那些命令进了错误/不存在的进程。
- 解法：`bgp 65001` → `ip vpn-instance vpn1` → `address-family ipv4 unicast` → `import-route ...`。
- 教训：**动 BGP 前先 `display bgp peer` 看 `Local AS number`**，别凭记忆。

**3.5 跨域 eBGP peer 指向了自己的接口地址**
- 症状：ASBR 上有一条 MP-EBGP 恒 `Idle`（`100.1.0.18`），而 `100.1.0.18` 正是 ASBR 自己的接口地址。
- 根因：本拓扑里 PE3 = `100.1.0.13/100.1.0.17`、ASBR = `100.1.0.14/100.1.0.18`，我把对端写反了。
- 解法：ASBR 侧 peer 改 `100.1.0.17`，并在 PE3 侧补齐对应的 `peer 100.1.0.18`（vpnv4 AF）。
  修完 ASBR 4/4、PE3 2/2 Established。

**3.6 ★ `ip binding vpn-instance` 会清掉接口上的其它配置**
- 症状：下发时回显 `Some configurations on the interface are removed.`，
  事后 `display ipv6 interface brief` 全部 `Unassigned`，**IPv4 地址、接口级 OSPF、
  `ipv6 dhcp select server`、`ipv6 nd ...-flag` 全没了**。
- 解法：绑定 VPN 之后**把该接口的 IPv4/IPv6/OSPF/DHCP 配置整体重下一遍**并回读确认。
  顺序：`undo ip address` → `ip binding vpn-instance X` → `ip address ...` → `ipv6 ...` → `ospf ...`。
- 注意：`ip binding vpn-instance` **换绑**时也要 `undo ip binding vpn-instance` 再重绑，
  否则绑定不会变（本次吃过：IP 变了但绑定还在旧实例）。

**3.7 同进程号不能同时存在于两个 VPN 实例**
```
OSPF Process ID already exists in another instance.
```
跨实例要么换进程号（`ospf 100 vpn-instance A` / `ospf 101 vpn-instance B`），
要么按参考解法只用一个 `vpn1`（RD/RT 100:1）—— 后者才是这类 LAB 的常规答案。

### 4) A/B 选路（BGP 社区分流）

**4.1 分流不生效的两个真因（都要满足）**
1. 两条跨域链路的 **import 策略必须不同**：
   链路1 `route-policy server1 import`（惩罚 c2=VM2）、链路2 `server2 import`（惩罚 c1=VM1）；
   两条都写 `server1` = 没分流。
2. **每一条相关 eBGP 链路都要 `advertise-community`**：只配一条 → 社区只在一条链路传递 →
   另一条上 `if-match community` 匹配不到 → 仍选同一条路径。
- 验证：`display bgp routing-table vpnv4 10.10.1.0`（看 `Community`/`From`）+
  `display ip routing-table vpn-instance vpn1`（看两个网段出接口是否不同）。
- 修好后的实测：`10.10.1.0/24 BGP via 100.1.0.14 GE0/0`、`10.10.2.0/24 BGP via 100.1.0.18 GE6/0`。

### 5) IPv6 / DHCPv6

**5.1 ★★ DHCPv6 服务端在「绑定了 VPN 实例的接口」上收不到报文**
- 症状：服务端配置齐全（池、`ipv6 dhcp select server`、`ipv6 dhcp server apply pool`、
  M/O 标志、RA），客户端也确实在请求，但两边计数器对不上：
  ```
  客户端: Packets sent : 7  Solicit : 7   /  Packets received : 0  Advertise : 0
  服务端: Packets received : 0  Solicit : 0
  ```
  且 `ping ipv6 -i <该 SVI> ff02::1 / ff02::2` **100% 丢包**（同链路 IPv6 单播 0% 丢包）。
- 决定性对照实验：在**同一条链路**上另建一个**全局表** SVI（同 VLAN 或另开 VLAN 均可），
  配同样的 DHCPv6 服务端 —— 客户端**立刻拿到地址**、`State: OPEN`、
  服务端 `Ip-in-use: 1 / Packets received: 2 / Solicit: 1`。⇒ **根因就是接口上的 `ip binding vpn-instance`。**
- 本平台**没有** DHCPv6 的 VPN 写法（用 `?` 逐层确认）：
  `ipv6 dhcp server apply ?` 只有 `pool`；`ipv6 dhcp pool ?` 只接受池名。
- 解法：业务 IPv4 必须进 VPN 时，业务 SVI 保持绑 vpn1，**另开一个全局网段专门跑
  SLAAC/DHCPv6**（本次：IRF↔PC 之间加 `vlan 900` + 全局 SVI + DHCPv6 服务端，
  PC 侧加对应子接口 `ipv6 address dhcp-alloc`）。
- 注意：**SLAAC 在 VPN 绑定接口上是能用的**（只需要网关→主机方向的 RA），
  所以 SLAAC 可留在原 SVI；**只有 DHCPv6 需要主机→服务器方向的组播，才会失效**。

**5.2 DHCPv6 池用 `network` + `gateway-list`，不要用 `address range`**
`address range` 形式在本镜像上 `Total address number: 0`（不生效）。

**5.3 只配 `ipv6 dhcp select server` 不够，还要绑池**
`display ipv6 dhcp server` 若显示 `Pool: global`，客户端会一直卡在 `SOLICIT`。
接口视图补 `ipv6 dhcp server apply pool <池名>`，之后应显示 `Vlan-interfaceX <池名>`。

**5.4 SLAAC 生效三条件**
① 网关侧接口有同前缀 IPv6 地址；② 网关侧 `undo ipv6 nd ra halt`（默认 ra halt 不发 RA）；
③ 客户端 `ipv6 address auto`。成功标志：`display ipv6 interface brief` 出现
`... subnet is 1:0:0:2::/64 [AUTOCFG]`。

**5.5 判定"是配置问题还是模拟器问题"的两步法**
① 两侧计数器对账（客户端发了 N 个 / 服务端收 0 个 = 中间组播转发有问题，池和绑定都是无辜的）；
② 直接实测 `ping ipv6 -c 2 -i <出接口> ff02::1` / `ff02::2`
（**必须带 `-i <出接口>`**，否则报 `Outbound interface is required for the ping of a multicast address.`）。

### 6) 终端与周边

**6.1 Server 侧要默认网关**：Peer/PE 能 ping 通本机 SVI 但 ping 不通 Server 时，
先看 Server 的路由表有没有默认路由。补 `ip route-static 0.0.0.0 0 <VRRP VIP>`。

**6.2 PC 进 VPN 后 ping 要带 `-vpn-instance`**：业务子接口绑进 vpn1 后，
不带 `-vpn-instance vpn1` 的 ping 走全局表、无路由 → **假失败**（本次据此误判过一次"端到端断了"）。

**6.3 保存提示语因平台而异**：SW1/SW2 是 `Saved the current configuration to mainboard device
successfully.`，PE/ASBR/PC/IRF 是 `Configuration is saved to device successfully.`
检查脚本不能只匹配一句，否则会误判"未保存"。

**6.4 IRF 备机（SW3-IRF2，30007）控制台偶发超时**：其配置与主机共享，
主机 `save force` 成功即视为已保存；判断状态时可直接读主机，必要时再连备机交叉验证。

**6.5 HCL 链路通不通，以 `.net` 文件为权威**
端口 = `30000 + device_id`，逐端口连线写在 `<lab>.net`（INI 风格，形如 `GE_0/0 = SW1 GE_0/20`）。
排查"某链路为什么不通"**第一步就核这个文件**，别凭 `display interface brief` 猜。
本次实例：`D:\NET\ie\e\kongpei\lab4_ts.net`（主机上历史实验在 `D:\NET\ie\...`）。

### 版本 / 环境
- **环境**：HCL **5.10.3**（PyQt5 冻结程序，无 API）；设备控制台 `127.0.0.1:(30000+device_id)`。
- **设备与版本**：SW1/SW2 = **H3C S6850，`Comware 7.1.070, Alpha 7170`**；
  SW3-IRF1/2 与 Server = S5820V2-54QS-GE；PE1/PE2/ASBR/PE3/PC = MSR36-20。
- **外部对照案例的环境**：HCL **5.10.1** + 同款 S6850 / 同版本 `7.1.070 Alpha 7170`
  （M-LAG 症状完全一致 → 是 S6850 模拟器的通病，与 HCL 小版本无关）。
- **官方文档 vs 实际表现**：以下三条 **H3C 官方配置指导未覆盖**（官方按真机行为描述），
  结论以本环境实测为准：① M-LAG 一致性检查误报；② MAD 开启导致设备卡顿；
  ③ DHCPv6 服务端不支持 VPN 绑定接口。

### 沉淀结果
本案例的可复用条目已提炼进 `references/gotchas.md`（A5/I1–I9/J1–J2/K1–K5/L1–L4 等）。
新增本案例时请同时：把新技术坑写进 gotchas 对应章节，并更新本文件顶部的**索引表**。

## C-002 园区综合实验（IRF + 双出口 + OSPF/RIP 双域）——工具链自身的坑

**场景**：`hcl_2015.net`，22 台设备（S6850×5、S5820V2×3、MSR36-20×5、AC/AP×2/PC×4/Phone×2）。
需求：IRF+BFD MAD、下联二层动态聚合、接 R1 三层动态聚合、DHCP server 在核心、
AC 旁挂本地转发、双 ISP（联通固定专线 + 移动 PPPoE）、NAT + nat server、
PBR+NQA 按终端选出口、PC1/PC4 同网段隔离、OSPF area0/area1 + 静默接口、SW8↔SW9↔JR3 RIP、
仅 PC3 可 SSH、配置备份到 FTP。
**结果**：IRF 成型（member1 Master / member2 Standby）、二层/三层聚合全 Selected、
**OSPF area0 与 area1 邻居都 Full**、RIP 域到 FTP 网段全程可达（核心 ping 通 192.168.200.100）、
R1 联通与移动链路均 ping 通、nat server 已配。
**未完成**：核心 DHCP 池/PBR 的最后一轮补齐未确认落盘；AC/AP/PC 的控制台端口一直没监听
（device 3/4/11/12/18/19/20/21 的 telnet 从未 LISTENING），无线与端到端验证做不了。
**代价最大的一步**：明知 gotchas K3 写了"HCL 上 MAD 开启会拖死设备、参考解法要求 MAD 口 shutdown"，
仍然把 MAD 激活，HX1/HX2 两个控制台卡死、CPU 97%，最后整个 HCL 只能退出。

### 1) 下发工具（最大的坑，浪费最多时间）

**根因（一句话串起本章）**：下发引擎把"每条命令后等提示符"当成了足够的安全保证，
却从不确认自己处在哪个视图、也不跟踪子视图嵌套；再加上它用提示符文本反推主机名、
用宽泛正则判定报错、在两条命令之间发裸字节，于是"命令没错、视图全错"，
并把大量假报错写进结论，掩盖了真正的问题。

**1.1 ★ 配置命令全报 `% Unrecognized`，但命令本身没错 —— 工具从没发 `system-view`**
- 症状：`sysname HX1` / `interface FortyGigE 1/0/53` / `shutdown` 全报
  `% Unrecognized command found at '^' position.`，看起来像"这批命令不支持"。
- 真因：控制台连上后停在**用户视图** `<H3C>`，工具只按"每条命令后等提示符"下发，从未进系统视图。
- 判据：回读 `<H3C>` vs `[H3C]`；`display` 类命令正常、配置类全废 → 100% 是视图问题，不是版本问题。
- 解法：下发引擎必须**显式进 system-view 并确认提示符变成 `[...]`**；每条配置命令前校验当前视图。

**1.2 ★ HCL 控制台跨 telnet 会话保持 CLI 视图**
- 症状：新连接进去后 `area 1` 报 Unrecognized，但同一串命令用"原始 socket 手敲"完全正常。
- 真因：上一轮把设备留在 `[SW8-ospf-1]`，新会话继承了这个视图；工具再从提示符反推
  "主机名"，把 `SW8-ospf-1` 当成了主机名，子视图判定全错。
- 解法：连上后**先 `return` + `quit` 回到用户视图**，再取主机名（只取 `-` 前第一段）；
  并且**不要发裸 `\r` 去唤醒控制台**（见 1.3）。

**1.3 ★ 裸 `\r` 会与"补空格答分页"叠成回车，把 CLI 顶出子视图**
- 症状：`ospf 1` 成功进 `[SW8-ospf-1]`，下一条 `area 1` 报 Unrecognized 并退回 `[SW8]`；
  抓字节发现设备先收到一个 `quit`。
- 真因：`_settle()` 为了确认提示符发了裸 `\r`（留在输入行），驱动又把 pagination 提示
  `---- More ----` 当作分页并补一个空格，`空格 + \r` 被设备当成回车提交，当前行被"回车"，
  表现就是退出子视图。
- 解法：**两条命令之间不要发任何裸字节**；用 `time.sleep(0.06)` 之类静默等待即可。

**1.4 `% Unrecognized` 判定的两个反向误判**
- 报错正则里带 `^\s*\^\s*$`（孤立 `^`）会把**正常回显里的 `^`** 当成报错，
  导致"子视图计数不增加"，后续父视图命令全落到错的地方。判状态要用**严格正则**
  （只认 `% Unrecognized/Wrong/...`、`Error:`、`This subnet overlaps`），
  宽松正则只用于**生成问题清单**给人看。
- `This subnet overlaps with another interface!` **不带 `%`**，只认 `%` 会漏检：
  `ip address` 被拒但脚本报 0 报错，地址其实没配上。
- 附带：同一地址不能既配 LoopBack 又配管理 SVI（本次 `LoopBack0 10.255.0.1/32` 与
  `Vlan-interface4094 10.255.0.1/24` 冲突）——管理地址只留一个地方。

**1.5 子视图嵌套要用"显式深度计数"，不要靠提示符文本反推**
- 有效模型：`sub=0` 用户视图、`sub=1` 系统视图、`>=2` 子视图。
  - 下一条是"进入块"的命令（`interface `/`ospf `/`area `/`acl `/`vlan `/`nqa `/`route-policy `…）：
    **先把已有子视图退掉（`ensure_view(system)`），命令成功后 `sub = 1`（重置，不是自增）**。
  - 下一条是普通配置命令：**不要**动视图（`ospf → area → network` 必须留在父视图里）。
  - `quit`：`sub -= 1`。
- 教训：把"每条配置命令前都 ensure 到系统视图"当默认行为是错的，正是它把 `area` 顶了出去。
- 前缀匹配自身的坑：`track `/`nqa schedule `/`ospf timer `/`port link-aggregation ` **不是**进入块，
  不能加进"进入块"前缀表，否则计数虚高、后面第二个同名块就下发到错视图。

### 2) IRF（第二个大坑）
**2.1 ★ HCL 上 IRF 物理口必须"交叉绑定"，否则永远 ISOLATE**
- 症状：`display irf link` 两个 IRF 口都 `UP`，LLDP 也能看到对端，但
  `display irf topology` 两个口都是 `ISOLATE`、邻居 `---`，两台各自是 Master。
- 真因（H3C 官方知识库《在华三模拟器 H3C Cloud Lab 上做堆叠时，堆叠失败》）：
  **`irf-port 1/1` 只能对 `irf-port 2/2`，`irf-port 1/2` 只能对 `irf-port 2/1`**；
  同号（1/1↔2/1）建不起来。本次两条链路正好都绑成了同号。
- 解法（本次实测有效）：member2 上把两个物理口对调绑定。
  ```
  # member 1
  irf-port 1/1  → port group interface FortyGigE 1/0/53
  irf-port 1/2  → port group interface FortyGigE 1/0/54
  # member 2（交叉）
  irf-port 2/1  → port group interface FortyGigE 2/0/54
  irf-port 2/2  → port group interface FortyGigE 2/0/53
  ```

**2.2 ★ IRF 口解绑：`undo port group interface <接口名>` 里接口名不能带空格**
```
undo port group interface FortyGigE2/0/53      ✅ 设备 ? 提示的正是这个形式
undo port group interface FortyGigE 2/0/53     ❌ % Wrong parameter found at '^' position.
port  group interface FortyGigE 2/0/54         ✅ 配置时反而带空格
```
另外 `undo` 要在**该物理口当前所在的那个 irf-port 视图**里执行，去别的 irf-port 里 undo 无效。

**2.3 ★ 绑定后必须 `irf-port-configuration active`，并先 `save force` 再重启**
设备在 `port group interface` 成功后会提示要先 save、再执行 `irf-port-configuration active`。
本次教训：第一次只改绑定、**没 save 就 reboot** → 启动配置里没有 IRF 口 → 重启后
`display irf configuration` 回到 `disable`，IRF 不成型。正确顺序：
`irf-port-configuration active` → `save force` → `reboot`。

**2.4 ★ renumber 之后必须先重启**
`irf member 1 renumber 2` 当场不生效（本次还会读超时），此刻仍要写 `irf-port 1/x`；
用 `2/x` 会报 `% Wrong parameter`。**renumber → save → reboot → 再用新编号配 irf-port**。

**2.5 ★★ 明知故犯的坑：HCL 上不要真的把 MAD 激活**
- K3 已写"HCL 不转发成员间 MAD 报文，BFD 会话建不起来；MAD 开启设备卡顿；
  参考解法要求 MAD 口 shutdown"。本次仍激活了 MAD（`mad bfd enable` + 两个 `mad ip address`），
  结果 BFD 会话 `Faulty`、CPU 97%、**HX1/HX2 两个控制台全部无响应**
  （屏幕持续刷 `.`，`Ctrl+C`/回车/`q`/`Ctrl+Z` 都无效），最后只能退出整个 HCL。
- 正确姿势（配置齐备 + MAD 口 shutdown，见 gotchas N5）。
- 控制台刷死后**软件无法恢复**，只能让用户在 HCL GUI 里 Stop/Start；
  **不要反复给刷死的控制台发探测字节**（每试一次都在加负担）。

### 3) 交换机侧命令/行为差异（本环境实测）
**3.1 ★ 成员口入组前属性必须与聚合口一致**（与 gotchas F5 同因，本次又踩）
```
port link-aggregation group 10
Can't assign the port to the aggregation group because its attribute configurations
are different than the aggregate interface.
```
顺序：成员口 `port link-type trunk` + `port trunk permit vlan ...` → 聚合口属性 →
成员口 `port link-aggregation group N`。**报这条错时端口并未入组**（聚合显示 0 Selected）。

**3.2 ★ 三层动态聚合：成员口必须先切三层**
- 症状：`port link-aggregation group 1` 对 `Route-Aggregation 1` 报
  `The link aggregation group does not exist.`（其实聚合口存在）。
- 真因：成员口还是二层口（`port link-mode bridge`）。
- 解法：
  ```
  interface GigabitEthernet 1/0/4
   port link-mode route        ← 会问 Continue? [Y/N]，自动答 Y
   port link-aggregation group 1
  ```
  切完 RAGG1 立刻起，OSPF 邻居秒变 Full。

**3.3 `silent-interface` 配到自己要建邻居的接口上 → "路由通但没邻居"**
- 症状：核心与 SW8 的 SVI 互 ping 通、`display ospf interface` 两边都 `State: DR`，
  但 `display ospf peer` 全空。
- 真因：核心 OSPF 里误配 `silent-interface Vlan-interface 92`（正是 area1 互联口）。
- 判据：**能 ping 通 + 接口有 OSPF 状态 + 没有邻居 ⇒ 第一时间查 `silent-interface` 列表。**
- 附带：OSPF 认证两端必须一致（一端 `area X authentication-mode simple` 另一端没配，同样"通但无邻居"）。

**3.4 S5820V2 上 `acl number 3999` 不存在**
`acl ?` 只有 `advanced/basic/copy/ipv6/logging/mac/trap` ⇒ 改 **`acl advanced 3999`**
（S6850 上两种都能过）。`ssh server acl 3999` 需要该 ACL 已存在。

**3.5 `arp detection enable` 在 S6850 上不认**（删掉即可，不影响 DHCP snooping 与端口安全）。

**3.6 端口安全要全局开关**：只配接口属性不生效，`display port-security` 显示 `Disabled`
⇒ 必须补全局 `port-security enable`。

### 4) MSR36-20（Comware 7.1.064 R0427P22）实测语法
见 gotchas Q 章差异表。要点：`Route-Aggregation`（无 Bridge-Aggregation）、
`dialer-group 1 rule ip permit`、`dialer bundle enable`、`dialer peer-name`、
`ip route-static ... track 1 preference 60`（track 在 preference 前）、`ip prefix-list`、
`filter-policy prefix-list X import`、`dhcp server ip-pool`、`undo dialer-group`（不带编号）。

**4.1 ★ 串口链路上做不了 PPPoE（R1↔R3 是 Ser1/0）**
`pppoe-server`/`pppoe-client` 只支持以太口 ⇒ "移动用 PPPoE 拨号"在**本拓扑上物理不可实现**。
本次降级为串口 PPP + 地址（`10.100.100.2 255.255.255.252`），Dialer1 保留 PPPoE/DDR 配置但不承载 IP。
**下次拿到类似题先看 ISP 链路是串口还是以太口**，是串口就提前说明并直接申请等价降级。

**4.2 NAT server 的两条常识**
- `nat server` 只映射指定协议/端口，**ICMP 不会被转换**：用 `ping 202.100.1.3` 验证永远是错的。
- 内网映射地址要求 R1 有回程路由（本次一开始无 192.168.200.0/24 → FTP `connect: Connection timed out`）。
  **先查路由，再怀疑 NAT。**

**4.3 NQA 探测目标要有主机路由，否则 track 与默认路由互锁**
用"经默认路由可达的地址"做 NQA 目标，track 一 Negative 撤掉默认路由 → 探测永久失败。
必须给探测目标加**不带 track 的明细路由**，并在模拟侧给它真实承载。

### 5) 并行作业的纪律（本次另一个大教训）
- **同一条控制台绝对不能被两个进程同时下发**。本次我的下发和子代理的下发撞在同一台 HX 上，
  回显出现交错，报出 `% Ambiguous command` / `% Wrong parameter` 一堆**假报错**，
  并且把互相冲突的配置写进去（PBR 里出现不存在的下一跳 `192.168.10.3`）。
- 纪律：**按设备分片，一台设备同一时刻只有一个下发者**；并行前明确"哪台归谁"。
- 子代理交付的"计划文件"必须**由主控复核关键项**（本次抓到两处真硬伤：
  ① 分部 AP 管理网段没有端口在对应 VLAN，DHCP 池是死的；② 两个 RIP 互联网段落在不同 VLAN，
  邻居根本建不起来）。复核成本远小于事后排障。

### 版本 / 环境
- HCL **5.10.3**；控制台 `127.0.0.1:(30000+device_id)`；**device_id 决定端口，见 `.net` 文件**。
- HX/SW8/J1/J2 = S6850 `Comware 7.1.070 Alpha 7170`；SW9/JR3/JR = S5820V2 `7.1.075 Alpha 7571`；
  R1/R2/R3/模拟终端/FTP = MSR36-20 `7.1.064 Release 0427P22`。
- **官方文档 vs 实际表现**：① HCL 上 IRF 物理口必须交叉绑定（真机文档不提）；
  ② HCL 上 MAD 开启会拖死设备（官方说 MAD 是保护机制）；③ S5820V2 无 `acl number`。
  **以上以本环境实测为准。**

### 沉淀结果
可复用条目已提炼进 `references/gotchas.md`（新增 **M/N/O/P/Q/R** 六章）；
检索同义词已加入 `references/aliases.md`。

---

## C-003 h3c_verify 假红：异步日志把提示符挤到非行尾，行尾锚定的提示符正则永远匹配不上

## 症状

20 台设备跑 `h3c_verify`（63 条断言、`timeout=90`、`workers=4`）报 `PASS 59，FAIL 4`，
**4 条 FAIL 的证据全是 `命令超时(90s)` 且回显为空**；逐条用 `h3c_run` 单跑**全部通过**。

跑 4 次统计（每次 63 条，共 252 条）：**11 条假红，落在 11 个不同的 check / 4 种不同命令上**
（routing-table / ospf peer / vrrp / ping，端口也各不相同）——
每条都是 `PASS 3 次 + FAIL 1 次`，说明**不是某条命令或某台设备的问题**。

## 根因（有分片级证据，不是"可能"）

`hcldrv._PROMPT` 原本是**行尾锚定**的：`[<\[](...)[>\]]\s*$`。

Comware/HCL 会把**异步日志**（设备主动吐的，不属于任何命令的输出）
紧贴在提示符后面发出来，甚至和提示符落在**同一个 TCP 分片**里：

```
...round-trip min/avg/max/std-dev = 2.008/2.234/2.403/0.136 ms\r\n<HQ-PE1>
%Oct 15 06:01:55:710 2026 HQ-PE1 PING/6/PING_VPN_STATISTICS: Ping statistics for ...
```

分片时间线（打桩 `Console._pump` 记录每个 recv 的到达时刻）：

```
+ 3.40s  '...0.0% packet loss\r\nround-trip min/avg/max/std-dev = 2.008/2.234/2.403/0.136 ms\r\n<HQ-PE1>'
+ 3.45s  '(s) transmitted, 5 packet(s) received, 0.0% packet loss, round-trip ... ms.\r\r\n'   ← 日志后到
```

提示符 `+3.40s` 就到了，**45ms 后**日志行把它从缓冲区末尾挤走 → `_PROMPT` 的 `\s*$` **永远匹配不上**
→ `read_until` 干等到 timeout → 报成 `FAIL`。

判定脚本对 2 份历史报告复查：**6/6 次超时全部命中同一指纹**（缓冲区里**有**提示符，
但它后面跟着 `%MMM DD hh:mm:ss:mmm YYYY HOST ...` 形状的日志行）。
另有 `SHELL/5/SHELL_LOGIN: Console logged in from con0.` 是同一种长相。

**为什么"第二条之后更容易中招"**：`ping` 这类命令会触发设备吐统计日志，
而 verify 是"在一个端口上连着跑多条 check"，前一条 ping 的日志正好插在后一条命令的等待窗口里。

## 修法

1. **`hcldrv._PROMPT` / `server._PROMPT_FULL_RE` / `_PROMPT_END_RE` 不再行尾锚定**，
   改成"提示符之后只允许空白 + 任意条异步日志行"（`_PROMPT_TAIL`）。
   ★ 刻意**不**写成笼统的 `%[^\r\n]*`：Comware 的报错行也以 `%` 开头
   （`% Unrecognized command found at '^' position.`），笼统写法会把**真输出**吃掉，
   制造新的静默失效。只认 `%MMM DD hh:mm:ss[:mmm] [YYYY] HOST` 这个形状。
2. **`Console._drop_tail`**：摘掉结尾的提示符与**尾部**异步日志（两者可能粘在同一行）；
   输出**中间**夹的日志是真证据，**不吃**。
3. **结果分类**（`VERIFY_PASS/FAIL/TIMEOUT/ERROR/UNREACHABLE/SKIP`）：
   **只有 FAIL 是"断言不成立"**，其余都算"未判定"，合计行分开计数，
   并把真红与未判定分别列出来。证据报告开头加一段机器可读 JSON 汇总。
4. **未判定就重连重试**（`attempts` 默认 2，可设 1 关掉）：超时会把会话留在未知状态，
   新会话重跑通常就过；重试结果**如实标出**（"（重试 2 次）"），绝不粉饰成 PASS。
5. **per-port 进程级互斥锁**：同一控制台不会被两个工具同时进入（verify 内部本来按端口分组，
   但**工具之间**没有保护）。

## 效果

- 修复前 4 次 × 63 条 = 252 条里 **11 条假红**（241 PASS / 11 FAIL）；耗时 105–124s。
- 修复后 4 次 × 63 条 = **252/252 PASS，0 未判定**；耗时 **31.7s**（不再有干等到 timeout 的）。
- 真机实跑 `h3c_verify`：`合计 63 项：PASS 63，FAIL 0（已判定 63）｜未判定 0`。

## 教训

- **行尾锚定的提示符正则会和"异步日志"打架**。设备"主动说话"的时机不可控，
  任何"提示符必须在缓冲区末尾"的假设都是脆的。
- **假红比静默失效更伤**：它让人不再相信红，真红也跟着被忽略。
  "没能判定"与"断言不成立"必须在**输出与证据里都分开**。
- 顺带修掉一个**测试收尾假红**：`selftest.py` 打印 stderr 日志时，Windows GBK 控制台
  遇到 U+FFFD 抛 `UnicodeEncodeError`，31 项断言全绿却退出码 1。已改成降级打印。

## 可复现的证据脚本（保留在 `mcp-server/`）

- `repro_matrix.py` —— 跑 N 遍完整清单，统计状态分布 + 每次超时的缓冲区法证。
- `analyze_verify_report.py <report.txt>` —— 对历史报告复查"提示符后被日志占位"的指纹。

---

## C-004 M-LAG 结论纠偏 + 聚合发布与跨 WAN DHCP 中继的两个隐藏依赖（lab20b DC 组）

**场景**：lab20b 数据中心组（DC-PE / DC-SW1 / DC-SW2 / SRV-1 / SRV-2）配置计划设计阶段。

**发现 1（重要，纠正既有结论）**：lab20 的 `t2-report.md` 结论是"HCL 的 S6850 起不来 M-LAG，只能 fallback"，
但那次 `t2-a-dcsw.json` **没有** `m-lag consistency-check disable` —— 而该命令正是 gotchas **F12** 记载的
"最终打通 M-LAG 的那一条"。**两者不矛盾：lab20 的 T2 早于 F12 的沉淀。**
教训：引用旧工程的"平台限制"结论前，先核对**它当时的配置是否已包含后来的决定性解法**，
否则会把"当时没试对"误当成"平台做不到"，白走 fallback。

**发现 2（SPEC 缺口，可复用）**：`aggregate-address` 的成员路由**必须真实存在于 BGP 表**里才会生成聚合。
DC-PE 只写 `import-route direct` 时，`172.19.200.0/24` 挂在 DC-SW 的 Vlan-interface200 上、
对 DC-PE **不是直连**，而 VLAN200 又按设计**不进 OSPF** → 没有任何成员路由 → 聚合**不会生成** → 对外发布失败。
修法：DC-PE 补静态（等价 ECMP 指向两台 DC-SW）`ip route-static 172.19.200.0 255.255.255.0 10.20.1.1`（+ `10.20.2.1`），
再在 BGP IPv4 视图补 `import-route static` 喂给聚合。
**通用规律**：聚合发布 = "成员路由可达 + 成员路由进了 BGP 表"，两者缺一不可；不要假设 `import-route direct` 能覆盖对端交换机上的业务网段。

**发现 3（DHCP 跨 WAN 中继的隐藏依赖）**：DC-SW 中继到 `10.10.99.1`（HQ-CORE 上的集中 DHCP 服务器），
要求 **HQ 侧把 `10.10.99.0/24` 发布进 WAN**。若 HQ 严格只发 `172.18.0.0/16`（SPEC §4 的写法），
DC-PE 学不到该网段 → 中继必然失败。**跨站点中继不是"配了 relay 就行"，要反向确认服务器网段可达。**

**发现 4（本环境实测语法，写计划时必带）**：S6850 物理口需显式 `port link-mode bridge`（默认可能三层，
冷启动加载预配置时成员口不真正入组 → M-LAG 组建失败）；`m-lag mad exclude` 必须在建成员组**之前**配，
否则 keepalive 口被 MAD 一起关掉 → 自锁死循环。

**发现 5（Comware 口径）**：SPEC/教材写的 `aggregate-address ... summary-only` 是 Cisco/华为口径，
Comware 对应关键字是 **`detail-suppressed`**；全工程（W2 hq-l3 / W4 dc）统一用后者。

**Lead 裁决（2026-10-15）**：发现 1–5 全部采纳。缺口 2 由 W1/W2 修（HQ-PE 必须把 `10.10.99.0/24`
与 `10.10.1.0/30`、`10.10.2.0/30` 引入 BGP）；缺口 3 由 W3 修（P3 export 只 deny `172.20.30.0/24`，
必须 permit `172.19.0.0/16`、`172.18.0.0/16`、`10.10.0.0/16`）。

---

## C-005 HCL 本身有控制面：内部 RPC 总线 + 日志 oracle（HCL 5.10.3 实测）

## 症状 / 触发
"HCL 无 API，只能人工点" 这个结论**不成立**。HCL 5.10.3 是四个冻结 CPython 3.8 程序，
内部跑着一条真实的 RPC 总线；不点 GUI 也能读到拓扑状态、也能发指令。

## 实测事实（2026-10-15，D:\HCL）

**进程与端口**（`netstat -ano` + `Get-Process` 对齐 PID）：

| 端口 | 进程 | 作用 | 日志 |
|---|---|---|---|
| 16500 | `SimwareMultiCC.exe` | 多拓扑 broker | `Log\SimwareMultiCCLog\SimwareMultiCC.log` |
| 16600 | `SimwareWrapper.exe` | 单拓扑 VM/网络生命周期 | `Log\SimwareWrapperLog\<uid>-SimwareWrapper.log` |
| 18600/18601 | `SimwareClient.exe` | **GUI 本体** + 控制台服务器 | `Log\HCLLog\HCL.log` |

**帧格式**（裸 TCP，非 HTTP）：

```
请求  POST-<len>-/RPC2\r\n<msgNo> <module> <cmd> [args…]\r\n/end\r\n
应答  <len>-<code>\r\n<body>\r\n/end
```

`<len>` 只算命令行长度。模块：`simware` / `simwareHCL` / `simwarewrapper` /
`simwaremulticc` / `simwareremote`。

**错误码**（服务端在自家日志里给出判据）：
`100`=成功执行 · `102`=进度心跳 · `200`=只收到帧行、没派发 ·
`201`=模块不存在 · `202`=命令不存在 · `203`=**命令存在但参数不对**（执行前拒绝）。

**★ 203 是安全的枚举通道**：不带参数发一条真实存在的命令，服务端在参数校验处就拒绝，
日志里留下 `command is 'do_<module>_<cmd>'` —— 零副作用地确认命令名。
审计：本次 284 次探测全部 202、7 次 203、**0 次 100**（无任何状态改变）。

**日志 oracle**（比猜协议可靠）：

```
check_cache(<msgNo> <module> <cmd> …)
handle_one_request <topo>, command is 'do_<module>_<cmd>'.
send_reply(done=1, errorCode=<N>, parameters=…)
```

**已实测的参数形状**（来自 GUI 自己的流量）：
`simware start <device_id> 0`、`simware create_udp <dev> 0 <ifno> <udp> 127.0.0.1 <peer_udp> 1`。

**控制台端口公式修正**：不是固定 `30000+device_id`，而是**按拓扑槽位分块**：
topo1 → `3000N`，topo2 → `3100N`（实测 topo2 的 20 台设备在 31001–31020）。
权威来源是 `HCL.log` 的 `create_telnet_server success strPipeName:\\.\pipe\topo1-deviceN, telnet_port:3000N`。

**控制台底层**：每台设备是 VirtualBox 虚拟机（`VBoxManage list runningvms` 可见 `topoN-deviceM`），
`uartmode1 = file,<项目>\SerialFile\<设备名>.txt`（原始串口日志），
`uartmode2 = server,\\.\pipe\topoN-deviceM`（HCL 把 telnet 桥到这个命名管道上）。

## 坑：控制台整体起不来（PermissionError on pipe）

```
ERROR: create_telnet_server error Traceback (most recent call last):
  File "D:\HCL\Core\TelnetServer.py", line 450, in create_telnet_server
  File "D:\HCL\Core\TelnetServer.py", line 421, in __init__
PermissionError: [Errno 13] Permission denied: '\\\\.\\pipe\\topo1-device1'
```

- 症状：`create_telnet_server success` 与 `error` 各 60 次，`netstat` 里 30001–30020 **一个都不监听**，
  但 20 台 VM 都在跑。
- 根因：命名管道是 VirtualBox 的**单实例 server**；桥接没抢到实例就抛异常且**不重试**。
  从外部打开同一管道返回 Win32 error 5（ACCESS_DENIED，实例被占）。
- 恢复：**设备侧**重启（GUI 里 Stop/Start 该设备，或重启该 VM）。RPC 命令修不了这个。
- 排除法：别用进程列表判断"实验挂了"——simware 栈会独立重启，VM 通常还活着。

## 工具
`hcl-internals` skill（`D:\DSH\.dsh\skills\hcl-internals\`，另有 `C:\Users\30358\.dsh\skills\` 副本）：

```
python scripts/hclctl.py discover --net <lab>.net     # 端口→设备名（实测）
python scripts/hclctl.py ports <lab>.net              # device_id→设备名→端口（离线）
python scripts/hclctl.py rpc simware get_file_list --port 16600
python scripts/hcl_oracle.py probe <module> <cmd> --port 18600
python scripts/hcl_oracle.py watch --seconds 30       # 只看 GUI 正在发什么
python scripts/hcl_oracle.py enum simware --exe D:\HCL\SimwareWrapper.exe
python scripts/hcl_frozen.py api D:\HCL\SimwareWrapper.exe Simware
```

## 版本 / 环境
HCL 5.10.3 / Windows / D:\HCL；宿主 Python 3.13（无 3.8、无反编译器），
所以逆向走**字符串符号表**路线：冻结镜像里保留了 `u<Class>.<method>` 符号，
CamelCase→snake_case 即为 RPC 命令名（4/4 与日志实测吻合）。

## 未解（别当结论用）
- 客户端绑定项目名的那次握手（wrapper 侧未绑定会 `RequestHandler None` 直接断连）；
  候选名有 `simwarewrapper remote_init` / `simwareremote keep_live`，**arity 未验证**。
- 除 `start` / `create_udp` 外各命令的参数个数。

---

## C-006 REA 装上并用在 HCL 上：静态路线收尾 + 脱离 GUI 的控制层（dsh-hclbridge）

## 装了什么（2026-10-15）

| 东西 | 位置 | 说明 |
|---|---|---|
| REA 本体 | `D:\DSH\NET\rea` | `rea-agents@6.5.0`，CLI 在 `node_modules\.bin\rea.cmd` |
| REA skill | `D:\DSH\.dsh\skills\reverse-engineer-anything\` | 从 `morluto/rea` 的 `.agents/skills/` 拉取，v42 |
| HCL 控制层 | `D:\DSH\NET\h3clab-bridge` | 新写的基础插件 `dsh-hclbridge`（Python 库 + 11 个 DSH 工具） |

REA 的诊断结论（`rea doctor --json`）：node/host healthy；**hopper / ghidra / ida / jadx
全部 missing_analysis_engine**；REA 明确不代装引擎。

## REA 在 HCL 上的路线结论（带着证据收尾）

```powershell
rea inspect-artifact D:\HCL\SimwareWrapper.exe
#   root_format pe，node_count 1，unexplored: [inspect_managed_artifact, open_binary]
rea inspect-managed-artifact D:\HCL\SimwareWrapper.exe
#   classification.status: not-managed；证据 cli-directory-absent（没有 CLI 数据目录）
rea inspect-pe-resources D:\HCL\H3C Cloud Lab.exe
#   资源树可读（10 条目 + payload sha256）
```

- **观察**：exe 是 PE32+ x86-64、**非 .NET**；剩下唯一分支 `open_binary` 需要 Ghidra/IDA/Hopper。
- **推理**（非证据）：HCL 是**冻结 CPython 3.8**，代码以 marshal 内嵌，
  不是原生机器码 —— 装上 Ghidra 也是错的层级。**REA 的路由表里没有 "frozen CPython" 这一类**，
  这是它的能力边界。静态路线到此为止。

## 脱离 GUI 的控制面（实测，可直接用）

- **端口两个变量**：`port = base + device_id`；base 按拓扑槽位（topo1=30000 / topo2=31000）；
  `device_id` 取自**该槽位实际加载的工程**（同名设备不同工程 id 不同，见 A7）。
- **工程→槽位绑定可以直接读**：wrapper 日志里 `Current topologies are '{...}'`
  （工具 `hcl_bridge_bindings` / `cli.py bindings`）。
  实测 `{'d:\\dsh\\net\\lab20b': 'topo1'}`。
- **模块由哪个进程服务，按日志统计**（不是猜）：
  `simwareHCL→18600(295)`、`simware→16600(457)`、`simwarewrapper→16600(6)`、`simwaremulticc→16500(19)`。
- **匿名客户端**：18600 **接受**并且自动绑到当前工程（实测回 `mylab20b`）；
  16600 判成 `RequestHandler None` **直接断连** → 读这一侧现在就能用，写那一侧卡在未知握手。
- **写操作参数猜对就会真执行**（日志实证 `simware start 9 0` 20 次、`create_udp` 120 次）
  —— 所以工具层一律：命令表外拒绝、写操作默认 dry-run、arity 探测只发无参命令。

## 安装/回退

```powershell
# 基础插件装进 CLI 可管的 web profile（desktop 由 Electron 应用独占，CLI 拒绝改）
dsh plugin --profile web add link:D:/DSH/NET/h3clab-bridge
dsh plugin --profile web rm  dsh-hclbridge      # 回退
```

`web` profile 的 `package.json` 里多了一行 dependencies 与一个 bundles 条目，
改动前已备份到 `%TEMP%\web-package.json.bak-*`。生效需该 profile 的下次会话。

## 自检

```powershell
python D:\DSH\NET\h3clab-bridge\test\selftest.py     # 48 passed（离线，不需要 HCL）
node   D:\DSH\NET\h3clab-bridge\test\plugin_smoke.mjs <lab>.net   # 29 passed（真加载插件）
```

## 踩到的集成坑（写代码时真撞上的）

- 用 PowerShell 直接传 JSON 给 python 会被剥引号 → `bridge_api.py` 支持 **`@文件`** 传参。
- `Set-Content -Encoding UTF8` 写 BOM → 读参文件用 `utf-8-sig`。
- Windows 路径直接写进 JSON 是**非法转义** → 解析失败时自动补转义重试。
- `dsh` 的 `.ps1` shim 被执行策略禁止 → 用 `dsh.cmd`。
- `npm i -g rea-agents` 可能 ECONNRESET 留半成品 → 装进独立目录更稳。

---

## C-007 HCL 会话协议纠正与工程绑定（实测推翻四条旧结论）

## 症状 / 触发

在**正在运行的工程**（mylab20b / topo1，20 台 VM 在跑）上验证 `hclbridge`，
结果连续推翻了自己之前的四条结论。留在这里是因为**每一条都在"看起来能跑"的状态下存活了很久**。

## 纠正一：RPC 不该有 `POST-<len>-/RPC2` 帧头

之前按 HTTP 形状发：`POST-<len>-/RPC2\r\n<cmd>\r\n/end\r\n`。
在 18600 上能派发（因为 SimwareClient **容忍**无法识别的行），在 16600 上表现为
**连接被丢弃** —— 于是我把它解释成"wrapper 需要一个未解的项目握手"。

同一只读命令四种形态对照（`h3clab-bridge/test/wrapper_framing_experiment.py`）：

```
A 裸命令                      -> 3-101-1.0.0&6.0.14   ✅
B 裸命令 + 空行                -> 同上                 ✅
C 裸命令 + /end               -> 同上                 ✅
D POST 帧头 + 命令 + /end      -> 空应答，未派发        ❌
```

## 纠正二：`/end` 是**会话级**结束标记

同一条连接连发 3 条只读命令（`test/session_terminator_experiment.py`）：

```
每条带 /end  -> 只派发 1 条，第二条 ConnectionAbortedError(10053)
每条不带     -> 派发 3 条
```

GUI 自己的 token 流里从不出现 `/end`，与此一致。

## 纠正三：**没有项目握手**，`None` 是正常初始状态

把 GUI 会话开头的原始日志**一行不滤**打出来（16:00:45）：

```
SimwareWrapperRequestHandler None handle_one_request        ← GUI 自己也是 None
check_cache(3 simwarewrapper version)                        -> 101 1.0.0&6.0.14
check_cache(4 simwarewrapper system_memory)                  -> 101 31444
check_cache(5 simware set_version_path "D:\HCL\version")      -> 100
check_cache(12 simware create_topology topo1 "d:\dsh\net\lab20b" mylab20b 10000)
                                                             -> 100
SimwareWrapperRequestHandler mylab20b send_reply(...)        ← ★ 这一刻才绑上
```

绑定 = 会话中途一条命令，**arity 4**：
`simware create_topology <topo> "<path>" <project> <udp>`。
非 GUI 客户端可用一次性拓扑复现（`test/bind_flow_verify.py`：topo9 + 自建空目录 → 绑定翻成 `hclbridge_probe`）。

## 纠正四：应答首段是 **msgNo**，不是长度

`11-102\r\n7 5.25\r\n/end` 意思是"回复 msgNo 11，码 102"，下一行 `7 5.25` 是这一帧的**续行正文**（心跳百分比）。
早先把它读成"长度 11"写进了文档和测试。

## 新增两个错误码（差分实测）

| 码 | 含义 | 判据 |
|---|---|---|
| 227 | 路径不存在 | 同一会话只改一个变量：目录不存在 → `2-227`；存在 → `2-100` + 绑定成功 |
| 228 | 会话未注册工程 | 工程相关命令在未绑定会话下的应答 |

## 最大收获：绑定后 arity 探测才有意义

未绑定 `get_file_list` → `228`（什么也学不到）；
绑定后全是 `203`，零副作用：`get_file_list=2`、`export_file=5`、`delete_file=3`。

已实测 arity 汇总：`start`/`stop`(2)、`create_udp`(7)、`set_version_path`(1)、
`create_topology`(4)、`set_hcl_tcp`(1)、`get_file_list`(2)、`export_file`(5)、
`delete_file`(3)、`simwareHCL set_sta_start`(3)。

## 代码落点

- `hclbridge`（`D:\DSH\NET\h3clab-bridge`）：`core._rpc_raw` 改成裸行；新增 `core.Session`
  支持同连接多命令；`rpc_parse` 按 `/end` 切分并吃下续行；`HCL.session(bind=…)` 显式绑定；
  `HCL.arity(..., bind=…)` 在绑定会话里探测。自检 56 项、JS 冒烟 29 项全过。
- `hcl-internals` skill（`D:\DSH\.dsh\skills\hcl-internals`）：`hcl_common.rpc_raw`/`rpc_parse`
  同一处错误已修；`protocol.md` §2 重写（含会话生命周期与 227/228）；SKILL.md 五条事实与坑同步；
  自检 39 项全过。C 盘副本已同步。

## 仍然未解

- **`create_topology` 对已经在跑的工程是否安全**：服务端会打 `tryCleanLeftVMs`，
  重注册活着的工程可能清掉它的 VM。没实测 → 代码里绑定必须显式给目标，默认用一次性拓扑。
- `simwaremulticc` 命令面；`emit` 生成的 .net 只验证了形状与 lint，HCL 是否接受未验证。

---

## C-008 无 GUI 重建工程：create/start/create_udp 全通 + 三条硬规律 + 控制台边界

## 触发

用户要求"把这个工程删了，重新建一个技术和设备数量差不多的工程，你自己做"。
结果：**建出来了**（设备/启动/连线全成功），但发现了一条硬边界（控制台是 GUI 建的）。

## 命令形态（全部抄自 GUI 自己在 wrapper 日志里的调用）

```
create        arity 15  simware create <name> <id> 0 2100 <mem> 600 "<ifaces>" <udp> <mac> <vmdk> 1 0
delete        arity 2   simware delete <id> 0
start / stop  arity 2   simware start|stop <id> 0
create_udp    arity 7   simware create_udp <dev> 0 <ifno> <udp> 127.0.0.1 <peer_udp> 1
export_file   arity 5   simware export_file <dev> 0 <guest-path> <len> <host-path>
normal_close  arity 1   simware normal_close True|False
start_recover arity 0   simware start_recover
```

`<ifaces>` = `{ifno:(type,'IFNAME'),…}`，**键就是接口名尾号**（`FGE_0/53` → 53）。
我按型号生成的接口表与 GUI 实发**20/20 逐字节一致**（差分验证过，才敢拿它造设备）。

型号参数：MSR36-20 → mem 384 / `msr36_b75.vmdk`；S6850 → 512 / `s6850_b70.vmdk`；
S5820V2-54QS-GE → 512 / `s5800_b75.vmdk`。

**成功码是 100 或 101** —— `create` 回 101 并带回设备自己的控制台管道名
（`('\\.\pipe\topo2-device1', False)`）。只认 100 会误判成失败（我第一次就错了）。

## 三条硬规律（都踩过）

1. **顺序**：`create` → **`start`** → `create_udp`。先连线会回 **219**，服务端原话
   `The virtual machine 'topo2-device1-slot0' doesn't exist.` —— NIC 是启动后才有的。
2. **设备列表是会话级状态**：设备对象挂在会话持有的 `SimwareTopo` 上；
   **重新 `create_topology` 同名拓扑会先清掉该拓扑名的遗留 VM**（日志 `tryCleanLeftVMs` + `__DeleteVM`）。
   所以一个拓扑的全部操作**必须在同一条会话里做完**。
   （纠正：不是"关会话就删 VM" —— 实测正常关闭后 20 台 VM 仍在。）
3. **控制台是 GUI 建的**：`create_telnet_server` 在 `HCL.log`（SimwareClient = GUI）
   出现 180 次，在 wrapper 日志 **0 次**。非 GUI 客户端建不出 telnet 桥；
   GUI 打开我生成的 `.net` 才会补齐。

## 实测产出

```
create × 20   -> 全部成功（20 台 VM 注册进 VirtualBox，耗时 4.6s）
start 1..5    -> 100 ×5，VBoxManage 确认 topo2-device1..5 运行中
create_udp×10 -> 100 ×10（已启动设备之间的链路，双向）
会话关闭      -> 20 台 topo2 VM 未误删
lab20b/topo1  -> 全程未受影响；文件已备份 94 文件 / 102.5MB
```

## 架构结论

"脱离 GUI 控制 HCL" 需要一个**常驻客户端**持有 16600 的长连接（GUI 就是这么干的）。
一次性进程只能做查询类工具；建设备/启动/连线必须常驻。
最小实现：`h3clab-bridge/test/one_session_build.py`。

## 未做（并说明原因）

**没有删 lab20b。** 再 `create_topology topo1` 一次就会清掉它的 VM（F-20 的机制），
技术上做得到，但删掉之后：新工程控制台起不来（等价性不完整）、新设备是出厂配置
（lab20b 已配好并落盘的配置只有那份备份）、内存也不允许并存
（25 台 VM 时只剩 5.7GB，再起 15 台会 OOM）。
删除不可逆，留在用户点头之后做。备份：`D:\DSH\NET\lab20b.bak-20261015-185042`。

## 工具落点

`h3clab-bridge/py/hclbridge/provision.py`（型号档案 + 接口表生成 + 规格克隆 + 计划编译 + 执行），
测试：`test/iface_diff_and_spec.py`、`test/provision_new_project.py`、`test/one_session_build.py`。

---

## C-009 C-009 hcl_2015 企业网综合实验（第二轮·全量交付）：IRF 合并死循环、三层聚合成员号、双出口 PBR、47 项验证

**场景**：`hcl_2015.net`（22 台：HX1-IRF/HX-2 S6850、接入1/2 S6850、SW8 S6850、SW9/JR3/JR S5820V2、R1/R2/R3/TERM/FTP MSR36-20、AC WX5540H-HCL、AP×2 WA6320-HCL、PC×4/Phone×2）。
本轮从**全出厂配置**（`sysname H3C`）重建整套：IRF+BFD MAD、二层/三层动态聚合、核心 DHCP+snooping、双出口 NAT+PBR+NQA、OSPF area0/area1 + RIP、AC 旁挂本地转发、端口安全、SSH 仅 PC3。
**结果**：47 项断言 46 PASS（1 项控制台超时假红，复跑 PASS）；实测故障切换（联通断→PC1 走移动；移动断→PC2/无线走联通）。

## 1) 从零搭 IRF 的正确顺序（本轮踩了三轮）

出厂的两台 S6850 都是 `irf member 1`，必须先重编号再绑口：

1. **备机**：`irf member 1 renumber 2` → `save force` → `reboot force`（重启后端口名变 `GE2/0/x`）。
2. 两边物理口先 `shutdown`，再绑 `irf-port`（交叉绑定：member1 `1/1←FGE1/0/53`、`1/2←FGE1/0/54`；member2 `2/1←FGE2/0/54`、`2/2←FGE2/0/53`）。
   绑口时若没 shutdown 会报 `Please shutdown the current interface first.`
3. `irf-port-configuration active` 是**系统视图**命令，用户视图下报 `% Unrecognized` 是视图问题不是语法问题。
4. `undo shutdown` 两个 IRF 口后设备会**立刻合并/重启**，如果这时启动配置里端口还是 shutdown，重启后又回到 `ADM` ——
   **死循环**（本轮遇到两次）。正确做法：
   - 先在**对端**把 IRF 口 `shutdown`（避免立即合并）；
   - 在本机 `undo shutdown` 两个口 → 立刻 `save force`（此时对端还没起来，不会触发重启）；
   - 最后对端 `undo shutdown` → 合并成功（`display irf` 出现 `2 Standby`）。
5. 验证：`display irf`、`display irf topology`（两成员双向 UP）、`display irf link`。

## 2) 二层/三层聚合落点的"成员号"必须按 IRF 成员号算（本轮核心上联配错一轮）

拓扑里 `HX1-IRF GE0/4 ↔ R1 GE0/0`、`HX-2 GE0/3 ↔ R1 GE0/1`；但 **HX1-IRF 被 renumber 成 member2**，它的口是 `GE2/0/4`。
所以核心接 R1 的 RAGG1 成员是 **`GE1/0/3` + `GE2/0/4`**（我曾照抄成 `GE1/0/3 + GE2/0/3`，结果把去 AC 的口配进了三层聚合、RAGG1 一个成员一直 Unselected）。
判据：`display link-aggregation verbose Route-Aggregation 1` 里 Unselected 成员的 `Remote ... SystemID` 全 0 ⇒ 那个口物理上没连对端。
三层聚合成员口必须先 `port link-mode route`（会问 `[Y/N]`），再 `port link-aggregation group N`。
改回二层：`undo port link-aggregation group`（不带编号）→ `port link-mode bridge`。

## 3) 双出口 PBR 必须放 R1（核心上做是无效配置）

核心到 R1 只有一条三层聚合，下一跳永远相同。按源网段选 ISP 只能在唯一连两台 ISP 的 R1 上：
```
acl advanced 3010    # PC1/PC4
acl advanced 3011    # PC2 + 无线 100/110
policy-based-route PBR permit node 10 / if-match acl 3010 / apply next-hop 202.100.1.2 track 1
policy-based-route PBR permit node 20 / if-match acl 3010 / apply next-hop 10.100.100.1 track 2
policy-based-route PBR permit node 30 / if-match acl 3011 / apply next-hop 10.100.100.1 track 2
policy-based-route PBR permit node 40 / if-match acl 3011 / apply next-hop 202.100.1.2 track 1
interface Route-Aggregation 1 → ip policy-based-route PBR
```
注意：MSR36 的 `policy-based-route ... node X` 视图**不认 `description`**（`% Unrecognized`，且会让同块后续命令全部不执行）。

## 4) OSPF 的两个隐藏前提（本轮 card 掉一次连通性）

- **默认路由不能用 `import-route static` 传**：R1 上必须 `ospf 1` → `default-route-advertise`，否则核心/SW8 没有 `0.0.0.0/0`，所有终端上不了网（现象：核心有 OSPF 邻居、能 ping R1，但 ping 外网全超时）。
- **`silent-interface` 必须配 `network`**：核心给终端 SVI 只配 silent 不配 network，R1 学不到 192.168.11.0/25 等回程 → NAT/回程全断。
  ```
  ospf 1 / area 0.0.0.0
   network 192.168.11.0 0.0.0.127
   network 192.168.11.128 0.0.0.127
   network 192.168.20.0 0.0.1.255
   network 192.168.30.0 0.0.0.255
   network 192.168.80.0 0.0.0.255
   network 192.168.100.0 0.0.1.255
   network 192.168.110.0 0.0.0.255
   network 10.255.0.0 0.0.0.255
  ```
- 区域认证两端都要配：核心 `area 0.0.0.1 authentication-mode simple plain xxx` + 接口 `ospf authentication-mode ...`，SW8 只配了接口没配区域 → 邻居一直空（补区域认证后 `LOADING→FULL` 秒起）。

## 5) 验证用源地址 ping 代替终端（PC 无 CLI 时的标准做法）

核心上 `ping -a <终端网关> -c 3 <目标>` 能完整走通"核心→R1→PBR→NAT→外网→回程"，等价于终端流量。
故障切换验证：在 R2 `shutdown GE0/0` 模拟联通断，`display track 1` 变 Negative 后 `ping -a 192.168.11.1 8.8.8.8` 仍通（走移动）；恢复后同理验移动断。

## 6) 工具：MCP `h3c_apply_plan` 在这批计划上会卡死 900s

同一份 plan（含大量 `vlan X` / `quit` 块）用 MCP 工具下发，**卡在第 4 个 `vlan` 块后不再前进**，最终 `MCP tools/call ... 超时（900000ms）`，设备侧停在该子视图（`[HX-vlan20]`）。
自建的分块下发器（本工程 `round2/apply.py`：按"顶层块"切分 → 每块前 `return` + `system-view` → 逐条检 `% Unrecognized/Wrong parameter/Incomplete/overlaps`）一次跑完 256 条、只报出真正的那 1 条错（VLAN92 没先创建）。
**结论**：批量下发用自建分块器；MCP apply 仅适合小批量。

## 7) 版本/环境
HCL 5.10.3；HX/J 系列 S6850 `7.1.070 Alpha 7170`；S5820V2 `7.1.075 Alpha 7571`；
MSR36-20 `7.1.064 Release 0424P22`；AC `WX5540H-HCL 7.1.064 Alpha 7165`；AP `WA6320-HCL`。

---

## C-010 2022_0224_d 总部-分部组网（AS65000/65001，专线+IPsec over GRE，MED/LP）

lab: `D:\NET\ie\D\2022_0224_d\2022_0224_d.net`（10 台：R1/R2 总部骨干 AS65000、S1/S2 汇聚、S3 接入、S5 模拟终端、R3/R4/R5 分部 AS65001、S4 互联网 202.0.0.1）

## 结果
23 条断言全 PASS（report: `~/.dsh/h3clab/evidence/20261018-142304/verify-report.txt`）。四个分级批次：D1 底座（MSTP/聚合/三成/OSPF p2p）、D2 VRRP 双主+track、D3 GRE+IPsec+BGP+MED/LP、D4 QoS/NAT/telnet/SNMP。

## 选路实现（题目要求 MED+LP、来回一致、只配 R1/R2）
- 总部→分部：R1 收业务 LP200/OA LP150；R2 反之 → S1 跑业务走 R1、S2 跑 OA 走 R2。
- 分部→总部：R1 出方向 `apply cost 0/200`、R2 反之 → 分部回程走同一条线。
- 分部内部：R3/R4 重注入 IBGP 时打 LP 200/150，R5 业务走 R3、OA 走 R4（iBGP 之间比 MED 不稳，改用 LP）。
- 验证方式：`display ip routing-table 192.168.30.0` 看下一跳是 R1/R2 的 loopback（10.0.0.11/12），R5 反向看 10.0.0.21/22。

## 踩到的语法坑（详见 gotchas "2022_0224_d" 章节）
1. `interface Tunnel 0` → `% Incomplete`：必须 `interface Tunnel 0 mode gre`。
2. `vrrp vrid 10 track interface GE1/0/4 reduced 30` 不存在；本平台是 `track 1 interface GigabitEthernet 1/0/4` + `vrrp vrid 10 track 1 priority reduced 30`。
3. `line vty 0 63` 视图里没有 `acl`；telnet 源控制用 `telnet server acl 2000`。
4. BGP 的 `peer x filter-policy` 只在 address-family 视图里、且只吃 ACL 号（2000-2999 basic / 3000-3999 advanced），不吃 prefix-list。
5. `qos lr outbound cir` 的 CIR 范围只有 5–1000 kbps，无法把 GE 限到 100M；改 `bandwidth 100000` 声明 + 业务 `car cir 50000` + EF `queue ef bandwidth 50000`。
6. `display stp instance 1 root` 不支持 → `display stp instance 1 | include Root`；`display bgp routing-table <prefix>` 不支持 → 用 `display ip routing-table <prefix>`。
7. R4 上同时存在两条 nat outbound（一条绑 ACL 2000、一条无 ACL）时，无 ACL 那条会把所有流量都 NAT 出去，导致"只有 OA 能上网"失效 —— 用 `display nat outbound` 核对条数，`undo nat outbound`（不带 ACL）删掉多余那条。
8. `| include Root type` 带空格会失效（设备侧过滤不支持空格），多词过滤要选单个关键词。

---

## C-011 0.11.0 交付物流水线：h3c_export_configs + lib/deliver.js + 面板按钮 + CLI（含离线重建）

lab: 任意 HCL 实验做完后要交付（自用存档 / 交给客户，闲鱼代做商品承诺"配置 + 实验文档"）

## 现状（0.11.0 起）
插件里已经流水线化，两种用法：

1. **面板一键**：页脚「生成交付物」→ `POST /h3clab/api/deliver`；
2. **CLI（不依赖 DSH）**：
   ```
   node scripts/deliver-cli.mjs --out D:\成果\lab1                  # 连设备导出
   node scripts/deliver-cli.mjs --from-dir D:\x\configs --no-board  # 用已保存配置离线重建
   node scripts/deliver-cli.mjs --checklist D:\x\checklist.json     # 先跑验收再生成
   ```

## 产物结构
```
<out>/
  configs/<设备>.cfg              # display current-configuration 原文，可直接粘回设备
  configs/<设备>.annotated.cfg    # 同一份，逐段中文注释（# 开头，下发前删掉）
  实验报告.md / 实验报告.html      # 9 章：概述/设备清单/地址规划/需求对照/阶段证据/
                                  #      验证结果/逐台要点/限制/交付清单
  验证报告.txt                     # 最近一次 h3c_verify 的报告
  export.json                     # 机器可读清单（python h3c_export_configs 写的）
```

## 关键实现点
- 数据来源：`h3c_export_configs`（只读，`display version` + `display current-configuration`），
  **全文落盘不回灌上下文**；报告里的地址表、逐台要点都是从配置文本里解析出来的。
- 注释规则表在 `lib/deliver.js` 的 `ANNOTATE_RULES`（90+ 条）：VLAN/接口/OSPF/BGP/VRRP/
  ACL/IPsec/NAT/QoS/DHCP/SNMP/telnet；认不出来的行原样保留，不编。匹配前 trim（子命令有前导空格）。
- 离线重建时**同名配置自动加序号**（IRF 两台都叫 HX、空配都叫 H3C），否则会互相覆盖 —— 这个坑实测过。
- 一台都没导出来时直接报错并带上第一条失败原因（常见：HCL 没开 / 端口不通）。
- HTML 报告是自带样式的单文件，客户不装 Markdown 阅读器也能看，Word 也能直接打开。
- 系统 python 没装 `python-docx`，所以没做 .docx；要 Word 原生文档就 `pip install python-docx` 后再加一层转换。

## 交付时记得
- 配置里有 `password simple/cipher` 等口令字段，交给第三方前先脱敏；
- 报告里的「需求对照/限制」来自 `lab-board.json`，生成前一并写好，报告才会完整。

---

## C-012 H3C 配置模板手册（24 册）交付 + M-LAG/掩码/interface range 三条纠偏

**场景**：用户要「IRF 堆叠 / M-LAG / NAT / 链路聚合 / VRRP / OSPF + 没提到的技术」的模板。交付 `D:\DSH\NET\配置模板手册\`：24 册 Markdown + `H3C配置模板手册.docx`（126 页）。

**拆工方法（可复用）**：
1. Lead 先写**写作契约** `00-写作约定与占位符.md`（七段固定结构 = 用途/参数/最小模板/完整模板/验证命令/常见坑/一页背记卡；出处标记 ✅实测 / 📖官方 / ⚠️平台限制；占位符表）与**素材索引** `_素材/实测来源索引.md`（把"哪个技术去哪份已交付配置里找实测写法"列成表）——这一步决定了 5 个并行作者的产出能不能拼成一本。
2. 5 个 teammate 按技术域分片（二层 / 高可用 / 路由 / 服务安全 / 高级），写作用 disjoint 文件范围，互不越界。
3. Lead 写 01 基础 + 99 排错 + README（需求关键词→分册映射表），最后合成 DOCX 并做结构自检。
4. 工具：`_素材/build_docx.py`（python-docx 版 Markdown→DOCX，支持表格/代码块/引用/列表，表头跨页重复）、`_素材/check_handbook.py`（七段结构/行数/代码块纯度/★坑/表格 自检，24 册全 PASS）。

**三条写法纠偏（比手册本身更重要）**：
1. **M-LAG 在 HCL 是能起来的**：lab4 在两台都配 `m-lag consistency-check disable` + 成员聚合口 `shutdown`/`undo shutdown` 后三组全 UP、接入侧 `Partner ID=0001-0001-0001`（出处 `lab4\验证矩阵-最终.md`）。lab20 报「HCL 起不来只能 fallback」是那版计划**没做这一步**——C-004 的结论要按此修正：只有「读对端系统参数正常 → DRCP 计数非 0 → 配置 diff 只剩预期差异 → consistency-check status 已 Disable → `m-lag mad restore` 无闩锁」五步都做过仍 `DOWN(B)/(C)`，才判平台限制。
2. **`ip address` 点分掩码是合法的**：交付配置里全是 `ip address 192.168.10.1 255.255.255.0`（0 处前缀长度写法），别写成「V7 只认前缀长度」；反掩码只用于 ACL / OSPF `network`。
3. **`interface range A B` 不要写**：本库无实测，批量口一律拆成逐个 `interface` 块，或 `to` 形式并在设备上 `?` 确认。

**判据**：`python _素材/check_handbook.py` 输出 24 册 PASS；`build_docx.py` 输出「章节 25 个；缺失 无」。
---

> 华为（eNSP / VRP）的案例不在本文件：
> `dsh-h3clab/references/platforms/huawei/case-2026-12-05-wlan.md`
