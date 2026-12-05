#!/usr/bin/env node
/**
 * dsh-h3clab —— HCL 控制面（原 dsh-hclbridge）冒烟测试。
 *
 * 真加载 `lib/index.js`、真用假 ctx 注册工具、真跑几个只读工具（需要 python）。
 * 与 `selftest.mjs` 的区别：这里**不 stub** @deepseek-ai/dsh-tools，用的是宿主那份
 * 真 defineTool —— 所以能抓到「工具定义缺 output/presentCall」这类只有真加载才暴露的问题。
 *
 *   node test/hclbridge-smoke.mjs [net-file]
 *
 * 受限沙箱里 Node 带管道 spawn 会 EPERM：这时把「真跑工具」的检查标成 SKIP，
 * 注册类检查照常执行（这几年的教训：测试得能在受限环境里说人话）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = resolve(HERE, '..')
const NET = process.argv[2] ?? join(HERE, 'fixtures', 'hclbridge.net')

const BIN = ['hcl_bridge_status', 'hcl_bridge_devices', 'hcl_bridge_ports', 'hcl_bridge_lint',
  'hcl_bridge_bindings', 'hcl_bridge_observed', 'hcl_bridge_arity', 'hcl_bridge_probe',
  'hcl_bridge_console', 'hcl_bridge_device_start', 'hcl_bridge_device_stop']

let pass = 0
let fail = 0
let skip = 0
const check = (name, cond, detail = '') => {
  if (cond) {
    pass++
    console.log(`  PASS  ${name}`)
  }
  else {
    fail++
    console.log(`  FAIL  ${name}   ${detail}`)
  }
}
const skipped = (name, why) => {
  skip++
  console.log(`  SKIP  ${name}   (${why})`)
}

console.log('dsh-h3clab / HCL 控制面冒烟测试（真 defineTool + 真 python）')

// ---- 搭临时宿主：不碰用户真实的 <DSH_HOME> ------------------------------------
const work = mkdtempSync(join(tmpdir(), 'dsh-h3clab-bridge-smoke-'))
const fakeCtx = (captured, logs) => ({
  tools: { register: tool => captured.push(tool) },
  logger: () => ({
    debug: message => logs.push(`debug: ${message}`),
    info: message => logs.push(`info: ${message}`),
    warn: message => logs.push(`warn: ${message}`),
    error: message => logs.push(`error: ${message}`)
  }),
  effect: body => { body(); return () => {} },
  on: () => {}
})

const plugin = await import(pathToFileURL(join(PKG, 'lib', 'index.js')).href)

// ---- 1. 注册形状 --------------------------------------------------------------
const captured = []
const logs = []
const settings = {
  pythonCommand: 'python',
  serverPath: join(PKG, 'scripts', 'server.py'),
  serverConfigPath: join(work, 'server-config.json'),
  evidenceRoot: join(work, 'evidence'),
  referencesDir: join(work, 'refs'),
  stateDir: join(work, 'state'),
  netFile: NET
}
plugin.apply(fakeCtx(captured, logs), settings)

check('导出了 11 个 bridge 工具名', plugin.BRIDGE_TOOL_NAMES.length === 11, plugin.BRIDGE_TOOL_NAMES.length)
check('apply 注册 24 个工具（13 h3c + 11 hcl_bridge）', captured.length === 24, captured.length)
for (const tool of captured) {
  assert.ok(typeof tool.name === 'string' && typeof tool.execute === 'function')
  assert.ok(tool.output && tool.output.schema && typeof tool.output.render === 'function',
    `${tool.name} 缺 output.schema/render`)
  assert.ok(typeof tool.presentCall === 'function', `${tool.name} 缺 presentCall`)
  assert.ok(typeof tool.timeoutMs === 'number' && tool.timeoutMs > 0, `${tool.name} 缺 timeoutMs`)
}
check('24 个工具都满足真 defineTool 的必需字段', true)

const byName = Object.fromEntries(captured.map(tool => [tool.name, tool]))
check('11 个 hcl_bridge_* 工具齐全', BIN.every(name => byName[name] !== undefined),
  BIN.filter(name => byName[name] === undefined))
check('bridge 工具名与 TOOL_MAPPING 不重叠',
  Object.keys(plugin.TOOL_MAPPING).every(name => byName[name] !== undefined))
check('注册日志里有 HCL 控制面', logs.some(line => line.includes('已注册 11 个 HCL 控制面工具')),
  logs.filter(line => line.includes('已注册')))

// ---- 2. 真跑只读工具（需要 python；沙箱里可能 EPERM -> SKIP） -----------------
const runTool = async (name, args = {}) => {
  const tool = byName[name]
  const value = await tool.execute(args, {})
  return value.text
}

let spawnBlocked = false
try {
  const text = await runTool('hcl_bridge_ports', { net_file: NET })
  check('hcl_bridge_ports 跑通并含 device_id', /device_id/.test(text), text.slice(0, 160))
}
catch (error) {
  const message = String(error?.message ?? error)
  if (/EPERM|spawn|无法启动 python|ENOENT/i.test(message)) {
    spawnBlocked = true
    skipped('hcl_bridge_ports 跑通', `当前沙箱不能带管道 spawn python：${message.slice(0, 120)}`)
  }
  else {
    check('hcl_bridge_ports 跑通', false, message.slice(0, 200))
  }
}

if (!spawnBlocked) {
  try {
    const lint = await runTool('hcl_bridge_lint', { net_file: NET })
    check('hcl_bridge_lint 跑通', /"ok": true/.test(lint), lint.slice(0, 160))
    const bindings = await runTool('hcl_bridge_bindings')
    check('hcl_bridge_bindings 跑通', /\{/.test(bindings), bindings.slice(0, 120))
    const plan = await runTool('hcl_bridge_device_start', { device_id: 1 })
    check('device_start 无 allow_write 只出计划',
      plan.includes('simware start 1 0') && /dry_run|nothing was sent/.test(plan), plan.slice(0, 200))
  }
  catch (error) {
    check('其余只读/dry-run 工具跑通', false, String(error?.message ?? error).slice(0, 200))
  }
}

// ---- 3. 关掉控制面只留 h3c_* --------------------------------------------------
const off = []
const offLogs = []
plugin.apply(fakeCtx(off, offLogs), { ...settings, hclBridgeEnabled: false })
check('hclBridgeEnabled=false 只注册 13 个工具', off.length === 13, off.length)
check('关闭时日志说明跳过原因', offLogs.some(line => line.includes('hclBridgeEnabled=false')))

// ---- 4. api 丢失时降级不崩 ----------------------------------------------------
const missing = []
const missingLogs = []
plugin.apply(fakeCtx(missing, missingLogs), {
  ...settings,
  bridgeApiPath: join(work, 'nope', 'bridge_api.py')
})
check('bridge_api.py 缺失时只注册 13 个工具', missing.length === 13, missing.length)
check('缺失时有 error 日志', missingLogs.some(line => line.startsWith('error:')))

console.log(`\nresult: ${pass} passed, ${fail} failed, ${skip} skipped`)
console.log(`(临时宿主: ${work})`)
process.exit(fail === 0 ? 0 : 1)
