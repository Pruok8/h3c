# 华为 eNSP 无线（AC + FIT AP）平台手册

> 平台：eNSP，VRP V200R007C10SPC300；设备 AC6605 / AP3030DN（FIT）。
> 控制台：`127.0.0.1:2000` 起，每台一个，按设备启动顺序分配。
> 与 H3C/Comware 的差异很大，**不要混用命令**（对照表见文末）。

## 1 最小可用流程（AC 直连 AP + 双 SSID 双 VLAN）

```
终端 --802.11-- AP-1 ─┐
                      ├─ AC6605（管理 VLAN 99 + 两个业务 Vlanif + DHCP）
终端 --802.11-- AP-2 ─┘
```

```text
system-view
sysname AC
vlan batch 32 64 99
dhcp enable

interface GigabitEthernet0/0/1          # 接 AP-1
 port link-type trunk
 port trunk pvid vlan 99
 port trunk allow-pass vlan 99
 quit
interface GigabitEthernet0/0/2          # 接 AP-2
 port link-type trunk
 port trunk pvid vlan 99
 port trunk allow-pass vlan 99
 quit

interface Vlanif99
 ip address 192.168.99.254 24
 dhcp select global
 quit
interface Vlanif32
 ip address 192.168.32.254 24
 dhcp select global
 quit
interface Vlanif64
 ip address 192.168.64.254 24
 dhcp select global
 quit

interface LoopBack0
 ip address 1.32.64.1 32
 quit
capwap source interface loopback0

ip pool ap
 network 192.168.99.0 mask 255.255.255.0
 gateway-list 192.168.99.254
 option 43 sub-option 2 ip-address 1.32.64.1
 quit
ip pool f1
 network 192.168.32.0 mask 255.255.255.0
 gateway-list 192.168.32.254
 quit
ip pool f2
 network 192.168.64.0 mask 255.255.255.0
 gateway-list 192.168.64.254
 quit

wlan
 security-profile name ZN
  security wpa2 psk pass-phrase ZN@123456 aes
  quit
 ssid-profile name ZN_1
  ssid ZN_1
  quit
 ssid-profile name ZN_2
  ssid ZN_2
  quit
 vap-profile name V1
  forward-mode tunnel
  service-vlan vlan-id 32
  ssid-profile ZN_1
  security-profile ZN
  quit
 vap-profile name V2
  forward-mode tunnel
  service-vlan vlan-id 64
  ssid-profile ZN_2
  security-profile ZN
  quit
 ap-group name ZN_1
  radio 0
   vap-profile V1 wlan 1
   quit
  radio 1
   vap-profile V1 wlan 1
   quit
  quit
 ap-group name ZN_2
  radio 0
   vap-profile V2 wlan 1
   quit
  radio 1
   vap-profile V2 wlan 1
   quit
  quit
 ap auth-mode no-auth
 quit
return
save
```

AP 上线后按 ID 分组（`display ap all` 取 ID/MAC）：

```text
wlan
 ap-id 0 ap-mac 00e0-fca8-6c30
  ap-group ZN_1
  quit
 ap-id 1 ap-mac 00e0-fc2d-5e50
  ap-group ZN_2
  quit
 quit
```

## 2 验收命令与预期

| 目的 | 命令 | 预期 |
|---|---|---|
| AP 是否注册 | `display ap all` | 每台 `nor`，有管理 IP 与所属组 |
| SSID 是否广播 | `display vap all` | 每个射频一行 `ON`，SSID 正确 |
| 终端是否关联/拿地址 | `display station all` | 每台终端：VLAN、**IP address**、SSID 都能对上 |
| 射频/信道 | `display radio all` | Band 列 2.4G / 5G，CH/BW 与设计一致 |
| 网关连通 | AC 上 `ping <终端IP>` | 0% 丢包 |
| CAPWAP 源 | `display capwap configuration` | `Source interface` 与实际一致 |
| 配置落盘 | `display startup` | `Startup saved-configuration file : flash:/vrpcfg.zip` |

## 3 坑（本平台实测）

### Y1 ★ direct-forward 的数据面不生效

- 配 `forward-mode direct-forward` 后 `display vap-profile` 确实显示 direct-forward，
  但 AC 仍建 `Wlan-Dbss` 并把业务 VLAN 挂上：
  `display vlan 32` 里 `Tagged Port: GE0/0/1` 与 `Active Tag: GE0/0/1  Wlan-Dbss0  Wlan-Dbss1` 并存。
- 后果：同一客户端 MAC 在两个出口翻转，DHCP 回包从 Dbss（隧道）走，AP 侧没有隧道
  → 终端卡在"获取 IP 地址"；偶尔拿到地址也 `ping` 5 回 1 或全丢。
- 判据：`display station all` 有终端、VLAN 正确但 `IP address` 是 `-`，同时
  `display dhcp server statistics` 的 Discover/Offer/Ack 在涨。
- 对策：`forward-mode tunnel` + **AP 口只放管理 VLAN 99**（业务 VLAN 交给 Dbss 单出口）。
  真机 direct-forward 是正常功能，所以"文档写 direct、eNSP 跑 tunnel"是模拟器上唯一的组合。
- 与 AC 型号无关（AC6005 未实测，同一套 Simware 模拟）。

### Y2 端口从 2000 起，且没有工程槽位概念

`2000/2001/2002…` 按设备启动顺序分配，重拖设备可能整体后移。探活用
`ensp_topo.py --range 2000-2100`（本仓库脚本），**不要套 HCL 的 30001-33999**。

### Y3 一大批命令会弹 `[Y/N]`

`save`、`reboot`、`undo capwap source interface`、`forward-mode`、`ap-group`、`channel`、
`undo ap-group` 全都会问 `Continue? [Y/N]`。用 `ask.py --yes` 自动应答。

### Y4 `ap-group` 组名不能以数字开头

`ap-group name 1F` → `Error: Unrecognized command found at '^' position.`（caret 在组名首字符）。
改用 `ZN_1` / `F1`。

### Y5 `ap-group` 变更触发 AP 重启

先弹 `Warning: This operation may cause AP reset…`，确认后 AP `fault`，60~90 秒回 `nor`。等着就行。

### Y6 改 CAPWAP 源或 option 43 后 AP 不会自己重注册

AP 只在 DHCP 续租/重启时读 option 43。改完必须**重启 AP**；AC 侧改 VAP 后还要
`save` + `reboot` 才会重建 VAP 实例（只重启 AP 会出现"通一次又断"）。

### Y7 STA/手机面板不显示 DHCP 拿到的 IP

面板的 `IPv4 配置`（静态/DHCP + IP/掩码/网关输入框）是给静态模式用的，DHCP 模式下框是空的。
看地址只有三条路：终端「命令行」页签 `ipconfig`、AC 上 `display station all`、AC `ping` 终端。
截图建议：上「Vap 列表已连接」+ 下「ipconfig 输出」。

### Y8 终端窗口是自绘虚拟列表，外部消息选不中

`SysListView32` 的 `LVM_GETITEMCOUNT` 恒为 0（虚拟列表），`LVM_SETITEMSTATE`、`WM_LBUTTONDOWN`、
抢前台的 `mouse_event` 都选不中行 —— "选中 SSID → 连接"只能人工点。自动化能做的是读数与截图。

### Y9 宽表会被控制台截断

`display ap all` / `display vap all` 一次 `command()` 常只回来 `Total AP information:` 一行摘要，
需要再发一次或加大等待重读。

## 4 华为 VRP 与 H3C Comware 命令对照

| 目的 | 华为 VRP（eNSP） | H3C Comware（HCL） |
|---|---|---|
| 建 VLAN | `vlan batch 32 64 99` | `vlan 32`（无 `vlan batch`） |
| 三层接口 | `interface Vlanif99` | `interface Vlan-interface 99` |
| 端口放通 | `port trunk allow-pass vlan 99` | `port trunk permit vlan 99` |
| DHCP 池 | `ip pool ap` + `option 43 sub-option 2 ip-address X` | `dhcp server ip-pool ap` + `option 43 hex` |
| 接口启用 DHCP | `dhcp select global` | 默认全局，无需该命令 |
| 服务模板 | `vap-profile` + `ssid-profile` + `security-profile` | `wlan service-template` |
| 保存 | `save` → `y` | `save force` |
