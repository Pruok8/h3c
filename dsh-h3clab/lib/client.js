/**
 * dsh-h3clab —— 客户端半边（浏览器里跑的 H3CLab 设置面板）。
 *
 * 外壳格式：官方 client bundle 唯一合法的形状是 lazy-CJS + ModuleLoader 注册
 * （`window.__ModuleLoader__.load({ id, factory })`，id 必须等于包名）。
 * `factory` 里只能 `require(spec)`；`react` / `react-dom` / `cordis` /
 * `@deepseek-ai/dsh-client-ui-slots` / `@deepseek-ai/dsh-client-ui-primitives`
 * 是宿主静态模块表里的基线模块，免声明即可 require。
 *
 * 导出约定与 host 半边一样：`export const inject` + `export function apply(ctx)`，
 * 只不过跑在浏览器里的 cordis Context 上。这里用 CJS 对应写法（exports.apply /
 * exports.inject），因为产物必须是 lazy-CJS。
 *
 * 面板不做任何设备访问：所有动作都 POST 到 host 的 `/h3clab/api/call`，
 * 由 host 用 ctx.tools.execute 去跑 h3c_* 工具（客户端 ctx 上没有 tools 服务）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-h3clab',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement

    /** 面板 API 前缀，必须与 host 侧 lib/panel.js 的 PANEL_ROUTE 一致。 */
    const API = '/h3clab/api'

    // ------------------------------------------------------------------
    // 与 host 通信
    // ------------------------------------------------------------------

    /** 统一的 fetch 包装：同源请求，带会话 Cookie，失败也返回结构化结果。 */
    async function api(path, init) {
      try {
        const response = await fetch(`${API}${path}`, {
          credentials: 'same-origin',
          headers: init !== undefined && init.body !== undefined
            ? { 'content-type': 'application/json' }
            : undefined,
          ...init
        })
        const payload = await response.json().catch(() => undefined)
        if (payload === undefined)
          return { ok: false, error: `HTTP ${response.status}：响应不是 JSON` }
        return payload
      }
      catch (error) {
        return { ok: false, error: `请求失败：${error?.message ?? String(error)}` }
      }
    }

    /** 调一个 h3c_* 工具。 */
    const callTool = (tool, args, extra) =>
      api('/call', { method: 'POST', body: JSON.stringify({ tool, arguments: args ?? {}, ...(extra ?? {}) }) })

    // ------------------------------------------------------------------
    // 样式：全部用主题令牌，浅色/深色都跟着走
    // ------------------------------------------------------------------

    const S = {
      wrap: { padding: '14px 16px', color: 'var(--dsw-alias-label-primary)', fontFamily: 'inherit', fontSize: '13px' },
      tabs: { display: 'flex', gap: '4px', borderBottom: '1px solid var(--dsw-alias-border-l1)', marginBottom: '12px', flexWrap: 'wrap' },
      tab: { padding: '6px 12px', cursor: 'pointer', border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', borderBottom: '2px solid transparent', fontSize: '13px' },
      tabActive: { color: 'var(--dsw-alias-brand-primary)', borderBottom: '2px solid var(--dsw-alias-brand-primary)' },
      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '10px' },
      field: { display: 'flex', flexDirection: 'column', gap: '3px', marginBottom: '8px' },
      label: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      input: { padding: '5px 8px', borderRadius: '5px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', fontSize: '12px', fontFamily: 'ui-monospace, Consolas, monospace' },
      button: { padding: '5px 12px', borderRadius: '5px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', fontSize: '12px' },
      buttonPrimary: { background: 'var(--dsw-alias-brand-primary)', borderColor: 'var(--dsw-alias-brand-primary)', color: '#fff' },
      buttonDanger: { background: 'var(--dsw-alias-state-error-primary)', borderColor: 'var(--dsw-alias-state-error-primary)', color: '#fff' },
      pre: { margin: 0, padding: '10px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1)', overflow: 'auto', maxHeight: '420px', fontSize: '12px', lineHeight: '1.5', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'ui-monospace, Consolas, monospace' },
      hint: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '10px', lineHeight: '1.6' },
      th: { textAlign: 'left', padding: '5px 10px', borderBottom: '1px solid var(--dsw-alias-border-l1)', color: 'var(--dsw-alias-label-secondary)', fontWeight: 'normal', fontSize: '12px' },
      td: { padding: '5px 10px', borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: '12px', fontFamily: 'ui-monospace, Consolas, monospace' },
      ok: { color: 'var(--dsw-alias-state-success-primary)' },
      bad: { color: 'var(--dsw-alias-state-error-primary)' },
      warn: { color: 'var(--dsw-alias-state-warn-primary)' },
      chip: { padding: '1px 7px', borderRadius: '10px', border: '1px solid var(--dsw-alias-border-l2)', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }
    }

    // ------------------------------------------------------------------
    // 小部件
    // ------------------------------------------------------------------

    function Button(props) {
      const style = { ...S.button, ...(props.variant === 'primary' ? S.buttonPrimary : {}), ...(props.variant === 'danger' ? S.buttonDanger : {}), ...(props.disabled ? { opacity: 0.5, cursor: 'default' } : {}), ...(props.style ?? {}) }
      return h('button', { type: 'button', style, disabled: props.disabled, onClick: props.onClick, title: props.title }, props.children)
    }

    function Field(props) {
      return h('label', { style: { ...S.field, ...(props.style ?? {}) } },
        h('span', { style: S.label }, props.label),
        props.children)
    }

    function TextInput(props) {
      return h('input', {
        style: { ...S.input, ...(props.style ?? {}) },
        value: props.value,
        placeholder: props.placeholder,
        spellCheck: false,
        onChange: event => props.onChange(event.target.value)
      })
    }

    function Check(props) {
      return h('label', { style: { ...S.row, marginBottom: 0, fontSize: '12px', cursor: 'pointer' } },
        h('input', { type: 'checkbox', checked: Boolean(props.checked), onChange: event => props.onChange(event.target.checked) }),
        h('span', null, props.label))
    }

    /** 结果区：成功显示文本，失败显示错误原因。 */
    function Output(props) {
      const result = props.result
      if (result === null || result === undefined)
        return null
      if (result.ok === false)
        return h('div', null,
          h('div', { style: { ...S.warn, marginBottom: '6px' } }, `❌ ${result.error ?? '调用失败'}`),
          result.text ? h('pre', { style: S.pre }, result.text) : null)
      return h('div', null,
        h('div', { style: { ...S.label, marginBottom: '6px' } },
          `✅ ${result.tool} 用时 ${result.ms ?? '?'} ms`),
        h('pre', { style: S.pre }, result.text ?? ''))
    }

    /** 通用「跑一次工具」状态机。 */
    function useToolCall() {
      const [busy, setBusy] = React.useState(false)
      const [result, setResult] = React.useState(null)
      const run = React.useCallback(async (tool, args, extra) => {
        setBusy(true)
        setResult({ ok: true, tool, text: '执行中…' })
        const payload = await callTool(tool, args, extra)
        setResult(payload)
        setBusy(false)
        return payload
      }, [])
      return { busy, result, run, clear: () => setResult(null) }
    }

    // ------------------------------------------------------------------
    // 面板 1：设备列表 + 可达状态
    // ------------------------------------------------------------------

    function DevicesPanel() {
      const [ports, setPorts] = React.useState('')
      const [model, setModel] = React.useState(false)
      const { busy, result, run } = useToolCall()

      const refresh = () => {
        const list = ports.split(/[\s,]+/).map(item => Number(item.trim())).filter(item => Number.isFinite(item) && item > 0)
        run('h3c_devices', { ...(list.length > 0 ? { ports: list } : {}), model })
      }
      React.useEffect(() => { refresh() }, [])

      const rows = React.useMemo(() => {
        if (result === null || result.ok !== true || typeof result.text !== 'string')
          return null
        const out = []
        for (const line of result.text.split('\n')) {
          const match = /^(\d{4,5})\s+(\S+)\s+(\S+)\s+(UP|DOWN|ADM)\s*$/.exec(line.trim())
          if (match !== null)
            out.push({ port: match[1], name: match[2], model: match[3], state: match[4] })
        }
        return out.length > 0 ? out : null
      }, [result])

      const summary = React.useMemo(() => {
        if (result === null || typeof result.text !== 'string')
          return null
        const match = /合计\s+(\d+)\s+台可达\s*\/\s*探测\s+(\d+)\s+个端口/.exec(result.text)
        const origin = /端口来源：(.+)/.exec(result.text)
        return {
          up: match === null ? null : Number(match[1]),
          total: match === null ? null : Number(match[2]),
          origin: origin === null ? null : origin[1].trim()
        }
      }, [result])

      return h('div', null,
        h('div', { style: S.row },
          h('span', { style: S.label }, '端口（留空 = 按配置/拓扑推导）'),
          h('input', { style: { ...S.input, width: '320px' }, value: ports, placeholder: '30001,30002 或留空', onChange: event => setPorts(event.target.value) }),
          h(Check, { label: '读型号（慢）', checked: model, onChange: setModel }),
          h(Button, { variant: 'primary', disabled: busy, onClick: refresh }, busy ? '探测中…' : '刷新')),
        summary !== null && summary.total !== null
          ? h('div', { style: { ...S.row, marginBottom: '8px' } },
              h('span', { style: summary.up > 0 ? S.ok : S.bad }, `${summary.up} / ${summary.total} 台可达`),
              summary.origin === null ? null : h('span', { style: S.label }, `端口来源：${summary.origin}`))
          : null,
        rows !== null
          ? h('table', { style: { width: '100%', borderCollapse: 'collapse', marginBottom: '10px' } },
              h('thead', null, h('tr', null,
                h('th', { style: S.th }, '端口'), h('th', { style: S.th }, '主机名'),
                h('th', { style: S.th }, '型号'), h('th', { style: S.th }, '状态'))),
              h('tbody', null, rows.map(row => h('tr', { key: row.port },
                h('td', { style: S.td }, row.port),
                h('td', { style: S.td }, row.name),
                h('td', { style: S.td }, row.model),
                h('td', { style: { ...S.td, ...(row.state === 'UP' ? S.ok : S.bad) } }, row.state)))))
          : null,
        h(Output, { result }))
    }

    // ------------------------------------------------------------------
    // 面板 2：链路状态表
    // ------------------------------------------------------------------

    const EMPTY_LINK = { port: '', intf: '', peer_port: '', peer_intf: '' }

    function LinksPanel() {
      const [links, setLinks] = React.useState([{ ...EMPTY_LINK }])
      const { busy, result, run } = useToolCall()

      const update = (index, key, value) => {
        setLinks(current => current.map((item, i) => (i === index ? { ...item, [key]: value } : item)))
      }
      const probe = () => {
        const payload = links
          .filter(item => item.port !== '' && item.intf !== '')
          .map(item => ({
            port: Number(item.port),
            intf: item.intf,
            ...(item.peer_port === '' ? {} : { peer_port: Number(item.peer_port) }),
            ...(item.peer_intf === '' ? {} : { peer_intf: item.peer_intf })
          }))
        if (payload.length === 0) {
          setLinks(current => current)
          run('h3c_link_watch', { links: [] })
          return
        }
        run('h3c_link_watch', { links: payload })
      }

      const rows = React.useMemo(() => {
        if (result === null || result.ok !== true || typeof result.text !== 'string')
          return null
        const out = []
        for (const line of result.text.split('\n')) {
          const match = /^(\S+)\s+(\S+)\s+本端\s+(\S+)\s+\|\s+对端\s+(.+?)\s+\[phy=(\S+)\s+proto=(\S+)\]$/.exec(line.trim())
          if (match !== null)
            out.push({ name: match[1], intf: match[2], local: match[3], peer: match[4], phy: match[5], proto: match[6] })
        }
        return out.length > 0 ? out : null
      }, [result])

      return h('div', null,
        h('div', { style: S.hint }, '填本端端口/接口，可选填对端。接口名用 Comware 写法（如 GE1/0/1）。'),
        links.map((item, index) => h('div', { key: index, style: S.row },
          h(TextInput, { style: { width: '90px' }, value: item.port, placeholder: '端口', onChange: value => update(index, 'port', value) }),
          h(TextInput, { style: { width: '110px' }, value: item.intf, placeholder: 'GE1/0/1', onChange: value => update(index, 'intf', value) }),
          h('span', { style: S.label }, '↔'),
          h(TextInput, { style: { width: '90px' }, value: item.peer_port, placeholder: '对端端口', onChange: value => update(index, 'peer_port', value) }),
          h(TextInput, { style: { width: '110px' }, value: item.peer_intf, placeholder: 'GE1/0/1', onChange: value => update(index, 'peer_intf', value) }),
          h(Button, { onClick: () => setLinks(current => current.filter((_item, i) => i !== index)) }, '删除'))),
        h('div', { style: S.row },
          h(Button, { onClick: () => setLinks(current => [...current, { ...EMPTY_LINK }]) }, '＋ 加一条'),
          h(Button, { variant: 'primary', disabled: busy, onClick: probe }, busy ? '探测中…' : '探测链路')),
        rows !== null
          ? h('table', { style: { width: '100%', borderCollapse: 'collapse', marginBottom: '10px' } },
              h('thead', null, h('tr', null,
                h('th', { style: S.th }, '本端'), h('th', { style: S.th }, '接口'),
                h('th', { style: S.th }, '本端状态'), h('th', { style: S.th }, '对端'),
                h('th', { style: S.th }, 'phy/proto'))),
              h('tbody', null, rows.map((row, index) => h('tr', { key: index },
                h('td', { style: S.td }, row.name),
                h('td', { style: S.td }, row.intf),
                h('td', { style: { ...S.td, ...(row.local === 'UP' ? S.ok : row.local === 'ADM' ? S.warn : S.bad) } }, row.local),
                h('td', { style: S.td }, row.peer),
                h('td', { style: S.td }, `${row.phy}/${row.proto}`)))))
          : null,
        h(Output, { result }))
    }

    // ------------------------------------------------------------------
    // 面板 3：计划预览 + 一键下发
    // ------------------------------------------------------------------

    function PlanPanel() {
      const [plan, setPlan] = React.useState('')
      const [only, setOnly] = React.useState('')
      const [save, setSave] = React.useState(false)
      const [confirmText, setConfirmText] = React.useState('')
      const { busy, result, run } = useToolCall()

      const args = () => ({
        plan_json: plan,
        ...(only.trim() === '' ? {} : { only: only.trim() }),
        save,
        dry_run: true
      })
      const preview = () => run('h3c_apply_plan', args())
      const push = () => run('h3c_apply_plan',
        { ...args(), dry_run: false },
        { confirm: 'REAL' })

      return h('div', null,
        h('div', { style: S.hint }, '计划文件是**路径**（不是内联 JSON）。先预演，确认无误后再真下发。'),
        h(Field, { label: '计划文件路径' },
          h(TextInput, { style: { width: '520px' }, value: plan, placeholder: 'D:\\...\\plan.json', onChange: setPlan })),
        h('div', { style: S.row },
          h(TextInput, { style: { width: '200px' }, value: only, placeholder: 'only（设备名，可选）', onChange: setOnly }),
          h(Check, { label: 'save force', checked: save, onChange: setSave }),
          h(Button, { variant: 'primary', disabled: busy || plan === '', onClick: preview }, busy ? '执行中…' : '预演（dry-run）')),
        h('div', { style: { ...S.row, borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: '10px', marginTop: '4px' } },
          h('span', { style: { ...S.label, color: 'var(--dsw-alias-state-error-primary)' } }, '真下发会改设备配置，需手输 REAL 解锁：'),
          h(TextInput, { style: { width: '120px' }, value: confirmText, placeholder: 'REAL', onChange: setConfirmText }),
          h(Button, {
            variant: 'danger',
            disabled: busy || plan === '' || confirmText.trim().toUpperCase() !== 'REAL',
            onClick: push
          }, '真下发')),
        h(Output, { result }))
    }

    // ------------------------------------------------------------------
    // 面板 4：记忆库搜索
    // ------------------------------------------------------------------

    function MemoryPanel() {
      const [keywords, setKeywords] = React.useState('')
      const [any, setAny] = React.useState(false)
      const [max, setMax] = React.useState('5')
      const { busy, result, run } = useToolCall()

      const search = () => {
        const list = keywords.split(/[\s,]+/).map(item => item.trim()).filter(Boolean)
        if (list.length === 0)
          return
        run('h3c_memory_search', { keywords: list, any, max: Number(max) || 5 })
      }

      return h('div', null,
        h('div', { style: S.hint }, '在 skill 的 cases.md / gotchas.md / aliases.md 里检索（带同义词扩展）。'),
        h('div', { style: S.row },
          h('input', {
            style: { ...S.input, width: '360px' },
            value: keywords,
            placeholder: '关键词，空格或逗号分隔',
            onChange: event => setKeywords(event.target.value),
            onKeyDown: event => { if (event.key === 'Enter') search() }
          }),
          h(Check, { label: '任一命中（any）', checked: any, onChange: setAny }),
          h(TextInput, { style: { width: '60px' }, value: max, placeholder: '5', onChange: setMax }),
          h(Button, { variant: 'primary', disabled: busy || keywords.trim() === '', onClick: search }, busy ? '搜索中…' : '搜索')),
        h(Output, { result }))
    }

    // ------------------------------------------------------------------
    // 面板 5：配置编辑
    // ------------------------------------------------------------------

    function ConfigPanel() {
      const [state, setState] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [message, setMessage] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      const load = React.useCallback(async () => {
        const payload = await api('/state')
        if (payload.ok !== true) {
          setMessage({ ok: false, text: payload.error ?? '读取失败' })
          return
        }
        setState(payload)
        setDraft({
          netFile: payload.config.netFile ?? '',
          ports: (payload.config.ports ?? []).join(','),
          devices: JSON.stringify(payload.config.devices ?? {}, null, 2),
          evidenceRoot: payload.config.evidenceRoot ?? '',
          referencesDir: payload.config.referencesDir ?? '',
          stateDir: payload.config.stateDir ?? ''
        })
      }, [])
      React.useEffect(() => { load() }, [load])

      const save = async () => {
        if (draft === null)
          return
        setBusy(true)
        let devices
        try {
          devices = draft.devices.trim() === '' ? {} : JSON.parse(draft.devices)
        }
        catch (error) {
          setMessage({ ok: false, text: `设备名映射不是合法 JSON：${error.message}` })
          setBusy(false)
          return
        }
        const ports = draft.ports.split(/[\s,]+/).map(item => Number(item.trim())).filter(item => Number.isFinite(item) && item > 0)
        const payload = await api('/settings', {
          method: 'POST',
          body: JSON.stringify({
            settings: {
              netFile: draft.netFile.trim(),
              ports,
              devices,
              evidenceRoot: draft.evidenceRoot.trim(),
              referencesDir: draft.referencesDir.trim(),
              stateDir: draft.stateDir.trim()
            }
          })
        })
        setBusy(false)
        if (payload.ok !== true) {
          setMessage({ ok: false, text: payload.error ?? '保存失败' })
          return
        }
        setState(current => ({ ...(current ?? {}), ...payload }))
        setMessage({ ok: true, text: payload.note ?? '已保存' })
      }

      const clearOverride = async () => {
        setBusy(true)
        const payload = await api('/settings', { method: 'POST', body: JSON.stringify({ settings: {} }) })
        setBusy(false)
        if (payload.ok !== true) {
          setMessage({ ok: false, text: payload.error ?? '清除失败' })
          return
        }
        setMessage({ ok: true, text: '已清除面板覆盖，回到 profile 的 cordis 配置。' })
        await load()
      }

      if (draft === null)
        return h('div', { style: S.wrap }, '读取配置中…')

      return h('div', null,
        h('div', { style: S.hint },
          '这里保存的是**面板覆盖**，优先级高于 profile 的 cordis.patch.yml。保存后会重写服务器配置并重启 python 子进程，下一次工具调用生效（不必重启 DSH）。'),
        h(Field, { label: 'netFile（HCL 拓扑 .net 绝对路径；留空则 h3c_topology 会报错）' },
          h(TextInput, { style: { width: '620px' }, value: draft.netFile, placeholder: 'D:\\NET\\...\\xxx.net', onChange: value => setDraft({ ...draft, netFile: value }) })),
        h(Field, { label: 'ports（逗号分隔；留空则从拓扑推导，再兜底 30001-30010）' },
          h(TextInput, { style: { width: '620px' }, value: draft.ports, placeholder: '30001,30002,...,30022', onChange: value => setDraft({ ...draft, ports: value }) })),
        h(Field, { label: 'devices（JSON：{"设备名": 端口}；按名寻址用）' },
          h('textarea', {
            style: { ...S.input, width: '620px', height: '90px' },
            value: draft.devices,
            spellCheck: false,
            onChange: event => setDraft({ ...draft, devices: event.target.value })
          })),
        h(Field, { label: 'evidenceRoot（证据目录）' },
          h(TextInput, { style: { width: '620px' }, value: draft.evidenceRoot, onChange: value => setDraft({ ...draft, evidenceRoot: value }) })),
        h(Field, { label: 'referencesDir（skill 记忆库 references 目录）' },
          h(TextInput, { style: { width: '620px' }, value: draft.referencesDir, onChange: value => setDraft({ ...draft, referencesDir: value }) })),
        h(Field, { label: 'stateDir（配置快照 / lab 状态文件目录）' },
          h(TextInput, { style: { width: '620px' }, value: draft.stateDir, onChange: value => setDraft({ ...draft, stateDir: value }) })),
        h('div', { style: S.row },
          h(Button, { variant: 'primary', disabled: busy, onClick: save }, busy ? '保存中…' : '保存并生效'),
          h(Button, { disabled: busy, onClick: clearOverride }, '清除面板覆盖'),
          h(Button, { disabled: busy, onClick: load }, '重新读取')),
        message !== null
          ? h('div', { style: { ...(message.ok ? S.ok : S.bad), margin: '8px 0', fontSize: '12px' } }, message.text)
          : null,
        state !== null
          ? h('div', { style: S.hint },
              h('div', null, `设置文件：${state.settingsPath ?? '-'}`),
              h('div', null, `服务器配置：${state.serverConfigPath ?? '-'}`),
              h('div', null, `可用工具（${(state.tools ?? []).length}）：${(state.tools ?? []).join(', ')}`),
              h('div', null, `当前覆盖键：${Object.keys(state.settings ?? {}).join(', ') || '（无）'}`))
          : null)
    }

    // ------------------------------------------------------------------
    // H3CLab 实验看板（可视化）：把一次实验的「阶段 → 证据 → 需求 → 限制」
    // 画成一页；原始操作流水收进底部折叠区，需要时再展开看逐条回显。
    // 数据是常量，改实验只改 LAB 这一处；页面本身只做展示，不做设备访问。
    // ------------------------------------------------------------------

    // 原始流水区（折叠面板里复用）
    const L = {
      grid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', alignItems: 'start' },
      col: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1)', overflow: 'hidden' },
      colHead: { padding: '7px 10px', borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', display: 'flex', gap: '8px', alignItems: 'center' },
      body: { maxHeight: '42vh', overflow: 'auto', padding: '8px 10px', fontSize: '12px', lineHeight: '1.55', fontFamily: 'ui-monospace, Consolas, monospace' },
      item: { padding: '3px 0', borderBottom: '1px dashed var(--dsw-alias-border-l1)', whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
      dim: { color: 'var(--dsw-alias-label-secondary)' },
      acc: { color: 'var(--dsw-alias-brand-primary)' }
    }

    const LAB = {
      title: 'hcl_a9c04a904105 · A 组网络',
      subtitle: '10 台设备 · 二层聚合 + 单区域 OSPF（简单版）',
      window: '2026-10-18 00:05 → 00:12',
      kpis: [
        { value: '10', label: '台设备', note: '全部 save force' },
        { value: '279', label: '条命令', note: '0 条报错' },
        { value: '7', label: '个 OSPF 邻居', note: '全部 Full' },
        { value: '5', label: '个阶段', note: '全部完成' },
        { value: '2', label: '项已知限制', note: '见底部' }
      ],
      steps: [
        {
          n: '01', title: '拓扑与设备', time: '00:05 – 00:06', state: 'done',
          goal: '确认 10 台设备都起来、控制台都在、都是出厂配置',
          bullets: [
            'SW1/SW2/SW3（S5820V2）+ R1/R2/R3/R4/R5（MSR36-20）+ SW4/SW5（S6850）',
            '控制台端口 = 30000 + device_id：SW3=30001、SW1=30002、SW2=30003、R1=30004、R2=30005、R3=30006、R4=30007、R5=30008、SW5=30009、SW4=30010',
            'GUI 启动后控制台是逐个建出来的（先 7 个、后 3 个），要等齐再下发'
          ],
          evidence: '10 个端口全 LISTENING · sysname 全是 H3C（出厂）',
          tags: ['10 台', 'HCL']
        },
        {
          n: '02', title: '二层：VLAN10 三角 + 聚合', time: '00:06 – 00:08', state: 'done',
          goal: 'SW1/SW2/SW3 组成无环二层，SW1↔SW2 走链路聚合',
          bullets: [
            '三台都是 trunk 放通 VLAN10：SW3↔SW1、SW3↔SW2、SW1↔SW2（两条）',
            'SW1/SW2 的 GE1/0/2 + GE1/0/3 做 LACP 动态聚合（BAGG1），成员口必须先把 trunk 属性配好再入组',
            'SW1 接 R1、SW2 接 R2 的端口是 access VLAN10；R1/R2 在同一个 /24 里'
          ],
          evidence: 'display link-aggregation verbose BAGG1 → GE1/0/2、GE1/0/3 都是 S(Selected)，对端 SystemID 一致',
          tags: ['SW1', 'SW2', 'SW3', 'LACP']
        },
        {
          n: '03', title: '三层互联与 Loopback', time: '00:06 – 00:09', state: 'done',
          goal: '把每段链路都配上 /30，每台设备有 10.255.0.x 的身份地址',
          bullets: [
            'R1-R2 10.0.12.0/30 · R1-SW5 10.0.15.0/30 · R2-R5 10.0.25.0/30',
            'R5-SW4 10.0.45.0/30 · SW5-R3 10.0.53.0/30 · SW5-R4 10.0.54.0/30',
            'SW4/SW5 用 Vlan-interface 做三层口（access 口接对端）',
            'Loopback0 = 10.255.0.<device_id>/32，并全部发布进 OSPF，方便按 10.255.0.x 点检'
          ],
          evidence: 'display ip interface brief → 各 Vlan/GE 口 up/up，地址与规划一致',
          tags: ['R1', 'R2', 'R5', 'SW4', 'SW5']
        },
        {
          n: '04', title: 'OSPF 打通（含一个坑）', time: '00:08 – 00:11', state: 'done',
          goal: '单区域 OSPF area 0，让 10.255.0.x 与所有 /30 互相可达',
          bullets: [
            'R1/R2/R3/R4/R5 + SW4/SW5 全部 area 0，network 各自直连网段 + Loopback',
            '踩坑：S6850 用 Vlan-interface 做 OSPF 广播网段时，邻居卡在 R1 侧 Init / SW5 侧 Waiting（但 ping 是通的）',
            '判据「能 ping 通 + 一端 Init + 一端 Waiting」= SVI 上收不到组播 hello',
            '解法：SW5 的 Vlan15/53/54 与 SW4 的 Vlan45 都加 ospf network-type p2p，同时把对端路由器侧也设 p2p，立刻 Full'
          ],
          evidence: 'SW5 → 3 个 Full 邻居（R1 10.0.15.1 / R3 10.0.53.2 / R4 10.0.54.2）· SW4 → R5 Full',
          tags: ['OSPF', 'p2p', 'S6850']
        },
        {
          n: '05', title: '验证与保存', time: '00:11 – 00:12', state: 'done',
          goal: '端到端点检 + 全部 save（重启不丢）',
          bullets: [
            'R1 → R4（10.0.54.2）0% 丢包；R1 → SW4（10.0.45.2）0% 丢包',
            'R2 → R3（10.255.0.6）0% 丢包；R1 → SW4 环回（10.255.0.10）0% 丢包',
            '10 台设备全部 save force（含中途改的 p2p 那 4 台）'
          ],
          evidence: '合计 279 条命令 0 报错 · 4 组 ping 全 0% 丢包',
          tags: ['verify', 'save']
        }
      ],
      reqs: [
        { no: 1, text: 'SW1↔SW2 二层动态聚合（双成员 Selected）', state: 'ok' },
        { no: 2, text: 'SW1/SW2/SW3 trunk 放通 VLAN10', state: 'ok' },
        { no: 3, text: 'SW1→R1、SW2→R2 的 access VLAN10', state: 'ok' },
        { no: 4, text: 'R1/R2 在同一 /24 二层域互通', state: 'ok' },
        { no: 5, text: '六段 /30 互联 + Loopback 全部 up', state: 'ok' },
        { no: 6, text: 'OSPF area0 邻居全部 Full', state: 'ok' },
        { no: 7, text: 'R1 能到 SW5 侧（R3/R4）与 SW4 侧（R5/SW4）', state: 'ok' },
        { no: 8, text: 'Loopback（10.255.0.x）可点检', state: 'ok' },
        { no: 9, text: '全部设备 save force', state: 'ok' },
        { no: 10, text: 'SW1/SW2/SW3 作为纯二层被路由域访问', state: 'part' }
      ],
      layers: [
        { name: '接入层（L2）', nodes: [
          { t: 'SW1', s: 'VLAN10 trunk · BAGG1' },
          { t: 'SW2', s: 'VLAN10 trunk · BAGG1' },
          { t: 'SW3', s: 'VLAN10 trunk（冗余三角）' }
        ] },
        { name: '汇聚/核心（L3）', nodes: [
          { t: 'R1', s: '10.0.10.1/24 · 10.255.0.4' },
          { t: 'R2', s: '10.0.10.2/24 · 10.255.0.5' }
        ] },
        { name: '分支 A（SW5）', nodes: [
          { t: 'SW5', s: 'Vlan15/53/54 · 10.255.0.9' },
          { t: 'R3', s: '10.0.53.2 · 10.255.0.6' },
          { t: 'R4', s: '10.0.54.2 · 10.255.0.7' }
        ] },
        { name: '分支 B（SW4）', nodes: [
          { t: 'R5', s: '10.0.25.2 · 10.255.0.8' },
          { t: 'SW4', s: 'Vlan45 · 10.255.0.10' }
        ] }
      ],
      limits: [
        { t: 'SW1/SW2/SW3 纯二层，Loopback 不可达', d: '这三台只做二层转发，没有 SVI 进 OSPF，所以从路由器 ping 10.255.0.2/3/1 会超时——属设计取舍（简单版）。要可达就给它们配 Vlan10 SVI 并加进 OSPF。' },
        { t: '这是“简单版”，没做防环细节', d: '未配 STP 根优先级/边缘端口、没做 BPDU 保护；VLAN10 三角靠 STP 阻塞冗余口，严格生产环境还要把 SW1 指定为根桥。' }
      ]
    }

    const V = {
      page: { ...S.wrap, maxWidth: '1120px' },
      hero: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '12px', padding: '14px 16px', background: 'var(--dsw-alias-bg-layer-1)', marginBottom: '12px' },
      heroTop: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' },
      heroTitle: { fontSize: '17px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      heroSub: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      kpis: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(118px, 1fr))', gap: '8px', marginTop: '12px' },
      kpi: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '9px', padding: '8px 10px', background: 'var(--dsw-alias-bg-layer-2)' },
      kpiV: { fontSize: '20px', fontWeight: 600, lineHeight: 1.15, color: 'var(--dsw-alias-label-primary)' },
      kpiL: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', marginTop: '2px' },
      kpiN: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', opacity: 0.75 },
      bar: { height: '6px', borderRadius: '3px', background: 'var(--dsw-alias-bg-layer-2)', overflow: 'hidden', marginTop: '12px', border: '1px solid var(--dsw-alias-border-l1)' },
      barFill: { height: '100%', width: '100%', background: 'var(--dsw-alias-state-success-primary)' },
      sec: { marginTop: '16px' },
      secHead: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '8px' },
      secTitle: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      tl: { display: 'flex', flexDirection: 'column', gap: '0' },
      step: { display: 'flex', gap: '10px' },
      rail: { width: '26px', display: 'flex', flexDirection: 'column', alignItems: 'center', flexShrink: 0 },
      dot: { width: '24px', height: '24px', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', fontWeight: 600, color: '#fff', flexShrink: 0 },
      line: { width: '2px', flex: 1, background: 'var(--dsw-alias-border-l1)', margin: '2px 0' },
      card: { flex: 1, border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1)', padding: '10px 12px', marginBottom: '10px' },
      cardTop: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      cardTitle: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      goal: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', margin: '4px 0 6px' },
      ul: { margin: 0, paddingLeft: '18px', fontSize: '12px', lineHeight: '1.72', color: 'var(--dsw-alias-label-primary)' },
      ev: { marginTop: '7px', padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2)', border: '1px dashed var(--dsw-alias-border-l1)', fontSize: '11.5px', lineHeight: '1.6', color: 'var(--dsw-alias-label-secondary)', fontFamily: 'ui-monospace, Consolas, monospace', wordBreak: 'break-word' },
      tag: { fontSize: '10.5px', padding: '0 6px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)' },
      grid2: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '8px' },
      req: { display: 'flex', gap: '8px', alignItems: 'flex-start', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', padding: '7px 9px', background: 'var(--dsw-alias-bg-layer-1)', fontSize: '12px' },
      reqNo: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', minWidth: '16px' },
      layerRow: { display: 'flex', gap: '10px', alignItems: 'stretch', marginBottom: '6px' },
      layerName: { width: '86px', flexShrink: 0, fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', paddingTop: '8px', textAlign: 'right' },
      layerNodes: { flex: 1, display: 'flex', gap: '6px', flexWrap: 'wrap' },
      node: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1)', padding: '6px 9px', minWidth: '150px' },
      nodeT: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      nodeS: { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)', marginTop: '1px' },
      arrow: { textAlign: 'center', color: 'var(--dsw-alias-border-l2)', fontSize: '12px', lineHeight: '12px', margin: '2px 0' },
      limit: { borderLeft: '3px solid var(--dsw-alias-state-warn-primary)', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', padding: '8px 11px', marginBottom: '7px' },
      limitT: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      limitD: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '1.65', marginTop: '2px' },
      live: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '9px', padding: '7px 10px', background: 'var(--dsw-alias-bg-layer-1)', marginTop: '14px', fontSize: '12px' },
      dotLive: { width: '7px', height: '7px', borderRadius: '50%', background: 'var(--dsw-alias-state-success-primary)', display: 'inline-block' },
      stage: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1)', padding: '7px 10px', marginTop: '0' },
      stageHead: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '5px' },
      pill: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11px', padding: '1px 8px', borderRadius: '9px', border: '1px solid var(--dsw-alias-border-l2)' },
      dot2: { width: '6px', height: '6px', borderRadius: '50%', display: 'inline-block', flexShrink: 0 },
      rateLabel: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
      rate: { fontSize: '11px', padding: '2px 7px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
      rateActive: { borderColor: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-brand-primary)', background: 'var(--dsw-alias-bg-layer-2)' },
      chips: { display: 'flex', gap: '5px', flexWrap: 'nowrap', overflowX: 'auto', marginBottom: '5px', paddingBottom: '2px' },
      chipBtn: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '11.5px', padding: '3px 9px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' },
      chipBtnActive: { borderColor: 'var(--dsw-alias-brand-primary)', boxShadow: 'inset 0 0 0 1px var(--dsw-alias-brand-primary)' },
      chipMeta: { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)', fontFamily: 'ui-monospace, Consolas, monospace' },
      stageMain: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      devName: { fontSize: '15px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      age: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
      progress: { height: '4px', borderRadius: '2px', background: 'var(--dsw-alias-bg-layer-2)', overflow: 'hidden', margin: '6px 0 2px' },
      progressFill: { height: '100%', background: 'var(--dsw-alias-brand-primary)' },
      cmdLabel: { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)', margin: '4px 0 2px' },
      cmd: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '13px', fontWeight: 600, padding: '6px 10px', borderLeft: '3px solid var(--dsw-alias-brand-primary)', background: 'var(--dsw-alias-bg-layer-2)', borderRadius: '4px', wordBreak: 'break-all' },
      term: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '11.5px', lineHeight: '1.55', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '6px', padding: '5px 9px', maxHeight: '46px', overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
      empty: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', padding: '10px 2px' }
    }

    /** 面板构建标记：出问题时先看页面上这一串，确认浏览器加载的是新 bundle。 */
    const PANEL_BUILD = '0.11.2 · deliver-docx'

    /**
     * 把「运行日志」翻成看板结构（自动模式）。
     * server.py 每次真实下发/验收都会往 `board-events.jsonl` 记一条结构化事件，
     * 这里直接长成阶段卡片 —— 不需要任何人手写。
     */
    function boardFromEvents(derived) {
      if (!derived || ((derived.applies ?? 0) === 0 && (derived.verifies ?? 0) === 0)) return null
      const steps = []
      for (const ph of derived.phases ?? []) {
        const planName = String(ph.plan ?? '').split(/[\\/]/).pop() || '下发计划'
        steps.push({
          n: String(steps.length + 1).padStart(2, '0'),
          title: `下发 ${planName}`,
          time: String(ph.ts ?? '').slice(11, 16),
          state: (ph.errors ?? 0) === 0 ? 'done' : 'part',
          goal: `${ph.devices} 台设备 · ${ph.commands} 条命令${ph.save === true ? ' · save force' : ''}`,
          bullets: [
            `设备：${(ph.deviceNames ?? []).join('、') || '—'}`,
            `命令 ${ph.commands} 条，报错 ${ph.errors} 处${ph.save === true ? '，已保存' : ''}`,
            ph.evidence === null || ph.evidence === undefined ? '证据：—' : `证据：${ph.evidence}`
          ],
          evidence: `日志记录时间 ${ph.ts}`,
          tags: (ph.deviceNames ?? []).slice(0, 4)
        })
      }
      for (const v of derived.verifyPhases ?? []) {
        const name = String(v.checklist ?? '').split(/[\\/]/).pop() || '清单'
        steps.push({
          n: String(steps.length + 1).padStart(2, '0'),
          title: `验收 ${name}`,
          time: String(v.ts ?? '').slice(11, 16),
          state: (v.failed ?? 0) === 0 ? 'done' : 'part',
          goal: `${v.total} 项断言`,
          bullets: [`PASS ${v.passed}，FAIL ${v.failed}，未判定 ${v.undecided}`],
          evidence: `日志记录时间 ${v.ts}`,
          tags: ['verify']
        })
      }
      return steps.length > 0 ? steps : null
    }

    /** 自动指标（全部来自运行日志，实时变）。 */
    function kpisFromEvents(d) {
      const lv = d.lastVerify
      return [
        { value: String(d.devices ?? 0), label: '台设备', note: '按控制台端口去重' },
        { value: String(d.commands ?? 0), label: '条命令', note: `${d.errors ?? 0} 处报错` },
        { value: String(d.applies ?? 0), label: '次真实下发', note: `${d.dryRuns ?? 0} 次预演` },
        { value: String(d.verifies ?? 0), label: '次验收', note: lv ? `最近 PASS ${lv.passed} / FAIL ${lv.failed}` : '还没跑验收' },
        { value: String(d.savedDevices ?? 0), label: '台已保存', note: 'save force' }
      ]
    }

    /**
     * 看板数据源优先级：
     *   1) lab-board.json（人工声明：标题/需求/分层/限制这些日志推不出来的语义）
     *   2) board-events.jsonl（运行日志自动长出的阶段与指标）—— 完全不用手写
     *   3) 内置 LAB（连日志都没有时的示例）
     */
    function buildBoard(data) {
      const authored = data?.authored ?? null
      const derived = data?.derived ?? null
      const autoSteps = boardFromEvents(derived)
      if (authored !== null && Array.isArray(authored.steps) && authored.steps.length > 0) {
        return {
          ...authored,
          source: 'lab-board.json（声明）+ 运行日志指标',
          kpis: Array.isArray(authored.kpis) && authored.kpis.length > 0
            ? authored.kpis
            : (derived ? kpisFromEvents(derived) : LAB.kpis),
          reqs: Array.isArray(authored.reqs) ? authored.reqs : LAB.reqs,
          layers: Array.isArray(authored.layers) ? authored.layers : LAB.layers,
          limits: Array.isArray(authored.limits) ? authored.limits : LAB.limits
        }
      }
      if (autoSteps !== null) {
        return {
          title: LAB.title,
          subtitle: '（阶段与指标由运行日志自动生成，需求/限制等语义仍来自内置默认）',
          window: LAB.window,
          source: '运行日志自动生成',
          kpis: kpisFromEvents(derived),
          steps: autoSteps,
          reqs: [],
          layers: LAB.layers,
          limits: LAB.limits
        }
      }
      return { ...LAB, source: '内置默认（还没有运行记录）' }
    }

    /** 刷新节奏候选（ms）：0.1s 是默认值，本地回环足够快；也能调慢省资源。 */
    const RATE_CHOICES = [100, 300, 1000, 2000]

    /**
     * 实时操作台：正在操作哪台设备、正在执行哪条命令、设备最近回显。
     *
     * 数据来自 host 的 `/h3clab/api/live` —— 它读的是 server.py 逐条命令 flush 的
     * `live-<设备>.txt`（`$ <命令>` 在**执行前**写入），所以「当前命令」是真的当前。
     * 多台并发时按最近更新排序，点哪台看哪台（还有「跟随最新」）。
     */
    function LiveStage(p) {
      const list = p.devices ?? []
      const current = (p.sel !== null ? list.find(d => d.file === p.sel) : null) ?? list[0] ?? null
      const tailRef = React.useRef(null)
      const tailKey = current === null ? '' : `${current.file}:${(current.tail ?? []).length}:${current.running}`
      React.useEffect(() => {
        const el = tailRef.current
        if (el !== null) el.scrollTop = el.scrollHeight
      }, [tailKey])

      const running = list.filter(d => d.running === true).length
      const state = current === null ? 'idle' : current.running === true ? 'running' : current.finished === true ? 'done' : 'idle'
      const stateText = state === 'running' ? '正在下发' : state === 'done' ? '已完成' : current === null ? '空闲' : '最近一次'
      const stateColor = state === 'running'
        ? 'var(--dsw-alias-state-success-primary)'
        : state === 'done' ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)'
      const activeFile = current === null ? '' : current.file

      return h('div', { style: V.stage },
        h('div', { style: V.stageHead },
          h('div', { style: V.secTitle }, '实时操作台'),
          h('span', { style: { ...V.pill, color: stateColor, borderColor: stateColor } },
            h('span', {
              style: {
                ...V.dot2,
                background: stateColor,
                animation: state === 'running' ? 'hclab-pulse 1s ease-in-out infinite' : 'none'
              }
            }),
            stateText),
          list.length > 0
            ? h('span', { style: S.chip }, `${list.length} 台有记录${running > 0 ? ` · ${running} 台在跑` : ''}`)
            : null,
          h('span', { style: { flex: 1 } }),
          p.paused === true ? h('span', { style: S.chip }, '已暂停') : null,
          h('span', { style: V.rateLabel }, '刷新'),
          ...RATE_CHOICES.map(ms => h('button', {
            key: ms,
            type: 'button',
            style: { ...V.rate, ...(ms === p.rateMs ? V.rateActive : {}) },
            onClick: () => p.onRate(ms)
          }, ms >= 1000 ? `${ms / 1000}s` : `${ms}ms`)),
          h(Button, { onClick: p.onPause }, p.paused === true ? '继续' : '暂停')),

        // 设备选择器：只有一台时不占地方，多台（并发下发）时点谁看谁
        list.length > 1
          ? h('div', { style: V.chips },
              h('button', {
                type: 'button',
                style: { ...V.chipBtn, ...(p.sel === null ? V.chipBtnActive : {}) },
                onClick: () => p.onSelect(null)
              }, '跟随最新'),
              ...list.map(d => h('button', {
                key: d.file,
                type: 'button',
                style: { ...V.chipBtn, ...(d.file === activeFile ? V.chipBtnActive : {}) },
                onClick: () => p.onSelect(d.file)
              },
              h('span', {
                style: {
                  ...V.dot2,
                  background: d.running === true ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-border-l2)'
                }
              }),
              d.name,
              d.port !== null && d.port !== undefined ? h('span', { style: V.chipMeta }, String(d.port)) : null,
              d.total > 0 ? h('span', { style: V.chipMeta }, `${d.doneCount}/${d.total}`) : null)))
          : null,

        p.degraded === true
          ? h('div', { style: { ...V.empty, color: 'var(--dsw-alias-state-warn-primary)' } },
              '降级模式：/h3clab/api/live 还没生效（host 侧没重载），下面是「最近一次工具调用」的回显。',
              h('div', { style: { marginTop: '4px', color: 'var(--dsw-alias-label-secondary)' } },
                '重启一次 DSH 后就能看到逐条命令滚动（python 侧已经在写 live-*.txt，设备侧没问题）。'))
          : p.error !== '' && p.error !== undefined && list.length === 0
            ? h('div', { style: { ...V.empty, color: 'var(--dsw-alias-state-error-primary)' } },
                `实时数据源不可用：${p.error}。`,
                h('div', { style: { marginTop: '4px', color: 'var(--dsw-alias-label-secondary)' } },
                  '多半是 host 侧还没重载（/h3clab/api/live 返回 404）—— 重启一次 DSH 即可。'))
          : current === null
            ? h('div', { style: V.empty },
                '现在没有正在进行的操作 —— agent 一旦开始下发，这里会逐条显示「哪台设备 / 正在执行哪条命令 / 设备回显」。')
          : h('div', null,
              h('div', { style: V.stageMain },
                h('div', { style: V.devName }, current.name),
                current.port !== null && current.port !== undefined ? h('span', { style: S.chip }, `端口 ${current.port}`) : null,
                current.mode !== '' ? h('span', { style: S.chip }, current.mode) : null,
                current.total > 0 ? h('span', { style: S.chip }, `第 ${current.doneCount}/${current.total} 条`) : null,
                h('span', { style: { flex: 1 } }),
                h('span', { style: V.age },
                  current.ageMs < 60000 ? `${(current.ageMs / 1000).toFixed(1)}s 前更新` : `${Math.round(current.ageMs / 60000)} 分钟前`)),
              current.total > 0
                ? h('div', { style: V.progress },
                    h('div', {
                      style: {
                        ...V.progressFill,
                        width: `${Math.min(100, Math.round((current.doneCount / current.total) * 100))}%`
                      }
                    }))
                : null,
              h('div', { style: V.cmdLabel }, current.running === true ? '正在执行' : '最后一条命令'),
              h('div', { style: { ...V.cmd, borderLeftColor: stateColor } },
                (current.running === true ? '▶ ' : '$ ') + (current.current === '' ? '（准备中…）' : current.current)),
              h('div', { style: V.cmdLabel }, '最近回显'),
              h('div', { ref: tailRef, style: V.term },
                ((current.tail ?? []).length > 0 ? current.tail : ['（暂无输出）']).map((line, i) => h('div', {
                  key: i,
                  style: /^\s*% (Unrecognized|Wrong|Too many|Incomplete|Ambiguous)/.test(line)
                    ? { color: 'var(--dsw-alias-state-error-primary)' }
                    : null
                }, line === '' ? ' ' : line))))
      )
    }

    const STATE_COLOR = {
      done: 'var(--dsw-alias-state-success-primary)',
      part: 'var(--dsw-alias-state-warn-primary)',
      fail: 'var(--dsw-alias-state-error-primary)'
    }
    const STATE_TEXT = { done: '已完成', part: '部分完成', fail: '未完成' }

    function StatusChip(props) {
      const color = STATE_COLOR[props.state] ?? 'var(--dsw-alias-label-secondary)'
      return h('span', {
        style: { fontSize: '10.5px', padding: '1px 7px', borderRadius: '8px', border: `1px solid ${color}`, color }
      }, props.children ?? STATE_TEXT[props.state] ?? props.state)
    }

    function Section(props) {
      return h('div', { style: V.sec },
        h('div', { style: V.secHead },
          h('div', { style: V.secTitle }, props.title),
          props.chip ? h('span', { style: S.chip }, props.chip) : null,
          h('span', { style: { flex: 1 } }),
          props.right ?? null),
        props.children)
    }

    /** 侧边栏图标：内联 SVG（不引外部资源），跟随主题色。 */
    function SidebarIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round',
        style: { display: 'block' }
      },
      h('rect', { x: 1.5, y: 2.5, width: 13, height: 4.5, rx: 1 }),
      h('rect', { x: 1.5, y: 9, width: 13, height: 4.5, rx: 1 }),
      h('path', { d: 'M4 4.75h.02M4 11.25h.02' }))
    }

    /**
     * 实验看板：上面是「阶段 → 需求 → 网络分层 → 平台限制」的可视化，
     * 底部留一个折叠的原始流水（agent 工具调用 + 最新设备回显），要查细节再展开。
     */
    // ================= 看板视觉层（D = design tokens） =================
    // 设计目标：一屏之内把「现在在干什么 / 做到哪一步 / 每步的结论」看全。
    // 做法：页面本身不滚动（height:100% + overflow:hidden），
    //       只有「阶段详情 / 需求网格 / 分层图 / 限制」这些内容区各自滚动，
    //       左侧阶段导航固定不动 —— 这就是"能滚动 + 直接"。
    const D = {
      page: {
        display: 'flex', flexDirection: 'column', gap: '8px',
        height: '100%', maxHeight: 'calc(100dvh - 64px)', minHeight: 0,
        padding: '10px 14px 8px', boxSizing: 'border-box', overflow: 'hidden',
        color: 'var(--dsw-alias-label-primary)', fontFamily: 'inherit', fontSize: '13px'
      },
      head: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flexShrink: 0 },
      title: { fontSize: '16px', fontWeight: 700, letterSpacing: '.2px' },
      sub: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' },
      pill: { fontSize: '10.5px', padding: '1px 7px', borderRadius: '9px', border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
      progress: { flex: '1 1 140px', minWidth: '90px', height: '5px', borderRadius: '3px', background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1)', overflow: 'hidden' },
      progressFill: { height: '100%', background: 'var(--dsw-alias-state-success-primary)' },
      stats: { display: 'flex', gap: '6px', flexWrap: 'wrap', flexShrink: 0 },
      stat: { display: 'flex', alignItems: 'baseline', gap: '4px', padding: '2px 9px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)' },
      statV: { fontSize: '14px', fontWeight: 700 },
      statL: { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)' },
      tabs: { display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0, borderBottom: '1px solid var(--dsw-alias-border-l1)', paddingBottom: '4px' },
      tab: { padding: '5px 12px', borderRadius: '7px', border: '1px solid transparent', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', fontSize: '12.5px', cursor: 'pointer', fontFamily: 'inherit' },
      tabOn: { background: 'var(--dsw-alias-bg-layer-2)', borderColor: 'var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
      body: { flex: 1, minHeight: 0, display: 'flex', gap: '10px', overflow: 'hidden' },
      rail: { width: '216px', flexShrink: 0, display: 'flex', flexDirection: 'column', gap: '2px', overflowY: 'auto', paddingRight: '2px' },
      railItem: { display: 'flex', gap: '7px', alignItems: 'flex-start', padding: '4px 6px', borderRadius: '8px', border: '1px solid transparent', background: 'transparent', cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit', width: '100%' },
      railOn: { background: 'var(--dsw-alias-bg-layer-1)', borderColor: 'var(--dsw-alias-border-l2)', boxShadow: '0 1px 2px rgba(0,0,0,.05)' },
      railT: { fontSize: '12px', fontWeight: 600, lineHeight: '1.3', color: 'var(--dsw-alias-label-primary)', textAlign: 'left' },
      railS: { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)', marginTop: '1px', textAlign: 'left' },
      detail: { flex: 1, minWidth: 0, overflowY: 'auto', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '12px', background: 'var(--dsw-alias-bg-layer-1)', padding: '12px 14px' },
      detailTop: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      detailT: { fontSize: '15px', fontWeight: 700 },
      goal: { fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)', margin: '5px 0 8px', lineHeight: '1.65' },
      ul: { margin: '0 0 8px', paddingLeft: '18px', fontSize: '12.5px', lineHeight: '1.7' },
      ev: { padding: '7px 9px', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-2)', border: '1px dashed var(--dsw-alias-border-l1)', fontSize: '11.5px', lineHeight: '1.6', fontFamily: 'ui-monospace, Consolas, monospace', color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-word' },
      tag: { fontSize: '10.5px', padding: '0 6px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)' },
      scroll: { flex: 1, minHeight: 0, overflowY: 'auto' },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(236px, 1fr))', gap: '7px', alignContent: 'start' },
      req: { display: 'flex', gap: '7px', alignItems: 'center', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', padding: '7px 9px', background: 'var(--dsw-alias-bg-layer-1)', fontSize: '12px' },
      reqNo: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)', minWidth: '15px' },
      layerRow: { display: 'flex', gap: '10px', alignItems: 'stretch', marginBottom: '6px' },
      layerName: { width: '96px', flexShrink: 0, fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', paddingTop: '7px', textAlign: 'right' },
      layerNodes: { flex: 1, display: 'flex', gap: '6px', flexWrap: 'wrap' },
      node: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1)', padding: '6px 9px', minWidth: '150px' },
      nodeT: { fontSize: '12px', fontWeight: 600 },
      nodeS: { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)', marginTop: '1px' },
      arrow: { textAlign: 'center', color: 'var(--dsw-alias-border-l2)', fontSize: '11px', lineHeight: '10px', margin: '1px 0' },
      limit: { borderLeft: '3px solid var(--dsw-alias-state-warn-primary)', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', padding: '8px 11px', marginBottom: '6px', background: 'var(--dsw-alias-bg-layer-1)' },
      limitT: { fontSize: '12.5px', fontWeight: 600 },
      limitD: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '1.65', marginTop: '2px' },
      foot: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flexShrink: 0, fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
      rawWrap: { flexShrink: 0, height: '200px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', minHeight: 0 },
      rawCol: { border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1)', display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' },
      rawHead: { padding: '5px 8px', borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', display: 'flex', gap: '6px', alignItems: 'center', flexShrink: 0 },
      rawBody: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '6px 8px', fontSize: '11.5px', lineHeight: '1.5', fontFamily: 'ui-monospace, Consolas, monospace' }
    }

    const STATUS_COLOR = {
      done: 'var(--dsw-alias-state-success-primary)',
      part: 'var(--dsw-alias-state-warn-primary)',
      fail: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-label-secondary)'
    }
    const STATUS_TEXT = { done: '已完成', part: '受限', fail: '失败' }

    function Dot(p) {
      return h('div', {
        style: {
          width: '20px', height: '20px', borderRadius: '50%', flexShrink: 0,
          background: STATUS_COLOR[p.state] ?? STATUS_COLOR.idle, color: '#fff',
          fontSize: '10.5px', fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center'
        }
      }, p.children ?? '✓')
    }

    /**
     * 看板视觉层。数据全部由 LivePanel 传进来（B = 板子内容，live = 实时操作台，raw = 原始流水），
     * 这里只管排版与交互：4 个页签 + 左侧阶段导航 + 右侧详情（详情区自己滚动）。
     */
    function LabBoard(p) {
      const B = p.board
      const [tab, setTab] = React.useState(p.initialTab ?? 'steps')
      const [picked, setPicked] = React.useState(null)
      const steps = B.steps ?? []
      const idx = steps.length === 0 ? 0 : (picked === null ? steps.length - 1 : Math.min(picked, steps.length - 1))
      const step = steps[idx] ?? null
      const doneCount = steps.filter(x => x.state === 'done').length
      const okReqs = (B.reqs ?? []).filter(x => x.state === 'ok').length
      const partReqs = (B.reqs ?? []).filter(x => x.state === 'part').length
      const pct = steps.length === 0 ? 0 : Math.round((doneCount / steps.length) * 100)

      const TABS = [
        { id: 'steps', label: `建设阶段 (${steps.length})` },
        { id: 'reqs', label: `需求 (${okReqs}/${(B.reqs ?? []).length})` },
        { id: 'arch', label: '网络分层' },
        { id: 'limits', label: `限制 (${(B.limits ?? []).length})` }
      ]

      return h('div', { style: D.page },
        // ---------- 头部：标题 + 元信息 + 进度 ----------
        h('div', { style: D.head },
          h('div', { style: D.title }, B.title),
          B.window ? h('span', { style: D.pill }, B.window) : null,
          h('span', { style: D.pill }, PANEL_BUILD),
          h('span', { style: D.pill }, `看板数据：${B.source}`),
          h('div', { style: { flex: 1 } }),
          h('span', { style: D.sub }, `${doneCount}/${steps.length} 阶段完成`),
          h('div', { style: D.progress }, h('div', { style: { ...D.progressFill, width: `${pct}%` } }))),

        // ---------- 指标带 ----------
        h('div', { style: D.stats },
          ...(B.kpis ?? []).map(k => h('div', { key: k.label, style: D.stat },
            h('span', { style: D.statV }, k.value),
            h('span', { style: D.statL }, k.label),
            k.note ? h('span', { style: D.pill }, k.note) : null))),

        // ---------- 实时操作台（数据与交互都在 LivePanel 里） ----------
        h(LiveStage, {
          devices: p.live.devices,
          degraded: p.live.degraded,
          error: p.live.error,
          sel: p.liveSel,
          onSelect: p.onLiveSelect,
          rateMs: p.rateMs,
          onRate: p.onRate,
          paused: p.paused,
          onPause: p.onPause
        }),

        // ---------- 页签 ----------
        h('div', { style: D.tabs },
          ...TABS.map(t => h('button', {
            key: t.id,
            type: 'button',
            style: { ...D.tab, ...(t.id === tab ? D.tabOn : {}) },
            onClick: () => setTab(t.id)
          }, t.label)),
          h('span', { style: { flex: 1 } }),
          h('span', { style: D.pill }, `工具调用 ${p.activityCount} 条`)),

        // ---------- 内容区 ----------
        tab === 'steps'
          ? h('div', { style: D.body },
              // 左：阶段导航（固定不动）
              h('div', { style: D.rail },
                ...steps.map((st, i) => h('button', {
                  key: st.n ?? i,
                  type: 'button',
                  style: { ...D.railItem, ...(i === idx ? D.railOn : {}) },
                  onClick: () => setPicked(i)
                },
                h(Dot, { state: st.state }, st.state === 'done' ? '✓' : '!'),
                h('div', { style: { minWidth: 0 } },
                  h('div', { style: D.railT }, `${st.n ?? ''} ${st.title}`),
                  h('div', { style: D.railS }, `${st.time ?? ''}${st.state === 'part' ? ' · 受限' : ''}`))))),

              // 右：选中阶段的详情（这里自己滚动）
              step === null
                ? h('div', { style: D.detail }, h('div', { style: D.sub }, '还没有阶段数据。'))
                : h('div', { style: D.detail },
                    h('div', { style: D.detailTop },
                      h(Dot, { state: step.state }, step.state === 'done' ? '✓' : '!'),
                      h('div', { style: D.detailT }, `${step.n ?? ''} ${step.title}`),
                      h('span', { style: D.pill }, `第 ${idx + 1} / ${steps.length} 步`),
                      step.state === 'part' ? h('span', { style: { ...D.pill, color: STATUS_COLOR.part, borderColor: STATUS_COLOR.part } }, '配置完成但受限制') : null,
                      h('span', { style: { flex: 1 } }),
                      ...(step.tags ?? []).map(t => h('span', { key: t, style: D.tag }, t)),
                      h(Button, { onClick: () => setPicked(Math.max(0, idx - 1)) }, '‹ 上一步'),
                      h(Button, { onClick: () => setPicked(Math.min(steps.length - 1, idx + 1)) }, '下一步 ›')),
                    h('div', { style: D.goal }, step.goal ?? ''),
                    h('ul', { style: D.ul }, ...(step.bullets ?? []).map((b, i) => h('li', { key: i }, b))),
                    h('div', { style: D.ev }, '证据：' + (step.evidence ?? '—'))))
          : null,

        tab === 'reqs'
          ? h('div', { style: D.scroll },
              h('div', { style: { ...D.sub, margin: '2px 0 8px' } },
                `${(B.reqs ?? []).length} 条需求：${okReqs} 条已全部验证，${partReqs} 条受限（✓ / !）`),
              h('div', { style: D.grid },
                ...(B.reqs ?? []).map(r => h('div', { key: r.no, style: D.req },
                  h('span', { style: D.reqNo }, String(r.no).padStart(2, '0')),
                  h('span', { style: { flex: 1 } }, r.text),
                  h(Dot, { state: r.state === 'ok' ? 'done' : 'part' }, r.state === 'ok' ? '✓' : '!')))))
          : null,

        tab === 'arch'
          ? h('div', { style: D.scroll },
              ...(B.layers ?? []).map((layer, i) => [
                i === 0 ? null : h('div', { key: 'a' + layer.name, style: D.arrow }, '↓'),
                h('div', { key: layer.name, style: D.layerRow },
                  h('div', { style: D.layerName }, layer.name),
                  h('div', { style: D.layerNodes },
                    ...layer.nodes.map(n => h('div', { key: n.t, style: D.node },
                      h('div', { style: D.nodeT }, n.t),
                      h('div', { style: D.nodeS }, n.s)))))
              ]))
          : null,

        tab === 'limits'
          ? h('div', { style: D.scroll },
              ...(B.limits ?? []).map(l => h('div', { key: l.t, style: D.limit },
                h('div', { style: D.limitT }, '⚠ ' + l.t),
                h('div', { style: D.limitD }, l.d))))
          : null,

        // ---------- 页脚：原始流水开关 ----------
        h('div', { style: D.foot },
          h('span', null, '阶段与指标来自运行日志（board-events.jsonl）；需求/分层/限制来自 lab-board.json。'),
          (p.deliver?.text ?? '') === ''
            ? null
            : h('span', {
                style: {
                  color: p.deliver.ok === false
                    ? 'var(--dsw-alias-state-error-primary)'
                    : p.deliver.ok === true ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)',
                  maxWidth: '56%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
                },
                title: p.deliver.text
              }, p.deliver.text),
          h('span', { style: { flex: 1 } }),
          h(Button, { onClick: p.onDeliver }, p.deliver?.busy === true ? '正在生成…' : '生成交付物'),
          h(Button, { onClick: p.onToggleRaw }, p.rawOpen ? '收起原始流水' : '展开原始流水 ↑')),

        p.rawOpen
          ? h('div', { style: D.rawWrap },
              h('div', { style: D.rawCol },
                h('div', { style: D.rawHead }, '操作流水（每次工具调用）', h('span', { style: D.pill }, `${p.activityCount} 条`)),
                h('div', { ref: p.feedRef, style: D.rawBody },
                  (p.rows ?? []).length > 0 ? p.rows : h('div', { style: D.sub }, '暂无记录'))),
              h('div', { style: D.rawCol },
                h('div', { style: D.rawHead }, '最新设备回显', h('span', { style: D.pill }, p.evidenceFile ?? '—')),
                h('div', { ref: p.evRef, style: D.rawBody },
                  (p.evLines ?? []).length > 0 ? p.evLines : h('div', { style: D.sub }, '暂无证据文件'))))
          : null)
    }

    function LivePanel() {
      const [data, setData] = React.useState({ activity: [], evidence: {} })
      const [error, setError] = React.useState('')
      const [live, setLive] = React.useState(true)
      const [stamp, setStamp] = React.useState('读取中…')
      const [raw, setRaw] = React.useState(false)
      const [liveInfo, setLiveInfo] = React.useState({ devices: [] })
      const [liveError, setLiveError] = React.useState('')
      const [boardData, setBoardData] = React.useState({ authored: null, derived: null })
      // 交付物：一键导出「配置文件 + 注释 + 实验报告」
      const [deliverState, setDeliverState] = React.useState({ busy: false, ok: null, text: '' })
      const [sel, setSel] = React.useState(null)
      const [rateMs, setRateMs] = React.useState(100)
      const [livePaused, setLivePaused] = React.useState(false)
      const feedRef = React.useRef(null)
      const evRef = React.useRef(null)

      const refresh = React.useCallback(async () => {
        const r = await api('/activity?n=400')
        if (r.ok === false) { setError(r.error ?? '读取失败'); return }
        setError('')
        setData({ activity: r.activity ?? [], evidence: r.evidence ?? {} })
        setStamp(new Date().toLocaleTimeString())
      }, [])

      React.useEffect(() => {
        if (!live) return undefined
        let alive = true
        refresh()
        const timer = setInterval(() => { if (alive) refresh() }, 2000)
        return () => { alive = false; clearInterval(timer) }
      }, [live, refresh])

      React.useEffect(() => {
        if (!raw) return
        const stick = ref => { const el = ref.current; if (el) el.scrollTop = el.scrollHeight }
        stick(feedRef); stick(evRef)
      }, [raw, data.activity.length, data.evidence.file])

      // 实时操作台：单独一条 0.1s 轮询通道（只读 live-*.txt 的尾巴，几 KB）
      React.useEffect(() => {
        if (livePaused) return undefined
        let alive = true
        let timer = 0
        const pull = async () => {
          const r = await api('/live?n=12')
          if (!alive) return
          if (r.ok === false) {
            setLiveError(r.error ?? '请求失败')
            return
          }
          setLiveError('')
          setLiveInfo({ devices: r.devices ?? [] })
        }
        pull()
        timer = setInterval(pull, Math.max(50, rateMs))
        return () => { alive = false; clearInterval(timer) }
      }, [rateMs, livePaused])

      // 看板数据（lab-board.json + board-events.jsonl）：2s 一次，跟着运行日志自己长
      React.useEffect(() => {
        let alive = true
        const pullBoard = async () => {
          const r = await api('/board')
          if (alive && r.ok !== false) setBoardData({ authored: r.authored ?? null, derived: r.derived ?? null })
        }
        pullBoard()
        const timer = setInterval(pullBoard, 2000)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      const B = buildBoard(boardData)

      const runDeliver = async () => {
        if (deliverState.busy) return
        setDeliverState({ busy: true, ok: null, text: '正在导出每台设备的 running-config…' })
        try {
          const r = await api('/deliver', { method: 'POST', body: JSON.stringify({}) })
          if (r?.ok === false) {
            setDeliverState({ busy: false, ok: false, text: `生成失败：${r.error ?? '未知错误'}` })
            return
          }
          const v = r?.verify
          const vText = v === null || v === undefined ? '未找到验收报告' : `验收 ${v.passed}/${v.total} 通过`
          setDeliverState({
            busy: false,
            ok: true,
            text: `已生成 ${r.devices} 台配置（原样 .cfg + 注释 .cfg + Word 配置说明）+ Word/Markdown 实验报告 · ${vText} · ${r.outDir}`
          })
        }
        catch (error) {
          setDeliverState({ busy: false, ok: false, text: `生成失败：${error?.message ?? String(error)}` })
        }
      }

      // ----- 原始流水两栏（展开时才渲染） -----
      const rows = data.activity.map((r, i) => {
        const t = h('span', { style: D.pill }, String(r.ts ?? '').slice(11) + ' ')
        switch (r.kind) {
          case 'call':
            return h('div', { key: i, style: L.item }, t,
              h('span', { style: L.acc }, '▶ ' + (r.tool ?? '?')), ' ',
              h('span', { style: L.dim }, r.args ?? ''))
          case 'done':
            return h('div', { key: i, style: L.item }, t,
              h('span', { style: S.ok }, '✔ ' + (r.tool ?? '?')), ' ',
              h('span', { style: L.dim }, `${r.seconds ?? '?'}s / ${r.chars ?? '?'} 字符`), '\n',
              h('span', { style: L.dim }, r.head ?? ''))
          case 'error':
            return h('div', { key: i, style: L.item }, t,
              h('span', { style: S.bad }, '✘ ' + (r.tool ?? '?')), ' ',
              h('span', { style: S.bad }, r.error ?? ''))
          default:
            return h('div', { key: i, style: L.item }, t, r.text ?? r.kind ?? '')
        }
      })
      const evLines = (data.evidence.lines ?? []).map((line, i) => h('div', {
        key: i,
        style: /^\s*% (Unrecognized|Wrong|Too many|Incomplete|Ambiguous)/.test(line)
          ? { ...L.item, ...S.bad }
          : line.startsWith('$ ') ? { ...L.item, ...L.acc } : L.item
      }, line))

      // ----- /live 还没生效时的降级视图（用 /activity 的最新证据顶上，别留空白） -----
      const evRaw = (data.evidence?.lines ?? []).filter(l => typeof l === 'string')
      const evLastCmd = [...evRaw].reverse().find(l => l.startsWith('$ '))
      const evDeviceName = String(data.evidence?.file ?? '')
        .split('/').pop().split('\\').pop().replace(/\.txt$/i, '').trim() || '最近一次操作'
      const degradedDevice = liveError !== '' && evRaw.length > 0
        ? [{
            file: 'degraded',
            name: evDeviceName,
            port: null,
            mode: '降级视图（/live 不可用）',
            total: 0,
            doneCount: 0,
            running: false,
            finished: false,
            ageMs: 0,
            current: evLastCmd === undefined ? '' : evLastCmd.slice(2),
            tail: evRaw.slice(-12)
          }]
        : []
      const stageDevices = (liveInfo.devices ?? []).length > 0 ? liveInfo.devices : degradedDevice


      return h(LabBoard, {
        board: B,
        live: { devices: stageDevices, degraded: degradedDevice.length > 0 && (liveInfo.devices ?? []).length === 0, error: liveError },
        liveSel: sel,
        onLiveSelect: setSel,
        rateMs,
        onRate: setRateMs,
        paused: livePaused,
        onPause: () => setLivePaused(v => !v),
        activityCount: data.activity.length,
        rows,
        evLines,
        evidenceFile: data.evidence.file,
        rawOpen: raw,
        onToggleRaw: () => setRaw(v => !v),
        deliver: deliverState,
        onDeliver: runDeliver,
        feedRef,
        evRef
      })
    }

    // ------------------------------------------------------------------
    // 外壳：一个设置页 section，里面 5 个页签
    // ------------------------------------------------------------------

    const TABS = [
      { id: 'devices', label: '设备', component: DevicesPanel },
      { id: 'links', label: '链路', component: LinksPanel },
      { id: 'plan', label: '计划下发', component: PlanPanel },
      { id: 'memory', label: '记忆库', component: MemoryPanel },
      { id: 'config', label: '配置', component: ConfigPanel }
    ]

    function Panel() {
      const [active, setActive] = React.useState('devices')
      const current = TABS.find(tab => tab.id === active) ?? TABS[0]
      return h('div', { style: S.wrap },
        h('div', { style: { ...S.row, marginBottom: '8px' } },
          h('strong', null, 'H3CLab'),
          h('span', { style: S.chip }, 'H3C / HCL 实验自动化'),
          h('span', { style: { ...S.label, flex: 1 } }, '设备 · 链路 · 计划下发 · 记忆库 · 配置')),
        h('div', { style: S.tabs }, TABS.map(tab => h('button', {
          key: tab.id,
          type: 'button',
          style: { ...S.tab, ...(tab.id === active ? S.tabActive : {}) },
          onClick: () => setActive(tab.id)
        }, tab.label))),
        h(current.component, null))
    }

    // ------------------------------------------------------------------
    // 插件入口（与 host 半边同形：inject + apply）
    // ------------------------------------------------------------------

    const inject = ['slots']

    function apply(ctx) {
      // settings.section 已被官方与本地插件实证可用；inject 与 register 自带
      // effect 生命周期，不需要再外套一层 ctx.effect。
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'h3clab',
        order: 60,
        label: () => 'H3CLab'
      }, Panel))

      // 侧边栏图标：id 与下面 main 的 key 必须一致 —— 官方对 main 的说明是
      // "Central panel selected by sidebar entry id"。
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'h3clab',
        order: 60,
        label: () => 'H3CLab 实时操作'
      }, SidebarIcon))

      // 中央面板（keyed）：点侧边栏图标后渲染。
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'h3clab'
      }, LivePanel))
    }

    exports.apply = apply
    exports.inject = inject
    exports.Panel = Panel
    exports.LivePanel = LivePanel
    exports.LabBoard = LabBoard
    exports.SidebarIcon = SidebarIcon
    return module.exports
  }
})
