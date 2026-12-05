/**
 * dsh-h3clab —— stdio MCP 客户端。
 *
 * 设计要点（与需求一一对应）：
 * - 用 node:child_process 的 spawn(command, args, { stdio: ['pipe','pipe','pipe'] })
 *   启动 `python <serverPath>`。
 * - JSON-RPC over stdio，**换行分隔**（每行一个 JSON 对象）：写入用
 *   `JSON.stringify(msg) + '\n'`，读取按 '\n' 切分缓冲。这里刻意 **不** 实现
 *   Content-Length 分帧，因为 H3C 实验 MCP 服务器（scripts/server.py）用的就是
 *   换行分隔。
 * - 首次调用时懒启动 + 自动握手：initialize -> 收响应 ->
 *   notifications/initialized（通知不带 id，不等待响应）。
 * - stdout 只用于 JSON-RPC 解析；stderr 一律转发给 DSH 日志。
 * - 子进程退出/出错，或**已写出**请求超时/被取消 -> 结束子进程并让所有未完成
 *   请求以可读错误失败；下一次调用会重新 spawn + 重新握手（懒重启）。
 * - **单飞派发**：python 服务器是单线程串行处理的，所以客户端同一时刻只写出
 *   一个带 id 的请求，其余在客户端内 FIFO 排队。排队请求的超时预算从**入队**
 *   起算，但到期/取消只失败它自己，**绝不**结束共享子进程（否则一个排队的短
 *   超时请求会 kill 掉 python，把另一条正在真下发的 apply_plan 打断成半配置）。
 *   已写出请求的超时/取消仍按原有语义结束子进程，用于从卡死中恢复。
 *
 * 只依赖 Node 内置模块，不引入任何第三方运行时依赖。
 */
import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'

/** 握手使用的 MCP 协议版本。 */
export const PROTOCOL_VERSION = '2024-11-05'
/** 握手（含 python 启动）的最长等待时间，与工具调用的超时分开。 */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000
/** stdout 缓冲上限：服务器若一直不换行，说明协议不对，直接放弃并结束子进程。 */
const MAX_STDOUT_BUFFER_CHARS = 4 * 1024 * 1024
/** 单条日志的最大长度，避免把设备回显整段灌进日志。 */
const MAX_LOG_CHARS = 400
/** 保留多少行 python stderr，用于把崩溃/配置错误的原因直接带给调用方。 */
const MAX_STDERR_TAIL_LINES = 20
/** tools/list 分页保护。 */
const MAX_TOOL_LIST_PAGES = 20

/** 截断日志文本。 */
function truncate(text, max = MAX_LOG_CHARS) {
  const value = typeof text === 'string' ? text : String(text)
  return value.length > max ? `${value.slice(0, max)}…（已截断）` : value
}

/**
 * 取一个文件的 `(mtimeMs, size)` 指纹，用来判断服务器脚本是否被改过。
 * 读不到（路径为空/文件不存在/无权限）时返回 null，表示"不监控"。
 */
function fileFingerprint(path) {
  if (typeof path !== 'string' || path === '')
    return null
  try {
    const info = statSync(path)
    return `${info.mtimeMs}:${info.size}`
  }
  catch {
    return null
  }
}

/** 把任意抛出物转成可读字符串。 */
export function describeError(error) {
  if (error instanceof Error)
    return error.message
  if (typeof error === 'string')
    return error
  try {
    return JSON.stringify(error)
  }
  catch {
    return String(error)
  }
}

/**
 * 把 MCP tools/call 结果的 content[] 拼成文本。
 * 只读取 text 块的 text 叶子字段，不对整个 MCP 对象做序列化。
 */
export function extractToolText(result) {
  if (result === null || typeof result !== 'object')
    return ''
  const content = Array.isArray(result.content) ? result.content : []
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object')
      continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
      continue
    }
    if (typeof block.type === 'string')
      parts.push(`[${block.type} 内容]`)
  }
  return parts.join('\n').trim()
}

/** 从 JSON-RPC error 对象构造可读错误。 */
function errorFromResponse(response, label) {
  const raw = response.error
  const code = raw !== null && typeof raw === 'object' && raw.code !== undefined ? String(raw.code) : 'unknown'
  const message = raw !== null && typeof raw === 'object' && typeof raw.message === 'string'
    ? raw.message
    : truncate(JSON.stringify(raw ?? response))
  let detail = ''
  if (raw !== null && typeof raw === 'object' && raw.data !== undefined) {
    detail = `；data=${truncate(typeof raw.data === 'string' ? raw.data : JSON.stringify(raw.data))}`
  }
  return new Error(`MCP ${label} 失败（code=${code}）：${message}${detail}`)
}

/**
 * 单个长生命周期 stdio MCP 客户端。
 * 一次 apply 创建一个实例，所有工具共享同一个 python 子进程。
 */
export class McpStdioClient {
  /**
   * @param {object} options
   * @param {string} options.command 可执行文件，例如 'python'。
   * @param {string[]} [options.args] 参数，例如 [serverPath]。
   * @param {string} [options.cwd] 子进程工作目录。
   * @param {Record<string, string>} [options.env] 子进程环境变量。
   * @param {number} [options.timeoutMs] 工具调用默认超时。
   * @param {string} [options.serverName] 用于日志的服务器名。
   * @param {(level: 'debug'|'info'|'warn', message: string) => void} [options.log] 日志出口。
   * @param {(options: object) => object} [options.createChild] 子进程工厂注入点。
   *   默认（也是唯一的生产路径）是
   *   `spawn(command, args, { stdio: ['pipe','pipe','pipe'] })`。
   *   仅用于自测/受限沙箱：当宿主沙箱禁止创建命名管道时，可以在自测里换成
   *   内存流 child（见 test/in-process-child.mjs）。注入的 child 需要提供
   *   stdin/stdout/stderr、pid/exitCode/signalCode/killed、on('error'|'exit')、kill()。
   * @param {string} [options.watchPath] 服务器脚本路径。
   *   进程是长生命周期的，改了脚本却不重启，就会"改了没生效"——
   *   极易被误判成"代码写错了"。给了这个路径后，每次调用前比对
   *   `(mtimeMs, size)`，变了就先结束旧进程，本次调用自然用新代码重起。
   */
  constructor(options) {
    this.command = options.command
    this.args = Array.isArray(options.args) ? options.args : []
    this.cwd = options.cwd
    this.env = options.env ?? {}
    this.timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 240_000
    this.handshakeTimeoutMs = typeof options.handshakeTimeoutMs === 'number'
      ? options.handshakeTimeoutMs
      : Math.min(this.timeoutMs, DEFAULT_HANDSHAKE_TIMEOUT_MS)
    this.serverName = options.serverName ?? 'h3clab'
    this.log = typeof options.log === 'function' ? options.log : () => {}
    this.createChild = typeof options.createChild === 'function' ? options.createChild : null
    /** 需要监控变更的服务器脚本路径；null 表示不监控。 */
    this.watchPath = typeof options.watchPath === 'string' ? options.watchPath : null
    /** 当前子进程启动时的脚本指纹。 */
    this.childFingerprint = null
    /** 当前子进程；null 表示未启动或已结束。 */
    this.child = null
    /** stdout 行缓冲。 */
    this.buffer = ''
    /**
     * 已写出、等响应的请求（id -> entry）。
     *
     * 单飞派发：同一时刻最多一条，所以这个 Map 的大小只会是 0 或 1。
     * 响应按 id 在这里对上并结算。
     */
    this.pending = new Map()
    /**
     * 排队中（尚未写出）的请求，严格 FIFO。
     *
     * 为什么需要它：python 服务器是单线程的，一次只处理一条消息。客户端如果
     * 把请求全部写进管道，排队请求的超时预算会从"写入"那一刻起算——它可能
     * 根本没被服务器读到，却先超时，然后按旧语义 kill 掉共享子进程，把正在
     * 真下发的 apply_plan 一起打断。排队 + 从真正写出起算超时才是对的。
     */
    this.queue = []
    /** 当前已派发的请求（pending 里唯一那条）；null 表示空闲。 */
    this.inFlight = null
    /** dispatchNext() 重入保护：内存流 child 可能在 write() 里同步产生响应。 */
    this.dispatching = false
    this.nextId = 0
    /** 正在进行的启动+握手 promise，避免并发重复 spawn。 */
    this.starting = null
    /** 插件卸载后置 true，不再允许启动。 */
    this.disposed = false
    /** 握手结果快照，仅用于日志/诊断。 */
    this.serverInfo = null
    /**
     * 最近的 python stderr 行。
     *
     * 只写日志是不够的：python 子进程因为配置错误（例如 `H3C_MCP_CONFIG` 指向的文件
     * 不存在）退出时，工具调用方只会看到一句"子进程已退出（code=2）"，根本不知道原因。
     * 把最后若干行 stderr 附在错误里，用户不必去翻日志。
     */
    this.stderrTail = []
  }

  /** 子进程是否还活着。 */
  alive() {
    return this.child !== null
      && this.child.exitCode === null
      && this.child.signalCode === null
  }

  /** 统一日志出口；level 是否存在由注入的 log 实现决定（见 lib/index.js）。 */
  writeLog(level, message) {
    try {
      this.log(level, `[${this.serverName}] ${message}`)
    }
    catch {
      /* 日志本身绝不影响调用 */
    }
  }

  /** 启动子进程（不做握手）。 */
  spawnChild() {
    // 新进程的 stderr 与上一个进程无关，必须清空，否则旧错误会误导新错误。
    this.stderrTail = []
    const child = this.createChild !== null
      ? this.createChild({ command: this.command, args: this.args, cwd: this.cwd, env: this.env })
      : spawn(this.command, this.args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          cwd: this.cwd,
          env: this.env,
          windowsHide: true
        })
    this.child = child
    this.childFingerprint = fileFingerprint(this.watchPath)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => this.onStdout(child, chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => this.onStderr(child, chunk))
    child.on('error', (error) => {
      this.writeLog('warn', `无法启动 ${this.command}：${describeError(error)}`)
      this.failChild(child, `无法启动 ${this.command}：${describeError(error)}`)
    })
    child.on('exit', (code, signal) => this.onExit(child, code, signal))
    this.writeLog('info', `已启动 ${this.command} ${this.args.join(' ')}（pid=${child.pid ?? '未知'}）`)
    return child
  }

  /** stdout 只用于 JSON-RPC 解析。 */
  onStdout(child, chunk) {
    // 已被替换/结束的旧子进程，其后到的数据一律丢弃，避免污染共享缓冲。
    if (this.child !== child)
      return
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '')
      this.buffer = this.buffer.slice(index + 1)
      if (line.trim() !== '')
        this.handleLine(line)
      index = this.buffer.indexOf('\n')
    }
    if (this.buffer.length > MAX_STDOUT_BUFFER_CHARS) {
      this.writeLog('warn', 'stdout 缓冲超过上限，判定协议不匹配（期望换行分隔的 JSON-RPC），结束子进程')
      this.killChild('stdout 缓冲溢出')
    }
  }

  /** stderr 全部转发到 DSH 日志（逐行，debug 级），并留下最近若干行备查。 */
  onStderr(child, chunk) {
    if (this.child !== child)
      return
    const lines = String(chunk).split(/\r?\n/)
    for (const line of lines) {
      if (line.trim() === '')
        continue
      this.stderrTail.push(line.trimEnd())
      if (this.stderrTail.length > MAX_STDERR_TAIL_LINES)
        this.stderrTail.splice(0, this.stderrTail.length - MAX_STDERR_TAIL_LINES)
      this.writeLog('debug', `[stderr] ${line}`)
    }
  }

  /** 把最近的 python stderr 拼成一段可直接贴进错误消息的文本。 */
  stderrSummary() {
    if (this.stderrTail.length === 0)
      return ''
    return `\n--- ${this.command} 的 stderr（最后 ${this.stderrTail.length} 行）---\n${this.stderrTail.join('\n')}`
  }

  /** 处理一行 JSON-RPC 消息。 */
  handleLine(line) {
    // 容忍 BOM（例如服务器 stdout 被 UTF-8-BOM 包装时的首行）。
    const text = line.charCodeAt(0) === 0xFEFF ? line.slice(1) : line
    let message
    try {
      message = JSON.parse(text)
    }
    catch {
      this.writeLog('debug', `忽略非 JSON 的 stdout 行：${truncate(line)}`)
      return
    }
    if (message === null || typeof message !== 'object')
      return
    const hasId = message.id !== undefined && message.id !== null
    if (hasId && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id)
      if (message.error !== undefined)
        this.settle(message.id, { error: errorFromResponse(message, entry.label) })
      else
        this.settle(message.id, { result: message.result })
      return
    }
    if (hasId && (message.result !== undefined || message.error !== undefined)) {
      this.writeLog('debug', `收到未知 id=${truncate(String(message.id), 40)} 的响应，已忽略`)
      return
    }
    if (hasId && typeof message.method === 'string') {
      // 服务器反向请求：本桥接不提供任何能力，统一回 method not found。
      this.write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `dsh-h3clab 不支持服务器发起的 ${message.method} 请求` } })
      return
    }
    if (typeof message.method === 'string')
      this.writeLog('debug', `忽略服务器通知 ${message.method}`)
  }

  /** 子进程退出：清空在途请求，等待下一次调用懒重启。 */
  onExit(child, code, signal) {
    if (this.child !== child) {
      this.writeLog('debug', `旧子进程已退出（code=${code ?? 'null'}）`)
      return
    }
    const reason = `python 子进程已退出（code=${code ?? 'null'}${signal === null || signal === undefined ? '' : `，signal=${signal}`}）`
    this.writeLog('warn', `${reason}；下次调用会重新启动并重新握手`)
    // 带上 stderr：子进程可能是被 python 自己的异常（例如配置错误）终止的。
    this.failChild(child, reason, this.stderrSummary())
  }

  /**
   * 结束子进程，并让所有未完成的请求失败。
   *
   * 已写出（在途）请求按原有文本失败；排队（未写出）请求以「python 子进程已
   * 结束」失败——它们一个字节都还没发出去，错误文本必须说清楚，避免被误读成
   * "服务器拒绝了请求"。
   *
   * @param {object|null} child 目标子进程。
   * @param {string} reason 给用户看的失败原因。
   * @param {string} [extra] 附加说明（通常是最近的 python stderr）。
   */
  failChild(child, reason, extra = '') {
    if (this.child === child)
      this.child = null
    this.buffer = ''
    const dispatched = [...this.pending.values()]
    this.pending.clear()
    const queued = this.queue
    this.queue = []
    this.inFlight = null
    for (const entry of dispatched) {
      this.finishEntry(entry)
      entry.reject(new Error(`MCP ${entry.label} 中断：${reason}${extra}`))
    }
    for (const entry of queued) {
      this.finishEntry(entry)
      entry.reject(new Error(`MCP ${entry.label} 中断：python 子进程已结束（${reason}），请求未发出${extra}`))
    }
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill()
      }
      catch (error) {
        this.writeLog('debug', `结束子进程失败：${describeError(error)}`)
      }
    }
  }

  /** 主动结束当前子进程（超时、取消、卸载）。 */
  killChild(reason) {
    const child = this.child
    this.failChild(child, reason)
    return child
  }

  /** 写入一行 JSON-RPC 消息；管道不可用时返回 false。 */
  write(message) {
    const child = this.child
    if (child === null || child.stdin === null || child.stdin.destroyed || !child.stdin.writable)
      return false
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`)
      return true
    }
    catch (error) {
      this.writeLog('debug', `写入 stdin 失败：${describeError(error)}`)
      return false
    }
  }

  /** 清理一个请求的定时器与 abort 监听（幂等，settled 置位）。 */
  finishEntry(entry) {
    if (entry.settled)
      return
    entry.settled = true
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (entry.abortListener !== undefined && entry.signal !== undefined) {
      entry.signal.removeEventListener('abort', entry.abortListener)
      entry.abortListener = undefined
    }
  }

  /** 从排队队列里摘掉一个请求（不在队列里则忽略）。 */
  removeFromQueue(entry) {
    const index = this.queue.indexOf(entry)
    if (index < 0)
      return false
    this.queue.splice(index, 1)
    return true
  }

  /** 结算一个已派发的请求（收到响应时调用）：清空 in-flight 后按 FIFO 递补。 */
  settle(id, outcome) {
    const entry = this.pending.get(id)
    if (entry === undefined)
      return
    this.pending.delete(id)
    if (this.inFlight === entry)
      this.inFlight = null
    this.finishEntry(entry)
    if (outcome.error !== undefined)
      entry.reject(outcome.error)
    else
      entry.resolve(outcome.result)
    // 服务器空出来了，立刻派发队列里的下一个。
    this.dispatchNext()
  }

  /** 排队请求超时：只失败自己，**不碰**共享子进程。 */
  onQueueTimeout(entry) {
    if (entry.settled || entry.dispatched)
      return
    this.removeFromQueue(entry)
    this.finishEntry(entry)
    entry.reject(new Error(`MCP ${entry.label} 排队超时（${entry.timeoutMs} ms）：请求未发出，未结束 python 子进程；服务器可能正忙于前一个请求，可稍后重试`))
  }

  /** 已派发请求超时：恢复原有语义——先失败自己，再结束子进程。 */
  onDispatchTimeout(entry) {
    if (entry.settled || !entry.dispatched)
      return
    this.pending.delete(entry.id)
    if (this.inFlight === entry)
      this.inFlight = null
    this.finishEntry(entry)
    entry.reject(new Error(`MCP ${entry.label} 超时（${entry.timeoutMs} ms），已结束 python 子进程；下次调用会重新启动`))
    // killChild 会顺带让队列里的请求以「子进程已结束」失败（它们还没发出）。
    this.killChild(`MCP ${entry.label} 超时`)
  }

  /** AbortSignal 触发：排队中的只失败自己；已派发的仍结束子进程。 */
  onAbort(entry) {
    if (entry.settled)
      return
    if (!entry.dispatched) {
      this.removeFromQueue(entry)
      this.finishEntry(entry)
      entry.reject(new Error(`MCP ${entry.label} 已被调用方取消：请求未发出，未结束 python 子进程`))
      return
    }
    this.pending.delete(entry.id)
    if (this.inFlight === entry)
      this.inFlight = null
    this.finishEntry(entry)
    entry.reject(new Error(`MCP ${entry.label} 已被调用方取消，已结束 python 子进程`))
    this.killChild(`MCP ${entry.label} 被取消`)
  }

  /**
   * 单飞派发：没有 in-flight 时，从 FIFO 队列头部取出下一个请求写出。
   *
   * dispatchOne() 的 write() 可能同步触发响应结算（自测的内存流 child），
   * 所以用循环 + 重入保护，而不是递归。
   */
  dispatchNext() {
    if (this.dispatching)
      return
    this.dispatching = true
    try {
      while (this.inFlight === null && this.queue.length > 0)
        this.dispatchOne(this.queue.shift())
    }
    finally {
      this.dispatching = false
    }
  }

  /** 真正写出一个请求；写出成功后才起算派发超时。 */
  dispatchOne(entry) {
    // 防御：从队列取出前已被结算（理论上不会发生）。
    if (entry.settled)
      return
    entry.dispatched = true
    this.inFlight = entry
    // 排队计时到此为止；派发后的超时预算从真正写出起算。
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    // 先登记 pending 再写：内存流 child 可能在 write() 里同步给出响应。
    this.pending.set(entry.id, entry)
    const written = this.write({ jsonrpc: '2.0', id: entry.id, method: entry.method, params: entry.params })
    if (!written) {
      this.pending.delete(entry.id)
      if (this.inFlight === entry)
        this.inFlight = null
      this.finishEntry(entry)
      entry.reject(new Error(`MCP ${entry.label} 无法写入请求：python 子进程的 stdin 不可用`))
      return
    }
    // 同步响应已在 write() 内结算，不必再起定时器。
    if (entry.settled)
      return
    // 注意：不要 unref。在途请求必须把事件循环留住（真实场景下子进程句柄也会留住），
    // 否则无人等待时超时定时器可能永远不触发。请求结算/失败时都会 clearTimeout。
    entry.timer = setTimeout(() => this.onDispatchTimeout(entry), entry.timeoutMs)
  }

  /**
   * 登记一个请求：先入 FIFO 队列，再由 dispatchNext() 单飞写出。
   *
   * 超时/取消语义（修复 P1：排队请求的超时曾 kill 共享 python，把另一条正在
   * 真下发的 apply_plan 一起打断成半配置）：
   * - 排队阶段：超时预算从**入队**起算（排队也是等待），但到期/取消只失败自己、
   *   **绝不**结束子进程——请求还没写出，结束 python 只会连累正在干活的请求。
   * - 派发阶段：预算从**真正写出**起算；到期/取消恢复原有语义（结束子进程，
   *   队列里的请求随之以「子进程已结束」失败），用于从服务器卡死中恢复。
   */
  writeRequest(method, params, timeoutMs, label, signal) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      if (signal !== undefined && signal.aborted) {
        reject(new Error(`MCP ${label} 在发起前已被取消：请求未发出，未结束 python 子进程`))
        return
      }
      const entry = {
        id,
        method,
        params: params ?? {},
        timeoutMs,
        label,
        signal,
        resolve,
        reject,
        timer: undefined,
        abortListener: undefined,
        dispatched: false,
        settled: false
      }
      // 排队计时从入队起算；被派发时换成从真正写出起算的新计时器。
      // 不要 unref：排队/在途请求必须把事件循环留住，否则无人在等时超时定时器可能永远不触发。
      entry.timer = setTimeout(() => this.onQueueTimeout(entry), timeoutMs)
      if (signal !== undefined) {
        entry.abortListener = () => this.onAbort(entry)
        signal.addEventListener('abort', entry.abortListener, { once: true })
      }
      this.queue.push(entry)
      this.dispatchNext()
    })
  }

  /** 懒启动：没有存活子进程时 spawn + 握手。 */
  async ensureStarted() {
    if (this.disposed)
      throw new Error('MCP 客户端已随插件卸载而关闭')
    if (this.alive()) {
      // 服务器脚本被改过？旧进程跑的是旧代码——不重起就会"改了没生效"。
      const current = fileFingerprint(this.watchPath)
      if (current !== null && this.childFingerprint !== null && current !== this.childFingerprint) {
        this.writeLog('info', `检测到服务器脚本 ${this.watchPath} 已变化，结束旧进程；本次调用会用新代码重启`)
        this.killChild('服务器脚本已更新')
      }
      else {
        return
      }
    }
    if (this.starting !== null)
      return this.starting
    this.starting = this.startAndHandshake().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  /** spawn + initialize + notifications/initialized。 */
  async startAndHandshake() {
    this.buffer = ''
    let child = null
    try {
      // spawnChild 可能同步抛出（例如受限沙箱下的 EPERM），一并包成可读错误。
      child = this.spawnChild()
      const result = await this.writeRequest('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-h3clab', version: '0.1.0' }
      }, this.handshakeTimeoutMs, 'initialize')
      // 通知不带 id，不等待响应。
      this.write({ jsonrpc: '2.0', method: 'notifications/initialized' })
      this.serverInfo = result !== null && typeof result === 'object' ? result.serverInfo ?? null : null
      const version = result !== null && typeof result === 'object' && typeof result.protocolVersion === 'string'
        ? result.protocolVersion
        : '未知'
      const name = this.serverInfo !== null && typeof this.serverInfo.name === 'string' ? this.serverInfo.name : '未知'
      this.writeLog('info', `握手完成：server=${name}，protocolVersion=${version}`)
      return result
    }
    catch (error) {
      this.failChild(child, `握手失败：${describeError(error)}`, this.stderrSummary())
      throw new Error(`无法连接 H3C 实验 MCP 服务器（${this.command} ${this.args.join(' ')}）：${describeError(error)}${this.stderrSummary()}`)
    }
  }

  /** 发一个带 id 的请求。 */
  async request(method, params, timeoutMs = this.timeoutMs, label = method, signal) {
    await this.ensureStarted()
    return this.writeRequest(method, params, timeoutMs, label, signal)
  }

  /**
   * 拉取 MCP 工具清单（自测与诊断用；工具定义本身是静态的，不依赖它）。
   */
  async listTools(timeoutMs = this.timeoutMs) {
    const collected = []
    let cursor
    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page++) {
      const result = await this.request('tools/list', cursor === undefined ? {} : { cursor }, timeoutMs, 'tools/list')
      const tools = result !== null && typeof result === 'object' && Array.isArray(result.tools) ? result.tools : []
      collected.push(...tools)
      const next = result !== null && typeof result === 'object' && typeof result.nextCursor === 'string' ? result.nextCursor : undefined
      if (next === undefined || next === '')
        break
      cursor = next
    }
    return collected
  }

  /** 调用一个 MCP 工具，返回原始 result。 */
  async callTool(name, args = {}, timeoutMs = this.timeoutMs, signal) {
    return this.request('tools/call', { name, arguments: args ?? {} }, timeoutMs, `tools/call ${name}`, signal)
  }

  /**
   * 调用一个 MCP 工具并把 content[].text 拼成文本。
   * isError === true 时抛出可读错误（DSH 会渲染成失败结果）。
   */
  async callToolText(name, args = {}, timeoutMs = this.timeoutMs, signal) {
    const result = await this.callTool(name, args, timeoutMs, signal)
    const text = extractToolText(result)
    if (result !== null && typeof result === 'object' && result.isError === true) {
      throw new Error(`MCP 工具 ${name} 执行失败：${text === '' ? '（服务器未返回错误文本）' : text}`)
    }
    return text === '' ? `（MCP 工具 ${name} 未返回文本内容）` : text
  }

  /** 结束子进程并禁止再启动；插件卸载时调用。 */
  close() {
    this.disposed = true
    this.killChild('插件已卸载')
  }

  /**
   * 结束当前子进程但**保持可用**：下一次调用会重新 spawn + 握手。
   *
   * 与 close() 的区别：close() 是终态（disposed=true，之后拒绝启动），
   * restart() 只是"重启一下"。用于配置变了（例如面板改了实验层配置）
   * 需要让新配置生效的场景。
   */
  restart(reason = '配置已更新') {
    if (this.disposed)
      return
    this.killChild(reason)
  }
}
