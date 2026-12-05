/**
 * dsh-h3clab —— 面板的 **host 侧** HTTP 路由。
 *
 * 为什么要有这一层：客户端半边跑在浏览器里，**没有** `ctx.tools`，不能直接调工具。
 * 官方做法（Typert / API Gateway）需要改 DSH 自身装配并跑代码生成器，profile bundle
 * 插件做不到。因此这里用 host 的 `webServer` 注册一条同源 prefix 路由，
 * 客户端 `fetch` 它，host 再用 `ctx.tools.execute(...)` 去跑 `h3c_*` 工具。
 * （本机已装的 `dsh-super-injector` 用的就是这个模式。）
 *
 * 路由：
 *   GET  /h3clab/api/state      面板启动时拉：可用工具名、生效配置、设置覆盖、路径
 *   POST /h3clab/api/call       { tool, arguments, confirm? } -> 执行一个 h3c_* 工具
 *   GET  /h3clab/api/settings   读面板管理的设置覆盖
 *   POST /h3clab/api/settings   { settings } -> 写覆盖并重启 python（下次调用生效）
 *   GET  /h3clab/api/activity   实时操作流水 + 最新一次下发的设备回显（侧边栏"实时"面板用）
 *
 * 安全边界：
 * - **只允许调用本插件的 `h3c_*` 工具**，不做通用工具代理。
 * - `h3c_apply_plan` 的真下发必须带 `confirm: "REAL"`，否则拒绝——防止面板上一个
 *   误点就把配置推到设备上。
 * - **CSRF 防线（0.10.0 补）**：DSH 的 webServer 不替插件路由做鉴权，所以这里自己校验
 *   `Origin` 必须与 `Host` 一致（或缺失）、`Sec-Fetch-Site` 不得为 `cross-site`、
 *   POST 必须声明 `Content-Type: application/json`。跨站表单/网页因此无法调用面板 API。
 * - 请求体大小上限 1 MB。
 */

import { generateDeliverables } from './deliver.js'
import { existsSync, fstatSync, closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 面板 API 的挂载前缀。 */
export const PANEL_ROUTE = '/h3clab/api'
/** 真下发 h3c_apply_plan 时必须带上的确认串。 */
export const REAL_PUSH_CONFIRM = 'REAL'
/**
 * 面板允许调用的工具白名单（0.10.0 收紧）。
 *
 * 只放「面板 UI 真正用到的 + 不会按调用方给的路径写文件」的工具：
 *   - `h3c_devices` / `h3c_topology` / `h3c_link_watch` / `h3c_memory_search`：只读；
 *   - `h3c_apply_plan`：唯一会改设备的，真下发还要 `confirm: "REAL"`。
 *
 * **刻意排除**：`h3c_report`（`out` 任意路径写）、`h3c_lab_state`（`path` 任意路径写）、
 * `h3c_memory_write`（`file` 任意路径写）、`h3c_run` / `h3c_facts` / `h3c_verify` /
 * `h3c_doctor` / `h3c_cfgdiff`（面板 UI 没用到；少一个入口就少一份风险面）。
 * 面板路由不是通用工具代理 —— 想用这些工具请让 agent 走原生工具调用。
 */
export const PANEL_TOOL_NAMES = Object.freeze([
  'h3c_devices',
  'h3c_topology',
  'h3c_link_watch',
  'h3c_memory_search',
  'h3c_apply_plan',
  'h3c_export_configs'
])
/** 请求体上限。 */
const MAX_BODY_BYTES = 1024 * 1024

/**
 * 同源校验：浏览器发跨站请求时会带 `Origin`，它必须与请求的 `Host` 一致。
 * 没有 `Origin` 的请求（curl、同源 GET、非浏览器客户端）放行 —— 它们本来就不带
 * 受害者页面的 Cookie，不构成 CSRF。`Sec-Fetch-Site: cross-site` 一律拒绝。
 * @param {object} req Node IncomingMessage（测试里是替身）。
 * @returns {boolean}
 */
export function isSameOriginRequest(req) {
  const headers = req === null || typeof req !== 'object' ? undefined : req.headers
  if (headers === null || typeof headers !== 'object')
    return true
  const fetchSite = headers['sec-fetch-site']
  if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site')
    return false
  const origin = headers.origin
  if (typeof origin !== 'string' || origin === '')
    return true
  if (origin === 'null')
    return false
  let originHost
  try {
    originHost = new URL(origin).host
  }
  catch {
    return false
  }
  const host = typeof headers.host === 'string' ? headers.host : ''
  if (host === '')
    return false
  return originHost.toLowerCase() === host.toLowerCase()
}

/**
 * POST 必须声明 JSON 请求体。
 * 跨站表单只能发 `application/x-www-form-urlencoded` / `multipart/form-data` /
 * `text/plain`，无法在不触发 CORS 预检的情况下伪造 `application/json` ——
 * 这条与同源校验一起把「任意网页偷偷调用面板 API」挡在外面。
 * @param {object} req Node IncomingMessage（测试里是替身）。
 * @returns {boolean}
 */
export function isJsonRequest(req) {
  const headers = req === null || typeof req !== 'object' ? undefined : req.headers
  if (headers === null || typeof headers !== 'object')
    return false
  const value = headers['content-type']
  return typeof value === 'string' && /^application\/json\b/i.test(value.trim())
}

/**
 * 读「实时操作流水」：`<stateDir>/activity.jsonl` 的尾部，外加最新一次下发的证据文件尾部。
 *
 * MCP 服务器（server.py）为每次工具调用追加一行流水；每次下发的逐条命令 + 设备回显
 * 落在 `<evidenceRoot>/<时间戳>/<设备>.txt`。这两个源合起来就能让面板实时看到
 * agent 在设备上干了什么，**不用去翻文件**。
 *
 * ★ 任何一步失败都返回空数组/空对象，绝不让面板 500（只读展示不值得让面板崩）。
 */
export function readActivity(resolved, limit = 400) {
  const out = { activity: [], evidence: {} }
  const stateDir = resolved?.stateDir
  if (!stateDir) return out
  const n = Number.isFinite(limit) && limit > 0 ? Math.min(2000, Math.floor(limit)) : 400

  try {
    const path = join(stateDir, 'activity.jsonl')
    if (existsSync(path)) {
      const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '')
      for (const line of lines.slice(-n)) {
        try { out.activity.push(JSON.parse(line)) }
        catch { out.activity.push({ kind: 'raw', text: line }) }
      }
    }
  }
  catch { /* 读不到就当没有 */ }

  try {
    const root = resolved?.evidenceRoot || join(stateDir, 'evidence')
    let newest = null
    const walk = (dir, depth) => {
      if (depth > 3) return
      let names = []
      try { names = readdirSync(dir) } catch { return }
      for (const name of names) {
        const full = join(dir, name)
        let st
        try { st = statSync(full) } catch { continue }
        if (st.isDirectory()) { walk(full, depth + 1); continue }
        if (name.endsWith('.txt') && (newest === null || st.mtimeMs > newest.mtimeMs)) {
          newest = { file: full, mtimeMs: st.mtimeMs, label: `${dir.split(/[\\/]/).pop()} / ${name}` }
        }
      }
    }
    if (existsSync(root)) walk(root, 0)
    if (newest !== null) {
      const lines = readFileSync(newest.file, 'utf8').split(/\r?\n/)
      out.evidence = { file: newest.label, lines: lines.slice(-Math.max(n, 400)) }
    }
  }
  catch { /* 同上 */ }

  return out
}

/** 面板「正在操作」列表的最大设备数。 */
const LIVE_MAX_DEVICES = 12
/** 单个 live 文件只读尾部这么多字节（够看当前命令与最近回显，又不会把大盘读爆）。 */
const LIVE_TAIL_BYTES = 32 * 1024
/** 目录扫描缓存：0.1s 轮询时同一毫秒级重复扫描没必要。 */
const LIVE_SCAN_TTL_MS = 400
/** 只展示最近这么久之内的活动（旧的实验记录不该挂在当前看板上）。 */
const LIVE_WINDOW_MS = 5 * 60 * 1000
let liveScanCache = { at: 0, root: '', files: [] }

/** 读文件尾部（大文件也只读尾巴，避免每次轮询把整份证据读进内存）。 */
function readTail(path, maxBytes = LIVE_TAIL_BYTES) {
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buf = Buffer.alloc(size - start)
    if (buf.length > 0) readSync(fd, buf, 0, buf.length, start)
    return buf.toString('utf8')
  }
  finally {
    closeSync(fd)
  }
}

/**
 * 收集 `live-*.txt`（server.py 逐条命令 flush 的旁路日志），按 mtime 倒序。
 *
 * 之所以不扫全部 `*.txt`：最终证据文件是调用结束才写好的，正在下发时看不到内容；
 * 只有 `live-` 前缀的文件是"边执行边写"的，面板的「当前命令」必须读它。
 */
function collectLiveFiles(root, limit) {
  const now = Date.now()
  if (liveScanCache.root === root && now - liveScanCache.at < LIVE_SCAN_TTL_MS)
    return liveScanCache.files.slice(0, limit)

  const found = []
  const walk = (dir, depth) => {
    if (depth > 3) return
    let names = []
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      const full = join(dir, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) { walk(full, depth + 1); continue }
      if (name.startsWith('live-') && name.endsWith('.txt'))
        found.push({ file: full, name, mtimeMs: st.mtimeMs, size: st.size })
    }
  }
  walk(root, 0)
  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  liveScanCache = { at: now, root, files: found }
  return found.slice(0, limit)
}

/** 把一份 live 日志解析成「设备 / 当前命令 / 最近回显 / 进度」。 */
function parseLiveFile(entry) {
  let text = ''
  try { text = readTail(entry.file) } catch { return null }
  const lines = text.split(/\r?\n/)
  const info = { name: entry.name.replace(/^live-/, '').replace(/\.txt$/, ''), port: null,
    mode: '', total: 0, commands: [], current: '', running: false, finished: false,
    tail: [], ageMs: Date.now() - entry.mtimeMs, file: entry.name }

  const bodyStart = []
  for (const line of lines) {
    if (line.startsWith('### ')) {
      const rest = line.slice(4).trim()
      const mPort = /port=(\d+)/.exec(rest)
      if (mPort) {
        info.port = Number(mPort[1])
        const name = rest.replace(/port=\S+/, '').trim()
        if (name !== '') info.name = name
      }
      else if (rest.startsWith('计划:')) info.total = Number((/(\d+)/.exec(rest) ?? [])[1] ?? 0) || 0
      else if (rest.startsWith('模式:')) info.mode = rest.slice(3).trim()
      else if (rest.startsWith('命令:')) info.mode = '只读查询'
      continue
    }
    bodyStart.push(line)
  }

  const trimmed = bodyStart.filter(l => l.trim() !== '')
  for (const line of trimmed) {
    if (line.startsWith('$ ')) info.commands.push(line.slice(2))
    if (line.startsWith('--- 结论 ---')) info.finished = true
  }
  const last = trimmed.length > 0 ? trimmed[trimmed.length - 1] : ''
  info.running = last.startsWith('$ ') && !info.finished
  if (info.running) info.current = last.slice(2)
  else if (info.commands.length > 0) info.current = info.commands[info.commands.length - 1]

  // 尾部回显：从最后一条 `$ ` 之后开始，最多 24 行
  const lastCmdAt = trimmed.map((l, i) => (l.startsWith('$ ') ? i : -1)).filter(i => i >= 0).pop() ?? -1
  info.tail = (lastCmdAt >= 0 ? trimmed.slice(lastCmdAt + 1) : trimmed.slice(-24)).slice(-24)
  info.doneCount = info.commands.length
  info.idle = info.finished || info.ageMs > 15000
  return info
}

/**
 * 读「正在进行的操作」：每台设备一条（面板据此显示当前设备 / 当前命令 / 实时回显）。
 * 只保留最近 `maxAgeMs` 内有更新的文件 —— 同一个 evidenceRoot 会跨实验复用，
 * 上一个工程的记录不该出现在当前看板上。
 * 失败一律降级为空列表 —— 看板坏了不能影响实验。
 */
export function readLive(resolved, limit = LIVE_MAX_DEVICES, maxAgeMs = LIVE_WINDOW_MS) {
  const out = { now: Date.now(), windowMs: 0, devices: [] }
  const root = resolved?.evidenceRoot
    || (resolved?.stateDir ? join(resolved.stateDir, 'evidence') : '')
  if (!root || !existsSync(root)) return out
  const n = Number.isFinite(limit) && limit > 0 ? Math.min(32, Math.floor(limit)) : LIVE_MAX_DEVICES
  const windowMs = Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? Math.floor(maxAgeMs) : LIVE_WINDOW_MS
  const cutoff = Date.now() - windowMs
  out.windowMs = windowMs
  try {
    const seen = new Set()
    for (const entry of collectLiveFiles(root, n * 3)) {
      if (entry.mtimeMs < cutoff) continue
      const parsed = parseLiveFile(entry)
      if (parsed === null) continue
      // 同一台设备在多次调用里会留下多个 live-*.txt：只保留最新的那一条，
      // 否则选择器里会出现一堆同名 chip（同一端口本来就有互斥锁，不会真并发）。
      // 去重优先按**控制台端口**（设备的唯一身份），端口未知时才退回名字 ——
      // 否则同一台交换机在改 sysname 前后会各留一条（H3C@30001 与 SW3@30001 并存）。
      const key = parsed.port !== null && parsed.port !== undefined ? `port:${parsed.port}` : `name:${parsed.name}`
      if (seen.has(key)) continue
      seen.add(key)
      out.devices.push(parsed)
      if (out.devices.length >= n) break
    }
  }
  catch { /* 同上 */ }
  return out
}

/** 看板文件：`<stateDir>/lab-board.json`（人工声明）+ `<stateDir>/board-events.jsonl`（运行日志）。 */
const BOARD_CACHE_MS = 500
let boardCache = { at: 0, stateDir: '', data: null }

/** 读 JSON Lines 文件的尾部（坏行跳过，不让一行脏数据毁掉整块看板）。 */
function readJsonl(path, limit) {
  const out = []
  try {
    if (!existsSync(path)) return out
    const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(l => l.trim() !== '')
    for (const line of lines.slice(-limit)) {
      try { out.push(JSON.parse(line)) } catch { /* 跳过坏行 */ }
    }
  }
  catch { /* 读不到就当没有 */ }
  return out
}

/**
 * 看板数据（自动生成才是默认，手写只是补充）。
 *
 * 两路来源：
 *  - 运行日志 `board-events.jsonl`：server.py 每次真实下发/验收记一条结构化事件
 *    （每台设备几条命令、几个报错、有没有 save、验收几过几挂）→ 面板据此**自动**长阶段。
 *  - 人工声明 `lab-board.json`：写标题/副标题/需求矩阵/分层/限制这些"语义"内容
 *    （日志推不出来的部分）。存在就覆盖对应字段，不存在就用自动生成的。
 */
export function readBoard(resolved, limit = 200) {
  const out = { now: Date.now(), authored: null, events: [], derived: null }
  const stateDir = resolved?.stateDir
  if (!stateDir) return out
  const now = Date.now()
  if (boardCache.stateDir === stateDir && now - boardCache.at < BOARD_CACHE_MS && boardCache.data !== null)
    return boardCache.data

  try {
    const file = join(stateDir, 'lab-board.json')
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
        out.authored = parsed
    }
  }
  catch { /* 作者写错 JSON 就当没有，自动模式兜底 */ }

  out.events = readJsonl(join(stateDir, 'board-events.jsonl'), limit)

  // 自动指标 + 自动阶段：只认真实下发（dry_run=false）与验收
  const applies = out.events.filter(e => e?.kind === 'apply' && e.dry_run === false)
  const dryRuns = out.events.filter(e => e?.kind === 'apply' && e.dry_run === true)
  const verifies = out.events.filter(e => e?.kind === 'verify')
  const ports = new Map()
  let commands = 0
  let errors = 0
  let savedDevices = 0
  const phases = []
  for (const e of applies) {
    const names = []
    for (const dev of e.devices ?? []) {
      if (dev?.port !== null && dev?.port !== undefined) ports.set(dev.port, dev.name ?? String(dev.port))
      if (dev?.name) names.push(dev.name)
      if (dev?.saved === true) savedDevices += 1
    }
    commands += Number(e.commands ?? 0) || 0
    errors += Number(e.errors ?? 0) || 0
    phases.push({
      ts: e.ts ?? '', plan: e.plan ?? '', devices: (e.devices ?? []).length,
      deviceNames: names, commands: Number(e.commands ?? 0) || 0,
      errors: Number(e.errors ?? 0) || 0, save: e.save === true, evidence: e.evidence ?? null
    })
  }
  const verifyPhases = verifies.map(e => ({
    ts: e.ts ?? '', checklist: e.checklist ?? '', total: Number(e.total ?? 0) || 0,
    passed: Number(e.passed ?? 0) || 0, failed: Number(e.failed ?? 0) || 0,
    undecided: Number(e.undecided ?? 0) || 0, evidence: e.evidence ?? null
  }))
  const lastVerify = verifyPhases.length > 0 ? verifyPhases[verifyPhases.length - 1] : null
  out.derived = {
    devices: ports.size,
    deviceNames: [...ports.values()],
    commands,
    errors,
    savedDevices,
    applies: applies.length,
    dryRuns: dryRuns.length,
    verifies: verifies.length,
    phases: phases.slice(-8),
    verifyPhases: verifyPhases.slice(-3),
    lastVerify
  }
  boardCache = { at: now, stateDir, data: out }
  return out
}

/** 读取请求体（Node IncomingMessage）。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error(`请求体超过 ${MAX_BODY_BYTES} 字节`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 把工具执行结果里的文本抠出来（对几种可能的形状都容错）。 */
export function resultText(result) {
  if (result === null || result === undefined)
    return ''
  if (typeof result === 'string')
    return result
  if (typeof result !== 'object')
    return String(result)
  const value = result.value
  if (value !== null && typeof value === 'object' && typeof value.text === 'string')
    return value.text
  if (Array.isArray(result.content)) {
    return result.content
      .filter(block => block !== null && typeof block === 'object' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
  }
  try {
    return JSON.stringify(result)
  }
  catch {
    return String(result)
  }
}

/** 统一写 JSON 响应。 */
function sendJson(res, status, payload) {
  const body = `${JSON.stringify(payload)}\n`
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(body)
}

/**
 * 构造面板路由的 handler。
 * @param {object} deps 依赖注入（便于自测时换成假 ctx）。
 * @param {object} deps.ctx Cordis 上下文（用 ctx.tools.execute）。
 * @param {string[]} deps.toolNames 允许从面板调用的工具名白名单。
 * @param {() => object} deps.getResolved 取当前生效配置。
 * @param {() => object} deps.getSettings 取面板管理的设置覆盖。
 * @param {(settings: object) => object} deps.saveSettings 保存设置覆盖并生效。
 * @param {() => string} deps.getSettingsPath 设置文件路径。
 * @param {() => string|null} deps.getServerConfigPath 生成的服务器配置路径。
 * @param {(level: string, message: string) => void} deps.log 日志。
 * @returns {(req: object, res: object) => Promise<void>} HTTP handler。
 */
export function createPanelHandler(deps) {
  const {
    ctx, toolNames, getResolved, getSettings, saveSettings,
    getSettingsPath, getServerConfigPath, log
  } = deps
  const allowed = new Set(toolNames)
  let callSeq = 0

  /** 面板可见的配置（只挑实验层，够面板展示与编辑用）。 */
  const publicConfig = () => {
    const resolved = getResolved()
    return {
      host: resolved.host,
      ports: resolved.ports,
      devices: resolved.devices,
      netFile: resolved.netFile,
      evidenceRoot: resolved.evidenceRoot,
      referencesDir: resolved.referencesDir,
      stateDir: resolved.stateDir,
      pythonCommand: resolved.pythonCommand,
      serverPath: resolved.serverPath,
      toolCallTimeoutMs: resolved.toolCallTimeoutMs,
      serverName: resolved.serverName
    }
  }

  return async function handlePanelRequest(req, res) {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://dsh.invalid')
    }
    catch (error) {
      sendJson(res, 400, { ok: false, error: `URL 解析失败：${error.message}` })
      return
    }
    const route = url.pathname.slice(PANEL_ROUTE.length) || '/'
    const method = (req.method ?? 'GET').toUpperCase()
    try {
      // CSRF 防线（0.10.0 补）：同源校验 + POST 必须 JSON。
      // DSH 的 webServer 不会替插件路由做鉴权，这层必须由插件自己补。
      if (!isSameOriginRequest(req)) {
        sendJson(res, 403, { ok: false, error: '跨站请求被拒绝：Origin 与 Host 不一致（或 Sec-Fetch-Site=cross-site）' })
        return
      }
      if (method === 'POST' && !isJsonRequest(req)) {
        sendJson(res, 415, { ok: false, error: 'POST 必须带 Content-Type: application/json' })
        return
      }
      if (method === 'GET' && (route === '/' || route === '/state')) {
        sendJson(res, 200, {
          ok: true,
          plugin: 'dsh-h3clab',
          tools: [...allowed],
          config: publicConfig(),
          settings: getSettings(),
          settingsPath: getSettingsPath(),
          serverConfigPath: getServerConfigPath(),
          realPushConfirm: REAL_PUSH_CONFIRM
        })
        return
      }

      if (method === 'GET' && route === '/activity') {
        const n = Number(url.searchParams.get('n') ?? 400)
        sendJson(res, 200, { ok: true, ...readActivity(getResolved(), n) })
        return
      }

      if (method === 'GET' && route === '/live') {
        const n = Number(url.searchParams.get('n') ?? LIVE_MAX_DEVICES)
        // age 单位是秒（默认 300s）：只回最近有活动的设备
        const ageParam = Number(url.searchParams.get('age') ?? 0)
        const maxAgeMs = Number.isFinite(ageParam) && ageParam > 0 ? ageParam * 1000 : LIVE_WINDOW_MS
        sendJson(res, 200, { ok: true, ...readLive(getResolved(), n, maxAgeMs) })
        return
      }

      if (method === 'GET' && route === '/board') {
        sendJson(res, 200, { ok: true, ...readBoard(getResolved()) })
        return
      }

      if (method === 'POST' && route === '/deliver') {
        const raw = await readBody(req)
        let payload
        try {
          payload = JSON.parse(raw === '' ? '{}' : raw)
        }
        catch (error) {
          sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${error.message}` })
          return
        }
        const outDir = typeof payload?.out_dir === 'string' ? payload.out_dir : ''
        const resolved = getResolved()
        const board = readBoard(resolved).authored
        const started = Date.now()
        const result = await generateDeliverables({
          execute: async (name, args) => {
            if (!allowed.has(name))
              return { ok: false, error: `面板不允许调用工具 ${name}` }
            const controller = new AbortController()
            const onAbort = () => controller.abort()
            req.on('aborted', onAbort)
            try {
              const r = await ctx.tools.execute({
                callId: `h3clab-deliver-${++callSeq}`,
                name,
                arguments: args,
                signal: controller.signal
              })
              const isError = r !== null && typeof r === 'object' && r.isError === true
              return { ok: !isError, text: resultText(r), error: isError ? String(r.error ?? '工具报告失败') : undefined }
            }
            finally {
              req.off('aborted', onAbort)
            }
          },
          resolved,
          board,
          outDir: outDir === '' ? undefined : outDir,
          version: deps.pluginVersion,
          log
        })
        sendJson(res, 200, { ...result, ms: Date.now() - started })
        return
      }

      if (method === 'GET' && route === '/settings') {
        sendJson(res, 200, { ok: true, settings: getSettings(), settingsPath: getSettingsPath() })
        return
      }

      if (method === 'POST' && route === '/settings') {
        const raw = await readBody(req)
        let payload
        try {
          payload = JSON.parse(raw === '' ? '{}' : raw)
        }
        catch (error) {
          sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${error.message}` })
          return
        }
        const settings = payload === null || typeof payload !== 'object' ? {} : payload.settings
        if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
          sendJson(res, 400, { ok: false, error: 'settings 必须是一个对象' })
          return
        }
        const applied = saveSettings(settings)
        log('info', `面板更新了设置：${Object.keys(settings).join(', ') || '(空)'}；python 子进程已重启，下次调用生效`)
        sendJson(res, 200, {
          ok: true,
          config: publicConfig(),
          settings: applied,
          settingsPath: getSettingsPath(),
          note: 'python 子进程已重启，下一次工具调用会用新配置。'
        })
        return
      }

      if (method === 'POST' && route === '/call') {
        const raw = await readBody(req)
        let payload
        try {
          payload = JSON.parse(raw === '' ? '{}' : raw)
        }
        catch (error) {
          sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${error.message}` })
          return
        }
        const tool = typeof payload?.tool === 'string' ? payload.tool : ''
        if (!allowed.has(tool)) {
          sendJson(res, 403, { ok: false, error: `面板不允许调用工具 ${tool || '(空)'}；可用：${[...allowed].join(', ')}` })
          return
        }
        const args = payload?.arguments === null || typeof payload.arguments !== 'object' || Array.isArray(payload.arguments)
          ? {}
          : payload.arguments
        // 真下发必须显式确认：面板上的一个误点不该把配置推到设备上。
        if (tool === 'h3c_apply_plan' && args.dry_run === false && payload?.confirm !== REAL_PUSH_CONFIRM) {
          sendJson(res, 400, {
            ok: false,
            error: `真下发需要确认：把 confirm 设为 "${REAL_PUSH_CONFIRM}"。先用 dry_run=true 看一遍预演。`
          })
          return
        }
        const controller = new AbortController()
        const onAbort = () => controller.abort()
        req.on('aborted', onAbort)
        const started = Date.now()
        try {
          const result = await ctx.tools.execute({
            callId: `h3clab-panel-${++callSeq}`,
            name: tool,
            arguments: args,
            signal: controller.signal
          })
          const isError = result !== null && typeof result === 'object' && result.isError === true
          sendJson(res, 200, {
            ok: !isError,
            tool,
            ms: Date.now() - started,
            text: resultText(result),
            error: isError ? (typeof result.error === 'string' ? result.error : '工具报告失败') : undefined
          })
        }
        catch (error) {
          log('warn', `面板调用 ${tool} 失败：${error?.message ?? String(error)}`)
          sendJson(res, 200, { ok: false, tool, ms: Date.now() - started, error: `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}` })
        }
        finally {
          req.off('aborted', onAbort)
        }
        return
      }

      sendJson(res, 404, { ok: false, error: `未知的面板路由：${method} ${route}` })
    }
    catch (error) {
      log('warn', `面板路由异常：${error?.stack ?? String(error)}`)
      try {
        sendJson(res, 500, { ok: false, error: `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}` })
      }
      catch {
        /* 响应可能已经发出去一半了 */
      }
    }
  }
}
