/**
 * 面板 **host 侧**路由的离线测试。
 *
 * 不起真的 HTTP 服务器：直接拿 createPanelHandler 配假 ctx / 假 req / 假 res，
 * 验证路由语义与安全边界（工具白名单、真下发确认、设置落盘 + 重启）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 造一个最小的 IncomingMessage 替身。 */
function makeReq(method, url, body, headers = {}) {
  const handlers = {}
  const req = {
    method,
    url,
    headers,
    on(event, fn) {
      (handlers[event] ??= []).push(fn)
      return this
    },
    off(event, fn) {
      if (handlers[event])
        handlers[event] = handlers[event].filter(item => item !== fn)
      return this
    },
    destroy() {}
  }
  setTimeout(() => {
    if (body !== undefined && handlers.data) {
      for (const fn of handlers.data)
        fn(Buffer.from(body, 'utf8'))
    }
    if (handlers.end) {
      for (const fn of handlers.end)
        fn()
    }
  }, 0)
  return req
}

/** 造一个最小的 ServerResponse 替身。 */
function makeRes() {
  const res = { status: 0, headers: null, body: '' }
  res.writeHead = (status, headers) => {
    res.status = status
    res.headers = headers
  }
  res.end = (text) => {
    res.body = text
  }
  return res
}

/** 发一次请求并解析 JSON 响应。 */
async function send(handler, method, path, body, headers = undefined) {
  const res = makeRes()
  const merged = headers ?? (method === 'POST'
    ? { 'content-type': 'application/json', host: '127.0.0.1:57701', origin: 'http://127.0.0.1:57701' }
    : { host: '127.0.0.1:57701' })
  await handler(makeReq(method, `/h3clab/api${path}`, body === undefined ? undefined : JSON.stringify(body), merged), res)
  let json
  try {
    json = JSON.parse(res.body)
  }
  catch {
    json = undefined
  }
  return { status: res.status, json, raw: res.body }
}

/**
 * 跑全部 host 侧面板测试。
 * @param {(name: string, body: () => Promise<void>|void) => Promise<void>} check 断言记录器。
 * @param {object} deps 依赖：lib/panel.js 的导出。
 */
export async function runPanelHostTests(check, deps) {
  const { createPanelHandler, PANEL_ROUTE, REAL_PUSH_CONFIRM, resultText } = deps

  const tmp = mkdtempSync(join(tmpdir(), 'dsh-h3clab-panel-'))
  const settingsPath = join(tmp, 'settings.json')
  const calls = []
  const logs = []
  let settings = {}
  let resolved = { host: '127.0.0.1', ports: [], devices: {}, netFile: '', evidenceRoot: 'D:/ev', referencesDir: 'D:/refs', stateDir: 'D:/state', pythonCommand: 'python', serverPath: 'D:/srv.py', toolCallTimeoutMs: 1000, serverName: 'h3clab' }

  const handler = createPanelHandler({
    ctx: {
      tools: {
        async execute(input) {
          calls.push(input)
          if (input.name === 'h3c_boom')
            throw new Error('炸了')
          if (input.name === 'h3c_export_configs') {
            // 模拟 python 侧：落一份 .cfg + export.json，返回一段汇总文本
            const out = input.arguments.out_dir
            mkdirSync(join(out, 'configs'), { recursive: true })
            const cfg = [
              'sysname R1',
              'vlan 10',
              'quit',
              'interface GigabitEthernet0/0',
              ' ip address 10.0.1.1 255.255.255.0',
              'quit',
              'ospf 1 router-id 10.0.0.11',
              ' area 0.0.0.0',
              '  network 10.0.1.0 0.0.0.3',
              ' quit',
              'quit',
              'bgp 65000',
              ' peer 10.0.0.2 as-number 65000',
              ' peer 10.0.0.2 connect-interface LoopBack0',
              'quit',
              ''
            ].join('\n')
            const cfgFile = join(out, 'configs', 'R1.cfg')
            writeFileSync(cfgFile, cfg, 'utf8')
            const manifest = {
              generated_at: '2026-01-01 00:00:00',
              out_dir: out,
              config_dir: join(out, 'configs'),
              devices: [{ name: 'R1', port: 30006, model: 'MSR36-20', version_head: 'H3C MSR36-20 uptime', file: cfgFile, bytes: cfg.length, lines: cfg.split('\n').length, extra: [] }],
              failed: [],
              totals: { devices: 1, failed: 0, lines: cfg.split('\n').length, bytes: cfg.length }
            }
            writeFileSync(join(out, 'export.json'), JSON.stringify(manifest), 'utf8')
            return {
              value: { text: `== 导出 running-config ==\n输出目录: ${out}\n清单: ${join(out, 'export.json')}\n成功 1 台 / 失败 0 台` },
              isError: false
            }
          }
          return { value: { text: `ran ${input.name} with ${JSON.stringify(input.arguments)}` }, isError: false }
        }
      }
    },
    toolNames: ['h3c_devices', 'h3c_apply_plan', 'h3c_boom', 'h3c_export_configs'],
    getResolved: () => resolved,
    getSettings: () => settings,
    getServerConfigPath: () => join(tmp, 'server-config.json'),
    getSettingsPath: () => settingsPath,
    saveSettings: (next) => {
      settings = next
      resolved = { ...resolved, ...next }
      // 真实实现是写到 settingsPath（见 lib/index.js 的 saveSettings）；
      // 这里照做，才能验证 handler 确实把 settings 透传下来了。
      writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
      return settings
    },
    log: (level, message) => logs.push(`${level}: ${message}`)
  })

  try {
    await check('面板：常量与 host 侧一致（前缀 / 真下发确认串）', async () => {
      assert.equal(PANEL_ROUTE, '/h3clab/api')
      assert.equal(REAL_PUSH_CONFIRM, 'REAL')
    })

    await check('面板：GET /state 返回工具白名单、生效配置与设置路径', async () => {
      const { status, json } = await send(handler, 'GET', '/state')
      assert.equal(status, 200)
      assert.equal(json.ok, true)
      assert.deepEqual(json.tools, ['h3c_devices', 'h3c_apply_plan', 'h3c_boom', 'h3c_export_configs'])
      assert.equal(json.config.host, '127.0.0.1')
      assert.equal(json.settingsPath, settingsPath)
      assert.equal(json.realPushConfirm, 'REAL')
    })

    await check('面板：GET /activity 读操作流水 + 最新证据文件（侧边栏实时的数据源）', async () => {
      const stateDir = join(tmp, 'state-activity')
      mkdirSync(join(stateDir, 'evidence', '20261011-104000'), { recursive: true })
      writeFileSync(join(stateDir, 'activity.jsonl'),
        JSON.stringify({ ts: '2026-10-11 10:40:00', kind: 'call', tool: 'hcl_run_command' }) + '\n' +
        '这条不是 JSON，应该被兜住\n' +
        JSON.stringify({ ts: '2026-10-11 10:40:02', kind: 'done', tool: 'hcl_run_command', seconds: 1.2 }) + '\n',
        'utf8')
      writeFileSync(join(stateDir, 'evidence', '20261011-104000', 'SW1.txt'),
        '### SW1\n$ display clock\n% Unrecognized command\n', 'utf8')

      const before = resolved
      resolved = { ...before, stateDir, evidenceRoot: join(stateDir, 'evidence') }
      const { status, json } = await send(handler, 'GET', '/activity')
      resolved = before

      assert.equal(status, 200)
      assert.equal(json.ok, true)
      assert.equal(json.activity.length, 3, '3 行流水都要回来')
      assert.equal(json.activity[0].kind, 'call')
      assert.equal(json.activity[1].kind, 'raw', '非法 JSON 行要兜住而不是整条路由失败')
      assert.ok(String(json.evidence.file).includes('SW1.txt'), `证据文件名：${json.evidence.file}`)
      assert.ok(json.evidence.lines.some((l) => l.includes('Unrecognized')), '应带回设备回显')
    })

    await check('面板：/activity 目录不存在时返回空而不是 5xx', async () => {
      const before = resolved
      resolved = { ...before, stateDir: join(tmp, 'does-not-exist'), evidenceRoot: join(tmp, 'nope') }
      const { status, json } = await send(handler, 'GET', '/activity')
      resolved = before
      assert.equal(status, 200)
      assert.deepEqual(json.activity, [])
      assert.deepEqual(json.evidence, {})
    })

    await check('面板：GET /live 读逐条 flush 的 live-*.txt（当前设备 / 当前命令 / 回显）', async () => {
      const liveRoot = join(tmp, 'live-root')
      mkdirSync(join(liveRoot, '20261017-225000'), { recursive: true })
      // 正在下发的设备：最后一行是 `$ <命令>`（执行前写入）→ 视为"当前命令"
      writeFileSync(join(liveRoot, '20261017-225000', 'live-R1.txt'),
        '### R1  port=30010\n### 计划: 142 条命令\n### 模式: 下发\n'
        + '$ sysname R1\n[R1]\n$ interface GigabitEthernet 0/2\n[R1-GigabitEthernet0/2]\n'
        + '$ ip address 202.100.1.1 255.255.255.0\n', 'utf8')
      // 已完成的设备：有结论段
      writeFileSync(join(liveRoot, '20261017-225000', 'live-HX.txt'),
        '### HX  port=30002\n### 计划: 256 条命令\n### 模式: 下发 + save force\n'
        + '$ sysname HX\n[HX]\n$ save force\nSaved the current configuration.\n--- 结论 ---\n已执行 256 / 计划 256 条，报错 0 处，已保存\n', 'utf8')
      // 干扰项：非 live- 前缀的证据文件不该被当成"正在操作"
      writeFileSync(join(liveRoot, '20261017-225000', 'SW8.txt'), '### SW8\n$ display clock\n', 'utf8')

      const before = resolved
      resolved = { ...before, evidenceRoot: liveRoot, stateDir: join(tmp, 'no-state') }
      const { status, json } = await send(handler, 'GET', '/live')
      // 注意：resolved 的还原放到本用例最后 —— 后面几条断言还要继续用 liveRoot

      assert.equal(status, 200)
      assert.equal(json.ok, true)
      assert.equal(json.devices.length, 2, `只认 live- 前缀：${json.devices.map(d => d.file).join(',')}`)
      const r1 = json.devices.find(d => d.name === 'R1')
      const hx = json.devices.find(d => d.name === 'HX')
      assert.ok(r1 !== undefined && hx !== undefined, '两台设备都要解析出来')
      assert.equal(r1.port, 30010)
      assert.equal(r1.total, 142)
      assert.equal(r1.doneCount, 3, '统计到 3 条 $ 命令')
      assert.equal(r1.running, true, '最后一行是 $ 命令 → 正在执行')
      assert.equal(r1.current, 'ip address 202.100.1.1 255.255.255.0')
      assert.equal(r1.tail.length, 0, '尾部回显应为空：命令刚发下去、还没回显')
      assert.equal(hx.finished, true)
      assert.equal(hx.running, false)
      assert.equal(hx.current, 'save force')
      assert.ok(json.devices[0].file.startsWith('live-'), '按 mtime 倒序，最新的在前')

      // 上一个实验留下的旧 live 文件：默认窗口（5 分钟）内不该出现，
      // 把窗口放宽到 2 小时则应该出现 —— 既证明过滤生效、也证明文件确实被读到。
      mkdirSync(join(liveRoot, '20261001-101010'), { recursive: true })
      const oldFile = join(liveRoot, '20261001-101010', 'live-OLD.txt')
      writeFileSync(oldFile, '### OLD  port=30999\n### 计划: 1 条命令\n$ display clock\n', 'utf8')
      const oldTime = new Date(Date.now() - 3600 * 1000)
      utimesSync(oldFile, oldTime, oldTime)
      await new Promise(resolveSleep => setTimeout(resolveSleep, 450))   // 等目录扫描缓存过期
      const narrow = await send(handler, 'GET', '/live')
      assert.equal(narrow.json.devices.some(d => d.name === 'OLD'), false, '超过窗口的旧记录不该出现')
      const wide = await send(handler, 'GET', '/live?age=7200')
      assert.equal(wide.json.devices.some(d => d.name === 'OLD'), true, '放宽窗口后旧记录应可见（否则是没读到文件）')
      resolved = before
    })

    await check('面板：/live 目录不存在时返回空列表而不是 5xx', async () => {
      const before = resolved
      resolved = { ...before, evidenceRoot: join(tmp, 'no-live-here'), stateDir: join(tmp, 'no-state-2') }
      const { status, json } = await send(handler, 'GET', '/live')
      resolved = before
      assert.equal(status, 200)
      assert.deepEqual(json.devices, [])
    })

    await check('面板：GET /board 合并 lab-board.json 声明 + board-events 运行日志（自动长阶段）', async () => {
      const boardDir = join(tmp, 'board-state')
      mkdirSync(boardDir, { recursive: true })
      writeFileSync(join(boardDir, 'lab-board.json'),
        JSON.stringify({ title: 'X 实验', steps: [{ n: '01', title: '第一步', bullets: [] }] }), 'utf8')
      writeFileSync(join(boardDir, 'board-events.jsonl'), [
        JSON.stringify({ ts: '2026-10-18 00:10:00', kind: 'apply', dry_run: true, plan: 'p.json', commands: 5, devices: [] }),
        JSON.stringify({
          ts: '2026-10-18 00:11:00', kind: 'apply', dry_run: false, plan: 'D:/x/plan2.json', save: true,
          commands: 30, errors: 1, evidence: 'D:/ev/1',
          devices: [
            { name: 'R1', port: 30004, commands: 20, errors: 1, saved: true },
            { name: 'R2', port: 30005, commands: 10, errors: 0, saved: true }
          ]
        }),
        '这一行不是 JSON，应该被跳过',
        JSON.stringify({ ts: '2026-10-18 00:12:00', kind: 'verify', checklist: 'cl.json', total: 47, passed: 46, failed: 1, undecided: 0 })
      ].join('\n') + '\n', 'utf8')

      const before = resolved
      resolved = { ...before, stateDir: boardDir }
      const { status, json } = await send(handler, 'GET', '/board')
      resolved = before

      assert.equal(status, 200)
      assert.equal(json.authored.title, 'X 实验', '人工声明的标题要带出来')
      assert.equal(json.events.length, 3, '坏行要跳过，不能整条路由失败')
      const d = json.derived
      assert.equal(d.devices, 2, '按控制台端口去重')
      assert.equal(d.commands, 30, '只统计真实下发（dry_run=false）')
      assert.equal(d.errors, 1)
      assert.equal(d.applies, 1)
      assert.equal(d.dryRuns, 1)
      assert.equal(d.verifies, 1)
      assert.equal(d.savedDevices, 2)
      assert.equal(d.phases.length, 1)
      assert.ok(String(d.phases[0].plan).endsWith('plan2.json'), `计划名：${d.phases[0].plan}`)
      assert.equal(d.lastVerify.passed, 46)
      assert.equal(d.lastVerify.failed, 1)
    })

    await check('面板：/board 没有 lab-board.json 时纯自动（derived 有数、authored 为空）', async () => {
      const emptyDir = join(tmp, 'board-empty')
      mkdirSync(emptyDir, { recursive: true })
      const before = resolved
      resolved = { ...before, stateDir: emptyDir }
      const { status, json } = await send(handler, 'GET', '/board')
      resolved = before
      assert.equal(status, 200)
      assert.equal(json.authored, null)
      assert.deepEqual(json.events, [])
      assert.equal(json.derived.applies, 0)
      assert.equal(json.derived.devices, 0)
    })

    await check('交付物：annotateConfig 加段标题 + 逐行中文注释，原样配置不动', async () => {
      const cfg = 'sysname R1\ninterface GigabitEthernet0/0\n ip address 10.0.1.1 255.255.255.0\nbgp 65000\n peer 10.0.0.2 as-number 65000\n'
      const out = deps.annotateConfig('R1', cfg, { port: 30006, model: 'MSR36-20', generatedAt: '2026-01-01 00:00:00', version: 't', tool: 'dsh-h3clab' })
      assert.ok(out.includes('# 设备：R1'), '应有设备抬头')
      assert.ok(out.includes('控制台端口：30006'), '应有端口')
      assert.ok(out.includes('# ---------- BGP ----------'), '应有 BGP 段落标题')
      assert.ok(out.includes('#   · BGP 进程，本机 AS 65000'), '应有 BGP 注释')
      assert.ok(out.includes('接口地址 10.0.1.1/24'), '掩码应折算成前缀长度')
      // 原样配置必须逐行保留（注释只是额外加行）
      for (const line of cfg.trimEnd().split('\n'))
        assert.ok(out.includes(line), `原样配置不能丢：${line}`)
    })

    await check('交付物：extractAddressing / summarizeFeatures 从配置里提炼报告数据', async () => {
      const cfg = 'interface Vlan-interface 10\n ip address 192.168.10.2 255.255.255.0\nquit\nvrrp vrid 10 virtual-ip 192.168.10.1\nacl advanced 3047\nipsec policy POL 10 isakmp\n'
      const addr = deps.extractAddressing(cfg)
      assert.equal(addr.length, 1)
      assert.equal(addr[0].intf, 'Vlan-interface10')
      assert.equal(addr[0].cidr, '192.168.10.2/24')
      const f = deps.summarizeFeatures(cfg)
      assert.equal(f.vrrpGroups[0], '10')
      assert.equal(f.acls, 1)
      assert.equal(f.ipsecPolicies, 1)
    })

    await check('交付物：buildReport 含 9 个章节、带上需求/验证/限制', async () => {
      const md = deps.buildReport({
        title: 'T 实验', subtitle: '副标题', window: '10:00 → 11:00',
        board: {
          title: 'T 实验',
          steps: [{ n: '01', title: '第一步', time: '10:00', state: 'done', goal: 'G', bullets: ['要点 A'], evidence: '证据 E' }],
          reqs: [{ no: 1, text: '需求甲', state: 'ok' }],
          limits: [{ t: '限制一', d: '解释一' }]
        },
        devices: [{
          name: 'R1', port: 30006, model: 'MSR36-20', lines: 10, bytes: 2048,
          addressing: [{ intf: 'Vlan-interface10', cidr: '192.168.10.2/24' }],
          features: { bgpAs: '65000', bgpPeers: ['10.0.0.2(AS65000)'], acls: 2 }
        }],
        verifyText: '合计 3 项：PASS 3，FAIL 0',
        verifyMeta: { file: 'D:/ev/1/verify-report.txt', counts: { total: 3, passed: 3, failed: 0 }, copiedAs: '验证报告.txt' },
        generatedAt: '2026-01-01 00:00:00',
        outDir: 'D:/out', toolVersion: '0.11.0'
      })
      for (const sec of ['## 1. 实验概述', '## 2. 设备清单', '## 3. 地址与接口规划', '## 4. 需求实现对照',
        '## 5. 实施阶段与证据', '## 6. 验证结果', '## 7. 逐台配置要点', '## 8. 已知限制与说明',
        '## 9. 交付物清单与使用方法'])
        assert.ok(md.includes(sec), `缺章节：${sec}`)
      assert.ok(md.includes('需求甲') && md.includes('限制一') && md.includes('PASS 3'))
      assert.ok(md.includes('192.168.10.2/24') && md.includes('configs/R1.annotated.cfg'))
    })

    await check('交付物：离线模式从目录重建（同名自动去重，不覆盖）', async () => {
      const src = join(tmp, 'offline-src')
      mkdirSync(src, { recursive: true })
      const cfgA = 'sysname HX\ninterface Vlan-interface 10\n ip address 192.168.10.2 255.255.255.0\n'
      writeFileSync(join(src, '30001-HX-member1.txt'), cfgA, 'utf8')
      writeFileSync(join(src, '30002-HX-member2.txt'), cfgA, 'utf8')
      writeFileSync(join(src, '30003-R1.txt'), 'sysname R1\nbgp 65000\n peer 10.0.0.2 as-number 65000\n', 'utf8')
      const out = join(tmp, 'offline-out')
      const r = deps.generateFromConfigDir({ dir: src, outDir: out, board: null, version: 't', docx: false })
      assert.equal(r.ok, true, r.error)
      assert.equal(r.devices, 3, '三份配置都要有')
      assert.ok(existsSync(join(out, 'configs', 'HX-member1.cfg')))
      assert.ok(existsSync(join(out, 'configs', 'HX-member2.cfg')), '同名不能覆盖')
      assert.ok(existsSync(join(out, 'configs', 'R1.annotated.cfg')))
      assert.ok(existsSync(join(out, '实验报告.html')), '应同时产出 HTML（客户免装 Markdown 阅读器）')
      const md = readFileSync(join(out, '实验报告.md'), 'utf8')
      assert.ok(md.includes('## 3. 地址与接口规划') && md.includes('192.168.10.2/24'))
    })

    await check('交付物：reportToHtml 把表格/代码块/标题转成 HTML', async () => {
      const md = '# 标题\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\ncode line\n```\n\n- x\n'
      const html = deps.reportToHtml(md, '标题')
      assert.ok(html.startsWith('<!DOCTYPE html>'))
      assert.ok(html.includes('<h1>标题</h1>'))
      assert.ok(html.includes('<table>') && html.includes('<td>1</td>'))
      assert.ok(html.includes('<pre>') && html.includes('code line'))
      assert.ok(html.includes('<li>x</li>'))
    })

    await check('交付物：一台都没导出来时直接报错，不生成空报告', async () => {
      const before = resolved
      resolved = { ...before, stateDir: join(tmp, 'state-empty'), ports: [30001] }
      const emptyOut = join(tmp, 'nope')
      mkdirSync(emptyOut, { recursive: true })
      writeFileSync(join(emptyOut, 'export.json'), JSON.stringify({
        generated_at: 'x', out_dir: emptyOut, config_dir: join(emptyOut, 'configs'),
        devices: [], failed: [{ port: 30001, ok: false, error: 'ConsoleError: 连接被拒绝' }],
        totals: { devices: 0, failed: 1, lines: 0, bytes: 0 }
      }), 'utf8')
      const r = await deps.generateDeliverables({
        execute: async () => ({
          ok: true,
          text: `输出目录: ${emptyOut}\n清单: ${join(emptyOut, 'export.json')}\n成功 0 台 / 失败 1 台`
        }),
        resolved,
        board: null,
        outDir: join(tmp, 'nope'),
        version: 't'
      })
      resolved = before
      assert.equal(r.ok, false)
      assert.ok(String(r.error).includes('没有导出任何设备'), `错误信息应说清：${r.error}`)
    })

    await check('交付物：装好 python-docx 时同时产出 Word（报告 + 每台配置说明）', async () => {
      const python = deps.findDocxPython()
      if (python === null) {
        // 没装 python-docx 的机器上这条无法验证，但不能算失败：明确说没跳过
        assert.ok(true, '本机没有 python-docx，跳过 Word 断言')
        return
      }
      const src = join(tmp, 'docx-src')
      mkdirSync(src, { recursive: true })
      writeFileSync(join(src, 'R9.txt'),
        'sysname R9\ninterface GigabitEthernet0/0\n ip address 10.9.9.1 255.255.255.0\n bgp 65000\n', 'utf8')
      const out = join(tmp, 'docx-out')
      const r = deps.generateFromConfigDir({ dir: src, outDir: out, board: null, version: 't', docxPython: python })
      assert.equal(r.ok, true, r.error)
      assert.ok(existsSync(join(out, '实验报告.docx')), '应产出 Word 报告')
      assert.ok(existsSync(join(out, '配置说明', 'R9.docx')), '应产出每台的 Word 配置说明')
      // .docx 是 zip：以 PK 开头，且正文里有我们写的中文注释
      const zipHead = readFileSync(join(out, '配置说明', 'R9.docx')).subarray(0, 2).toString('latin1')
      assert.equal(zipHead, 'PK', 'docx 应该是 zip 包')
      assert.ok(r.docxCount >= 2, `docxCount 应 >= 2，实际 ${r.docxCount}`)
    })

    await check('交付物：POST /deliver 导出 + 注释 + 报告一次性生成到磁盘', async () => {
      const before = resolved
      const outDir = join(tmp, 'deliver-out')
      mkdirSync(join(tmp, 'deliver-ev', '20260101-000000'), { recursive: true })
      writeFileSync(join(tmp, 'deliver-ev', '20260101-000000', 'verify-report.txt'),
        '合计 3 项：PASS 3，FAIL 0（已判定 3）\n', 'utf8')
      resolved = { ...before, stateDir: join(tmp, 'state'), evidenceRoot: join(tmp, 'deliver-ev'), ports: [30006] }
      const { status, json } = await send(handler, 'POST', '/deliver', { out_dir: outDir })
      resolved = before
      assert.equal(status, 200)
      assert.equal(json.ok, true, `应生成成功：${json.error ?? ''}`)
      assert.equal(json.devices, 1)
      assert.ok(existsSync(join(outDir, 'configs', 'R1.cfg')), '原样配置应存在')
      assert.ok(existsSync(join(outDir, 'configs', 'R1.annotated.cfg')), '注释配置应存在')
      assert.ok(existsSync(join(outDir, '实验报告.md')), '报告应存在')
      assert.ok(existsSync(join(outDir, '验证报告.txt')), '验收报告应被拷进交付目录')
      const report = readFileSync(join(outDir, '实验报告.md'), 'utf8')
      assert.ok(report.includes('## 6. 验证结果') && report.includes('PASS 3'), '报告应含验证结果')
      const annotated = readFileSync(join(outDir, 'configs', 'R1.annotated.cfg'), 'utf8')
      assert.ok(annotated.includes('#   · BGP 进程，本机 AS 65000'), '注释文件应有中文注释')
      assert.equal(json.verify.passed, 3)
      calls.length = 0            // 这条会真的调工具，后面的白名单断言从干净状态开始
    })

    await check('面板：POST /call 拒绝白名单外的工具（不做通用代理）', async () => {
      const { status, json } = await send(handler, 'POST', '/call', { tool: 'h3c_evil', arguments: {} })
      assert.equal(status, 403)
      assert.equal(json.ok, false)
      assert.match(json.error, /不允许调用工具/)
      assert.equal(calls.length, 0, '不该真的执行')
    })

    await check('面板：POST /call 拒绝缺 confirm 的真下发', async () => {
      const { status, json } = await send(handler, 'POST', '/call', {
        tool: 'h3c_apply_plan', arguments: { plan_json: 'x.json', dry_run: false }
      })
      assert.equal(status, 400)
      assert.match(json.error, /真下发需要确认/)
      assert.equal(calls.length, 0, '不该真的执行')
    })

    await check('面板：POST /call 允许预演（dry_run=true）', async () => {
      const { json } = await send(handler, 'POST', '/call', {
        tool: 'h3c_apply_plan', arguments: { plan_json: 'x.json', dry_run: true }
      })
      assert.equal(json.ok, true)
      assert.match(json.text, /ran h3c_apply_plan/)
      assert.equal(calls.length, 1)
    })

    await check('面板：POST /call 带 confirm 才放行真下发', async () => {
      const { json } = await send(handler, 'POST', '/call', {
        tool: 'h3c_apply_plan', arguments: { plan_json: 'x.json', dry_run: false }, confirm: 'REAL'
      })
      assert.equal(json.ok, true)
      assert.equal(calls.length, 2)
      assert.equal(calls[1].arguments.dry_run, false)
      assert.equal(calls[1].name, 'h3c_apply_plan')
      assert.ok(typeof calls[1].callId === 'string' && calls[1].callId !== '')
      assert.ok(calls[1].signal !== undefined, '应传 AbortSignal')
    })

    await check('面板：工具抛异常 -> 结构化失败（不 500、不崩）', async () => {
      const { status, json } = await send(handler, 'POST', '/call', { tool: 'h3c_boom', arguments: {} })
      assert.equal(status, 200)
      assert.equal(json.ok, false)
      assert.match(json.error, /炸了/)
    })

    await check('面板：POST 无 JSON Content-Type 被拒（跨站表单打不进来）', async () => {
      const res = makeRes()
      await handler(makeReq('POST', '/h3clab/api/call', 'tool=h3c_devices',
        { host: '127.0.0.1:57701' }), res)
      assert.equal(res.status, 415)
      assert.match(JSON.parse(res.body).error, /application\/json/)
    })

    await check('面板：跨站 Origin 被拒（CSRF 防线，POST 与 GET 都拒）', async () => {
      const before = calls.length
      const result = await send(handler, 'POST', '/call', { tool: 'h3c_devices', arguments: {} }, {
        'content-type': 'application/json',
        host: '127.0.0.1:57701',
        origin: 'https://evil.example'
      })
      assert.equal(result.status, 403)
      assert.match(result.json.error, /跨站/)
      assert.equal(calls.length, before, '跨站请求不该真的执行工具')

      const getResult = await send(handler, 'GET', '/state', undefined, {
        host: '127.0.0.1:57701',
        origin: 'https://evil.example'
      })
      assert.equal(getResult.status, 403)
    })

    await check('面板：同源 Origin + JSON 正常放行（面板自己还能用）', async () => {
      const before = calls.length
      const result = await send(handler, 'POST', '/call', { tool: 'h3c_devices', arguments: { ports: [30001] } })
      assert.equal(result.status, 200)
      assert.equal(result.json.ok, true)
      assert.equal(calls.length, before + 1)
    })

    await check('面板：POST /settings 写覆盖并回执“已重启”', async () => {
      const { json } = await send(handler, 'POST', '/settings', {
        settings: { netFile: 'D:/lab/x.net', ports: [30001, 30002] }
      })
      assert.equal(json.ok, true)
      assert.equal(json.settings.netFile, 'D:/lab/x.net')
      assert.match(json.note, /重启/)
      const written = JSON.parse(readFileSync(settingsPath, 'utf8'))
      assert.equal(written.netFile, 'D:/lab/x.net')
      assert.deepEqual(written.ports, [30001, 30002])
    })

    await check('面板：POST /settings 拒绝非对象 settings', async () => {
      const { status, json } = await send(handler, 'POST', '/settings', { settings: [1, 2] })
      assert.equal(status, 400)
      assert.match(json.error, /settings 必须是一个对象/)
    })

    await check('面板：POST /call 非法 JSON 被拒', async () => {
      const res = makeRes()
      await handler(makeReq('POST', '/h3clab/api/call', 'not json',
        { 'content-type': 'application/json', host: '127.0.0.1:57701' }), res)
      assert.equal(res.status, 400)
      assert.match(JSON.parse(res.body).error, /不是合法 JSON/)
    })

    await check('面板：未知路由 404', async () => {
      const { status, json } = await send(handler, 'GET', '/nope')
      assert.equal(status, 404)
      assert.match(json.error, /未知的面板路由/)
    })

    await check('面板：resultText 对多种结果形状都容错', async () => {
      assert.equal(resultText({ value: { text: 'A' } }), 'A')
      assert.equal(resultText({ content: [{ type: 'text', text: 'B' }, { type: 'image' }] }), 'B')
      assert.equal(resultText('C'), 'C')
      assert.equal(resultText(null), '')
      assert.equal(resultText(undefined), '')
    })
  }
  finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
