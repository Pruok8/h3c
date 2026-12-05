#!/usr/bin/env node
/**
 * dsh-h3clab —— HCL 控制面并入后的**独立**集成验收测试（0.10.0）。
 *
 * 与 selftest.mjs / test/hclbridge-smoke.mjs 的区别：
 *   - 不复用任何自测框架，只用 node:assert/strict；
 *   - 加载的是 `dsh-h3clab/node_modules` 里的**真实** @deepseek-ai/dsh-tools
 *     （拒绝 stub —— 原 dsh-hclbridge 的 stub 曾掩盖「工具定义缺 output」这个真问题）；
 *   - **不 spawn python、不需要 HCL/设备/网络**：11 个 hcl_bridge_* 的执行
 *     全部走注入的假 run，断言的是「参数怎么透传、失败怎么报」；
 *   - 单命令可跑：`node test/hclbridge-integration.test.mjs`，退出码 0/1。
 *
 * 覆盖（对应验收清单 1/2/3/4 条，并跟进第二轮 0.10.0 新契约）：
 *   1. 真实 defineTool 加载 + 假 ctx apply → 恰好 24 个工具，13 h3c_* + 11 hcl_bridge_*，
 *      名字唯一，每个工具字段齐全（description/parameters/output.schema/output.render/
 *      execute/presentCall/timeoutMs）；面板白名单收窄为 5 个（不含任意路径写/bridge 工具）；
 *   2. 降级：hclBridgeEnabled=false → 13；bridgeApiPath 指向不存在文件 → 13 + error 日志、不抛；
 *      pythonCommand / netFile 两层共享（resolveConfig 与 bridge 工具默认 net_file 双向验证）；
 *   3. 失败语义：ok:false 必须抛；服务端判定 acted:false（228）必须抛；ok:true 返回 {text} 且可渲染；
 *   4. 参数透传：net_file/bases/allow_write/allow_bind/timeout 归一化；
 *      hcl_bridge_ports 改本地端口证据链（不再 spawn python），device_start/stop
 *      真下发必须同时 allow_write + allow_bind（后者需常驻 hclbridged）。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = resolve(HERE, '..')
const NET = join(HERE, 'fixtures', 'hclbridge.net')

// ---- 独立硬编码的期望清单（不 import 实现里的常量，避免「用实现证明实现」）----

/** 13 个 h3c_*（顺序与 lib/tools.js 的 TOOL_MAPPING 声明一致，亦为 README 顺序）。 */
const H3C_TOOLS = [
  'h3c_devices',
  'h3c_topology',
  'h3c_run',
  'h3c_facts',
  'h3c_verify',
  'h3c_link_watch',
  'h3c_memory_search',
  'h3c_apply_plan',
  'h3c_doctor',
  'h3c_cfgdiff',
  'h3c_lab_state',
  'h3c_report',
  'h3c_memory_write'
]

/** 11 个 hcl_bridge_*（原 dsh-hclbridge 的全部工具）。 */
const BRIDGE_TOOLS = [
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
]

/** DSH 工具名 -> MCP 原始工具名（README / lib/tools.js 头注释）。 */
const TOOL_MAPPING_EXPECTED = {
  h3c_devices: 'hcl_list_devices',
  h3c_topology: 'hcl_topology',
  h3c_run: 'hcl_run_command',
  h3c_facts: 'hcl_get_facts',
  h3c_verify: 'hcl_verify',
  h3c_link_watch: 'hcl_link_watch',
  h3c_memory_search: 'hcl_search_memory',
  h3c_apply_plan: 'hcl_apply_plan',
  h3c_doctor: 'hcl_doctor',
  h3c_cfgdiff: 'hcl_cfgdiff',
  h3c_lab_state: 'hcl_lab_state',
  h3c_report: 'hcl_report',
  h3c_memory_write: 'hcl_memory_write'
}

// ---- 极简断言框架（只有 node:assert，不依赖 selftest.mjs）----
const results = []
let failures = 0

/** 跑一条断言，把 PASS/FAIL 记到结果表里。 */
async function check (name, body) {
  try {
    await body()
    results.push(`[PASS] ${name}`)
  }
  catch (error) {
    failures++
    results.push(`[FAIL] ${name} :: ${error instanceof Error ? error.message : String(error)}`)
  }
  console.log(results.at(-1))
}

/** 假 runner：记录每次调用，返回指定 payload。 */
function makeRun (reply = () => ({ ok: true, result: {} })) {
  const calls = []
  const run = async (tool, args = {}, options = {}) => {
    calls.push({ tool, args, options })
    return reply(tool, args, options)
  }
  return { run, calls }
}

/** 假 ctx：tools.register / logger / effect / on / inject，形状对齐 lib/index.js 用到的部分。 */
function makeCtx (captured, logs) {
  const push = level => (message) => { logs.push(`${level}: ${message}`) }
  return {
    tools: { register: tool => { captured.push(tool) } },
    logger: () => ({ debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') }),
    effect: (body) => { body(); return () => {} },
    on: () => {},
    inject: () => {}
  }
}

// 临时宿主目录：配置 JSON / settings.json 不写进用户真实的 <DSH_HOME>。
const work = mkdtempSync(join(tmpdir(), 'dsh-h3clab-integration-'))

/** 用假 ctx apply 一次插件，返回注册到的工具与日志。 */
function applyPlugin (settings) {
  const captured = []
  const logs = []
  plugin.apply(makeCtx(captured, logs), settings)
  return { captured, logs }
}

const BASE_SETTINGS = {
  pythonCommand: 'python',
  serverPath: join(PKG, 'scripts', 'server.py'),
  serverConfigPath: join(work, 'server-config.json'),
  evidenceRoot: join(work, 'evidence'),
  referencesDir: join(work, 'refs'),
  stateDir: join(work, 'state'),
  netFile: NET
}

/** 每个工具都必须具备的字段（真 defineTool 归一化之后的形状）。 */
function assertToolShape (tool) {
  assert.equal(typeof tool.name, 'string', `${tool.name}: name`)
  assert.ok(tool.description.trim().length > 0, `${tool.name}: description 为空`)
  assert.ok(tool.parameters !== null && typeof tool.parameters === 'object', `${tool.name}: parameters`)
  assert.ok(tool.output !== null && typeof tool.output === 'object', `${tool.name}: output`)
  assert.ok(tool.output.schema !== null && typeof tool.output.schema === 'object', `${tool.name}: output.schema`)
  assert.equal(typeof tool.output.render, 'function', `${tool.name}: output.render`)
  assert.equal(typeof tool.execute, 'function', `${tool.name}: execute`)
  assert.equal(typeof tool.presentCall, 'function', `${tool.name}: presentCall`)
  assert.ok(Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0, `${tool.name}: timeoutMs`)
}

const plugin = await import(pathToFileURL(join(PKG, 'lib', 'index.js')).href)

console.log('dsh-h3clab / HCL 控制面并入集成验收（真 dsh-tools + 假 run，无 python/无 HCL）\n')

// ===========================================================================
// 1) 加载与注册：真 @deepseek-ai/dsh-tools（不是 stub）+ 假 ctx apply
// ===========================================================================
console.log('-- 1) 加载与注册 --')

let dshToolsVersion = '(未知)'

await check('1.1 解析到的 @deepseek-ai/dsh-tools 来自包内 node_modules，且是真包', async () => {
  const localPkg = join(PKG, 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json')
  assert.ok(existsSync(localPkg), `包内 node_modules 没有 dsh-tools：${localPkg}`)
  const meta = JSON.parse(readFileSync(localPkg, 'utf8'))
  assert.equal(meta.name, '@deepseek-ai/dsh-tools')
  assert.match(meta.version, /^\d+\.\d+\.\d+/, `版本号不像真实包：${meta.version}`)
  dshToolsVersion = meta.version
  const url = import.meta.resolve('@deepseek-ai/dsh-tools')
  assert.match(url, /@deepseek-ai\/dsh-tools\/lib\/index\.js$/, `import 实际解析到 ${url}`)
})

await check('1.2 defineTool 是真实实现（不是直通 stub）', async () => {
  const dshTools = await import('@deepseek-ai/dsh-tools')
  assert.equal(typeof dshTools.defineTool, 'function')
  // stub 通常只导出 defineTool；真包还导出错误类型/运行时。
  assert.ok(dshTools.ToolArgsError !== undefined, '缺少 ToolArgsError 导出 → 疑似 stub')
  assert.equal(typeof dshTools.ToolRuntime, 'function', '缺少 ToolRuntime 导出 → 疑似 stub')
  // 真 defineTool 会校验 timeoutMs；stub 不会。
  assert.throws(
    () => dshTools.defineTool({
      name: 'probe.invalid', description: 'x', parameters: {}, timeoutMs: -1,
      output: { schema: { type: 'object', properties: {} }, render: () => [] },
      execute: async () => ({})
    }),
    /timeoutMs must be a positive finite number/
  )
  // 真 defineTool 会把参数规格转成 JSON Schema，并在 execute 前做参数校验。
  const probe = dshTools.defineTool({
    name: 'probe.shape',
    description: 'x',
    parameters: { port: { type: 'integer', required: true } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.text }]
    },
    timeoutMs: 1_000,
    execute: async args => ({ text: `port=${args.port}` })
  })
  assert.equal(probe.parameters.type, 'object', 'parameters 未转成 JSON Schema')
  assert.deepEqual(probe.parameters.required, ['port'], 'required 字段未转成 JSON Schema')
  await assert.rejects(() => probe.execute({ port: 'not-an-int' }, {}), error => {
    assert.ok(error instanceof dshTools.ToolArgsError, `期望 ToolArgsError，实际 ${error?.constructor?.name}`)
    return true
  })
  assert.deepEqual(await probe.execute({ port: 30001 }, {}), { text: 'port=30001' })
})

const { captured, logs } = applyPlugin(BASE_SETTINGS)
const byName = Object.fromEntries(captured.map(tool => [tool.name, tool]))

await check('1.3 apply 恰好注册 24 个工具（13 h3c_* + 11 hcl_bridge_*）', async () => {
  assert.equal(captured.length, 24, `实际注册 ${captured.length} 个：${captured.map(t => t.name).join(', ')}`)
  const h3c = captured.map(tool => tool.name).filter(name => name.startsWith('h3c_'))
  const bridge = captured.map(tool => tool.name).filter(name => name.startsWith('hcl_bridge_'))
  assert.equal(h3c.length, 13, `h3c_* 实际 ${h3c.length} 个`)
  assert.equal(bridge.length, 11, `hcl_bridge_* 实际 ${bridge.length} 个`)
})

await check('1.4 工具名唯一（24 个不重复）', async () => {
  const names = captured.map(tool => tool.name)
  assert.equal(new Set(names).size, names.length, `有重名：${names.filter((n, i) => names.indexOf(n) !== i).join(', ')}`)
})

await check('1.5 13 个 h3c_* 与 TOOL_MAPPING/README 完全一致（名字集合）', async () => {
  const actual = captured.map(tool => tool.name).filter(name => name.startsWith('h3c_'))
  assert.deepEqual([...actual].sort(), [...H3C_TOOLS].sort())
  assert.deepEqual([...plugin.TOOL_NAMES], H3C_TOOLS, 'TOOL_NAMES 与硬编码清单不一致')
  assert.deepEqual({ ...plugin.TOOL_MAPPING }, TOOL_MAPPING_EXPECTED, 'TOOL_MAPPING 与 README 不一致')
})

await check('1.6 11 个 hcl_bridge_* 与 BRIDGE_TOOL_NAMES/期望清单完全一致', async () => {
  const actual = captured.map(tool => tool.name).filter(name => name.startsWith('hcl_bridge_'))
  assert.deepEqual([...actual].sort(), [...BRIDGE_TOOLS].sort())
  assert.deepEqual([...plugin.BRIDGE_TOOL_NAMES], BRIDGE_TOOLS, 'BRIDGE_TOOL_NAMES 与硬编码清单不一致')
})

await check('1.7 每个工具字段齐全（description/parameters/output.schema/output.render/execute/presentCall/timeoutMs）', async () => {
  for (const tool of captured)
    assertToolShape(tool)
})

await check('1.8 每个工具 presentCall 能给出卡片（不是空白卡）', async () => {
  const card = byName.hcl_bridge_ports.presentCall({ net_file: NET })
  assert.ok(card !== null && typeof card === 'object', 'presentCall 返回空')
  assert.equal(card.card, 'generic')
  assert.ok(typeof card.title === 'string' && card.title.length > 0)
  const h3cCard = byName.h3c_topology.presentCall({})
  assert.ok(h3cCard !== null && typeof h3cCard === 'object', 'h3c presentCall 返回空')
})

await check('1.9 注册日志说明了两层各注册多少（13 / 11）', async () => {
  assert.ok(logs.some(line => line.includes('已注册 13 个 H3C 工具')), `日志：${logs.join(' | ')}`)
  assert.ok(logs.some(line => line.includes('已注册 11 个 HCL 控制面工具')), `日志：${logs.join(' | ')}`)
})

// 面板白名单（0.10.0 收紧）：lib/index.js 传给 createPanelHandler 的必须是
// PANEL_TOOL_NAMES（5 个：4 只读 + h3c_apply_plan），不能是整个注册表。
// 任意路径写工具（report/lab_state/memory_write）与 11 个 bridge 工具都不许进。
const PANEL_TOOLS_EXPECTED = ['h3c_devices', 'h3c_topology', 'h3c_link_watch', 'h3c_memory_search', 'h3c_apply_plan']
await check('1.10 面板白名单 = PANEL_TOOL_NAMES 恰好 5 个，不含任意路径写/bridge 工具', async () => {
  assert.deepEqual([...plugin.PANEL_TOOL_NAMES], PANEL_TOOLS_EXPECTED, '面板白名单与收窄后的约定不一致')
  assert.equal(plugin.PANEL_TOOL_NAMES.length, 5)
  for (const name of ['h3c_report', 'h3c_lab_state', 'h3c_memory_write'])
    assert.ok(!plugin.PANEL_TOOL_NAMES.includes(name), `${name} 是任意路径写工具，不应进面板白名单`)
  for (const name of BRIDGE_TOOLS)
    assert.ok(!plugin.PANEL_TOOL_NAMES.includes(name), `bridge 工具 ${name} 混进了面板白名单`)
  // 注册表仍是 13 个 h3c_*（面板白名单是它的子集，不是全部）。
  assert.equal(plugin.TOOL_NAMES.length, 13)
  for (const name of plugin.PANEL_TOOL_NAMES)
    assert.ok(plugin.TOOL_NAMES.includes(name), `白名单里的 ${name} 不在注册表里`)
})

// ===========================================================================
// 2) 降级与两层共享配置
// ===========================================================================
console.log('\n-- 2) 降级 / 配置共享 --')

await check('2.1 hclBridgeEnabled=false → 恰好 13 个工具，且日志说明跳过原因', async () => {
  const { captured: offTools, logs: offLogs } = applyPlugin({ ...BASE_SETTINGS, hclBridgeEnabled: false })
  assert.equal(offTools.length, 13, `实际 ${offTools.length} 个`)
  assert.ok(offTools.every(tool => tool.name.startsWith('h3c_')), '关闭控制面后仍注册了非 h3c_* 工具')
  assert.ok(offLogs.some(line => line.includes('hclBridgeEnabled=false')), `日志：${offLogs.join(' | ')}`)
})

await check('2.2 bridgeApiPath 指向不存在文件 → 13 个工具 + error 日志 + 不抛异常', async () => {
  const missingPath = join(work, 'nope', 'bridge_api.py')
  let applied
  assert.doesNotThrow(() => { applied = applyPlugin({ ...BASE_SETTINGS, bridgeApiPath: missingPath }) })
  const { captured: missingTools, logs: missingLogs } = applied
  assert.equal(missingTools.length, 13, `实际 ${missingTools.length} 个`)
  assert.ok(missingTools.every(tool => tool.name.startsWith('h3c_')), '缺 api 后仍注册了 bridge 工具')
  assert.ok(
    missingLogs.some(line => line.startsWith('error:') && line.includes('找不到 bridge_api.py')),
    `缺少 error 日志：${missingLogs.join(' | ')}`
  )
})

await check('2.3 resolveConfig 默认值：HCL 控制面默认开启、hclHome 空、api 指向包内 py/bridge_api.py、60s 超时', async () => {
  const def = plugin.resolveConfig({})
  assert.equal(def.hclBridgeEnabled, true)
  assert.equal(def.hclHome, '')
  assert.equal(def.bridgeApiPath, resolve(PKG, 'py', 'bridge_api.py'))
  assert.ok(existsSync(def.bridgeApiPath), `默认 api 不存在：${def.bridgeApiPath}`)
  assert.equal(def.bridgeTimeoutMs, 60000)
  assert.equal(def.bridgeTimeoutMs, plugin.DEFAULT_BRIDGE_TIMEOUT_MS)
  assert.equal(def.pythonCommand, 'python')
  assert.equal(def.netFile, '')
})

await check('2.4 resolveConfig 尊重自定义 pythonCommand/netFile/bridgeTimeoutMs（两层同一份结果）', async () => {
  const python = process.execPath // 任意可执行路径；只验证解析，不 spawn
  const custom = plugin.resolveConfig({ pythonCommand: python, netFile: NET, bridgeTimeoutMs: 12_345 })
  assert.equal(custom.pythonCommand, python)
  assert.equal(custom.netFile, NET)
  assert.equal(custom.bridgeTimeoutMs, 12_345)
  // 同一个 resolved 对象同时被 h3c 层（serverPath/实验层）与 bridge 层（api/hclHome）消费。
  assert.equal(custom.serverPath, resolve(PKG, 'scripts', 'server.py'))
  assert.equal(custom.bridgeApiPath, resolve(PKG, 'py', 'bridge_api.py'))
})

await check('2.5 apply 日志证明 pythonCommand 被两层共享', async () => {
  const python = join(work, 'fake-python', 'python.exe')
  const { logs: sharedLogs } = applyPlugin({ ...BASE_SETTINGS, pythonCommand: python })
  const h3cLine = sharedLogs.find(line => line.includes('已注册 13 个 H3C 工具'))
  const bridgeLine = sharedLogs.find(line => line.includes('已注册 11 个 HCL 控制面工具'))
  assert.ok(h3cLine !== undefined, '没有 h3c 注册日志')
  assert.ok(bridgeLine !== undefined, '没有 bridge 注册日志')
  assert.ok(h3cLine.includes(`python=${python}`), `h3c 层 python 不对：${h3cLine}`)
  assert.ok(bridgeLine.includes(`python=${python}`), `bridge 层 python 不对：${bridgeLine}`)
})

await check('2.6 apply 日志证明 netFile 被 h3c 层使用；未配置时告警点名 hcl_bridge_ports/lint', async () => {
  const { logs: netLogs } = applyPlugin({ ...BASE_SETTINGS, netFile: NET })
  assert.ok(netLogs.some(line => line.startsWith('info:') && line.includes(`拓扑：${NET}`)), `日志：${netLogs.join(' | ')}`)
  const { logs: emptyLogs } = applyPlugin({ ...BASE_SETTINGS, netFile: '' })
  const warn = emptyLogs.find(line => line.startsWith('warn:') && line.includes('未配置 netFile'))
  assert.ok(warn !== undefined, `没有 netFile 告警：${emptyLogs.join(' | ')}`)
  assert.ok(warn.includes('hcl_bridge_ports') && warn.includes('hcl_bridge_lint'), `告警没点名 bridge 工具：${warn}`)
})

await check('2.7 bridge 工具确实拿到插件配置的 netFile 作为默认 net_file', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: { ok: true } }))
  const tools = plugin.createHclBridgeTools(run, { netFile: NET })
  const lint = tools.find(tool => tool.name === 'hcl_bridge_lint')
  const ports = tools.find(tool => tool.name === 'hcl_bridge_ports')
  await lint.execute({}, {})
  const portValue = await ports.execute({}, {})
  assert.equal(calls.length, 1, '只有 lint 走 python；ports 已改为本地端口证据链')
  assert.equal(calls[0].tool, 'lint')
  assert.equal(calls[0].args.net_file, NET, 'lint 没用配置的 netFile')
  assert.ok(portValue.text.includes(JSON.stringify(NET)), 'ports 没用配置的 netFile')
})

// ===========================================================================
// 3) 失败语义：失败绝不伪装成功
// ===========================================================================
console.log('\n-- 3) 失败语义 --')

await check('3.1 run 返回 {ok:false,error} → execute 抛错（不返回成功文本）', async () => {
  const { run } = makeRun(() => ({ ok: false, error: 'x', exitCode: 2 }))
  const tool = plugin.createHclBridgeTools(run, { netFile: NET }).find(item => item.name === 'hcl_bridge_lint')
  await assert.rejects(() => tool.execute({ net_file: NET }, {}), error => {
    assert.match(error.message, /HCL bridge lint失败：x/, `错误文本不对：${error.message}`)
    return true
  })
})

await check('3.2 ok:true 但 acted:false（228）→ 仍必须抛错（不能当成成功）', async () => {
  const { run } = makeRun(() => ({
    ok: true,
    result: { acted: false, dry_run: false, verdict: '228', meaning: 'no session' }
  }))
  const tool = plugin.createHclBridgeTools(run, { netFile: NET }).find(item => item.name === 'hcl_bridge_device_start')
  await assert.rejects(() => tool.execute({ device_id: 3 }, {}), error => {
    assert.match(error.message, /未生效/, `错误文本不对：${error.message}`)
    assert.match(error.message, /228/, `错误文本没带服务端判定：${error.message}`)
    assert.match(error.message, /no session/, `错误文本没带 meaning：${error.message}`)
    return true
  })
})

await check('3.3 ok:true + acted:false + dry_run:true → 允许（dry-run 计划是成功）', async () => {
  const plan = { acted: false, dry_run: true, commands: ['1 simware start 3 0'] }
  const { run } = makeRun(() => ({ ok: true, result: plan }))
  const tool = plugin.createHclBridgeTools(run, { netFile: NET }).find(item => item.name === 'hcl_bridge_device_start')
  const value = await tool.execute({ device_id: 3 }, {})
  assert.equal(typeof value.text, 'string')
  assert.ok(value.text.includes('"dry_run": true'), value.text.slice(0, 200))
})

await check('3.4 ok:true → 返回 {text}（含 JSON 代码块），output.render 可渲染', async () => {
  const result = { [NET]: { header: {}, devices: 2, links: 1, ok: true } }
  const { run } = makeRun(() => ({ ok: true, result }))
  const tool = plugin.createHclBridgeTools(run, { netFile: NET }).find(item => item.name === 'hcl_bridge_lint')
  const value = await tool.execute({ net_file: NET }, {})
  assert.deepEqual(Object.keys(value), ['text'], `返回值不是 {text}：${JSON.stringify(value)}`)
  assert.ok(value.text.includes('```json'), '文本里没有 JSON 代码块')
  assert.ok(value.text.includes('"devices": 2'), '文本里没有结果 JSON')
  assert.ok(value.text.includes(JSON.stringify(result, null, 2)), '文本里的 JSON 与 result 不一致')
  const rendered = tool.output.render([], value)
  assert.deepEqual(rendered, [{ type: 'text', text: value.text }])
  assert.equal(tool.output.schema.type, 'object', 'output.schema 顶层不是 object')
  assert.equal(tool.output.schema.properties.text.type, 'string', 'output.schema 里 text 不是 string')
  assert.deepEqual(tool.output.schema.required, ['text'], 'output.schema 里 text 不是必报字段')
})

// ===========================================================================
// 4) 参数透传：假 run 记录调用
// ===========================================================================
console.log('\n-- 4) 参数透传 --')

await check('4.1 hcl_bridge_ports：端口证据链本地计算（不 spawn python；无证据=inferred / netstat 证据=netstat）', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: {} }))
  const tool = plugin.createHclBridgeTools(run, { netFile: NET }).find(item => item.name === 'hcl_bridge_ports')
  const value = await tool.execute({ net_file: NET, bases: [30000, 31000] }, {})
  assert.equal(calls.length, 0, 'hcl_bridge_ports 不应再调 python')
  assert.match(value.text, /"source": "inferred"/, '没有 discovery 时来源应为 inferred')
  assert.match(value.text, /"confidence": 40/)
  assert.match(value.text, /没有 netstat 实测证据/, '没有实测证据时必须明说端口只是推算')
  assert.match(value.text, /"device_id": 1/)
  assert.match(value.text, /31001/)
  assert.ok(!value.text.includes('"32000"'), '自定义 bases 不该出现未请求的槽位')

  // 注入假 discovery（netstat 实测到基址 31000 的工程）：console_port 应为 31001/31002。
  const fakeDiscovery = {
    async discover() {
      return {
        ok: true,
        enabled: true,
        cached: false,
        projects: [{ project: 'mylab20b', pid: 4242, path: resolve(HERE, 'fixtures'), base: 31000, ports: [31001, 31002], portCount: 2 }]
      }
    },
    get probeCount() { return 1 }
  }
  const { run: runNetstat, calls: callsNetstat } = makeRun(() => ({ ok: true, result: {} }))
  const netstatTool = plugin.createHclBridgeTools(runNetstat, { netFile: NET, discovery: fakeDiscovery })
    .find(item => item.name === 'hcl_bridge_ports')
  const netstatValue = await netstatTool.execute({ net_file: NET })
  assert.equal(callsNetstat.length, 0, 'hcl_bridge_ports 不应再调 python')
  assert.match(netstatValue.text, /"source": "netstat"/, '有 netstat 证据时来源应为 netstat')
  assert.match(netstatValue.text, /"console_port": 31001/)
  assert.match(netstatValue.text, /"console_port": 31002/)
})

await check('4.2 hcl_bridge_device_start：不带 allow_write 时传 allow_write:false（默认 dry-run）', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: { acted: false, dry_run: true } }))
  const tool = plugin.createHclBridgeTools(run, {}).find(item => item.name === 'hcl_bridge_device_start')
  await tool.execute({ device_id: 3 }, {})
  assert.equal(calls[0].tool, 'start')
  assert.deepEqual(calls[0].args, { device_id: 3, allow_write: false })
})

await check('4.3 hcl_bridge_device_start：allow_write 真下发还要求 allow_bind（常驻绑定会话）', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: { acted: true, dry_run: false } }))
  const tool = plugin.createHclBridgeTools(run, {}).find(item => item.name === 'hcl_bridge_device_start')
  await assert.rejects(
    () => tool.execute({ device_id: 7, allow_write: true }, {}),
    error => {
      assert.match(error.message, /allow_bind/, `错误文本没解释 allow_bind：${error.message}`)
      return true
    }
  )
  assert.equal(calls.length, 0, '缺少 allow_bind 时不该走一次性 dry-run，也不该下发')
})

await check('4.3b allow_write+allow_bind 但 daemon 未注入 → 可读错误（不伪装成功）', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: { acted: true, dry_run: false } }))
  const tool = plugin.createHclBridgeTools(run, {}).find(item => item.name === 'hcl_bridge_device_start')
  await assert.rejects(
    () => tool.execute({ device_id: 7, allow_write: true, allow_bind: true }, {}),
    /hclbridged/
  )
  assert.equal(calls.length, 0, 'daemon 不可用时不该回落到一次性进程')
})

await check('4.4 hcl_bridge_device_stop：device_id 与 allow_write 透传；真下发同样要求 allow_bind', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: { acted: false, dry_run: true } }))
  const tool = plugin.createHclBridgeTools(run, {}).find(item => item.name === 'hcl_bridge_device_stop')
  await tool.execute({ device_id: 9 }, {})
  assert.equal(calls[0].tool, 'stop')
  assert.deepEqual(calls[0].args, { device_id: 9, allow_write: false })
  // stop 与 start 共用同一套写门槛：真下发必须同时 allow_write+allow_bind。
  const before = calls.length
  await assert.rejects(
    () => tool.execute({ device_id: 9, allow_write: true }, {}),
    error => {
      assert.match(error.message, /allow_bind/, `stop 真下发缺 allow_bind 未拒绝：${error.message}`)
      return true
    }
  )
  assert.equal(calls.length, before, '缺 allow_bind 时 stop 不该走一次性进程')
})

await check('4.5 hcl_bridge_console：timeout 秒→毫秒预算、allow_write 默认 false', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: { output: 'ok' } }))
  const tool = plugin.createHclBridgeTools(run, {}).find(item => item.name === 'hcl_bridge_console')
  await tool.execute({ port: 30001, command: 'display version', timeout: 5 }, {})
  assert.equal(calls[0].tool, 'console')
  assert.deepEqual(calls[0].args, { port: 30001, command: 'display version', timeout: 5, allow_write: false })
  assert.equal(calls[0].options.timeoutMs, 5_000 + 20_000, 'runner 超时预算不是 timeout*1000+20000')
})

await check('4.6 hcl_bridge_console：疑似改状态命令的 allow_write 透传', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: { output: 'ok' } }))
  const tool = plugin.createHclBridgeTools(run, {}).find(item => item.name === 'hcl_bridge_console')
  await tool.execute({ port: 30001, command: 'system-view', allow_write: true }, {})
  assert.equal(calls[0].args.allow_write, true)
})

await check('4.7 hcl_bridge_probe：module/command/args/allow_write 透传（默认 allow_write:false）', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: { verdict: 203 } }))
  const tool = plugin.createHclBridgeTools(run, {}).find(item => item.name === 'hcl_bridge_probe')
  await tool.execute({ module: 'simware', command: 'get_file_list', args: ['1'] }, {})
  assert.equal(calls[0].tool, 'probe')
  assert.deepEqual(calls[0].args, { module: 'simware', command: 'get_file_list', args: ['1'], allow_write: false })
})

await check('4.8 hcl_bridge_lint：net_files 数组透传（省略 net_file 时用配置默认值）', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: {} }))
  const tool = plugin.createHclBridgeTools(run, { netFile: NET }).find(item => item.name === 'hcl_bridge_lint')
  await tool.execute({ net_files: ['D:/a.net', 'D:/b.net'] }, {})
  assert.equal(calls[0].tool, 'lint')
  assert.deepEqual(calls[0].args, { net_file: NET, net_files: ['D:/a.net', 'D:/b.net'] })
})

await check('4.9 hcl_bridge_arity：include_mutating/allow_write 默认 false 并透传', async () => {
  const { run, calls } = makeRun(() => ({ ok: true, result: {} }))
  const tool = plugin.createHclBridgeTools(run, {}).find(item => item.name === 'hcl_bridge_arity')
  await tool.execute({ module: 'simware' }, {})
  assert.deepEqual(calls[0].args, { module: 'simware', include_mutating: false, allow_write: false })
})

// ===========================================================================
// 汇总
// ===========================================================================
console.log('\n---')
console.log(`总计：${results.length - failures} 通过 / ${failures} 失败（dsh-tools ${dshToolsVersion}，假 run，未 spawn python）`)
if (failures > 0) {
  console.log('失败项：')
  for (const line of results.filter(item => item.startsWith('[FAIL]')))
    console.log(line)
}
console.log(`(临时宿主: ${work})`)

try {
  rmSync(work, { recursive: true, force: true })
}
catch {
  /* Windows 上偶发占用，忽略清理失败 */
}

process.exitCode = failures === 0 ? 0 : 1
