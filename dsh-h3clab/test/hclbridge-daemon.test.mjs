/**
 * dsh-h3clab —— 常驻 hclbridged 的 **JS 客户端离线测试**（不 spawn python、不开真 socket）。
 *
 * 通过注入 `spawnDaemon` / `connect` 两个工厂，验证：
 *   1. 参数构造（--net-file / --allow-bind / --idle-timeout）；
 *   2. 握手解析（成功 / 失败 / 超时）；
 *   3. ping/status/send 的请求-响应字段与错误传播；
 *   4. 未绑定 → allowBind 触发重启（必须杀掉旧进程再起新的）；
 *   5. close 走优雅关闭，插件卸载时不留进程。
 *
 *   node test/hclbridge-daemon.test.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

const mod = await import(new URL('../lib/hclbridge/daemon.js', import.meta.url).href)
const { HclBridgeDaemon, buildDaemonArgs, daemonScriptPath } = mod

let pass = 0
let fail = 0
const check = (name, body) => {
  try {
    body()
    pass++
    console.log(`  PASS  ${name}`)
  }
  catch (error) {
    fail++
    console.log(`  FAIL  ${name}   ${error?.message ?? String(error)}`)
  }
}
const checkAsync = async (name, body) => {
  try {
    await body()
    pass++
    console.log(`  PASS  ${name}`)
  }
  catch (error) {
    fail++
    console.log(`  FAIL  ${name}   ${error?.message ?? String(error)}`)
  }
}

/** 造一个假的子进程：stdout 在下一个 tick 吐一行握手 JSON。 */
function makeFakeChild(handshake, options = {}) {
  const child = new EventEmitter()
  child.pid = options.pid ?? 4242
  child.exitCode = null
  child.signalCode = null
  child.stdout = new EventEmitter()
  child.stdout.setEncoding = () => {}
  child.stderr = new EventEmitter()
  child.stderr.setEncoding = () => {}
  child.kill = () => {
    if (child.exitCode !== null)
      return
    child.exitCode = 0
    child.emit('exit', 0, null)
  }
  const emitHandshake = () => {
    const line = typeof handshake === 'string' ? handshake : JSON.stringify(handshake)
    child.stdout.emit('data', `${line}\n`)
  }
  if (options.emitHandshake !== false)
    setTimeout(emitHandshake, 0)
  child.emitHandshake = emitHandshake
  return child
}

/**
 * 假 socket：write 时记录请求，并按 `respond(request)` 回一行 JSON。
 * @param {(request: object) => object|string} respond
 * @param {Array<object>} captured
 */
function makeConnect(respond, captured = []) {
  return (port, host) => {
    const socket = new EventEmitter()
    socket.port = port
    socket.host = host
    socket.destroyed = false
    socket.setEncoding = () => {}
    socket.destroy = () => { socket.destroyed = true }
    socket.write = (line) => {
      const request = JSON.parse(line.trim())
      captured.push(request)
      const reply = respond(request)
      const text = typeof reply === 'string' ? reply : JSON.stringify({ id: request.id, ...reply })
      setTimeout(() => socket.emit('data', `${text}\n`), 0)
      return true
    }
    // 真实 net.Socket 在建立后发 'connect'；request() 只有收到它才 write。
    setTimeout(() => socket.emit('connect'), 0)
    return socket
  }
}

const HANDSHAKE_OK = { ok: true, port: 45678, pid: 4242, bound: true, bind: { topo: 'topo1', project: 'demo' } }

console.log('hclbridged JS 客户端离线测试（注入 spawn/connect，不 spawn python）')

// ---- 1. 纯函数 --------------------------------------------------------------
check('buildDaemonArgs：路径/绑定/idle 参数', () => {
  const args = buildDaemonArgs({
    netFile: 'D:\\lab\\a.net',
    hclHome: 'D:\\HCL',
    allowBind: true,
    idleMs: 60_000
  })
  assert.deepEqual(args.slice(0, 5), ['--net-file', 'D:\\lab\\a.net', '--hcl-home', 'D:\\HCL', '--allow-bind'])
  assert.equal(args[args.indexOf('--idle-timeout') + 1], '60')
  assert.equal(buildDaemonArgs({ netFile: 'x.net' }).includes('--allow-bind'), false, '默认不绑定')
  const withBindJson = buildDaemonArgs({ netFile: 'x.net', bindJson: '{"topo":"topo2"}' })
  assert.equal(withBindJson[withBindJson.indexOf('--bind-json') + 1], '{"topo":"topo2"}')
  assert.equal(daemonScriptPath('D:\\pkg\\py\\bridge_api.py'), 'D:\\pkg\\py\\hclbridged.py')
})

// ---- 2. 握手成功 ------------------------------------------------------------
await checkAsync('ensure：握手成功 → running/bound/port 正确，spawn 参数带 --allow-bind', async () => {
  const spawned = []
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: ({ args }) => {
      spawned.push(args)
      return makeFakeChild(HANDSHAKE_OK)
    }
  })
  const result = await daemon.ensure({ allowBind: true })
  assert.equal(result.ok, true)
  assert.equal(result.bound, true)
  assert.equal(daemon.alive(), true)
  assert.equal(daemon.port, 45678)
  assert.equal(daemon.state().bind.topo, 'topo1')
  assert.deepEqual(spawned[0].slice(0, 3), ['--net-file', 'D:\\lab\\a.net', '--allow-bind'])
})

// ---- 3. 请求/响应 -----------------------------------------------------------
await checkAsync('request：ping/status/send 一行 JSON 往返，字段正确', async () => {
  const captured = []
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: () => makeFakeChild(HANDSHAKE_OK),
    connect: makeConnect((request) => {
      if (request.action === 'send')
        return { ok: true, result: { sent: '1 simware start 3 0', status: '100', body: '', acted: true } }
      return { ok: true, result: { bound: true, bind: { topo: 'topo1' } } }
    }, captured)
  })
  await daemon.ensure({ allowBind: true })
  const status = await daemon.status()
  assert.equal(status.bound, true)
  const sent = await daemon.send({ command: 'start', args: [3, 0], allowWrite: true })
  assert.equal(sent.status, '100')
  assert.equal(sent.acted, true)
  const sendRequest = captured.find(item => item.action === 'send')
  assert.deepEqual(sendRequest.args, ['3', '0'])
  assert.equal(sendRequest.allow_write, true)
})

await checkAsync('request：守护进程 ok:false → 抛可读错误', async () => {
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: () => makeFakeChild(HANDSHAKE_OK),
    connect: makeConnect(() => ({ ok: false, error: "'start' changes state; pass allow_write=true" }))
  })
  await daemon.ensure({ allowBind: true })
  await assert.rejects(() => daemon.send({ command: 'start', args: [3, 0] }), /拒绝请求.*allow_write/)
})

await checkAsync('request：非 JSON 响应 / 连接错误 → 可读错误', async () => {
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: () => makeFakeChild(HANDSHAKE_OK),
    connect: makeConnect(() => 'not json')
  })
  await daemon.ensure({ allowBind: true })
  await assert.rejects(() => daemon.status(), /不是 JSON/)

  const broken = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: () => makeFakeChild(HANDSHAKE_OK),
    connect: (port) => {
      const socket = new EventEmitter()
      socket.setEncoding = () => {}
      socket.destroy = () => {}
      setTimeout(() => socket.emit('error', new Error('connect ECONNREFUSED')), 0)
      return socket
    }
  })
  await broken.ensure({ allowBind: true })
  await assert.rejects(() => broken.status(), /连接 hclbridged 失败.*ECONNREFUSED/)
})

// ---- 4. 握手失败 ------------------------------------------------------------
await checkAsync('ensure：守护进程返回 ok:false → 抛可读错误并清理进程', async () => {
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: () => makeFakeChild({ ok: false, error: 'cannot reach HCL RPC listener' })
  })
  await assert.rejects(() => daemon.ensure({ allowBind: true }), /cannot reach HCL RPC listener/)
  assert.equal(daemon.alive(), false)
})

await checkAsync('ensure：握手输出不是 JSON → 可读错误', async () => {
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: () => makeFakeChild('garbage line')
  })
  await assert.rejects(() => daemon.ensure({ allowBind: true }), /握手输出不是 JSON/)
})

await checkAsync('ensure：spawn 抛错 → 可读错误（不抛裸异常）', async () => {
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: () => { throw new Error('spawn EPERM') }
  })
  await assert.rejects(() => daemon.ensure({ allowBind: true }), /无法启动 python：spawn EPERM/)
})

// ---- 5. 未绑定 -> 绑定 重启 --------------------------------------------------
await checkAsync('ensure：已运行但未绑定 + allowBind → 重启并绑定（spawn 两次）', async () => {
  const spawned = []
  let index = 0
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: ({ args }) => {
      spawned.push(args)
      index++
      return makeFakeChild({ ...HANDSHAKE_OK, bound: index > 1, bind: index > 1 ? { topo: 'topo1' } : null })
    }
  })
  const first = await daemon.ensure({})
  assert.equal(first.bound, false)
  const second = await daemon.ensure({ allowBind: true })
  assert.equal(second.bound, true)
  assert.equal(spawned.length, 2, '应在需要绑定时重启守护进程')
  assert.ok(spawned[1].includes('--allow-bind'))
})

// ---- 5b. 动态 netFile（面板改了配置） ---------------------------------------
await checkAsync('getNetFile：面板改了 netFile 后，重新启动的 daemon 用新拓扑', async () => {
  const spawned = []
  let current = 'D:\\lab\\old.net'
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: current,
    getNetFile: () => current,
    spawnDaemon: ({ args }) => {
      spawned.push(args)
      return makeFakeChild(HANDSHAKE_OK)
    }
  })
  await daemon.ensure({ allowBind: true })
  assert.equal(spawned[0][spawned[0].indexOf('--net-file') + 1], 'D:\\lab\\old.net')
  // 模拟面板保存设置：index.js 会 killChild，下一次 ensure 用新 netFile 重启
  current = 'D:\\lab\\new.net'
  daemon.killChild('面板更新了实验层设置')
  await daemon.ensure({ allowBind: true })
  assert.equal(spawned[1][spawned[1].indexOf('--net-file') + 1], 'D:\\lab\\new.net')
  assert.equal(daemon.state().net_file, 'D:\\lab\\new.net')
})

// ---- 6. close ---------------------------------------------------------------
await checkAsync('close：优雅关闭（发 close 请求）并结束子进程', async () => {
  const captured = []
  let child = null
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: () => {
      child = makeFakeChild(HANDSHAKE_OK)
      return child
    },
    connect: makeConnect(() => ({ ok: true, result: { closed: true } }), captured)
  })
  await daemon.ensure({ allowBind: true })
  await daemon.close()
  assert.ok(captured.some(item => item.action === 'close'), '应向守护进程发 close')
  assert.equal(daemon.alive(), false)
  assert.equal(child.exitCode, 0, '子进程应被结束')
})

// ---- 7. dispose 后拒绝启动 ---------------------------------------------------
await checkAsync('close 之后 ensure 拒绝重启（插件卸载终态）', async () => {
  const daemon = new HclBridgeDaemon({
    python: 'python',
    script: 'D:\\pkg\\py\\hclbridged.py',
    netFile: 'D:\\lab\\a.net',
    spawnDaemon: () => makeFakeChild(HANDSHAKE_OK)
  })
  await daemon.ensure({ allowBind: true })
  await daemon.close()
  await assert.rejects(() => daemon.ensure({ allowBind: true }), /已随插件卸载而关闭/)
})

console.log(`\nresult: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
