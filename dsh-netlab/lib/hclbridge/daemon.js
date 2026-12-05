/**
 * dsh-h3clab —— 常驻 `hclbridged` 的 **JS 侧客户端**（0.10.0）。
 *
 * 为什么需要常驻：HCL 里「启动/停止设备」这类工程命令必须挂在一条**已绑定工程**的
 * 会话上（`create_topology` 握手）。一次性 `python bridge_api.py` 跑完即退，会话留不住，
 * 所以 `device_start/stop` 真下发只会拿到 228（no session）—— findings F-20。
 *
 * 形态（有意保持很薄）：
 *   - `hclbridged.py` 启动后绑定一次工程，守在一个 **127.0.0.1 的临时端口**上；
 *   - stdout 第一行是握手 JSON `{ok:true, port, bound, bind}`；
 *   - 之后 TCP 上按**一行一个 JSON**收发（request/response 都带 id）；
 *   - 插件侧懒启动、跨工具调用复用、卸载时关闭；守护进程自己 idle-timeout 退出。
 *
 * 安全边界：守护进程只接受 `control.VERIFIED` 表内命令，写命令必须 `allow_write`；
 * 绑定（`--allow-bind`）是一个**独立于 write 的高风险动作**（服务端 `create_topology`
 * 会 `tryCleanLeftVMs`），所以工具层用单独的 `allow_bind` 参数显式点第二次头。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, join } from 'node:path'

/** 守护进程空闲多久自动退出（毫秒）。 */
export const DEFAULT_DAEMON_IDLE_MS = 10 * 60_000
/** 启动 + 握手（含绑定工程）的最长等待。 */
export const DEFAULT_DAEMON_HANDSHAKE_TIMEOUT_MS = 20_000
/** 单条 daemon 请求的默认超时。 */
export const DEFAULT_DAEMON_REQUEST_TIMEOUT_MS = 30_000

/** 由 bridge_api.py 路径推出同目录的 hclbridged.py。 */
export function daemonScriptPath(apiPath) {
  const text = typeof apiPath === 'string' ? apiPath.trim() : ''
  if (text === '')
    return ''
  return join(dirname(text), 'hclbridged.py')
}

/**
 * 构造 `python hclbridged.py ...` 的参数表。
 * @param {object} options
 * @param {string} [options.netFile]
 * @param {string} [options.hclHome]
 * @param {boolean} [options.allowBind]
 * @param {string} [options.bindJson]
 * @param {number} [options.idleMs]
 * @returns {string[]}
 */
export function buildDaemonArgs(options = {}) {
  const args = []
  if (typeof options.netFile === 'string' && options.netFile !== '')
    args.push('--net-file', options.netFile)
  if (typeof options.hclHome === 'string' && options.hclHome !== '')
    args.push('--hcl-home', options.hclHome)
  if (options.allowBind === true)
    args.push('--allow-bind')
  if (typeof options.bindJson === 'string' && options.bindJson !== '')
    args.push('--bind-json', options.bindJson)
  const idleMs = Number.isFinite(Number(options.idleMs)) && Number(options.idleMs) > 0
    ? Math.floor(Number(options.idleMs))
    : DEFAULT_DAEMON_IDLE_MS
  args.push('--idle-timeout', String(Math.max(1, Math.round(idleMs / 1000))))
  return args
}

/** 默认的 TCP 连接工厂（测试可注入）。 */
function defaultConnect(port, host, options) {
  return createConnection({ port, host, ...options })
}

/**
 * 常驻守护进程客户端。
 *
 * 所有外部副作用都通过构造参数注入，便于离线测试：
 *   - `spawnDaemon(options) -> child`：默认 `spawn(python, [script, ...args], {...})`；
 *   - `connect(port, host, options) -> socket`：默认 `net.createConnection`。
 */
export class HclBridgeDaemon {
  /**
   * @param {object} options
   * @param {string} options.python python 可执行文件。
   * @param {string} options.script hclbridged.py 路径。
   * @param {string} [options.netFile] 绑定用的 .net。
   * @param {string} [options.hclHome]
   * @param {number} [options.idleMs]
   * @param {(level: string, message: string) => void} [options.log]
   * @param {(options: object) => object} [options.spawnDaemon]
   * @param {(port: number, host: string, options: object) => object} [options.connect]
   */
  constructor(options = {}) {
    this.python = typeof options.python === 'string' ? options.python : 'python'
    this.script = typeof options.script === 'string' ? options.script : ''
    this.netFile = typeof options.netFile === 'string' ? options.netFile : ''
    this.hclHome = typeof options.hclHome === 'string' ? options.hclHome : ''
    this.idleMs = Number.isFinite(Number(options.idleMs)) && Number(options.idleMs) > 0
      ? Math.floor(Number(options.idleMs))
      : DEFAULT_DAEMON_IDLE_MS
    this.log = typeof options.log === 'function' ? options.log : () => {}
    this.spawnDaemon = typeof options.spawnDaemon === 'function' ? options.spawnDaemon : null
    this.connect = typeof options.connect === 'function' ? options.connect : defaultConnect
    /**
     * 动态取 .net 路径（可选）：面板改了 netFile 后，下一次启动守护进程应该用新拓扑。
     * 给了它就以它为准，`netFile` 只是兜底/初始值。
     */
    this.getNetFile = typeof options.getNetFile === 'function' ? options.getNetFile : null
    /** @type {object|null} 子进程。 */
    this.child = null
    /** @type {number|null} 监听端口。 */
    this.port = null
    /** @type {object|null} 握手时的绑定信息。 */
    this.bind = null
    /** 当前守护进程是否带工程绑定（true/false）。 */
    this.bound = false
    /** 最近一次启动错误（诊断用）。 */
    this.lastError = ''
    this.starting = null
    this.disposed = false
    this.requestSeq = 0
    this.stderrTail = []
  }

  /** 守护进程是否活着。 */
  alive() {
    return this.child !== null
      && this.child.exitCode === null
      && this.child.signalCode === null
      && this.port !== null
  }

  /** 给日志/诊断用的状态快照。 */
  state() {
    return {
      running: this.alive(),
      pid: this.child === null ? null : (this.child.pid ?? null),
      port: this.port,
      bound: this.bound,
      bind: this.bind,
      net_file: this.currentNetFile(),
      last_error: this.lastError
    }
  }

  /** 当前应使用的 .net 路径（优先动态 getter；面板改了 netFile 时下一次启动即生效）。 */
  currentNetFile() {
    if (this.getNetFile !== null) {
      const value = this.getNetFile()
      return typeof value === 'string' ? value : ''
    }
    return this.netFile
  }

  /** 统一日志；日志异常绝不影响调用。 */
  writeLog(level, message) {
    try {
      this.log(level, `[hclbridged] ${message}`)
    }
    catch { /* 忽略 */ }
  }

  /** 默认 spawn 实现。 */
  defaultSpawn({ args, env }) {
    const child = spawn(this.python, [this.script, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env
    })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    return child
  }

  /**
   * 启动守护进程并完成握手。
   * @param {object} [options]
   * @param {boolean} [options.allowBind] 是否允许绑定已打开的工程（高风险，需显式同意）。
   * @param {string} [options.bindJson] 显式 bind JSON（覆盖自动解析）。
   * @returns {Promise<object>} `{ok:true, port, bound, bind}`；失败抛可读错误。
   */
  async ensure(options = {}) {
    if (this.disposed)
      throw new Error('hclbridged 已随插件卸载而关闭')
    // 注入 spawnDaemon（测试）时不检查真实文件；生产路径必须存在。
    if (this.spawnDaemon === null && !existsSync(this.script))
      throw new Error(`找不到 hclbridged.py（${this.script}）`)
    if (this.alive()) {
      const wantBind = options.allowBind === true
      if (!wantBind || this.bound)
        return this.state()
      // 已有一个未绑定的守护进程，但这次需要绑定：重启一个（会话不能中途"补绑"）。
      this.writeLog('info', '当前 hclbridged 未绑定工程；为本次写操作重启并绑定')
      this.killChild('需要绑定工程，重启守护进程')
    }
    if (this.starting !== null)
      return this.starting
    this.starting = this.startAndHandshake(options).finally(() => {
      this.starting = null
    })
    return this.starting
  }

  /** spawn + 读第一行握手 JSON。 */
  async startAndHandshake(options = {}) {
    const args = buildDaemonArgs({
      netFile: this.currentNetFile(),
      hclHome: this.hclHome,
      allowBind: options.allowBind === true,
      bindJson: options.bindJson,
      idleMs: this.idleMs
    })
    this.stderrTail = []
    this.lastError = ''
    let child
    try {
      child = this.spawnDaemon !== null
        ? this.spawnDaemon({ python: this.python, script: this.script, args })
        : this.defaultSpawn({
            args,
            env: {
              ...process.env,
              PYTHONIOENCODING: 'utf-8',
              PYTHONUTF8: '1',
              PYTHONUNBUFFERED: '1'
            }
          })
    }
    catch (error) {
      this.lastError = `无法启动 ${this.python}：${error?.message ?? String(error)}`
      throw new Error(this.lastError)
    }
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim() === '')
          continue
        this.stderrTail.push(line.trimEnd())
        if (this.stderrTail.length > 20)
          this.stderrTail.splice(0, this.stderrTail.length - 20)
        this.writeLog('debug', `[stderr] ${line}`)
      }
    })
    child.on('exit', (code, signal) => this.onChildExit(child, code, signal))

    const handshake = await this.readHandshake(child).catch((error) => {
      this.lastError = error?.message ?? String(error)
      this.killChild('握手失败')
      throw new Error(`${this.lastError}${this.stderrSummary()}`)
    })
    return handshake
  }

  /** 读 stdout 第一行 JSON（带超时）。 */
  readHandshake(child) {
    return new Promise((resolve, reject) => {
      let buffer = ''
      let settled = false
      const finish = (error, value) => {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        child.stdout.removeListener('data', onData)
        if (error !== null)
          reject(error)
        else
          resolve(value)
      }
      const onData = (chunk) => {
        buffer += chunk
        const index = buffer.indexOf('\n')
        if (index < 0)
          return
        const line = buffer.slice(0, index).trim()
        let parsed
        try {
          parsed = JSON.parse(line)
        }
        catch {
          finish(new Error(`hclbridged 握手输出不是 JSON：${line.slice(0, 300)}`))
          return
        }
        if (parsed === null || typeof parsed !== 'object' || parsed.ok !== true) {
          finish(new Error(`hclbridged 启动失败：${parsed?.error ?? '未知错误'}`))
          return
        }
        if (!Number.isInteger(parsed.port) || parsed.port <= 0) {
          finish(new Error(`hclbridged 握手缺少合法端口：${line.slice(0, 300)}`))
          return
        }
        this.port = parsed.port
        this.bound = parsed.bound === true
        this.bind = parsed.bind ?? null
        this.writeLog('info', `已连接（pid=${parsed.pid ?? child.pid ?? '未知'}，port=${this.port}，`
          + `bound=${this.bound}${this.bound ? `，工程=${this.bind?.project ?? '?'}` : ''}）`)
        finish(null, { ok: true, port: this.port, bound: this.bound, bind: this.bind })
      }
      const timer = setTimeout(() => {
        finish(new Error(`hclbridged 握手超时（${DEFAULT_DAEMON_HANDSHAKE_TIMEOUT_MS}ms）`))
      }, DEFAULT_DAEMON_HANDSHAKE_TIMEOUT_MS)
      child.stdout.on('data', onData)
      child.on('error', (error) => finish(new Error(`无法启动 hclbridged：${error?.message ?? String(error)}`)))
      child.on('exit', (code) => finish(new Error(`hclbridged 在握手前退出（code=${code ?? 'null'}）`)))
    })
  }

  /** stderr 摘要，附在错误里。 */
  stderrSummary() {
    if (this.stderrTail.length === 0)
      return ''
    return `\n--- hclbridged stderr（最后 ${this.stderrTail.length} 行）---\n${this.stderrTail.join('\n')}`
  }

  /** 子进程退出回调：清空状态，下一次调用会重启。 */
  onChildExit(child, code, signal) {
    if (this.child !== child)
      return
    this.writeLog('warn', `hclbridged 已退出（code=${code ?? 'null'}${signal ? `，signal=${signal}` : ''}）；下次写操作会重新启动`)
    this.child = null
    this.port = null
    this.bound = false
    this.bind = null
  }

  /** 结束子进程（不做优雅关闭）。 */
  killChild(reason) {
    const child = this.child
    this.child = null
    this.port = null
    this.bound = false
    this.bind = null
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill()
      }
      catch {
        this.writeLog('debug', `结束 hclbridged 失败（${reason}）`)
      }
    }
  }

  /**
   * 发一条 daemon 请求（一行 JSON 往返）。
   * @param {object} payload 请求对象（会自动补 id）。
   * @param {object} [options]
   * @param {number} [options.timeoutMs]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<any>} 守护进程返回的 `result`。
   */
  async request(payload, options = {}) {
    if (!this.alive())
      throw new Error('hclbridged 未运行：请先调用 ensure()')
    if (options.signal !== undefined && options.signal !== null && options.signal.aborted === true)
      throw new Error('调用已被取消')
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Math.floor(Number(options.timeoutMs))
      : DEFAULT_DAEMON_REQUEST_TIMEOUT_MS
    const id = ++this.requestSeq
    const message = `${JSON.stringify({ id, ...payload })}\n`
    return new Promise((resolve, reject) => {
      let settled = false
      let buffer = ''
      const socket = this.connect(this.port, '127.0.0.1')
      const finish = (error, value) => {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        if (options.signal !== undefined && options.signal !== null && typeof options.signal.removeEventListener === 'function')
          options.signal.removeEventListener('abort', onAbort)
        try {
          socket.destroy()
        }
        catch { /* 已关闭 */ }
        if (error !== null)
          reject(error)
        else
          resolve(value)
      }
      const onAbort = () => finish(new Error('调用已被取消'))
      const timer = setTimeout(() => finish(new Error(`hclbridged 请求超时（${timeoutMs}ms）`)), timeoutMs)
      if (options.signal !== undefined && options.signal !== null && typeof options.signal.addEventListener === 'function')
        options.signal.addEventListener('abort', onAbort, { once: true })
      socket.setEncoding('utf8')
      socket.on('connect', () => socket.write(message))
      socket.on('data', (chunk) => {
        buffer += chunk
        const index = buffer.indexOf('\n')
        if (index < 0)
          return
        const line = buffer.slice(0, index).trim()
        let parsed
        try {
          parsed = JSON.parse(line)
        }
        catch {
          finish(new Error(`hclbridged 返回的不是 JSON：${line.slice(0, 300)}`))
          return
        }
        if (parsed === null || typeof parsed !== 'object') {
          finish(new Error('hclbridged 返回了非法响应'))
          return
        }
        if (parsed.ok !== true) {
          finish(new Error(`hclbridged 拒绝请求：${parsed.error ?? '未知错误'}`))
          return
        }
        finish(null, parsed.result)
      })
      socket.on('error', (error) => finish(new Error(`连接 hclbridged 失败（port=${this.port}）：${error?.message ?? String(error)}`)))
      socket.on('close', () => {
        if (!settled && buffer.indexOf('\n') < 0)
          finish(new Error('hclbridged 连接在响应前关闭'))
      })
    })
  }

  /**
   * 下发一条 HCL 命令（走守护进程的 VERIFIED 策略）。
   * @param {object} options
   * @param {string} options.command VERIFIED 表内的命令名（如 start/stop）。
   * @param {string[]} [options.args]
   * @param {boolean} [options.allowWrite]
   * @param {number} [options.timeoutMs]
   * @param {AbortSignal} [options.signal]
   */
  async send({ command, args = [], allowWrite = false, timeoutMs, signal } = {}) {
    if (typeof command !== 'string' || command === '')
      throw new Error('daemon.send: command 必须是非空字符串')
    return this.request({
      action: 'send',
      command,
      args: Array.isArray(args) ? args.map(item => String(item)) : [],
      allow_write: allowWrite === true
    }, { timeoutMs, signal })
  }

  /** 守护进程自检（ping/status）。 */
  async status({ timeoutMs, signal } = {}) {
    return this.request({ action: 'status' }, { timeoutMs, signal })
  }

  /** 优雅关闭：先请求 close，再兜底 kill。 */
  async close() {
    this.disposed = true
    if (this.alive()) {
      try {
        await this.request({ action: 'close' }, { timeoutMs: 2_000 })
      }
      catch {
        /* 守护进程可能已经自己退出 */
      }
    }
    this.killChild('插件卸载')
  }
}
