/**
 * 客户端半边（`lib/client.js`）的离线测试。
 *
 * 浏览器 bundle 的真实运行环境（ModuleLoader + React 基线模块）在 Node 里没有，
 * 所以这里给一个**假的 ModuleLoader 和一个假的 React**（实现 useState/useEffect/
 * useMemo/useCallback），把 bundle 跑起来并渲染面板树。
 *
 * 能验证的：外壳格式与 id、导出契约（inject/apply）、注册到哪个 slot、
 * 5 个页签能否渲染、点击切页、以及设备页挂载时真的去 fetch 了 host 路由。
 * 不能验证的：真实 React 渲染与真实 Slot 挂载（那需要重启 DSH 看真身）。
 */
import assert from 'node:assert/strict'

/** factory 的返回值，跨 check 传递。 */
let clientExports = null

/**
 * 极简 React 替身：只实现面板用到的那几个 hook。
 *
 * hook 状态**按组件分桶**（像一个极简的 fiber）：否则切换页签后面板形状变了，
 * 全局下标会串到别的组件的值上（第一版就踩了这个，`confirmText` 拿到了对象）。
 */
function createFakeReact() {
  const stores = new WeakMap()
  const effects = []
  let current = null
  let cursor = 0

  function bucket() {
    const store = stores.get(current)
    if (store !== undefined)
      return store
    const created = []
    stores.set(current, created)
    return created
  }

  return {
    createElement(type, props, ...children) {
      // 真 React 会把 children 同时塞进 props.children —— 不这么做，
      // 所有形如 function Button(props) { return h('button', ..., props.children) }
      // 的包装组件都会渲染成空（第一版就踩了这个）。
      const flat = children.flat(Infinity)
      return { type, props: { ...(props ?? {}), children: flat }, children: flat }
    },
    useState(initial) {
      const store = bucket()
      const index = cursor++
      if (!(index in store))
        store[index] = typeof initial === 'function' ? initial() : initial
      return [store[index], (next) => {
        store[index] = typeof next === 'function' ? next(store[index]) : next
      }]
    },
    useEffect(fn) {
      effects.push(fn)
    },
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
    useRef(initial) {
      const store = bucket()
      const index = cursor++
      if (!(index in store))
        store[index] = { current: initial }
      return store[index]
    },
    Fragment: Symbol('Fragment'),
    __reset() {
      effects.length = 0
    },
    __enter(component) {
      current = component
      cursor = 0
    },
    __effects: effects
  }
}

/** 渲染一次（含 effect 提交），把函数组件展开成普通元素树。 */
function render(component, React) {
  React.__reset()
  const tree = expandTree({ type: component, props: {}, children: [] }, React, 0)
  for (const fn of [...React.__effects])
    fn()
  return tree
}

/** 假 React 不渲染函数组件，这里手动展开（层级上限兜底防死循环）。 */
function expandTree(node, React, depth) {
  if (node === null || node === undefined || typeof node !== 'object')
    return node
  if (Array.isArray(node))
    return node.map(item => expandTree(item, React, depth))
  if (typeof node.type === 'function') {
    if (depth > 30)
      throw new Error('组件展开层数过深（可能是渲染死循环）')
    React.__enter(node.type)
    return expandTree(node.type(node.props ?? {}), React, depth + 1)
  }
  return { ...node, children: expandTree(node.children, React, depth) }
}

/** 把元素树里的文本拼起来，便于断言。 */
function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean')
    return ''
  if (typeof node === 'string' || typeof node === 'number')
    return String(node)
  if (Array.isArray(node))
    return node.map(textOf).join(' ')
  if (typeof node === 'object' && 'children' in node)
    return textOf(node.children)
  return ''
}

/** 深度优先找出第一个满足条件的元素。 */
function findElement(node, predicate) {
  if (node === null || typeof node !== 'object')
    return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findElement(item, predicate)
      if (hit !== null)
        return hit
    }
    return null
  }
  if (predicate(node))
    return node
  return findElement(node.children ?? null, predicate)
}

/** 按可见文本找按钮/可点击元素。 */
function findByText(node, text) {
  return findElement(node, item => typeof item.type === 'string'
    && item.props !== null && typeof item.props === 'object'
    && typeof item.props.onClick === 'function'
    && textOf(item) === text)
}

const settle = () => new Promise(resolvePromise => setTimeout(resolvePromise, 30))

/**
 * 跑全部客户端半边测试。
 * @param {(name: string, body: () => Promise<void>|void) => Promise<void>} check 断言记录器。
 * @param {string} clientBundlePath lib/client.js 的绝对路径。
 */
export async function runPanelClientTests(check, clientBundlePath) {
  // bundle 是"浏览器脚本"：顶层直接写 window.__ModuleLoader__，先把它挂出来。
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: definition => loaded.push(definition) } }

  const originalFetch = globalThis.fetch
  const fetchCalls = []
  // 实时面板用 setInterval 轮询。假 React 不跑 effect cleanup，真定时器会把
  // Node 事件循环一直吊住（测试进程不退出）——换成立即返回句柄的桩。
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init })
    return {
      status: 200,
      async json() {
        if (String(url).includes('/activity')) {
          return {
            ok: true,
            activity: [
              { ts: '2026-10-11 10:40:00', kind: 'call', tool: 'hcl_run_command', args: '{"port":30008}' },
              { ts: '2026-10-11 10:40:02', kind: 'done', tool: 'hcl_run_command', seconds: 2.4, chars: 120, head: '端口 30008 $ display clock' },
              { ts: '2026-10-11 10:40:05', kind: 'error', tool: 'hcl_apply_plan', error: '超时' }
            ],
            evidence: { file: '20261011-104000 / SW1.txt', lines: ['### SW1', '$ display clock', '% Unrecognized command'] }
          }
        }
        if (String(url).includes('/live')) {
          return {
            ok: true,
            now: Date.UTC(2026, 9, 17, 22, 50, 0),
            devices: [
              {
                file: 'live-R1.txt', name: 'R1', port: 30010, mode: '下发',
                total: 142, doneCount: 37, running: true, finished: false, ageMs: 120,
                current: 'interface GigabitEthernet 0/2',
                tail: ['[R1-GigabitEthernet0/2]']
              },
              {
                file: 'live-HX.txt', name: 'HX', port: 30002, mode: '下发 + save force',
                total: 256, doneCount: 256, running: false, finished: true, ageMs: 64000,
                current: 'save force',
                tail: ['Saved the current configuration.']
              }
            ]
          }
        }
        if (String(url).includes('/call')) {
          return {
            ok: true,
            tool: 'h3c_devices',
            ms: 7,
            text: '30001  H3C  S6850  UP\n30006  H3C  S6850  UP\n\n合计 2 台可达 / 探测 2 个端口（30001-30006）\n端口来源：配置项 ports'
          }
        }
        return { ok: true, tools: ['h3c_devices'], config: {}, settings: {}, settingsPath: 'x', serverConfigPath: 'y' }
      }
    }
  }

  try {
    await import(clientBundlePath)
    await settle()

    await check('客户端：bundle 通过 window.__ModuleLoader__.load 注册，且 id 等于包名', async () => {
      assert.equal(loaded.length, 1, `期望注册 1 次，实到 ${loaded.length}`)
      assert.equal(loaded[0].id, 'dsh-h3clab')
      assert.equal(typeof loaded[0].factory, 'function')
    })

    const React = createFakeReact()

    await check('客户端：factory 只 require 基线模块（react）', async () => {
      const required = []
      clientExports = loaded[0].factory((spec) => {
        required.push(spec)
        if (spec === 'react')
          return React
        throw new Error(`bundle 不应 require 非基线模块：${spec}`)
      })
      assert.deepEqual(required, ['react'])
    })

    await check('客户端：导出契约与 host 半边同形（inject + apply）', async () => {
      assert.deepEqual(clientExports.inject, ['slots'])
      assert.equal(typeof clientExports.apply, 'function')
      assert.equal(typeof clientExports.Panel, 'function')
    })

    let injectKeys = []
    const registrations = new Map()
    await check('客户端：apply 注册三个座位（设置页 + 侧边栏图标 + 中央面板）', async () => {
      clientExports.apply({
        slots: {
          inject(key, callback) {
            injectKeys.push(key)
            callback()
            return () => {}
          },
          register(options, Component) {
            registrations.set(options.name, { options, Component })
            return () => {}
          }
        }
      })
      assert.deepEqual(injectKeys, ['settings.section', 'sidebar.panellist', 'main'],
        '三个座位都要注入')

      const settings = registrations.get('settings.section')
      assert.ok(settings !== undefined, 'settings.section 没注册')
      assert.equal(settings.options.id, 'h3clab')
      assert.equal(typeof settings.Component, 'function', '第二个参数必须是 React 组件')
      assert.equal(settings.options.label(), 'H3CLab')
      assert.equal(typeof settings.options.order, 'number')

      // 侧边栏图标：DSH 的 sidebar.panellist 是 list slot，靠 id 标识
      const bar = registrations.get('sidebar.panellist')
      assert.ok(bar !== undefined, 'sidebar.panellist 没注册 —— 侧边栏里看不到图标')
      assert.equal(bar.options.id, 'h3clab')
      assert.equal(typeof bar.Component, 'function', '图标必须是组件')
      assert.equal(bar.options.label(), 'H3CLab 实时操作')

      // 中央面板：main 是 keyed slot，key 必须等于侧边栏条目 id，
      // 否则点图标打不开（官方对 main 的说明：selected by sidebar entry id）
      const main = registrations.get('main')
      assert.ok(main !== undefined, 'main 没注册 —— 点图标后没有面板')
      assert.equal(main.options.key, 'h3clab', 'main.key 必须等于 sidebar.panellist.id')
      assert.equal(typeof main.Component, 'function')
    })

    const settingsPanel = () => registrations.get('settings.section').Component

    let tree = null
    await check('客户端：面板能渲染出标题与 5 个页签', async () => {
      tree = render(settingsPanel(), React)
      const text = textOf(tree)
      for (const label of ['H3CLab', '设备', '链路', '计划下发', '记忆库', '配置'])
        assert.ok(text.includes(label), `面板文本里缺少「${label}」`)
    })

    await check('客户端：设备页挂载时就去 fetch 面板 API（走 host 代理）', async () => {
      await settle()
      const call = fetchCalls.find(item => String(item.url).includes('/call'))
      assert.ok(call !== undefined, `没有发出 /call 请求；实到 ${JSON.stringify(fetchCalls.map(item => item.url))}`)
      const body = JSON.parse(call.init.body)
      assert.equal(body.tool, 'h3c_devices')
      assert.equal(call.init.credentials, 'same-origin')
      assert.equal(call.init.method, 'POST')
    })

    await check('客户端：拿到结果后渲染成设备表（端口/主机名/型号/状态）', async () => {
      tree = render(settingsPanel(), React)
      const text = textOf(tree)
      assert.ok(text.includes('30001'), `表格里应出现端口 30001：${text.slice(0, 300)}`)
      assert.ok(text.includes('S6850'), '表格里应出现型号')
      assert.ok(text.includes('2 / 2 台可达'), `应显示可达合计：${text.slice(0, 300)}`)
      assert.ok(text.includes('端口来源'), '应显示端口来源')
    })

    await check('客户端：点击页签能切到别的面板', async () => {
      const tab = findByText(tree, '配置')
      assert.ok(tab !== null, '找不到「配置」页签')
      tab.props.onClick()
      // 配置页的初始 state 来自异步的 /state，要等它回来再渲染一次
      render(settingsPanel(), React)
      await settle()
      const next = render(settingsPanel(), React)
      const text = textOf(next)
      assert.ok(text.includes('netFile'), `配置页应出现 netFile 字段：${text.slice(0, 400)}`)
      assert.ok(text.includes('保存并生效'), '配置页应有保存按钮')
    })

    await check('客户端：计划页要求先预演、真下发需手输 REAL', async () => {
      const tab = findByText(tree, '计划下发')
      assert.ok(tab !== null, '找不到「计划下发」页签')
      tab.props.onClick()
      const next = render(settingsPanel(), React)
      const text = textOf(next)
      assert.ok(text.includes('预演'), '计划页应有预演按钮')
      assert.ok(text.includes('REAL'), '计划页应要求手输 REAL 才允许真下发')
      assert.ok(text.includes('计划文件是') && text.includes('路径'), '计划页应说明 plan_json 是路径')
    })

    await check('客户端：实验看板（可视化）挂载就去拉 /activity，流水折叠在底部', async () => {
      fetchCalls.length = 0
      const live = registrations.get('main').Component
      render(live, React)
      await settle()
      const text = textOf(render(live, React))
      // 看板主体：标题 + 阶段 + 需求矩阵 + 网络分层 + 平台限制
      assert.ok(text.includes('A 组网络'), `看板应有当前实验的标题：${text.slice(0, 200)}`)
      assert.ok(text.includes('拓扑与设备') && text.includes('二层：VLAN10 三角'), '看板应列出当前实验的建设阶段')
      assert.ok(text.includes('需求 (') && text.includes('网络分层') && text.includes('限制 ('), '看板应有需求/分层/限制的页签')
      assert.ok(text.includes('建设阶段'), '看板应有建设阶段页签')
      assert.ok(text.includes('A 组网络'), '看板标题应来自当前实验的声明文件')
      assert.ok(text.includes('工具调用'), '底部实时条应显示工具调用数')
      // 原始流水默认收起（页面先给结论，细节按需展开）
      assert.ok(!text.includes('操作流水（每次工具调用）'), '原始流水默认应收起')
      const call = fetchCalls.find(item => String(item.url).includes('/activity'))
      assert.ok(call !== undefined, '看板没有请求 /activity')

      // 点「展开原始流水」后，应能看回原来的工具调用与设备回显
      const toggle = findByText(render(live, React), '展开原始流水 ↑')
      assert.ok(toggle !== null, '应有关闭/展开原始流水的按钮')
      toggle.props.onClick()
      const expanded = textOf(render(live, React))
      assert.ok(expanded.includes('操作流水（每次工具调用）'), '展开后应显示流水标题')
      assert.ok(expanded.includes('hcl_run_command'), '应显示工具名')
      assert.ok(expanded.includes('display clock'), '应显示设备回显内容')
      assert.ok(expanded.includes('Unrecognized'), '应显示报错行')
    })

    await check('客户端：实时操作台显示当前设备/当前命令，并发时可按设备切换', async () => {
      const live = registrations.get('main').Component
      render(live, React)
      await settle()
      const text = textOf(render(live, React))
      assert.ok(text.includes('实时操作台'), '应有实时操作台')
      assert.ok(text.includes('正在下发'), '运行中的设备要有状态标记')
      assert.ok(text.includes('interface GigabitEthernet 0/2'), '应显示当前正在执行的命令')
      assert.ok(text.includes('第 37/142 条'), '应显示第几条/共几条')
      assert.ok(text.includes('跟随最新'), '多台并发时应给设备选择器')
      assert.ok(text.includes('30010') && text.includes('30002'), '选择器里要有每台设备的端口')

      // 点 HX 的 chip：应切换到那台设备，并显示它的最后一条命令
      // 交付物按钮：面板上必须能一键生成「配置 + 注释 + 报告」
      assert.ok(textOf(render(live, React)).includes('生成交付物'), '页脚应有「生成交付物」按钮')

      // 左侧阶段导航：点第 1 个阶段，右侧详情应变成它的标题（同一个标题在导航里出现两次）
      const railBtn = findElement(render(live, React), item => item.type === 'button'
        && item.props !== null && typeof item.props === 'object'
        && typeof item.props.onClick === 'function'
        && textOf(item).includes('拓扑与设备'))
      assert.ok(railBtn !== null, '左侧应能点阶段')
      railBtn.props.onClick()
      const afterStep = textOf(render(live, React))
      assert.ok(afterStep.includes('确认 10 台设备都起来'), '切到第 1 个阶段后，详情应显示它的目标')

      const chip = findElement(render(live, React), item => typeof item.type === 'string'
        && item.props !== null && typeof item.props === 'object'
        && typeof item.props.onClick === 'function'
        && textOf(item).includes('HX'))
      assert.ok(chip !== null, '应能点选 HX 这台设备')
      chip.props.onClick()
      const after = textOf(render(live, React))
      assert.ok(after.includes('save force'), '切到 HX 后应显示它的最后一条命令')
    })

    await check('客户端：看板四个页签都能切换并渲染（阶段/需求/分层/限制）', async () => {
      const live = registrations.get('main').Component
      render(live, React)
      await settle()
      const tabButton = prefix => findElement(render(live, React), item => item.type === 'button'
        && item.props !== null && typeof item.props === 'object'
        && typeof item.props.onClick === 'function'
        && textOf(item).startsWith(prefix))

      assert.ok(textOf(render(live, React)).includes('建设阶段'), '默认应停在阶段页')

      const reqsBtn = tabButton('需求')
      assert.ok(reqsBtn !== null, '应有「需求」页签')
      reqsBtn.props.onClick()
      const reqsText = textOf(render(live, React))
      assert.ok(reqsText.includes('二层动态聚合') || reqsText.includes('OSPF'), '需求页应列出需求条目')

      const archBtn = tabButton('网络分层')
      assert.ok(archBtn !== null, '应有「网络分层」页签')
      archBtn.props.onClick()
      const archText = textOf(render(live, React))
      assert.ok(archText.includes('接入层') || archText.includes('核心'), '分层页应显示分层')

      const limitsBtn = tabButton('限制')
      assert.ok(limitsBtn !== null, '应有「限制」页签')
      limitsBtn.props.onClick()
      const limitsText = textOf(render(live, React))
      assert.ok(limitsText.includes('纯二层') || limitsText.includes('限制'), '限制页应显示限制条目')
    })

    await check('客户端：不直接调设备（只跟 /h3clab/api 说话）', async () => {
      for (const call of fetchCalls)
        assert.ok(String(call.url).startsWith('/h3clab/api'), `越权请求：${call.url}`)
    })
  }
  finally {
    globalThis.fetch = originalFetch
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    delete globalThis.window
  }
}
