/**
 * dsh-h3clab —— HCL 控制面工具（原 dsh-hclbridge 的 11 个 `hcl_bridge_*` 工具）。
 *
 * 每个工具都是一层薄封装：参数原样交给 `bridge_api.py`，返回它打印的 JSON。
 * 参数 schema 显式声明（不从别处动态拉），因为「工具自己知道它要什么」比
 * 「运行时才发现参数不存在」好排查。
 *
 * 0.10.0 并入 dsh-h3clab 时按宿主真实约定补齐了：
 *  - `output.schema` + `output.render`：DSH 0.2.x 的 defineTool 必需，缺了会在
 *    注册时直接抛 TypeError（原 dsh-hclbridge 用 stub defineTool 测，掩盖了这点）；
 *  - `presentCall`：UI 里有像样的标题/输入摘要，而不是一张空白卡；
 *  - `timeoutMs`：外层预算必须大于 runner 的动态超时，否则工具先被宿主砍掉；
 *  - 失败语义：`ok:false` 一律抛可读错误（以前当成成功文本返回，模型会误以为成功）；
 *  - `AbortSignal` 透传：宿主取消调用时 runner 会真的结束 python 子进程。
 *
 * kind 取自 @deepseek-ai/dsh-tools 的 ToolCallKind：
 *   'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'fetch' | 'other'
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { resolveBridgePorts } from './ports.js'
import { DEFAULT_BRIDGE_TIMEOUT_MS } from './run.js'

/** 所有工具统一的输出契约：一段给模型看的 Markdown 文本。 */
const OUTPUT = Object.freeze({
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string', required: true }
    }
  },
  render: (_args, value) => [{ type: 'text', text: value.text }]
})

/** 工具默认 net_file：插件配置的 netFile（未配置时由调用方显式传）。 */
const NET_FILE_DESC = 'HCL 工程 .net 拓扑文件（绝对路径）。省略则用插件配置的 netFile；两者都没有时只报 HCL 自身状态，不推断设备。'

/** 外层超时比 runner 多留 15s：正常情况下先由 runner 给出可读超时错误。 */
const TIMEOUT_HEADROOM_MS = 15_000

/**
 * @param {ReturnType<import('./run.js').createBridgeRunner>} run
 * @param {object} [config]
 * @param {string} [config.netFile] 默认 .net 拓扑（来自插件配置，可为空）。
 * @param {number} [config.timeoutMs] 单次 bridge_api.py 调用超时。
 * @param {object|null} [config.discovery] `createHclDiscovery()` 实例（端口证据链用）。
 * @param {object|null} [config.daemon] `HclBridgeDaemon` 实例（常驻写操作会话）。
 * @returns {Array<object>} 可直接交给 ctx.tools.register 的工具定义。
 */
export function createHclBridgeTools(run, config = {}) {
  if (typeof run !== 'function')
    throw new Error('createHclBridgeTools: run 必须是 createBridgeRunner() 返回的函数')
  const defaultNet = typeof config.netFile === 'string' && config.netFile !== '' ? config.netFile : undefined
  const discovery = config.discovery ?? null
  const daemon = config.daemon ?? null
  const daemonTimeoutMs = Number.isFinite(Number(config.timeoutMs)) && Number(config.timeoutMs) > 0
    ? Math.floor(Number(config.timeoutMs))
    : DEFAULT_BRIDGE_TIMEOUT_MS
  const baseTimeoutMs = daemonTimeoutMs

  /** 统一的收尾：把 bridge_api 的 ok/error 翻成给模型看的一段话；失败必须抛。 */
  const finish = (label, res) => {
    if (res === null || typeof res !== 'object' || res.ok !== true) {
      const detail = res !== null && typeof res === 'object' && typeof res.error === 'string' ? res.error : '未知错误'
      const stderr = res !== null && typeof res === 'object' && typeof res.stderr === 'string' && res.stderr !== ''
        ? `\n${res.stderr}`
        : ''
      throw new Error(`${label}失败：${detail}${stderr}`)
    }
    const result = res.result
    // 「命令发出去了，但服务端判定没执行」不能当成功返回（原 dsh-hclbridge 会）。
    // 典型场景：一次性 python 进程没有绑定 HCL 会话，start/stop 回 228。
    if (result !== null && typeof result === 'object' && result.acted === false && result.dry_run !== true) {
      const verdict = result.verdict === undefined
        ? ''
        : `；服务端判定 ${result.verdict}${typeof result.meaning === 'string' && result.meaning !== '' ? `（${result.meaning}）` : ''}`
      throw new Error(`${label}未生效：命令已发出但没有真正执行${verdict}。`
        + 'HCL 的一次性控制面没有绑定会话，写操作通常返回 228；'
        + '请优先用 HCL GUI 启动设备，配置改动走 h3c_apply_plan（默认 dry-run）。')
    }
    return `${label}\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``
  }

  /** 直接渲染一个本地计算出的结果（不经 bridge_api.py）。 */
  const render = (label, result) => `${label}\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``

  const netParam = { type: 'string', description: NET_FILE_DESC }

  /** 每个工具的定义：name/title/kind/parameters/execute 之外，统一在这里补齐 output 等。 */
  const specs = [
    {
      name: 'hcl_bridge_status',
      title: 'HCL bridge status',
      kind: 'read',
      description:
        '一台机器上 HCL 的总体状态：安装根、活着的 RPC 监听端口、模块由哪个进程服务（按日志证据统计）、工程→topo 槽位绑定、每台设备的控制台端口与虚拟机状态。只读。',
      parameters: { net_file: netParam },
      rawInput: args => args.net_file ?? defaultNet,
      execute: async (args, deps) => {
        const res = await run('status', { net_file: args.net_file ?? defaultNet }, deps)
        if (res !== null && typeof res === 'object' && res.ok === true && res.result !== null && typeof res.result === 'object')
          res.result = { ...res.result, hclbridged: daemon === null ? null : daemon.state() }
        return { text: finish('HCL 状态', res) }
      }
    },
    {
      name: 'hcl_bridge_devices',
      title: 'HCL bridge devices',
      kind: 'read',
      description:
        '合并视图：device_id → 设备名 → 控制台端口 → 是否真的能连上（读回提示符）→ 虚拟机状态。控制台端口是"算出来的 + 连出来验过的"，不是写死的。只读。',
      parameters: { net_file: netParam },
      rawInput: args => args.net_file ?? defaultNet,
      execute: async (args, deps) => {
        const netFile = args.net_file ?? defaultNet
        let resolution = null
        if (discovery !== null && typeof netFile === 'string' && netFile !== '')
          resolution = await resolveBridgePorts({ netFile, discovery })
        const res = await run('devices', {
          net_file: netFile,
          base: resolution === null ? undefined : resolution.base
        }, deps)
        if (res !== null && typeof res === 'object' && res.ok === true && resolution !== null) {
          res.result = {
            devices: res.result,
            port_resolution: {
              source: resolution.source,
              source_label: resolution.source_label,
              confidence: resolution.confidence,
              base: resolution.base,
              project: resolution.project,
              warnings: resolution.warnings
            }
          }
        }
        return { text: finish('HCL 设备表', res) }
      }
    },
    {
      name: 'hcl_bridge_ports',
      title: 'HCL bridge ports',
      kind: 'read',
      description:
        '端口证据链（0.10.0 起与 h3c_devices 共用同一条权威链）：JS 解析 .net 设备表 + HCL 工程探测（netstat 实测 > 30000+id 推算）合成每个 device_id 的控制台端口，槽位 ports 仍给出 30000/31000/32000 三种候选。不连设备。只读。',
      parameters: {
        net_file: { ...netParam, description: 'HCL 工程 .net 路径；省略则用插件配置的 netFile（两者都没有时会明确报错，绝不猜）。' },
        bases: { type: 'array', items: { type: 'integer' }, description: '要算的槽位基址，默认 30000/31000/32000。' },
        project: { type: 'string', description: '可选 HCL 工程名（如 mylab20b）：命中后用 netstat 实测基址改写 console_port；不给则按 net_file 路径匹配已打开工程。' }
      },
      rawInput: args => args.net_file,
      execute: async (args, deps) => {
        const resolution = await resolveBridgePorts({
          netFile: args.net_file ?? defaultNet,
          project: args.project,
          bases: args.bases,
          discovery
        })
        return { text: render('端口证据链', resolution) }
      }
    },
    {
      name: 'hcl_bridge_lint',
      title: 'HCL bridge lint',
      kind: 'read',
      description:
        '.net 拓扑体检（离线）：device_id 重复/缺失、裸名冲突、对端名不存在、链路不对称、MAC 重复、缺 workingdir、孤立设备。两个真实工程实测为 PASS。只读。',
      parameters: {
        net_file: { ...netParam, description: '单个文件，或用 net_files 传多个。' },
        net_files: { type: 'array', items: { type: 'string' }, description: '要体检的多个 .net。' }
      },
      rawInput: args => args.net_files?.join(', ') ?? args.net_file ?? defaultNet,
      execute: (args, deps) => run('lint', {
        net_file: args.net_file ?? defaultNet,
        net_files: args.net_files
      }, deps)
    },
    {
      name: 'hcl_bridge_bindings',
      title: 'HCL bridge project bindings',
      kind: 'read',
      description:
        '工程 → topo 槽位绑定（例如 {"d:\\\\net\\\\lab20b": "topo1"}），取自 wrapper 自己打印的日志行。用来回答"这个工程的控制台在 3000N 还是 3100N"，避免连到别的工程的设备上。只读。',
      parameters: {},
      execute: (_args, deps) => run('bindings', {}, deps)
    },
    {
      name: 'hcl_bridge_observed',
      title: 'HCL bridge observed commands',
      kind: 'read',
      description:
        'HCL 自己实际派发过的 RPC 命令清单（模块 → 命令 → 次数），从各进程日志里统计。这是"哪些命令真实存在、以什么参数形态被调用"的第一手证据。只读。',
      parameters: {},
      execute: (_args, deps) => run('observed', {}, deps)
    },
    {
      name: 'hcl_bridge_arity',
      title: 'HCL bridge arity probe',
      kind: 'read',
      description:
        '安全探测某模块命令的参数个数：不带参数发一条真实存在的命令，服务端在参数校验处就拒绝（错误码 203），并把 (给定, 期望, 期望) 回在 parameters 里 —— 命令不会被执行。默认只探读类命令名；写类需要同时给 include_mutating + allow_write。',
      parameters: {
        module: { type: 'string', required: true, description: '必填。RPC 模块名，如 simware / simwareHCL / simwaremulticc。' },
        include_mutating: { type: 'boolean', description: '连写类命令名一起探（依赖「参数校验先于执行」这一假设）。默认 false。' },
        allow_write: { type: 'boolean', description: '接受上述假设的风险；include_mutating=true 时必须同时为 true。默认 false。' }
      },
      rawInput: args => args.module,
      execute: (args, deps) => run('arity', {
        module: args.module,
        include_mutating: args.include_mutating === true,
        allow_write: args.allow_write === true
      }, deps)
    },
    {
      name: 'hcl_bridge_probe',
      title: 'HCL bridge RPC probe',
      kind: 'read',
      description:
        '发一条 RPC 命令并读取服务端自己的判定：100=真的执行了 / 203=命令存在但参数被拒 / 202=命令不存在 / 201=模块不存在。端口按日志证据自动路由。默认不带参数（安全）；**带 args 时会真的执行命令**，必须显式 allow_write=true。',
      parameters: {
        module: { type: 'string', required: true, description: '必填。模块名，如 simware / simwareHCL。' },
        command: { type: 'string', required: true, description: '必填。命令名，例如 get_file_list。' },
        args: { type: 'array', items: { type: 'string' }, description: '参数。留空即"只探测不执行"；填了就会真的把参数发出去。' },
        allow_write: { type: 'boolean', description: 'args 非空时必须为 true —— 那意味着命令会被真正执行。默认 false。' }
      },
      rawInput: args => `${args.module} ${args.command}`,
      execute: (args, deps) => run('probe', {
        module: args.module,
        command: args.command,
        args: args.args,
        allow_write: args.allow_write === true
      }, deps)
    },
    {
      name: 'hcl_bridge_console',
      title: 'HCL bridge console',
      kind: 'execute',
      description:
        '在某个控制台端口上跑一条 CLI 命令（telnet 桥）。只发你给的那一条，不做任何推测；端口用 hcl_bridge_devices 或 hcl_bridge_ports 得到（只允许 30001-33999 的 HCL 控制台端口段）。display/show/ping 等读命令直接放行；疑似改状态的命令必须显式 allow_write=true —— 配置改动应走 h3c_apply_plan（默认 dry-run）。',
      parameters: {
        port: { type: 'integer', required: true, description: '必填。控制台端口，例如 30001（只接受 30001-33999）。' },
        command: { type: 'string', required: true, description: '要下发的 CLI 命令（只发这一条）。' },
        timeout: { type: 'number', description: '等待秒数，默认 10，上限 300。' },
        allow_write: { type: 'boolean', description: '疑似改状态的命令需要显式 true。默认 false。' }
      },
      minTimeoutMs: 900_000,
      rawInput: args => `port ${args.port}`,
      execute: (args, deps) => {
        const seconds = Number.isFinite(Number(args.timeout)) && Number(args.timeout) > 0
          ? Math.min(Number(args.timeout), 300)
          : 10
        return run('console', {
          port: args.port,
          command: args.command,
          timeout: seconds,
          allow_write: args.allow_write === true
        }, { ...deps, timeoutMs: seconds * 1000 + 20_000 })
      }
    },
    {
      name: 'hcl_bridge_device_start',
      title: 'HCL bridge device start',
      kind: 'execute',
      description:
        '启动一台 HCL 虚拟设备（等价于 GUI 里对该设备 Start）。不带 allow_write 时只回显将要发出的命令（dry-run）。真下发（allow_write=true）还要求 allow_bind=true：由常驻 hclbridged 建立绑定会话后下发（一次性进程拿不到会话，只会回 228）。绑定会执行 create_topology 重新注册工程，服务端可能清理该工程的遗留 VM——不确定时请用 HCL GUI 启动设备。',
      parameters: {
        device_id: { type: 'integer', required: true, description: '必填。.net 里的 device_id。' },
        allow_write: { type: 'boolean', description: 'true 才真的下发。默认 false = 只出计划。' },
        allow_bind: { type: 'boolean', description: '允许 hclbridged 绑定已打开的工程（create_topology 可能清理遗留 VM）。allow_write=true 时必须同时为 true。默认 false。' }
      },
      rawInput: args => `device ${args.device_id}${args.allow_write === true ? ' (write)' : ''}`,
      command: 'start',
      execute: (args, deps) => deviceWrite(specByName('hcl_bridge_device_start'), args, deps)
    },
    {
      name: 'hcl_bridge_device_stop',
      title: 'HCL bridge device stop',
      kind: 'execute',
      description:
        '停止一台 HCL 虚拟设备（等价于 GUI 里 Stop）。不带 allow_write 时只回显将要发出的命令（dry-run）。真下发（allow_write=true）还要求 allow_bind=true，由常驻 hclbridged 在绑定会话上下发（一次性进程拿不到会话，只会回 228）。控制台端口因命名管道抢不到而不监听时，Stop→Start 是设备侧的恢复手段。',
      parameters: {
        device_id: { type: 'integer', required: true, description: '必填。.net 里的 device_id。' },
        allow_write: { type: 'boolean', description: 'true 才真的下发。默认 false = 只出计划。' },
        allow_bind: { type: 'boolean', description: '允许 hclbridged 绑定已打开的工程（create_topology 可能清理遗留 VM）。allow_write=true 时必须同时为 true。默认 false。' }
      },
      rawInput: args => `device ${args.device_id}${args.allow_write === true ? ' (write)' : ''}`,
      command: 'stop',
      execute: (args, deps) => deviceWrite(specByName('hcl_bridge_device_stop'), args, deps)
    }
  ]

  /** 按名字取 spec（device_start/stop 共用一个执行逻辑时需要 title/command）。 */
  function specByName(toolName) {
    return specs.find(item => item.name === toolName)
  }

  /**
   * 设备启停的统一执行：
   *   - 无 allow_write → 一次性进程 dry-run（回显确切命令 + 证据来源）；
   *   - 有 allow_write → 常驻 hclbridged（绑定会话）。allow_bind 是独立的第二次同意，
   *     因为 create_topology 会重新注册工程、服务端可能清理遗留 VM。
   */
  async function deviceWrite(toolSpec, args, deps) {
    const deviceId = args.device_id
    if (args.allow_write !== true) {
      const res = await run(toolSpec.command, { device_id: deviceId, allow_write: false }, deps)
      return { text: finish(toolSpec.title, res) }
    }
    if (args.allow_bind !== true) {
      throw new Error(`${toolSpec.title}失败：真下发需要绑定会话（常驻 hclbridged），请同时传 allow_bind:true。`
        + '绑定会执行 create_topology 重新注册工程，服务端可能清理该工程的遗留 VM（这一点未完全验证）；'
        + '不确定时请用 HCL GUI 启动设备。')
    }
    if (daemon === null)
      throw new Error(`${toolSpec.title}失败：常驻 hclbridged 未初始化（插件 apply 时创建失败）`)
    if (typeof defaultNet !== 'string' || defaultNet === '')
      throw new Error(`${toolSpec.title}失败：绑定会话需要 .net 拓扑；请在配置里设置 netFile`)
    try {
      await daemon.ensure({ allowBind: true })
    }
    catch (error) {
      throw new Error(`${toolSpec.title}失败：启动 hclbridged 失败：${error?.message ?? String(error)}`)
    }
    if (daemon.bound !== true)
      throw new Error(`${toolSpec.title}失败：hclbridged 未绑定工程（${defaultNet}）；请先在 HCL GUI 打开该工程`)
    try {
      const result = await daemon.send({
        command: toolSpec.command,
        args: [deviceId, 0],
        allowWrite: true,
        signal: deps === undefined || deps === null ? undefined : deps.signal,
        timeoutMs: daemonTimeoutMs
      })
      if (result === null || typeof result !== 'object')
        throw new Error('hclbridged 返回了非法结果')
      if (result.acted === false || (result.status !== undefined && result.status !== '100')) {
        throw new Error(`命令未生效（服务端判定 ${result.status ?? '未知'}）：${result.body ?? ''}`.trim())
      }
      return { text: render(toolSpec.title, result) }
    }
    catch (error) {
      throw new Error(`${toolSpec.title}失败：${error?.message ?? String(error)}`)
    }
  }

  return specs.map((spec) => {
    const call = async (args, exec) => {
      const deps = exec === undefined || exec === null || exec.signal === undefined ? {} : { signal: exec.signal }
      const out = await spec.execute(args, deps)
      // 两类 execute：返回 bridge_api 结果（统一 finish）或已渲染好的 { text }（本地计算）。
      if (out !== null && typeof out === 'object' && typeof out.text === 'string')
        return out
      return { text: finish(spec.title, out) }
    }
    return defineTool({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      timeoutMs: Math.max(baseTimeoutMs, spec.minTimeoutMs ?? 0) + TIMEOUT_HEADROOM_MS,
      output: OUTPUT,
      presentCall: args => ({
        card: 'generic',
        title: spec.title,
        kind: spec.kind,
        rawInput: typeof spec.rawInput === 'function' ? spec.rawInput(args) : undefined
      }),
      execute: call
    })
  })
}

/** 工具名清单（顺序即注册顺序），给自测/面板/文档核对用。 */
export const BRIDGE_TOOL_NAMES = Object.freeze([
  'hcl_bridge_status',
  'hcl_bridge_devices',
  'hcl_bridge_ports',
  'hcl_bridge_lint',
  'hcl_bridge_bindings',
  'hcl_bridge_observed',
  'hcl_bridge_arity',
  'hcl_bridge_probe',
  'hcl_bridge_console',
  'hcl_bridge_device_start',
  'hcl_bridge_device_stop'
])
