#!/usr/bin/env node
/**
 * dsh-h3clab —— MCP 客户端「单飞派发 + 两段超时」回归测试（P1）。
 *
 * 被修的问题：旧实现里每个请求一登记就写进 python 管道，超时预算也从"写入"
 * 起算。python 服务器（scripts/server.py 的 serve_stdio）是**单线程串行**的，
 * 排队请求可能还没被读到就先超时，旧语义直接把**共享的 python 子进程 kill 掉**，
 * 连带把另一条正在真下发的 apply_plan 打断（设备半配置）。
 *
 * 新契约：
 *   1) 同一时刻最多一个已写出请求（in-flight）；其余在客户端 FIFO 队列里等；
 *   2) 排队请求的超时/取消只失败自己，**绝不**结束子进程；
 *   3) 已写出请求的超时/取消仍结束子进程（从卡死恢复），队列里的请求随之以
 *      「python 子进程已结束」失败；
 *   4) 响应到达后按 FIFO 派发下一个；懒重启/close/restart 语义不变。
 *
 * 传输：**真实 spawn** 仓库现有的 test/mock-mcp-server.mjs（真实管道）。
 * mock 的 hcl_slow 是"永不回复"（用于验证已派发超时 kill），没有"慢但最终回复"
 * 的工具；为了造出 P1 的现网场景（长请求在途 + 短超时请求排队），测试用
 * createDelayedMockChild() 真实 spawn 同一个 mock 服务器，只把它的 stdout
 * 响应延迟 N 毫秒转发——客户端看到的效果与"python 正忙着、响应还没产生"一致。
 *
 * 运行：node test/mcp-client-queue.test.mjs
 * 退出码：0 全 PASS；1 有 FAIL。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { dirname, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { McpStdioClient, extractToolText } from '../lib/mcp-client.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(HERE, '..')
const MOCK_SERVER = resolve(HERE, 'mock-mcp-server.mjs')

/** 简单等待。 */
const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms))

const results = []
let failures = 0

/** 记录一条断言结果（与 selftest.mjs 同风格）。 */
async function check(name, body) {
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

/** 把 promise 的两种结局都收成一个对象，避免未处理的 rejection 警告。 */
const settle = promise => promise.then(value => ({ value }), error => ({ error }))

/** 排队中的请求数（防御：旧实现没有队列字段，回归测试要能给出行为级 FAIL）。 */
const queuedCount = client => (Array.isArray(client.queue) ? client.queue.length : 0)

/** 建一个指向 mock 服务器的客户端（默认真实 spawn + 真实管道）。 */
function createClient(options = {}) {
  const logs = []
  const client = new McpStdioClient({
    command: process.execPath,
    args: [MOCK_SERVER],
    cwd: PACKAGE_ROOT,
    timeoutMs: options.timeoutMs ?? 5000,
    serverName: 'mock-queue-test',
    log: (level, message) => logs.push(`${level}: ${message}`),
    ...(options.createChild === undefined ? {} : { createChild: options.createChild })
  })
  return { client, logs }
}

/**
 * 真实 spawn 仓库里的 mock 服务器，但把它 stdout 里的响应延迟 responseDelayMs
 * 毫秒再交给客户端。
 *
 * 用途：模拟"python 正在执行一条长工具调用"，此时响应尚未产生。客户端侧看到
 * 的就是一个在途请求 + 后续请求只能排队。
 * @param {{ responseDelayMs?: number }} [options]
 * @returns {object} 与 node:child_process 的 child 子集一致，可注入 createChild。
 */
function createDelayedMockChild(options = {}) {
  const responseDelayMs = options.responseDelayMs ?? 0
  const real = spawn(process.execPath, [MOCK_SERVER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: PACKAGE_ROOT,
    windowsHide: true
  })
  const child = new EventEmitter()
  const stdout = new PassThrough()
  child.stdin = real.stdin
  child.stdout = stdout
  child.stderr = real.stderr
  child.pid = real.pid
  child.exitCode = null
  child.signalCode = null
  child.killed = false
  /** 已排期、尚未转发的响应块。 */
  const timers = new Set()
  real.stdout.setEncoding('utf8')
  real.stdout.on('data', (chunk) => {
    if (responseDelayMs <= 0) {
      if (!stdout.destroyed)
        stdout.write(chunk)
      return
    }
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (!stdout.destroyed)
        stdout.write(chunk)
    }, responseDelayMs)
    timers.add(timer)
  })
  real.on('error', (error) => {
    child.emit('error', error)
  })
  real.on('exit', (code, signal) => {
    for (const timer of timers)
      clearTimeout(timer)
    timers.clear()
    child.exitCode = code
    child.signalCode = signal ?? null
    stdout.end()
    child.emit('exit', code, signal ?? null)
  })
  child.kill = () => {
    if (child.exitCode !== null)
      return false
    return real.kill()
  }
  return child
}

/**
 * 组 1：排队超时只失败自己，不结束共享 python 子进程，在途请求继续并成功。
 *
 * 旧实现下这条会失败：第二个请求会被立即写出，120ms 后超时（从写入起算），
 * 然后 kill 共享子进程，在途的 hcl_get_facts 会因为「子进程已结束」而失败。
 */
async function runQueueTimeoutIsolation() {
  const { client } = createClient({
    createChild: () => createDelayedMockChild({ responseDelayMs: 400 })
  })
  try {
    // 预热：完成握手（延迟同样作用在握手响应上）。
    const warm = await client.callToolText('hcl_list_devices', {}, 5000)
    assert.match(warm, /devices: 2001=SW1/)
    const pidBefore = client.child.pid
    assert.ok(pidBefore, '应已启动子进程')

    // 在途的长请求：响应要 400ms 才回来。
    const inFlight = settle(client.callTool('hcl_get_facts', { port: 2001 }, 5000))
    await delay(30)
    assert.equal(client.pending.size, 1, '长请求应已写出（in-flight）')
    assert.equal(queuedCount(client), 0)

    // 紧接着的短超时请求：必须停在客户端队列里，120ms 后只失败它自己。
    const queued = settle(client.callTool('hcl_list_devices', {}, 120))
    await delay(10)
    assert.equal(queuedCount(client), 1, '第二个请求应停在客户端队列里（尚未写出）')
    assert.equal(client.pending.size, 1, '同一时刻只能有一个已写出请求')

    const queuedResult = await queued
    assert.ok(queuedResult.error, `排队请求应失败，实际成功：${JSON.stringify(queuedResult.value)}`)
    assert.match(queuedResult.error.message, /排队超时（120 ms）/)
    assert.match(queuedResult.error.message, /请求未发出，未结束 python 子进程/)
    // 关键断言：排队超时绝不能杀掉正在干活的共享子进程。
    assert.equal(client.alive(), true, '排队超时不应结束 python 子进程')
    assert.equal(client.child.pid, pidBefore, '排队超时不应重启子进程')

    // 在途请求不受影响，最终成功。
    const inFlightResult = await inFlight
    assert.ok(!inFlightResult.error, `在途请求应成功，实际失败：${inFlightResult.error?.message}`)
    assert.match(extractToolText(inFlightResult.value), /facts port 2001/)
    assert.equal(client.alive(), true)
    assert.equal(client.child.pid, pidBefore, '在途请求成功时不应换子进程')

    // 队列后续仍复用同一个子进程（没有懒重启）。
    const next = await client.callToolText('hcl_list_devices', {}, 5000)
    assert.match(next, /devices: 2001=SW1/)
    assert.equal(client.child.pid, pidBefore)
  }
  finally {
    client?.close()
  }
}

/**
 * 组 1（补充）：排队请求被 AbortSignal 取消，同样只失败自己、不碰子进程。
 */
async function runQueuedAbortIsolation() {
  const { client } = createClient({
    createChild: () => createDelayedMockChild({ responseDelayMs: 400 })
  })
  try {
    await client.callToolText('hcl_list_devices', {}, 5000)
    const pidBefore = client.child.pid

    const inFlight = settle(client.callTool('hcl_run_command', { port: 2001, command: 'display version' }, 5000))
    await delay(30)
    assert.equal(client.pending.size, 1)

    const controller = new AbortController()
    const queued = settle(client.callTool('hcl_get_facts', { port: 2002 }, 5000, controller.signal))
    await delay(10)
    assert.equal(queuedCount(client), 1, '被取消的请求应还在排队')

    controller.abort()
    const queuedResult = await queued
    assert.ok(queuedResult.error, `排队取消应失败，实际成功：${JSON.stringify(queuedResult.value)}`)
    assert.match(queuedResult.error.message, /已被调用方取消/)
    assert.match(queuedResult.error.message, /请求未发出，未结束 python 子进程/)
    assert.equal(client.alive(), true, '排队取消不应结束 python 子进程')
    assert.equal(client.child.pid, pidBefore)

    // 在途请求照常完成。
    const inFlightResult = await inFlight
    assert.ok(!inFlightResult.error, `在途请求应成功，实际失败：${inFlightResult.error?.message}`)
    assert.match(extractToolText(inFlightResult.value), /port 2001 <display version>/)
    assert.equal(client.child.pid, pidBefore)
  }
  finally {
    client?.close()
  }
}

/**
 * 组 1（补充，最接近现网 P1 现场）：一个"永不回复"的长请求占着 in-flight
 * （模拟 python 正在执行长命令），后面排队的短超时请求失败时，绝不能 kill
 * 正在干活的那个子进程。
 *
 * 这条用**真实 spawn 的 mock 服务器**（不注入响应延迟），hcl_slow 的行为就是
 * 永不回复（见 test/mock-protocol.mjs），对应"服务器还在执行、响应没产生"。
 */
async function runQueuedTimeoutAgainstHungRequest() {
  const { client } = createClient()
  try {
    await client.callToolText('hcl_list_devices', {}, 5000)
    const pidBefore = client.child.pid
    const hung = settle(client.callTool('hcl_slow', {}, 3000))
    await delay(30)
    assert.equal(client.pending.size, 1, 'hcl_slow 应已写出（in-flight）')
    const queued = settle(client.callTool('hcl_get_facts', { port: 2001 }, 120))
    await delay(10)
    assert.equal(queuedCount(client), 1, '短超时请求应停在队列里')
    const queuedResult = await queued
    assert.ok(queuedResult.error, `排队请求应失败，实际成功：${JSON.stringify(queuedResult.value)}`)
    assert.match(queuedResult.error.message, /排队超时（120 ms）/)
    assert.match(queuedResult.error.message, /请求未发出，未结束 python 子进程/)
    // 关键：它超时了，但绝不能让正在干活的长请求陪葬。
    assert.equal(client.alive(), true, '排队超时不应结束正在执行长命令的子进程')
    assert.equal(client.child.pid, pidBefore, '排队超时不应重启子进程')
    assert.equal(client.pending.size, 1, '在途的长请求应仍在等响应，而不是被误失败')
    // 收尾：把这个永不回复的请求取消掉（已派发请求的取消按原有语义 kill）。
    client.killChild('测试收尾')
    const hungResult = await hung
    assert.ok(hungResult.error, '收尾时应结束在途的长请求')
    assert.match(hungResult.error.message, /中断：测试收尾/)
  }
  finally {
    client?.close()
  }
}

/**
 * 组 2：FIFO / 单飞——并发请求按发起顺序被服务，且同一时刻只有一个已写出。
 */
async function runFifo() {
  const { client } = createClient({
    createChild: () => createDelayedMockChild({ responseDelayMs: 250 })
  })
  try {
    await client.callToolText('hcl_list_devices', {}, 5000)
    const pidBefore = client.child.pid
    const order = []
    const first = settle(client.callTool('hcl_run_command', { port: 2001, command: 'display version' }, 5000)
      .then((result) => {
        order.push('first')
        return result
      }))
    const second = settle(client.callTool('hcl_run_command', { port: 2002, command: 'display version' }, 5000)
      .then((result) => {
        order.push('second')
        return result
      }))
    // 第一个响应被延迟 250ms，此时应只有一个 in-flight、第二个在队列里。
    await delay(30)
    assert.equal(client.pending.size, 1, '同一时刻只能有一个已写出请求（单飞）')
    assert.equal(queuedCount(client), 1, '第二个请求必须在客户端队列里，不能同时写出')
    const [a, b] = await Promise.all([first, second])
    assert.ok(!a.error, `第一个请求应成功，实际失败：${a.error?.message}`)
    assert.ok(!b.error, `第二个请求应成功，实际失败：${b.error?.message}`)
    assert.deepEqual(order, ['first', 'second'], '并发请求应按发起顺序（FIFO）被服务')
    assert.match(extractToolText(a.value), /port 2001/)
    assert.match(extractToolText(b.value), /port 2002/)
    assert.equal(client.child.pid, pidBefore, '同一批并发请求应复用同一个子进程')
  }
  finally {
    client?.close()
  }
}

/**
 * 组 3：已派发请求超时仍会结束子进程（恢复卡死），队列里的请求以
 * 「python 子进程已结束」失败；之后能懒重启。
 */
async function runDispatchTimeoutKills() {
  const { client } = createClient()
  try {
    await client.callToolText('hcl_list_devices', {}, 5000)
    const pidBefore = client.child.pid

    // hcl_slow 永不回复 -> 已派发请求会在 250ms 后超时。
    const slow = settle(client.callTool('hcl_slow', {}, 250))
    await delay(30)
    assert.equal(client.pending.size, 1, 'hcl_slow 应已写出')
    const queued = settle(client.callTool('hcl_get_facts', { port: 2003 }, 5000))
    await delay(20)
    assert.equal(queuedCount(client), 1, '第二个请求应排队')

    const slowResult = await slow
    assert.ok(slowResult.error, 'hcl_slow 应超时失败')
    assert.match(slowResult.error.message, /超时（250 ms）/)
    assert.match(slowResult.error.message, /已结束 python 子进程/)

    const queuedResult = await queued
    assert.ok(queuedResult.error, '队列里的请求应随子进程结束而失败')
    assert.match(queuedResult.error.message, /python 子进程已结束/)
    assert.match(queuedResult.error.message, /请求未发出/)
    assert.equal(client.alive(), false, '已派发请求超时仍应结束子进程')

    // 懒重启：下一次调用重新 spawn + 重新握手。
    const text = await client.callToolText('hcl_get_facts', { port: 2002 }, 5000)
    assert.match(text, /facts port 2002/)
    assert.equal(client.alive(), true)
    assert.notEqual(client.child.pid, pidBefore, '懒重启应换一个新子进程')
  }
  finally {
    client?.close()
  }
}

/**
 * 组 3（补充）：已派发请求被 AbortSignal 取消，仍结束子进程并可懒重启。
 */
async function runDispatchAbortKills() {
  const { client } = createClient()
  try {
    await client.callToolText('hcl_list_devices', {}, 5000)
    const pidBefore = client.child.pid
    const controller = new AbortController()
    const slow = settle(client.callTool('hcl_slow', {}, 5000, controller.signal))
    await delay(30)
    assert.equal(client.pending.size, 1)
    controller.abort()
    const slowResult = await slow
    assert.ok(slowResult.error, '已派发请求被取消应失败')
    assert.match(slowResult.error.message, /已被调用方取消，已结束 python 子进程/)
    assert.equal(client.alive(), false, '已派发请求被取消仍应结束子进程')
    const text = await client.callToolText('hcl_list_devices', {}, 5000)
    assert.match(text, /devices: 2001=SW1/)
    assert.equal(client.alive(), true)
    assert.notEqual(client.child.pid, pidBefore)
  }
  finally {
    client?.close()
  }
}

// ---------------------------------------------------------------------------
console.log(`mock 服务器：${MOCK_SERVER}`)
console.log(`node：${process.version}（真实 spawn + 管道 stdio）`)
console.log('---')
await check('排队超时只失败自己：在途请求继续成功、子进程未被杀、队列复用同一个子进程', runQueueTimeoutIsolation)
await check('排队取消只失败自己：在途请求继续成功、子进程未被杀', runQueuedAbortIsolation)
await check('长请求占着 in-flight 时排队超时：只失败自己，正在干活的子进程不被杀', runQueuedTimeoutAgainstHungRequest)
await check('并发请求单飞派发：同一时刻一个 in-flight，按 FIFO 顺序服务', runFifo)
await check('已派发请求超时：结束子进程，排队请求以「子进程已结束」失败，之后懒重启', runDispatchTimeoutKills)
await check('已派发请求取消：结束子进程，之后懒重启', runDispatchAbortKills)

console.log('---')
console.log(`总计：${results.length - failures} 通过 / ${failures} 失败`)
if (failures > 0) {
  console.log('失败项：')
  for (const line of results.filter(item => item.startsWith('[FAIL]')))
    console.log(line)
}
process.exitCode = failures > 0 ? 1 : 0
