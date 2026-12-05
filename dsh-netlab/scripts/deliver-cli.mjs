#!/usr/bin/env node
/**
 * 交付物生成 CLI（headless）。
 *
 * 不依赖 DSH：自己起 python MCP 子进程，导出每台设备的 running-config，
 * 再走 lib/deliver.js 生成「原样配置 + 带注释配置 + 实验报告」。
 *
 * 用法：
 *   node scripts/deliver-cli.mjs                      # 用默认配置（ports 30001-30010）
 *   node scripts/deliver-cli.mjs --out D:\成果\lab1   # 指定输出目录
 *   node scripts/deliver-cli.mjs --ports 30001,30002  # 只导这几台
 *   node scripts/deliver-cli.mjs --net D:\x\lab.net   # 指定拓扑（端口按 device_id 推算）
 *   node scripts/deliver-cli.mjs --board D:\x\lab-board.json   # 指定看板声明
 *   node scripts/deliver-cli.mjs --checklist D:\x\checklist.json  # 顺手先跑验收再生成
 *   node scripts/deliver-cli.mjs --no-board             # 不套看板（只有配置/地址/要点，没有需求对照）
 *   node scripts/deliver-cli.mjs --from-dir D:\x\configs --out D:\成果\lab1
 *        # 离线模式：不碰设备，直接把目录里已保存的 display current-configuration 重建交付物
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveConfig } from '../lib/config.js'
import { McpStdioClient } from '../lib/mcp-client.js'
import { writeServerConfig } from '../lib/index.js'
import { generateDeliverables, generateFromConfigDir } from '../lib/deliver.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)

function arg(name, fallback = undefined) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback
}
const has = name => argv.includes(`--${name}`)

const outDir = arg('out')
const netFile = arg('net', '')
const boardPath = arg('board', '')
const checklist = arg('checklist', '')
const fromDir = arg('from-dir', '')
const noBoard = has('no-board')
const verifyFile = arg('verify-file', '')
const portArg = arg('ports', '')
const ports = portArg === '' ? [] : portArg.split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0)

const log = (level, message) => process.stderr.write(`[${level}] ${message}\n`)

const base = resolveConfig({ netFile: netFile || undefined })
const serverConfigFile = writeServerConfig(base, log)
const childEnv = {
  ...process.env,
  PYTHONIOENCODING: 'utf-8',
  PYTHONUTF8: '1'
}
if (serverConfigFile !== null)
  childEnv.H3C_MCP_CONFIG = serverConfigFile

const client = new McpStdioClient({
  command: base.pythonCommand,
  args: [base.serverPath],
  cwd: dirname(base.serverPath),
  env: childEnv,
  timeoutMs: base.toolCallTimeoutMs,
  serverName: base.serverName,
  watchPath: base.serverPath,
  log
})

const execute = async (toolName, args) => {
  const defs = { h3c_export_configs: 'hcl_export_configs', h3c_verify: 'hcl_verify' }
  const mcpName = defs[toolName]
  if (mcpName === undefined)
    return { ok: false, error: `CLI 没声明工具 ${toolName}` }
  try {
    const text = await client.callTool(mcpName, args)
    return { ok: true, text }
  }
  catch (error) {
    return { ok: false, error: `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}` }
  }
}

// 离线模式：目录里已有配置文件 → 根本不用连设备
if (fromDir !== '') {
  const pkg = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'))
  let board = null
  const boardGuess = boardPath !== '' ? boardPath : join(base.stateDir ?? '', 'lab-board.json')
  if (!noBoard && existsSync(boardGuess))
    board = JSON.parse(readFileSync(boardGuess, 'utf8'))
  const result = generateFromConfigDir({
    dir: fromDir,
    outDir: outDir === undefined ? join(fromDir, '..', 'deliver') : outDir,
    board,
    version: pkg.version,
    verifyFile: verifyFile === '' ? undefined : verifyFile,
    log
  })
  if (result.ok === false) {
    process.stderr.write(`生成失败：${result.error}\n`)
    process.exit(1)
  }
  process.stdout.write([
    '交付物已生成（离线模式）',
    `输出目录：${result.outDir}`,
    `设备：${result.devices} 台`,
    `报告：${result.reportFile}`,
    `Word：${result.reportDocx ?? '（没找到 python-docx，已跳过）'}（配置说明 ${result.docxCount > 0 ? `${result.docxCount - 1} 份` : '0 份'}）`,
    `HTML：${result.htmlFile ?? '（未生成）'}`,
    `文件：${(result.files ?? []).length} 个`
  ].join('\n') + '\n')
  for (const f of result.files ?? [])
    process.stdout.write(`  - ${f}\n`)
  process.exit(0)
}

try {
  await client.ensureStarted()
  const resolved = { ...base, ports: ports.length > 0 ? ports : base.ports }

  if (checklist !== '') {
    process.stderr.write(`[info] 先跑验收：${checklist}\n`)
    const v = await execute('h3c_verify', { checklist_json: checklist })
    process.stderr.write(`${v.ok ? '' : '[warn] '}${String(v.text ?? v.error ?? '').split('\n').slice(-3).join('\n')}\n`)
  }

  let board = null
  if (!noBoard) {
    if (boardPath !== '') {
      board = JSON.parse(readFileSync(boardPath, 'utf8'))
    }
    else {
      const guess = join(resolved.stateDir ?? '', 'lab-board.json')
      if (existsSync(guess))
        board = JSON.parse(readFileSync(guess, 'utf8'))
    }
  }

  const pkg = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'))
  const result = await generateDeliverables({
    execute,
    resolved,
    board,
    outDir: outDir === undefined ? undefined : outDir,
    version: pkg.version,
    log
  })
  if (result.ok === false) {
    process.stderr.write(`生成失败：${result.error}\n`)
    process.exitCode = 1
  }
  else {
    const files = result.files ?? []
    process.stdout.write([
      '交付物已生成',
      `输出目录：${result.outDir}`,
      `设备：${result.devices} 台（失败 ${result.failed}）`,
      `报告：${result.reportFile}`,
      `验收：${result.verify === null || result.verify === undefined ? '未找到' : `PASS ${result.verify.passed} / 共 ${result.verify.total}`}`,
      `文件：${files.length} 个`
    ].join('\n') + '\n')
    for (const f of files)
      process.stdout.write(`  - ${f}\n`)
  }
}
finally {
  try {
    await client.stop?.()
  }
  catch { /* 忽略 */ }
  try {
    client.killChild?.('CLI 结束')
  }
  catch { /* 忽略 */ }
}
process.exit(process.exitCode ?? 0)
