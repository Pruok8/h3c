/**
 * 交付物生成：把「跑通的实验」变成客户能收的东西。
 *
 * 三样产出（放在同一个目录里）：
 *   1. `configs/<设备>.cfg`            —— 原样 running-config（可直接粘回设备）
 *   2. `configs/<设备>.annotated.cfg`  —— 同一份配置，逐段加中文注释（给人看）
 *   3. `实验报告.md`                    —— 概述 / 设备清单 / 地址规划 / 需求对照 /
 *                                         实施阶段 / 验证结果 / 逐台配置要点 / 限制 / 交付清单
 *
 * 数据来源：设备（python 侧 `h3c_export_configs` 只读导出）+ 看板（lab-board.json）
 * + 最近一次验收报告（verify-report.txt）。**不再手工拼文档**。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const MD2DOCX_SCRIPT = join(HERE, '..', 'scripts', 'md2docx.py')

let docxPythonCache
/**
 * 找一个能 `import docx` 的 python（Word 输出用）。
 * 顺序：环境变量 H3CLAB_DOCX_PYTHON → DSH 自带运行时（含 python-docx）→ PATH 里的 python。
 * 找不到就返回 null（上层跳过 Word，md/html 照常产出）。
 */
export function findDocxPython(env = process.env) {
  if (docxPythonCache !== undefined)
    return docxPythonCache
  const home = env.USERPROFILE ?? env.HOME ?? ''
  const candidates = [
    env.H3CLAB_DOCX_PYTHON,
    home === ''
      ? null
      : join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    join(home === '' ? '.' : home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python3'),
    'python',
    'python3',
    'py'
  ].filter(Boolean)
  for (const exe of candidates) {
    if (exe.includes('/') || exe.includes('\\')) {
      if (!existsSync(exe))
        continue
    }
    try {
      const r = spawnSync(exe, ['-c', 'import docx'], { encoding: 'utf8', timeout: 20_000, windowsHide: true })
      if (r.status === 0) {
        docxPythonCache = exe
        return exe
      }
    }
    catch { /* 试下一个 */ }
  }
  docxPythonCache = null
  return null
}

/** 跑一次转换脚本；成功返回 true。 */
function runDocx(python, args) {
  try {
    const r = spawnSync(python, [MD2DOCX_SCRIPT, ...args], { encoding: 'utf8', timeout: 180_000, windowsHide: true })
    return r.status === 0
  }
  catch {
    return false
  }
}

// ---------------------------------------------------------------- 小工具

/** 点分掩码 → 前缀长度（也接受已经是数字的情况）。 */
export function maskToLen(mask) {
  const text = String(mask ?? '').trim()
  if (/^\d{1,2}$/.test(text))
    return Number(text)
  const parts = text.split('.')
  if (parts.length !== 4)
    return null
  let bits = 0
  let zeroSeen = false
  for (const part of parts) {
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255)
      return null
    const bin = n.toString(2).padStart(8, '0')
    for (const ch of bin) {
      if (ch === '1') {
        if (zeroSeen)
          return null       // 1 出现在 0 之后 = 不是合法掩码
        bits += 1
      }
      else {
        zeroSeen = true
      }
    }
  }
  return bits
}

const bytesOf = text => Buffer.byteLength(text, 'utf8')

/** 从 `display version` 的前几行里猜型号。 */
export function pickModel(versionHead) {
  const m = /H3C\s+([A-Za-z0-9][A-Za-z0-9-]+)/.exec(String(versionHead ?? ''))
  return m === null ? null : m[1]
}

// ---------------------------------------------------------------- 注释规则

/**
 * 注释规则：`match` 命中就往上插一行中文注释；`section` 决定大段落标题。
 * 只做「认得出来就说一句」，认不出来原样保留 —— 宁可少注释，不要编。
 */
export const ANNOTATE_RULES = [
  { section: '全局', match: /^sysname (\S+)/, note: m => `设备名：${m[1]}` },
  { section: '全局', match: /^ip ttl-expires enable/, note: () => '支持逐跳 tracert（回 ICMP Time Exceeded）' },
  { section: '全局', match: /^ip unreachables enable/, note: () => '支持回 ICMP 目的不可达（排查用）' },
  { section: '全局', match: /^stp mode mstp/, note: () => '生成树模式：MSTP（多实例）' },
  { section: 'VLAN 与二层', match: /^vlan (\d+)/, note: m => `创建/进入 VLAN ${m[1]}` },
  { section: 'VLAN 与二层', match: /^stp region-configuration/, note: () => 'MSTP 域配置（同一个域里 region-name/实例映射必须一致）' },
  { section: 'VLAN 与二层', match: /^region-name (\S+)/, note: m => `MSTP 域名：${m[1]}` },
  { section: 'VLAN 与二层', match: /^instance (\d+) vlan (.+)/, note: m => `实例 ${m[1]} 承载 VLAN：${m[2]}` },
  { section: 'VLAN 与二层', match: /^active region-configuration/, note: () => '激活 MSTP 域配置（不激活不生效）' },
  { section: 'VLAN 与二层', match: /^stp instance (\d+) root (primary|secondary)/, note: m => `实例 ${m[1]} 的${m[2] === 'primary' ? '根桥' : '备份根桥'}` },
  { section: 'VLAN 与二层', match: /^stp instance (\d+) cost (\d+)/, note: m => `实例 ${m[1]} 端口开销改成 ${m[2]}（用来让该实例逻辑阻塞这条链路）` },
  { section: 'VLAN 与二层', match: /^stp bpdu-protection/, note: () => 'BPDU 保护：接终端的口收到 BPDU 就关掉（防私接交换机）' },
  { section: 'VLAN 与二层', match: /^port link-type (\S+)/, note: m => `链路类型：${m[1]}` },
  { section: 'VLAN 与二层', match: /^port (?:trunk permit|access) vlan (.+)/, note: m => `放通/归属 VLAN：${m[1]}` },
  { section: 'VLAN 与二层', match: /^port link-aggregation group (\d+)/, note: m => `加入聚合组 ${m[1]}` },
  { section: 'VLAN 与二层', match: /^link-aggregation mode (\S+)/, note: m => `聚合模式：${m[1]}（dynamic = LACP）` },
  { section: 'VLAN 与二层', match: /^stp edged-port/, note: () => '边缘端口：接终端，不参与生成树收敛（终端快速接入）' },
  { section: '接口与地址', match: /^interface (Vlan-interface|GigabitEthernet|Ten-GigabitEthernet|Bridge-Aggregation|LoopBack|Tunnel)\s*(\S*)/, note: m => `接口 ${m[1]} ${m[2]}`.replace(/\s+$/, '') },
  { section: '接口与地址', match: /^ip address (\S+) (\S+)/, note: (m) => {
    const len = maskToLen(m[2])
    return `接口地址 ${m[1]}${len === null ? ` ${m[2]}` : `/${len}`}`
  } },
  { section: '接口与地址', match: /^description (.+)/, note: m => `描述：${m[1]}` },
  { section: '接口与地址', match: /^port link-mode route/, note: () => '把交换口切成三层口（route 模式）' },
  { section: '接口与地址', match: /^vlan-type dot1q vid (\d+)/, note: m => `单臂路由子接口：封装 802.1Q VLAN ${m[1]}` },
  { section: '接口与地址', match: /^tunnel-protocol gre/, note: () => 'GRE 隧道封装' },
  { section: '接口与地址', match: /^source (\S+)/, note: m => `隧道源地址：${m[1]}` },
  { section: '接口与地址', match: /^destination (\S+)/, note: m => `隧道目的地址：${m[1]}` },
  { section: '接口与地址', match: /^bandwidth (\d+)/, note: m => `链路带宽声明 ${m[1]} kbps（QoS 按它算比例）` },
  { section: '路由协议', match: /^ospf (\d+)/, note: m => `OSPF 进程 ${m[1]}` },
  { section: '路由协议', match: /^area (\S+)/, note: m => `OSPF 区域 ${m[1]}` },
  { section: '路由协议', match: /^network (\S+) (\S+)/, note: m => `在本区域发布网段 ${m[1]}（反掩码 ${m[2]}）` },
  { section: '路由协议', match: /^ospf network-type p2p/, note: () => 'OSPF 接口网络类型改 p2p（题目要求全网 p2p）' },
  { section: '路由协议', match: /^ospf cost (\d+)/, note: m => `OSPF 开销 ${m[1]}（影响内网选路）` },
  { section: '路由协议', match: /^default-route-advertise/, note: () => '把默认路由发布进 OSPF（给分部内部上网用）' },
  { section: '路由协议', match: /^ip route-static (\S+) (\S+) (\S+)/, note: m => `静态路由 ${m[1]} ${m[2]} → ${m[3]}` },
  { section: 'BGP', match: /^bgp (\d+)/, note: m => `BGP 进程，本机 AS ${m[1]}` },
  { section: 'BGP', match: /^peer (\S+) as-number (\d+)/, note: m => `BGP 邻居 ${m[1]}（对端 AS ${m[2]}）` },
  { section: 'BGP', match: /^peer (\S+) connect-interface (\S+)/, note: m => `用 ${m[2]} 建邻居（IBGP 走 loopback 就是这里）` },
  { section: 'BGP', match: /^peer (\S+) route-policy (\S+) (import|export)/, note: m => `邻居 ${m[1]} 的${m[3] === 'import' ? '入' : '出'}方向策略：${m[2]}` },
  { section: 'BGP', match: /^peer (\S+) filter-policy (\S+) import/, note: m => `邻居 ${m[1]} 入方向用 ACL ${m[2]} 过滤（挡默认路由等）` },
  { section: 'BGP', match: /^peer (\S+) next-hop-local/, note: m => `邻居 ${m[1]}：把自己设为下一跳（IBGP 必备）` },
  { section: 'BGP', match: /^network (\d+\.\d+\.\d+\.\d+) (\S+)/, note: m => `用 network 发布业务网段 ${m[1]}` },
  { section: '选路策略', match: /^ip prefix-list (\S+)/, note: m => `前缀列表 ${m[1]}（匹配哪些网段）` },
  { section: '选路策略', match: /^route-policy (\S+) permit node (\d+)/, note: m => `路由策略 ${m[1]} 节点 ${m[2]}` },
  { section: '选路策略', match: /^if-match ip address prefix-list (\S+)/, note: m => `匹配前缀列表 ${m[1]}` },
  { section: '选路策略', match: /^apply local-preference (\d+)/, note: m => `置 LOCAL_PREF ${m[1]}（AS 内部选路）` },
  { section: '选路策略', match: /^apply cost (\d+)/, note: m => `置 MED ${m[1]}（AS 之间选路）` },
  { section: '选路策略', match: /^apply next-hop (\S+)/, note: m => `策略路由：下一跳改成 ${m[1]}` },
  { section: '选路策略', match: /^policy-based-route (\S+)/, note: m => `策略路由 ${m[1]}` },
  { section: '可靠性', match: /^vrrp vrid (\d+) virtual-ip (\S+)/, note: m => `VRRP 组 ${m[1]}，虚拟网关 ${m[2]}` },
  { section: '可靠性', match: /^vrrp vrid (\d+) priority (\d+)/, note: m => `VRRP ${m[1]} 优先级 ${m[2]}（大的当 master）` },
  { section: '可靠性', match: /^vrrp vrid (\d+) track (\d+) priority reduced (\d+)/, note: m => `VRRP ${m[1]} 监视 track ${m[2]}：断了优先级降 ${m[3]}（自动让位）` },
  { section: '可靠性', match: /^vrrp vrid (\d+) authentication-mode (\S+)/, note: m => `VRRP ${m[1]} 认证：${m[2]}` },
  { section: '可靠性', match: /^track (\d+) interface (\S+)/, note: m => `Track ${m[1]} 监视 ${m[2]} 的链路状态` },
  { section: '安全', match: /^acl (basic|advanced) (\d+)/, note: m => `${m[1] === 'basic' ? '基本' : '高级'} ACL ${m[2]}` },
  { section: '安全', match: /^rule (\d+) (permit|deny) (.+)/, note: m => `规则 ${m[1]}：${m[2] === 'permit' ? '允许' : '拒绝'} ${m[3]}` },
  { section: '安全', match: /^packet-filter (\d+) (inbound|outbound)/, note: m => `接口上${m[2] === 'inbound' ? '入' : '出'}方向调用 ACL ${m[1]}` },
  { section: '安全', match: /^telnet server acl (\d+)/, note: m => `telnet 只允许 ACL ${m[1]} 里的源地址访问` },
  { section: '安全', match: /^local-user (\S+) class (\S+)/, note: m => `本地用户 ${m[1]}（类型 ${m[2]}）` },
  { section: '安全', match: /^password (simple|cipher) /, note: () => '本地用户密码（交付文档里不要外传）' },
  { section: '安全', match: /^service-type telnet/, note: () => '该用户仅用于 telnet' },
  { section: '安全', match: /^line vty/, note: () => 'VTY 线路（远程登录）' },
  { section: '安全', match: /^authentication-mode (\S+)/, note: m => `认证方式：${m[1]}（scheme = 用户名+密码）` },
  { section: '安全', match: /^snmp-agent sys-info version (\S+)/, note: m => `SNMP 版本：${m[1]}` },
  { section: '安全', match: /^snmp-agent community (\S+) (\S+)/, note: m => `SNMP 团体名（${m[1]}）：${m[2]}` },
  { section: 'VPN 与加密', match: /^ike proposal (\d+)/, note: m => `IKE 提议 ${m[1]}` },
  { section: 'VPN 与加密', match: /^encryption-algorithm (\S+)/, note: m => `加密算法：${m[1]}` },
  { section: 'VPN 与加密', match: /^authentication-algorithm (\S+)/, note: m => `认证算法：${m[1]}` },
  { section: 'VPN 与加密', match: /^dh (\S+)/, note: m => `DH 组：${m[1]}` },
  { section: 'VPN 与加密', match: /^ike keychain (\S+)/, note: m => `IKE 密钥串 ${m[1]}` },
  { section: 'VPN 与加密', match: /^pre-shared-key address (\S+)/, note: m => `预共享密钥（对端 ${m[1]}）` },
  { section: 'VPN 与加密', match: /^ike profile (\S+)/, note: m => `IKE 模板 ${m[1]}` },
  { section: 'VPN 与加密', match: /^ipsec transform-set (\S+)/, note: m => `IPsec 安全提议 ${m[1]}` },
  { section: 'VPN 与加密', match: /^esp (encryption|authentication)-algorithm (\S+)/, note: m => `ESP ${m[1] === 'encryption' ? '加密' : '认证'}：${m[2]}` },
  { section: 'VPN 与加密', match: /^ipsec policy (\S+) (\d+) isakmp/, note: m => `IPsec 策略 ${m[1]} 序号 ${m[2]}（IKE 自动协商）` },
  { section: 'VPN 与加密', match: /^security acl (\d+)/, note: m => `用 ACL ${m[1]} 匹配需要加密的流量` },
  { section: 'VPN 与加密', match: /^ipsec apply policy (\S+)/, note: m => `接口上应用 IPsec 策略 ${m[1]}` },
  { section: 'NAT', match: /^nat outbound (\d+)?/, note: m => m[1] ? `出方向 NAT，只对 ACL ${m[1]} 命中的源做地址转换` : '出方向 NAT（未绑 ACL = 所有流量都转换，通常不是你要的）' },
  { section: 'QoS', match: /^traffic classifier (\S+)/, note: m => `流分类 ${m[1]}` },
  { section: 'QoS', match: /^if-match acl (\d+)/, note: m => `匹配 ACL ${m[1]} 的流量` },
  { section: 'QoS', match: /^traffic behavior (\S+)/, note: m => `流行为 ${m[1]}` },
  { section: 'QoS', match: /^car cir (\d+)/, note: m => `限速 CIR ${m[1]} kbps（题目：业务不超过链路 50%）` },
  { section: 'QoS', match: /^queue ef bandwidth (\d+)/, note: m => `EF 队列保证 ${m[1]} kbps（优先转发业务）` },
  { section: 'QoS', match: /^qos policy (\S+)/, note: m => `QoS 策略 ${m[1]}` },
  { section: 'QoS', match: /^classifier (\S+) behavior (\S+)/, note: m => `分类 ${m[1]} → 行为 ${m[2]}` },
  { section: 'QoS', match: /^qos apply policy (\S+) (inbound|outbound)/, note: m => `接口上${m[2] === 'inbound' ? '入' : '出'}方向应用 QoS 策略 ${m[1]}` },
  { section: 'DHCP', match: /^dhcp enable/, note: () => '开启 DHCP 服务' },
  { section: 'DHCP', match: /^dhcp server ip-pool (\S+)/, note: m => `DHCP 地址池 ${m[1]}` },
  { section: 'DHCP', match: /^gateway-list (\S+)/, note: m => `下发网关 ${m[1]}` }
]

const SECTION_ORDER = ['全局', 'VLAN 与二层', '接口与地址', '路由协议', 'BGP', '选路策略',
  '可靠性', '安全', 'VPN 与加密', 'NAT', 'QoS', 'DHCP', '其他']

/** 判断一行属于哪个大段落（用于插段落标题）。 */
function sectionOf(line) {
  for (const rule of ANNOTATE_RULES) {
    if (rule.match.test(line))
      return rule.section
  }
  return null
}

/** 给一行找注释（多个规则只取第一条命中的）。 */
function noteOf(line) {
  for (const rule of ANNOTATE_RULES) {
    const m = rule.match.exec(line)
    if (m !== null) {
      try {
        return rule.note(m)
      }
      catch {
        return null       // 注释函数自己炸了不能影响导出
      }
    }
  }
  return null
}

/**
 * 生成带注释的配置文本。
 * `#` 开头的是注释（设备上不生效，下发前删掉），其余与设备回显逐行一致。
 */
export function annotateConfig(name, configText, meta = {}) {
  const lines = String(configText ?? '').split(/\r?\n/)
  const out = []
  const bar = '# ' + '='.repeat(72)
  out.push(bar)
  out.push(`# 设备：${name}${meta.port === undefined ? '' : `    控制台端口：${meta.port}`}${meta.model ? `    型号：${meta.model}` : ''}`)
  out.push(`# 导出：${meta.tool ?? 'dsh-h3clab'} ${meta.version ?? ''}    时间：${meta.generatedAt ?? ''}`.trimEnd())
  out.push('# 说明：以 `#` 开头的是注释行，不会下发到设备；要还原配置就删掉注释行。')
  out.push(bar)
  let section = null
  let blanks = 0
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    if (line.trim() === '') {
      blanks += 1
      if (blanks <= 1)
        out.push('')
      continue
    }
    blanks = 0
    // 设备回显里子命令带前导空格（接口视图内），匹配前去掉空格、输出时保持原样
    const probe = line.trim()
    const sec = sectionOf(probe)
    if (sec !== null && sec !== section) {
      section = sec
      out.push('')
      out.push(`# ---------- ${sec} ----------`)
    }
    const note = noteOf(probe)
    if (note !== null)
      out.push(`#   · ${note}`)
    out.push(raw)
  }
  out.push('')
  out.push('# 配置结束')
  return out.join('\n')
}

/** 从配置里抠接口地址，供报告里的「地址规划」表用。 */
export function extractAddressing(configText) {
  const rows = []
  let intf = null
  for (const raw of String(configText ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    const mi = /^interface (\S+?\s*\S*)$/.exec(line)
    if (mi !== null) {
      intf = mi[1].replace(/\s+/g, '')
      continue
    }
    if (line === '#' || line === 'quit')
      continue
    const ma = /^ip address (\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+|\d{1,2})$/.exec(line)
    if (ma !== null && intf !== null) {
      const len = maskToLen(ma[2])
      rows.push({ intf, addr: ma[1], mask: ma[2], len, cidr: len === null ? `${ma[1]} ${ma[2]}` : `${ma[1]}/${len}` })
    }
  }
  return rows
}

/** 统计一台设备用到了哪些特性（报告里的「配置要点」）。 */
export function summarizeFeatures(configText) {
  const text = String(configText ?? '')
  const count = re => (text.match(re) ?? []).length
  const neighbours = new Set()
  for (const m of text.matchAll(/^peer (\S+) as-number (\d+)/gm))
    neighbours.add(`${m[1]}(AS${m[2]})`)
  return {
    interfaces: count(/^interface /gm),
    vlans: count(/^vlan \d+/gm),
    ospfAreas: count(/^\s*area \S+/gm),
    ospfNetworks: count(/^\s*network \d+\.\d+\.\d+\.\d+/gm),
    bgpAs: (() => { const m = /^bgp (\d+)/m.exec(text); return m === null ? null : m[1] })(),
    bgpPeers: [...neighbours],
    vrrpGroups: [...new Set([...text.matchAll(/^vrrp vrid (\d+)/gm)].map(m => m[1]))],
    acls: count(/^acl (?:basic|advanced) \d+/gm),
    routePolicies: count(/^route-policy \S+/gm),
    prefixLists: count(/^ip prefix-list \S+/gm),
    ipsecPolicies: count(/^ipsec policy \S+/gm),
    tunnels: count(/^interface Tunnel/gm),
    natRules: count(/^nat outbound/gm),
    qosPolicies: count(/^qos policy \S+/gm),
    dhcpPools: count(/^dhcp server ip-pool \S+/gm),
    staticRoutes: count(/^ip route-static /gm),
    snmp: /^snmp-agent/m.test(text),
    telnetAcl: /^telnet server acl \d+/m.test(text),
    mstp: /^stp mode mstp/m.test(text),
    lag: /^link-aggregation mode dynamic/m.test(text)
  }
}

const yn = ok => (ok ? '有' : '—')
const list = arr => (arr.length === 0 ? '—' : arr.join('、'))

/** 生成实验报告（Markdown）。 */
export function buildReport(input) {
  const {
    title, subtitle, window, board, devices, verifyText, verifyMeta,
    generatedAt, outDir, toolVersion, extra
  } = input
  const L = []
  const push = (...xs) => L.push(...xs)

  push(`# ${title || '实验报告'}`, '')
  if (subtitle)
    push(`> ${subtitle}`, '')
  push('| 项 | 值 |', '|---|---|')
  push(`| 生成时间 | ${generatedAt} |`)
  push(`| 设备数 | ${devices.length} 台 |`)
  push(`| 实施窗口 | ${window || '—'} |`)
  push(`| 交付物 | 原样配置 ${devices.length} 份 · 带注释配置 ${devices.length} 份 · 本报告 1 份 |`)
  if (toolVersion)
    push(`| 生成工具 | dsh-h3clab ${toolVersion} |`)
  push('')

  push('## 目录', '')
  push('1. 实验概述', '2. 设备清单', '3. 地址与接口规划', '4. 需求实现对照',
    '5. 实施阶段与证据', '6. 验证结果', '7. 逐台配置要点', '8. 已知限制与说明',
    '9. 交付物清单与使用方法', '')

  // 1
  push('## 1. 实验概述', '')
  const steps = board?.steps ?? []
  const reqs = board?.reqs ?? []
  if (steps.length === 0 && reqs.length === 0)
    push(`本次交付 ${devices.length} 台设备的配置（未提供看板声明，所以没有阶段/需求对照这一层）。`)
  else
    push(`本次实验共 ${devices.length} 台设备、${steps.length} 个实施阶段、${reqs.length} 条需求。`)
  if (steps.length > 0) {
    push('', '| # | 阶段 | 时间 | 状态 |', '|---|---|---|---|')
    const stateText = { done: '已完成', part: '受限', fail: '失败' }
    for (const st of steps)
      push(`| ${st.n ?? ''} | ${st.title ?? ''} | ${st.time ?? ''} | ${stateText[st.state] ?? st.state ?? ''} |`)
  }
  push('')

  // 2
  push('## 2. 设备清单', '')
  push('| 设备 | 控制台端口 | 型号 | 配置行数 | 配置大小 | 配置文件 |')
  push('|---|---|---|---|---|---|')
  for (const d of devices)
    push(`| ${d.name} | ${d.port ?? '—'} | ${d.model ?? '—'} | ${d.lines ?? '—'} | ${d.bytes === undefined ? '—' : `${Math.round(d.bytes / 1024)} KB`} | \`configs/${d.name}.cfg\` |`)
  push('')

  // 3
  push('## 3. 地址与接口规划', '')
  const addrRows = []
  for (const d of devices) {
    for (const row of d.addressing ?? [])
      addrRows.push({ name: d.name, ...row })
  }
  if (addrRows.length === 0) {
    push('（配置里没有抓到 `ip address`，跳过。）', '')
  }
  else {
    push('| 设备 | 接口 | 地址 |', '|---|---|---|')
    for (const r of addrRows)
      push(`| ${r.name} | ${r.intf} | ${r.cidr} |`)
    push('')
    const lan = addrRows.filter(r => /Vlan|LoopBack/i.test(r.intf))
    if (lan.length > 0) {
      push('**网关/环回一览**：', '')
      for (const r of lan)
        push(`- ${r.name} ${r.intf} → ${r.cidr}`)
      push('')
    }
  }

  // 4
  push('## 4. 需求实现对照', '')
  if (reqs.length === 0) {
    push('（本次没有声明需求清单——在 `lab-board.json` 里补 `reqs` 后重新生成即可带上对照表。）', '')
  }
  else {
    push('| # | 需求 | 状态 |', '|---|---|---|')
    const st = { ok: '已实现并验证', part: '配置完成但受限', fail: '未实现' }
    for (const r of reqs)
      push(`| ${r.no ?? ''} | ${r.text ?? ''} | ${st[r.state] ?? r.state ?? ''} |`)
    push('')
  }

  // 5
  push('## 5. 实施阶段与证据', '')
  if (steps.length === 0)
    push('（本次没有声明实施阶段。）', '')
  for (const s of steps) {
    push(`### ${s.n ?? ''} ${s.title ?? ''}`, '')
    if (s.goal)
      push(`**目标**：${s.goal}`, '')
    for (const b of s.bullets ?? [])
      push(`- ${b}`)
    if (s.evidence)
      push('', `**证据**：${s.evidence}`)
    push('')
  }

  // 6
  push('## 6. 验证结果', '')
  if (verifyText) {
    if (verifyMeta?.file)
      push(`来源：\`${verifyMeta.file}\``, '')
    if (verifyMeta?.counts)
      push(`**合计 ${verifyMeta.counts.total} 项：PASS ${verifyMeta.counts.passed}，FAIL ${verifyMeta.counts.failed}**`, '')
    push('```', verifyText.trim(), '```', '')
  }
  else {
    push('（本次没有找到验收报告；建议先用 `h3c_verify` 跑一遍清单再生成交付物。）', '')
  }

  // 7
  push('## 7. 逐台配置要点', '')
  for (const d of devices) {
    const f = d.features ?? {}
    push(`### ${d.name}${d.model ? `（${d.model}）` : ''}`, '')
    const bits = []
    if (f.bgpAs)
      bits.push(`BGP AS ${f.bgpAs}`)
    if ((f.bgpPeers ?? []).length > 0)
      bits.push(`邻居 ${list(f.bgpPeers)}`)
    if (f.ospfNetworks)
      bits.push(`OSPF 发布 ${f.ospfNetworks} 个网段`)
    if (f.staticRoutes)
      bits.push(`静态路由 ${f.staticRoutes} 条`)
    if ((f.vrrpGroups ?? []).length > 0)
      bits.push(`VRRP 组 ${list(f.vrrpGroups)}`)
    if (f.acls)
      bits.push(`ACL ${f.acls} 条`)
    if (f.routePolicies)
      bits.push(`路由策略 ${f.routePolicies} 个`)
    if (f.ipsecPolicies)
      bits.push(`IPsec 策略 ${f.ipsecPolicies} 个`)
    if (f.tunnels)
      bits.push(`隧道接口 ${f.tunnels} 个`)
    if (f.natRules)
      bits.push(`NAT 规则 ${f.natRules} 条`)
    if (f.qosPolicies)
      bits.push(`QoS 策略 ${f.qosPolicies} 个`)
    if (f.dhcpPools)
      bits.push(`DHCP 池 ${f.dhcpPools} 个`)
    if (f.mstp)
      bits.push('MSTP')
    if (f.lag)
      bits.push('链路聚合')
    if (f.snmp)
      bits.push('SNMP')
    if (f.telnetAcl)
      bits.push('telnet 源控制')
    push(`${bits.length === 0 ? '基础配置（无协议特性）。' : bits.join(' · ')}。`, '')
    push(`- 接口 ${f.interfaces ?? 0} 个${f.vlans ? `，VLAN ${f.vlans} 个` : ''}`)
    if ((d.addressing ?? []).length > 0)
      push(`- 地址：${d.addressing.map(a => `${a.intf} ${a.cidr}`).join('；')}`)
    push(`- 文件：\`configs/${d.name}.cfg\`（原样） / \`configs/${d.name}.annotated.cfg\`（带注释）`, '')
  }

  // 8
  push('## 8. 已知限制与说明', '')
  const limits = board?.limits ?? []
  if (limits.length === 0)
    push('无。', '')
  else {
    for (const l of limits)
      push(`- **${l.t}**：${l.d}`)
    push('')
  }

  // 9
  push('## 9. 交付物清单与使用方法', '')
  push('```')
  push(`${outDir}`)
  push('├── configs/                   # 每台设备两份：原样 + 带注释')
  push('├── 实验报告.md                # 本文件')
  if (verifyMeta?.copiedAs)
    push(`├── ${verifyMeta.copiedAs}     # 验收报告原文`)
  push('└── export.json                # 导出清单（机器可读）')
  push('```', '')
  push('**恢复配置**（任选一台）：', '')
  push('1. 打开设备控制台，进 `system-view`；')
  push('2. 把 `configs/<设备>.cfg` 里**注释行（# 开头）删掉**后整段粘贴；')
  push('3. 确认无报错后 `save force`。')
  push('')
  push('> 配置里含 `display current-configuration` 回显中的口令字段（simple/cipher），交付给第三方前请自行脱敏。', '')
  if (extra)
    push(extra, '')
  return L.join('\n')
}

/** 极简 Markdown → HTML（够报告用：标题/表格/列表/代码块/粗体/行内代码）。 */
export function reportToHtml(markdown, title = '实验报告') {
  const esc = text => String(text ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const inline = text => esc(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
  const lines = String(markdown ?? '').split(/\r?\n/)
  const out = []
  let inCode = false
  let inTable = false
  let inList = false
  const closeList = () => {
    if (inList) {
      out.push('</ul>')
      inList = false
    }
  }
  const closeTable = () => {
    if (inTable) {
      out.push('</table>')
      inTable = false
    }
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^```/.test(line.trim())) {
      closeList(); closeTable()
      out.push(inCode ? '</pre>' : '<pre>')
      inCode = !inCode
      continue
    }
    if (inCode) {
      out.push(esc(line))
      continue
    }
    if (line.trim() === '') {
      closeList(); closeTable()
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h !== null) {
      closeList(); closeTable()
      const level = h[1].length
      out.push(`<h${level}>${inline(h[2])}</h${level}>`)
      continue
    }
    const isTableRow = /^\|/.test(line.trim())
    const isSeparator = /^\|[\s:|-]+\|?$/.test(line.trim())
    if (isTableRow && isSeparator)
      continue
    if (isTableRow) {
      closeList()
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
      if (!inTable) {
        out.push('<table>')
        inTable = true
        out.push(`<tr>${cells.map(c => `<th>${inline(c)}</th>`).join('')}</tr>`)
      }
      else {
        out.push(`<tr>${cells.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`)
      }
      continue
    }
    closeTable()
    const li = /^\s*[-*]\s+(.*)$/.exec(line)
    if (li !== null) {
      if (!inList) {
        out.push('<ul>')
        inList = true
      }
      out.push(`<li>${inline(li[1])}</li>`)
      continue
    }
    const quote = /^>\s?(.*)$/.exec(line)
    if (quote !== null) {
      closeList()
      out.push(`<blockquote>${inline(quote[1])}</blockquote>`)
      continue
    }
    closeList()
    out.push(`<p>${inline(line)}</p>`)
  }
  closeList(); closeTable()
  if (inCode)
    out.push('</pre>')
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
 body{font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;max-width:980px;margin:32px auto;padding:0 20px;line-height:1.75;color:#1f2328}
 h1{border-bottom:2px solid #d0d7de;padding-bottom:8px}
 h2{margin-top:32px;border-bottom:1px solid #eaeef2;padding-bottom:6px}
 h3{margin-top:24px}
 table{border-collapse:collapse;width:100%;margin:12px 0;font-size:14px}
 th,td{border:1px solid #d0d7de;padding:6px 10px;text-align:left;vertical-align:top}
 th{background:#f6f8fa}
 code{background:#f6f8fa;padding:1px 5px;border-radius:4px;font-size:13px}
 pre{background:#f6f8fa;padding:12px;border-radius:8px;overflow:auto;font-size:12.5px;line-height:1.55}
 pre code{background:none;padding:0}
 blockquote{margin:8px 0;padding:6px 12px;border-left:3px solid #d0d7de;color:#57606a;background:#f6f8fa}
 ul{padding-left:22px}
</style></head><body>
${out.join('\n')}
</body></html>`
}

/** 找最近一份验收报告（evidence/<stamp>/verify-report.txt）。 */
export function latestVerifyReport(evidenceRoot) {
  try {
    if (!evidenceRoot || !existsSync(evidenceRoot))
      return null
    const dirs = readdirSync(evidenceRoot)
      .map(name => ({ name, path: join(evidenceRoot, name), mtime: (() => { try { return statSync(join(evidenceRoot, name)).mtimeMs } catch { return 0 } })() }))
      .filter(d => {
        try {
          return statSync(d.path).isDirectory()
        }
        catch {
          return false
        }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (const d of dirs) {
      const file = join(d.path, 'verify-report.txt')
      if (existsSync(file)) {
        const text = readFileSync(file, 'utf8')
        const m = /合计\s*(\d+)\s*项：PASS\s*(\d+)，FAIL\s*(\d+)/.exec(text)
        return {
          file,
          text,
          counts: m === null ? null : { total: Number(m[1]), passed: Number(m[2]), failed: Number(m[3]) }
        }
      }
    }
    return null
  }
  catch {
    return null
  }
}

/**
 * 把已经拿到手的配置写成交付物（live 导出与「从目录重建」共用这一段）。
 * @param {object} opts
 * @param {string} opts.outDir
 * @param {object|null} opts.board
 * @param {Array<{name:string,port?:number,model?:string,configText:string,sourceFile?:string}>} opts.rawDevices
 * @param {{text:string,file:string,counts:object|null}|null} opts.verify
 * @param {string} opts.generatedAt
 * @param {string} [opts.version]
 * @param {Function} [opts.log]
 */
export function writeDeliverables(opts) {
  const { outDir, board, rawDevices, verify, generatedAt, version, log } = opts
  try {
    mkdirSync(join(outDir, 'configs'), { recursive: true })
  }
  catch (error) {
    return { ok: false, outDir, error: `无法创建输出目录：${error.message}` }
  }

  const devices = rawDevices.map(d => {
    const name = String(d.name ?? 'device')
    const configText = String(d.configText ?? '')
    const annotated = annotateConfig(name, configText, {
      port: d.port, model: d.model, generatedAt, version, tool: 'dsh-h3clab'
    })
    const cfgFile = join(outDir, 'configs', `${name}.cfg`)
    const annotatedFile = join(outDir, 'configs', `${name}.annotated.cfg`)
    try {
      writeFileSync(cfgFile, configText, 'utf8')
      writeFileSync(annotatedFile, annotated, 'utf8')
    }
    catch (error) {
      log?.('warn', `写配置失败 ${name}：${error.message}`)
    }
    return {
      name,
      port: d.port,
      model: d.model ?? null,
      lines: configText.split(/\r?\n/).length,
      bytes: bytesOf(configText),
      cfgFile,
      annotatedFile,
      addressing: extractAddressing(configText),
      features: summarizeFeatures(configText)
    }
  })

  let verifyMeta = null
  if (verify !== null && verify !== undefined) {
    const copiedAs = '验证报告.txt'
    try {
      writeFileSync(join(outDir, copiedAs), verify.text, 'utf8')
      verifyMeta = { file: verify.file, counts: verify.counts, copiedAs }
    }
    catch (error) {
      log?.('warn', `复制验收报告失败：${error.message}`)
    }
  }

  const fallbackTitle = (() => {
    const base = String(outDir ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop()
    return base === undefined || base === '' ? '实验报告' : `${base} 实验报告`
  })()
  const report = buildReport({
    title: board?.title ?? fallbackTitle,
    subtitle: board?.subtitle,
    window: board?.window,
    board,
    devices,
    verifyText: verify?.text ?? null,
    verifyMeta,
    generatedAt,
    outDir,
    toolVersion: version
  })
  const reportFile = join(outDir, '实验报告.md')
  writeFileSync(reportFile, report, 'utf8')

  // 客户不想装 Markdown 阅读器时，双击这个 HTML 也能看（Word 也能直接打开）
  let htmlFile = null
  try {
    htmlFile = join(outDir, '实验报告.html')
    writeFileSync(htmlFile, reportToHtml(report, board?.title ?? '实验报告'), 'utf8')
  }
  catch (error) {
    log?.('warn', `写 HTML 报告失败：${error.message}`)
  }

  // Word 版：报告 + 每台设备的配置说明（客户要的就是 .docx）
  let reportDocx = null
  const docxFiles = []
  const wantDocx = opts.docx !== false
  const python = wantDocx
    ? (opts.docxPython === undefined ? findDocxPython() : opts.docxPython)
    : null
  if (!wantDocx) {
    log?.('info', '按调用方要求跳过 Word 输出')
  }
  else if (python === null) {
    log?.('warn', '没找到带 python-docx 的 python，跳过 Word 输出（md/html 仍然可用；'
      + '装好 python-docx 或设 H3CLAB_DOCX_PYTHON 后重跑即可）')
  }
  else {
    const title = board?.title ?? (report.split('\n')[0] ?? '').replace(/^#\s*/, '') ?? '实验报告'
    reportDocx = join(outDir, '实验报告.docx')
    if (runDocx(python, ['--md', reportFile, '--out', reportDocx, '--title', title]))
      docxFiles.push(reportDocx)
    else
      reportDocx = null
    for (const d of devices) {
      const target = join(outDir, '配置说明', `${d.name}.docx`)
      try {
        mkdirSync(join(outDir, '配置说明'), { recursive: true })
      }
      catch { /* 已存在 */ }
      const okDoc = runDocx(python, [
        '--config', d.annotatedFile,
        '--out', target,
        '--title', `${d.name} 配置说明`,
        '--subtitle', [d.model ?? '', d.lines === undefined ? '' : `${d.lines} 行配置`].filter(Boolean).join(' · ')
      ])
      if (okDoc) {
        d.docxFile = target
        docxFiles.push(target)
      }
    }
    // 再合成一份「配置总览.docx」：走"配置模式"（注释变灰、段名做小标题、不带 # 号），
    // 而不是把配置塞进 Markdown 代码块 —— 那样满屏 # 和长横线，没法读。
    if (docxFiles.length > 0 && devices.length > 1) {
      const overviewJson = join(outDir, '.config-overview.json')
      try {
        const spec = {
          title: `${title} · 配置总览`,
          intro: `共 ${devices.length} 台设备。每台的配置按段落排：加粗的是配置段名，灰色小字是说明，`
            + '等宽字体是设备上真正生效的配置。要把某台还原回设备，用 configs/<设备>.cfg 那份（无注释）。',
          devices: []
        }
        for (const d of devices) {
          let config = ''
          try {
            config = readFileSync(d.annotatedFile, 'utf8')
          }
          catch { /* 读不到就跳过 */ }
          if (config === '')
            continue
          spec.devices.push({
            name: d.name,
            model: d.model ?? '',
            meta: `${d.lines ?? '?'} 行`,
            config
          })
        }
        writeFileSync(overviewJson, JSON.stringify(spec, null, 2), 'utf8')
        const overviewDocx = join(outDir, '配置总览.docx')
        if (runDocx(python, ['--configs-json', overviewJson, '--out', overviewDocx, '--title', `${title} · 配置总览`])) {
          docxFiles.push(overviewDocx)
          reportDocx = reportDocx ?? overviewDocx
        }
      }
      catch (error) {
        log?.('warn', `生成配置总览失败：${error.message}`)
      }
      finally {
        try {
          rmSync(overviewJson, { force: true })
        }
        catch { /* 删不掉也不影响交付 */ }
      }
    }
    if (docxFiles.length === 0)
      log?.('warn', 'Word 转换失败（python-docx 在但脚本没跑通），已保留 md/html')
  }

  const files = [
    reportFile,
    ...(htmlFile === null ? [] : [htmlFile]),
    ...docxFiles,
    ...devices.map(d => d.cfgFile),
    ...devices.map(d => d.annotatedFile),
    ...(verifyMeta === null ? [] : [join(outDir, verifyMeta.copiedAs)])
  ]
  return {
    ok: true,
    outDir,
    reportFile,
    reportDocx,
    htmlFile,
    docxCount: docxFiles.length,
    configDir: join(outDir, 'configs'),
    devices: devices.length,
    files,
    addressingRows: devices.reduce((n, d) => n + d.addressing.length, 0),
    verify: verifyMeta?.counts ?? null,
    generatedAt
  }
}

/** 离线模式：直接拿一个目录里的 `*.txt`（display current-configuration 的原文）重建交付物。 */
export function generateFromConfigDir(opts) {
  const { dir, outDir, board, version, log } = opts
  const stamp = new Date()
  const pad = n => String(n).padStart(2, '0')
  const generatedAt = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} ${pad(stamp.getHours())}:${pad(stamp.getMinutes())}:${pad(stamp.getSeconds())}`
  if (!existsSync(dir))
    return { ok: false, outDir, error: `目录不存在：${dir}` }
  const files = readdirSync(dir).filter(f => /\.txt$/i.test(f)).sort()
  const raw = []
  const used = new Map()
  for (const f of files) {
    const text = readFileSync(join(dir, f), 'utf8')
    const sys = /^\s*sysname\s+(\S+)/m.exec(text)?.[1]
    // 文件名一般比 sysname 更具体（IRF 两台都叫 HX、空配都叫 H3C），
    // 所以优先用「去掉端口前缀的文件名」，再退回 sysname。
    const fromFile = f.replace(/\.txt$/i, '').replace(/^\d+-/, '').trim()
    let name = (fromFile !== '' ? fromFile : (sys ?? 'device')).trim()
    const seen = used.get(name) ?? 0
    used.set(name, seen + 1)
    if (seen > 0)
      name = `${name}-${seen + 1}`        // 同名再加序号，绝不覆盖
    raw.push({ name, configText: text, sourceFile: join(dir, f) })
  }
  if (raw.length === 0)
    return { ok: false, outDir, error: `目录里没有 .txt 配置：${dir}` }
  const verifyFile = opts.verifyFile
  const verify = verifyFile !== undefined && existsSync(verifyFile)
    ? (() => {
        const text = readFileSync(verifyFile, 'utf8')
        const m = /合计\s*(\d+)\s*项：PASS\s*(\d+)，FAIL\s*(\d+)/.exec(text)
        return { text, file: verifyFile, counts: m === null ? null : { total: Number(m[1]), passed: Number(m[2]), failed: Number(m[3]) } }
      })()
    : null
  return writeDeliverables({ outDir, board, rawDevices: raw, verify, generatedAt, version, log })
}

/**
 * 主流程（live）：导出 → 注释 → 报告 → 复制验收报告。
 * @param {object} opts
 * @param {(name: string, args: object) => Promise<object>} opts.execute 调工具
 * @param {object} opts.resolved 插件配置（ports/evidenceRoot/stateDir…）
 * @param {object|null} opts.board 看板（lab-board.json 已解析）
 * @param {string} [opts.outDir]
 * @param {string} [opts.version]
 * @param {(level: string, msg: string) => void} [opts.log]
 */
export async function generateDeliverables(opts) {
  const { execute, resolved, board, version, log } = opts
  const stamp = new Date()
  const pad = n => String(n).padStart(2, '0')
  const stampText = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`
  const generatedAt = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} ${pad(stamp.getHours())}:${pad(stamp.getMinutes())}:${pad(stamp.getSeconds())}`
  const outDir = opts.outDir !== undefined && String(opts.outDir).trim() !== ''
    ? String(opts.outDir)
    : join(resolved.stateDir ?? '.', 'deliver', stampText)

  const exportResult = await execute('h3c_export_configs', {
    out_dir: outDir,
    ports: resolved.ports ?? []
  })
  if (exportResult?.ok === false)
    return { ok: false, outDir, error: exportResult.error ?? '导出失败' }

  const exportText = String(exportResult?.text ?? '')
  const manifestPath = /清单:\s*(.+?\.json)/.exec(exportText)?.[1]?.trim()
    ?? join(outDir, 'export.json')
  if (!existsSync(manifestPath))
    return { ok: false, outDir, error: `导出清单不存在：${manifestPath}。原始输出：${exportText.slice(0, 400)}` }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const ok = manifest.devices ?? []
  if (ok.length === 0) {
    // 一台都没导出来就别生成"空报告"了：直接告诉用户设备没起来
    const firstError = (manifest.failed ?? [])[0]?.error ?? '未知原因'
    return {
      ok: false,
      outDir,
      error: `没有导出任何设备（${(manifest.failed ?? []).length} 台失败）。第一条错误：${firstError}`
    }
  }

  const raw = ok.map(d => {
    const name = String(d.name ?? `port${d.port}`)
    let configText = ''
    try {
      configText = readFileSync(d.file, 'utf8')
    }
    catch (error) {
      log?.('warn', `读取配置失败 ${d.file}：${error.message}`)
    }
    return { name, port: d.port, model: d.model ?? pickModel(d.version_head), configText }
  })

  const verify = latestVerifyReport(resolved.evidenceRoot)
  const result = writeDeliverables({ outDir, board, rawDevices: raw, verify, generatedAt, version, log })
  return { ...result, manifestPath, failed: (manifest.failed ?? []).length }
}
