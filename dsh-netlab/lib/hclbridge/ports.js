/**
 * dsh-h3clab —— HCL 端口的**唯一证据链**（把两套端口来源合成一条）。
 *
 * 背景：0.9.0 之前有两条互不相干的端口来源：
 *   - `h3c_devices` 走 `lib/hcl-discover.js`：netstat 实测工程端口段 + 拓扑反验（有置信度）；
 *   - `hcl_bridge_ports` 走 `py/hclbridge/topology.py`：离线按 30000/31000/32000 槽位推算。
 * 两条链会对同一份 `.net` 给出不同答案（工程基址是 31000 时尤其明显），模型不知道该信谁。
 *
 * 0.10.0 起权威分工固定为：
 *   1. **`.net` 设备表**：JS `parseNetTopology()`（与 `h3c_topology` / `server.py` 同构）；
 *   2. **端口来源/置信度**：JS `createHclDiscovery()`（netstat 实测 > 拓扑推算）；
 *   3. python 侧只保留 `lint`（结构体检）与 `devices`（控制台连测）——端口不再由 python 决定。
 *
 * 本模块不做任何网络/进程操作，只吃「拓扑文本 + discovery 快照」，因此可离线测试。
 */
import { readFileSync } from 'node:fs'

import {
  PORT_SOURCES,
  PORT_SOURCE_CONFIDENCE,
  PORT_SOURCE_LABEL,
  formatProjects,
  matchProjectByName,
  matchProjectByPath,
  parseNetTopology
} from '../hcl-discover.js'

/** 默认的拓扑槽位基址（与 HCL 的 topo1/topo2/topo3 一致）。 */
export const DEFAULT_PORT_BASES = Object.freeze([30000, 31000, 32000])

/** 读取 `.net` 文本；BOM / 读失败都容忍（失败时只给出 warning，不抛）。 */
function readNetText(netFile) {
  try {
    return { text: readFileSync(netFile, 'utf8'), error: '' }
  }
  catch (error) {
    return { text: null, error: `读取 .net 失败：${error?.message ?? String(error)}` }
  }
}

/**
 * 解析端口证据链。
 *
 * @param {object} options
 * @param {string} options.netFile `.net` 绝对路径（必填）。
 * @param {string} [options.project] 可选工程名（与 `h3c_devices` 的 project 同义）。
 * @param {number[]} [options.bases] 要展开的槽位基址，默认 30000/31000/32000。
 * @param {object|null} [options.discovery] `createHclDiscovery()` 实例（异步 API）。
 * @returns {Promise<{
 *   file: string,
 *   source: string, confidence: number, source_label: string,
 *   project: object|null, base: number|null,
 *   devices: Array<object>, warnings: string[],
 *   discovery: object|null
 * }>}
 */
export async function resolveBridgePorts(options = {}) {
  const netFile = typeof options.netFile === 'string' ? options.netFile.trim() : ''
  const projectQuery = typeof options.project === 'string' ? options.project.trim() : ''
  const bases = Array.isArray(options.bases) && options.bases.length > 0
    ? options.bases.map(item => Number(item)).filter(item => Number.isInteger(item) && item >= 1 && item <= 65535)
    : [...DEFAULT_PORT_BASES]
  const discovery = options.discovery ?? null

  const result = {
    file: netFile,
    source: PORT_SOURCES.INFERRED,
    confidence: PORT_SOURCE_CONFIDENCE[PORT_SOURCES.INFERRED],
    source_label: PORT_SOURCE_LABEL[PORT_SOURCES.INFERRED],
    project: null,
    base: null,
    devices: [],
    warnings: [],
    discovery: null
  }
  if (netFile === '') {
    result.warnings.push('未提供 net_file：无法解析拓扑（不会猜测路径）')
    return result
  }

  // ---- 1) .net 设备表：JS 解析（权威） --------------------------------------
  const { text, error } = readNetText(netFile)
  if (error !== '') {
    result.warnings.push(error)
    return result
  }
  const topo = parseNetTopology(text)
  result.devices = topo.devices.map((device) => {
    const slots = {}
    for (const base of bases)
      slots[String(base)] = device.deviceId === null ? null : base + device.deviceId
    return {
      name: device.name,
      model: device.model,
      device_id: device.deviceId,
      // 槽位推算（离线、恒定可用；与旧 hcl_bridge_ports 输出兼容）
      ports: slots,
      // 实际控制台端口：默认按 30000 推算，命中 netstat 后由下面的逻辑改写
      console_port: device.port,
      port_source: PORT_SOURCES.INFERRED
    }
  })

  // ---- 2) discovery：netstat 实测（最高可信） --------------------------------
  let snapshot = null
  if (discovery !== null) {
    try {
      snapshot = await discovery.discover()
    }
    catch (error) {
      result.warnings.push(`HCL 工程探测失败：${error?.message ?? String(error)}`)
    }
  }
  if (snapshot !== null) {
    result.discovery = {
      enabled: snapshot.enabled !== false,
      ok: snapshot.ok === true,
      reason: typeof snapshot.reason === 'string' ? snapshot.reason : '',
      cached: snapshot.cached === true,
      projects: Array.isArray(snapshot.projects)
        ? snapshot.projects.map(item => ({
            project: item.project,
            pid: item.pid,
            path: item.path,
            base: item.base,
            ports: item.ports,
            port_count: item.portCount
          }))
        : []
    }
  }

  const projects = snapshot !== null && snapshot.ok === true && Array.isArray(snapshot.projects)
    ? snapshot.projects
    : []
  let matched = null
  if (projects.length > 0) {
    if (projectQuery !== '') {
      const byName = matchProjectByName(projects, projectQuery)
      matched = byName.project
      if (matched === null)
        result.warnings.push(byName.reason)
    }
    else {
      const byPath = matchProjectByPath(projects, netFile)
      matched = byPath.project
      if (matched === null)
        result.warnings.push(byPath.reason)
    }
  }
  else if (snapshot !== null && snapshot.ok !== true && snapshot.reason) {
    result.warnings.push(`HCL 工程探测未成功：${snapshot.reason}`)
  }

  if (matched !== null && matched.ports.length > 0) {
    result.project = {
      project: matched.project,
      pid: matched.pid,
      path: matched.path,
      base: matched.base,
      ports: matched.ports,
      port_count: matched.portCount
    }
    result.base = matched.base
    result.source = PORT_SOURCES.NETSTAT
    result.confidence = PORT_SOURCE_CONFIDENCE[PORT_SOURCES.NETSTAT]
    result.source_label = PORT_SOURCE_LABEL[PORT_SOURCES.NETSTAT]
    for (const device of result.devices) {
      if (device.device_id === null)
        continue
      const candidate = matched.base + device.device_id
      if (matched.ports.includes(candidate)) {
        device.console_port = candidate
        device.port_source = PORT_SOURCES.NETSTAT
      }
      else {
        // 该 device_id 不在工程实际监听段内：保留槽位推算值，但明确标注可疑。
        device.port_source = PORT_SOURCES.INFERRED
      }
    }
  }
  else if (matched === null && projects.length > 0) {
    result.warnings.push('已发现 HCL 工程，但没有一个与 net_file/工程名匹配；'
      + `端口退回「30000+device_id」推算。已发现：\n${formatProjects(projects)}`)
  }

  // 没有任何 netstat 证据时，明确告诉使用者：端口只是推算。
  if (result.source === PORT_SOURCES.INFERRED)
    result.warnings.push('没有 netstat 实测证据：console_port 只是「30000+device_id」推算，连上前请先反验。')

  return result
}

/**
 * 把证据链压成「device_id -> 端口」表，便于 `hcl_bridge_devices` 把 base 传给 python。
 * @param {Awaited<ReturnType<typeof resolveBridgePorts>>} resolution
 * @returns {Record<string, number>}
 */
export function devicePortMap(resolution) {
  const out = {}
  if (resolution === null || typeof resolution !== 'object' || !Array.isArray(resolution.devices))
    return out
  for (const device of resolution.devices) {
    if (device.device_id !== null && Number.isInteger(device.console_port))
      out[String(device.device_id)] = device.console_port
  }
  return out
}
