/**
 * dsh-h3clab —— HCL 控制面（原 dsh-hclbridge）的一次性 python 调用封装。
 *
 * 为什么是「一次性进程」而不是常驻守护：HCL 的控制面本来就是无状态请求-应答
 * （每条命令一个 TCP 连接），而常驻进程要处理超时、僵尸、重启、并发锁。
 * 一次性调用的代价是每次 ~80ms 的 python 启动，换来的是「不会留下任何东西」。
 *
 * 0.10.0 并入 dsh-h3clab 时补的三件事（原实现会踩）：
 *  1. stdout/stderr 先收 Buffer、结束后一次性按 UTF-8 解码 —— 逐块 `+=` 会把
 *     跨 chunk 的多字节字符（中文路径/名字）截坏；
 *  2. 超时/取消/启动失败分开报告，不再统一伪装成「没有返回 JSON」；
 *  3. 支持 AbortSignal（宿主取消工具调用时真的结束子进程）。
 */
import { spawn } from 'node:child_process'

/** 单次调用默认超时（毫秒）；调用方可用 options.timeoutMs 覆盖。 */
export const DEFAULT_BRIDGE_TIMEOUT_MS = 60_000

/**
 * 创建 runner：每次调用起一个 `python bridge_api.py <tool> <json>`，跑完即退。
 *
 * @param {object} opts
 * @param {string} opts.python  python 可执行文件。
 * @param {string} opts.api     bridge_api.py 的绝对路径。
 * @param {string} [opts.hclHome] HCL 安装根；会作为 `hcl_home` 参数注入。
 * @param {Record<string, string>} [opts.env] 额外环境变量。
 * @param {(level: string, message: string) => void} [opts.log]
 * @returns {(tool: string, args?: object, options?: {timeoutMs?: number, signal?: AbortSignal}) =>
 *   Promise<{ok: boolean, result?: any, error?: string, stderr?: string, exitCode: number}>}
 */
export function createBridgeRunner({ python, api, hclHome, env = {}, log = () => {} }) {
  if (typeof python !== 'string' || python === '')
    throw new Error('createBridgeRunner: python 必须是可执行文件路径')
  if (typeof api !== 'string' || api === '')
    throw new Error('createBridgeRunner: api 必须是 bridge_api.py 的路径')

  return function run(tool, args = {}, { timeoutMs = DEFAULT_BRIDGE_TIMEOUT_MS, signal } = {}) {
    return new Promise((resolve) => {
      if (signal !== undefined && signal !== null && signal.aborted === true) {
        resolve({ ok: false, error: '调用已被取消', exitCode: -1 })
        return
      }

      const payload = JSON.stringify(hclHome ? { ...args, hcl_home: args.hcl_home ?? hclHome } : args)
      const childEnv = {
        ...process.env,
        // Windows 上 python 默认按控制台代码页输出，中文会乱码；强制 UTF-8。
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTHONUNBUFFERED: '1',
        ...env
      }

      let child
      try {
        child = spawn(python, [api, tool, payload], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: childEnv
        })
      }
      catch (error) {
        resolve({ ok: false, error: `无法启动 ${python}: ${error.message}`, exitCode: -1 })
        return
      }

      const outChunks = []
      const errChunks = []
      let settled = false
      let timedOut = false
      let aborted = false

      const settle = (value) => {
        if (settled)
          return
        settled = true
        clearTimeout(timer)
        if (signal !== undefined && signal !== null && typeof signal.removeEventListener === 'function')
          signal.removeEventListener('abort', onAbort)
        resolve(value)
      }

      const onAbort = () => {
        aborted = true
        log('warn', `hclbridge: ${tool} 被取消，终止子进程`)
        try {
          child.kill()
        }
        catch { /* 已退出 */ }
      }

      const timer = setTimeout(() => {
        timedOut = true
        log('warn', `hclbridge: ${tool} 超时 ${timeoutMs}ms，终止子进程`)
        try {
          child.kill()
        }
        catch { /* 已退出 */ }
      }, timeoutMs)
      if (signal !== undefined && signal !== null && typeof signal.addEventListener === 'function')
        signal.addEventListener('abort', onAbort, { once: true })

      child.stdout.on('data', chunk => outChunks.push(chunk))
      child.stderr.on('data', chunk => errChunks.push(chunk))
      child.on('error', (error) => {
        settle({ ok: false, error: `无法启动 ${python}: ${error.message}`, exitCode: -1 })
      })
      child.on('close', (code) => {
        const stdout = Buffer.concat(outChunks).toString('utf8')
        const stderr = Buffer.concat(errChunks).toString('utf8')
        if (timedOut) {
          settle({
            ok: false,
            error: `bridge_api.py 执行超时（${timeoutMs}ms），子进程已结束`,
            stderr: stderr.trim().slice(0, 2000) || undefined,
            stdout: stdout.trim().slice(0, 2000) || undefined,
            exitCode: code
          })
          return
        }
        if (aborted) {
          settle({ ok: false, error: '调用已被取消', exitCode: code })
          return
        }
        // stdout 只认最后一行非空 JSON：python 侧如有 warning 打在 stdout 前面也不影响结果。
        let parsed = null
        const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).pop()
        if (lastLine !== undefined) {
          try {
            parsed = JSON.parse(lastLine)
          }
          catch {
            parsed = null
          }
        }
        if (parsed === null) {
          settle({
            ok: false,
            error: `bridge_api.py 没有返回 JSON（exit ${code}）`,
            stderr: stderr.trim().slice(0, 2000) || undefined,
            stdout: stdout.trim().slice(0, 2000) || undefined,
            exitCode: code
          })
          return
        }
        settle({ ...parsed, exitCode: code, stderr: stderr.trim() || undefined })
      })
    })
  }
}
