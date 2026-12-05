/**
 * dsh-h3clab —— HCL 控制面工具注册器（原 dsh-hclbridge 的 `apply`）。
 *
 * 0.10.0 起 dsh-hclbridge 不再是独立插件：它整体并入 dsh-h3clab，
 * 只安装 dsh-h3clab 一个包就同时得到：
 *   - 13 个 `h3c_*` 设备配置/校验工具（MCP stdio 桥）
 *   - 11 个 `hcl_bridge_*` HCL 控制面工具（一次性 python 调用）
 *
 * 本模块只负责「把 runner 和工具定义接起来」，真正的 HCL 控制面逻辑在 py/。
 * 它**不注册自己**：由 lib/index.js 在 h3c 工具之后调用 registerHclBridgeTools()，
 * 这样 bridge 半边坏掉（python 缺失、api 文件丢失、工具定义抛错）时只丢 11 个工具，
 * 不会把 13 个 h3c 工具一起拖下水。
 *
 * 设计取舍（与原 dsh-hclbridge 一致）：
 *  1. **零依赖**：只 import Node 内置 + @deepseek-ai/dsh-tools（DSH 必然提供）。
 *  2. **不做常驻进程**：每次工具调用起一个 bridge_api.py，跑完即退。
 *  3. **写操作默认 dry-run**：不带 allow_write 就只回显「将要发的命令 + 证据来源」。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import { DEFAULT_BRIDGE_API_PATH, PACKAGE_ROOT } from '../config.js'
import { createBridgeRunner } from './run.js'
import { BRIDGE_TOOL_NAMES, createHclBridgeTools } from './tools.js'

export { BRIDGE_TOOL_NAMES, DEFAULT_BRIDGE_API_PATH, createBridgeRunner, createHclBridgeTools }
export {
  DEFAULT_DAEMON_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_DAEMON_IDLE_MS,
  DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
  HclBridgeDaemon,
  buildDaemonArgs,
  daemonScriptPath
} from './daemon.js'
export { DEFAULT_PORT_BASES, devicePortMap, resolveBridgePorts } from './ports.js'
export { DEFAULT_BRIDGE_TIMEOUT_MS } from './run.js'

/**
 * 找一个能用的 python。
 * 只做**只读探测**（--version），不装任何东西、不改环境。
 *
 * 正常情况下配置里的 `pythonCommand` 会给出答案（默认 `python`）；这个函数只是
 * 给「配置被显式留空」和自测用的兜底。探测超时压到 3 秒，避免坏 PATH 把插件启动拖住。
 *
 * @param {string[]} [candidates]
 * @returns {string} 第一个能跑起来的，否则返回第一个候选（让报错发生在调用时并带上上下文）
 */
export function resolvePython(candidates = []) {
  const list = Array.isArray(candidates) && candidates.length > 0 ? candidates : ['python', 'py', 'python3']
  for (const candidate of list) {
    try {
      const result = spawnSync(candidate, ['--version'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3_000
      })
      if (result.status === 0 && /Python\s+3\./i.test(`${result.stdout}${result.stderr}`))
        return candidate
    }
    catch { /* 试下一个 */ }
  }
  return list[0]
}

/**
 * 解析 bridge_api.py 路径：显式配置 > 包内 py/bridge_api.py。
 * @param {string} [raw]
 * @returns {string}
 */
export function resolveBridgeApiPath(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '')
    return DEFAULT_BRIDGE_API_PATH
  return isAbsolute(text) ? resolve(text) : resolve(PACKAGE_ROOT, text)
}

/**
 * 注册 11 个 HCL 控制面工具。
 *
 * 失败时**只告警、不抛**：h3c_* 工具与面板不应因为 bridge 半边坏了而消失。
 *
 * @param {object} ctx Cordis 上下文（需要 ctx.tools.register）。
 * @param {object} [config]
 * @param {string} [config.pythonCommand] python 可执行文件。
 * @param {string} [config.apiPath] bridge_api.py 路径；留空用包内那份。
 * @param {string} [config.hclHome] HCL 安装根；留空由 py 侧运行时解析。
 * @param {string} [config.netFile] 默认 .net 拓扑。
 * @param {number} [config.timeoutMs] 单次调用超时。
 * @param {Record<string, string>} [config.env] 额外环境变量。
 * @param {object|null} [config.discovery] `createHclDiscovery()` 实例（端口证据链共享）。
 * @param {object|null} [config.daemon] `HclBridgeDaemon` 实例（常驻写操作会话）。
 * @param {(level: string, message: string) => void} [log]
 * @returns {Array<object>} 已注册的工具定义；跳过时返回空数组。
 */
export function registerHclBridgeTools(ctx, config = {}, log = () => {}) {
  const apiPath = resolveBridgeApiPath(config.apiPath)
  if (!existsSync(apiPath)) {
    log('error', `找不到 bridge_api.py（${apiPath}），跳过 11 个 HCL 控制面工具；h3c_* 工具不受影响`)
    return []
  }
  if (ctx === null || typeof ctx !== 'object' || ctx.tools === null || typeof ctx.tools !== 'object'
    || typeof ctx.tools.register !== 'function') {
    log('error', '当前 Cordis 上下文没有 tools.register，跳过 11 个 HCL 控制面工具')
    return []
  }

  const python = typeof config.pythonCommand === 'string' && config.pythonCommand.trim() !== ''
    ? config.pythonCommand.trim()
    : resolvePython()

  let run
  let tools
  try {
    run = createBridgeRunner({
      python,
      api: apiPath,
      hclHome: typeof config.hclHome === 'string' && config.hclHome !== '' ? config.hclHome : undefined,
      env: config.env !== null && typeof config.env === 'object' ? config.env : {},
      log
    })
    tools = createHclBridgeTools(run, {
      netFile: config.netFile,
      timeoutMs: config.timeoutMs,
      discovery: config.discovery ?? null,
      daemon: config.daemon ?? null
    })
  }
  catch (error) {
    log('error', `HCL 控制面工具定义失败（${error?.message ?? String(error)}），跳过这 11 个工具；h3c_* 工具不受影响`)
    return []
  }

  for (const tool of tools)
    ctx.tools.register(tool)

  log('info', `已注册 ${tools.length} 个 HCL 控制面工具（python=${python}，api=${apiPath}）；`
    + '写操作默认 dry-run，需显式 allow_write')
  return tools
}
