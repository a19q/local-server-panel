/**
 * 本机监听端口与 Web 服务的发现、探测与停止。
 *
 * 本模块从 dsh-local-services/index.js 抽取，函数名与行为保持一致，但去掉了
 * 插件注册逻辑，改为可注入依赖的工厂，方便 Host 路由与单元测试复用：
 *
 *   1. 枚举本机 TCP 监听端口（lsof，回退 ss），补上进程信息与 Docker 端口映射；
 *   2. 对端口做一次很短的 HTTP/HTTPS 探测，拿到状态码、Server 头和页面标题；
 *   3. 允许停止**正在这个端口上监听的**进程（SIGTERM，未退出且 force 时才 SIGKILL）；
 *   4. 纯函数 associate：把端口服务关联到本地项目。
 *
 * 所有外部命令都通过参数数组的 execFile 执行并带超时，不做 shell 拼接。
 */
import { execFile } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const PACKAGE = '@a19q/local-server-panel'
const CACHE_TTL_MS = 2500
const PROBE_CACHE_TTL_MS = 20000
const CMD_TIMEOUT_MS = 4000
const PROBE_TIMEOUT_MS = 550
const PROBE_BODY_LIMIT = 16 * 1024
const PROBE_CONCURRENCY = 16
/** 这些端口大多不是 HTTP，探测只会制造噪声，直接跳过。 */
const NON_HTTP_PROCESS = /^(mysqld|mariadbd|postgres|redis-server|mongod|memcached)$/i
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

// ---------------------------------------------------------------------------
// 扫描器工厂
// ---------------------------------------------------------------------------

/**
 * 创建端口扫描器。
 *
 * @param {object} [options]
 * @param {number} [options.ttlMs] 端口列表缓存时长
 * @param {number} [options.probeTtlMs] HTTP 探测结果缓存时长
 * @param {Function} [options.exec] 可注入的命令执行器（测试用）
 * @param {Function} [options.probe] 可注入的探测函数（测试用）
 */
export function createPortScanner(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : CACHE_TTL_MS
  const probeTtlMs = Number.isFinite(options.probeTtlMs) ? options.probeTtlMs : PROBE_CACHE_TTL_MS
  const exec = typeof options.exec === 'function' ? options.exec : execText
  const probe = typeof options.probe === 'function' ? options.probe : probePort
  const networkInterfaces =
    typeof options.networkInterfaces === 'function'
      ? options.networkInterfaces
      : os.networkInterfaces
  // 这些状态等价于旧 index.js 中 apply() 闭包内的缓存；一个插件实例一个扫描器。
  const probeCache = new Map()
  const state = { socketTool: null }
  let cache = null
  let pending = null

  async function list(force) {
    if (!force && cache !== null && Date.now() - cache.at < ttlMs) return cache.payload
    if (pending !== null) return pending
    pending = scan(force === true, {
      exec,
      probe,
      probeTtlMs,
      state,
      probeCache,
      networkInterfaces,
    })
      .then(payload => {
        cache = { at: Date.now(), payload }
        return payload
      })
      .finally(() => {
        pending = null
      })
    return pending
  }

  function invalidate() {
    cache = null
  }

  return { list, invalidate }
}

// ---------------------------------------------------------------------------
// 扫描
// ---------------------------------------------------------------------------

/**
 * 把监听地址展开成本机真实可访问的主机名/IP。
 *
 * 通配监听（0.0.0.0 / ::）展开为环回地址和非 internal 网卡地址；
 * `::` 默认按双栈处理，同时展开 IPv4 与 IPv6。具体绑定地址保持原样，
 * IPv6 主机在拼接 URL 时用方括号包裹。
 */
export function serviceHosts(addresses, interfaces = os.networkInterfaces()) {
  const raw = Array.isArray(addresses) ? addresses : []
  const wildcardV4 = raw.includes('0.0.0.0') || raw.includes('*')
  const wildcardV6 = raw.includes('::')
  // IPv6 通配监听通常为双栈，同时接受 IPv4 连接。
  const anyV4 = wildcardV4 || wildcardV6
  const externalV4 = []
  const externalV6 = []
  if (interfaces && typeof interfaces === 'object') {
    for (const entries of Object.values(interfaces)) {
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (!entry || entry.internal) continue
        const address = typeof entry.address === 'string' ? entry.address.trim() : ''
        if (!address || address === '0.0.0.0' || address === '::') continue
        const isV4 = entry.family === 'IPv4' || entry.family === 4
        const isV6 = entry.family === 'IPv6' || entry.family === 6
        if (isV4) {
          if (!externalV4.includes(address)) externalV4.push(address)
        } else if (isV6 && !address.toLowerCase().startsWith('fe80:')) {
          if (!externalV6.includes(address)) externalV6.push(address)
        }
      }
    }
  }

  const hosts = []
  const add = host => {
    if (host && !hosts.includes(host)) hosts.push(host)
  }
  if (anyV4 || raw.includes('127.0.0.1')) add('127.0.0.1')
  if (wildcardV6 || raw.includes('::1')) add('::1')
  if (anyV4) for (const host of externalV4) add(host)
  if (wildcardV6) for (const host of externalV6) add(host)
  for (const address of raw) {
    if (
      address === '*' ||
      address === '0.0.0.0' ||
      address === '::' ||
      address === '127.0.0.1' ||
      address === '::1'
    )
      continue
    add(address)
  }
  return hosts
}

function formatHostForUrl(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/** URL 展示主机：包含环回地址时补上 localhost 入口，同时保留所有真实绑定地址。 */
function serviceUrlHosts(hosts) {
  const list = Array.isArray(hosts) ? hosts : []
  const loopback = list.some(host => host === '127.0.0.1' || host === '::1' || host === 'localhost')
  if (!loopback) return list
  const result = ['localhost']
  for (const host of list) {
    if (!result.includes(host)) result.push(host)
  }
  return result
}

/** 探测目标：通配监听只探测对应协议的环回地址，避免对每个网卡地址重复请求。 */
function probeTargets(addresses) {
  const targets = []
  const add = host => {
    if (host && !targets.includes(host)) targets.push(host)
  }
  for (const address of Array.isArray(addresses) ? addresses : []) {
    if (address === '0.0.0.0' || address === '*') add('127.0.0.1')
    else if (address === '::') add('::1')
    else add(address)
  }
  return targets.length > 0 ? targets : ['127.0.0.1']
}

async function scan(force, deps) {
  const sockets = await listSockets(deps.exec, deps.state)
  if (sockets === null) {
    throw httpError(503, 'E_NO_TOOL', '无法枚举本地监听端口：lsof 与 ss 都不可用')
  }
  const interfaces =
    typeof deps.networkInterfaces === 'function' ? deps.networkInterfaces() : os.networkInterfaces()

  const groups = new Map()
  for (const socket of sockets) {
    const group = groups.get(socket.port) ?? {
      port: socket.port,
      addresses: new Set(),
      pids: new Set(),
      families: new Set(),
    }
    group.addresses.add(socket.addr === '*' ? '0.0.0.0' : socket.addr)
    group.pids.add(socket.pid)
    group.families.add(socket.family)
    groups.set(socket.port, group)
  }

  const pids = [...new Set(sockets.map(socket => socket.pid))].filter(
    pid => Number.isInteger(pid) && pid > 0,
  )
  const [processInfo, docker, cwdInfo] = await Promise.all([
    describePids(pids, deps.exec),
    dockerPublish(deps.exec),
    describeCwd(pids, deps.exec),
  ])

  const entries = [...groups.values()]
  const probed = await pool(entries, PROBE_CONCURRENCY, async group => {
    const pid = [...group.pids][0] ?? null
    const info = pid === null ? undefined : processInfo.get(pid)
    const processName = basename(commandOf(info))
    const addresses = [...group.addresses].sort()
    const exposed = addresses.some(addr => addr === '0.0.0.0' || addr === '::')
    const hosts = serviceHosts(addresses, interfaces)
    const targets = probeTargets(addresses)
    const httpInfo = NON_HTTP_PROCESS.test(processName)
      ? null
      : await cachedProbe(
          group.port,
          targets,
          force === true,
          deps.probeCache,
          deps.probeTtlMs,
          deps.probe,
        )
    const urlHosts = serviceUrlHosts(hosts)
    const urls =
      httpInfo === null
        ? []
        : urlHosts.map(host => `${httpInfo.scheme}://${formatHostForUrl(host)}:${group.port}/`)
    return {
      port: group.port,
      addresses,
      hosts,
      scope: exposed ? 'all' : 'local',
      pid,
      process: processName || (info === undefined ? '' : 'unknown'),
      command: truncate(commandOf(info), 300),
      user: info?.user ?? '',
      uid: info?.uid ?? -1,
      uptime: info?.etime ?? '',
      cwd: pid === null ? '' : (cwdInfo.get(pid) ?? ''),
      self: pid !== null && (pid === process.pid || pid === process.ppid),
      http: httpInfo,
      // 唯一的判定：拿到 HTTP 应答才算 Web，其余一律不是；不做进一步分类。
      web: httpInfo !== null,
      // 旧字段保留为首个可用地址；完整地址列表在 urls 中。
      url: urls[0] ?? null,
      urls,
      docker: docker.get(group.port) ?? null,
    }
  })

  probed.sort((a, b) => {
    const rank = item => (item.http !== null ? 0 : 1)
    return rank(a) - rank(b) || a.port - b.port
  })

  return {
    generatedAt: new Date().toISOString(),
    tool: deps.state.socketTool,
    services: probed,
    totals: {
      ports: probed.length,
      web: probed.filter(item => item.web === true).length,
    },
  }
}

async function listSockets(exec, state) {
  if (state.socketTool !== 'ss') {
    const output = await exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], CMD_TIMEOUT_MS)
    if (output !== null) {
      state.socketTool = 'lsof'
      return parseLsof(output)
    }
  }
  const output = await exec('ss', ['-ltnp'], CMD_TIMEOUT_MS)
  if (output !== null) {
    state.socketTool = 'ss'
    return parseSs(output)
  }
  return null
}

function parseLsof(output) {
  const rows = []
  for (const line of output.split('\n')) {
    const match = /^(\S+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(IPv4|IPv6)\s+\S+\s+\S+\s+TCP\s+(\S+)/.exec(
      line,
    )
    if (match === null) continue
    const socket = splitSocket(match[6])
    if (socket === null) continue
    const family = match[5]
    // macOS 的 lsof 对 IPv6 通配监听同样输出 *:port，需要按 TYPE 还原成 ::。
    const addr = socket.addr === '*' && family === 'IPv6' ? '::' : socket.addr
    rows.push({
      pid: Number(match[2]),
      user: match[3],
      family,
      addr,
      port: socket.port,
    })
  }
  return rows
}

function parseSs(output) {
  const rows = []
  for (const line of output.split('\n')) {
    const match = /^LISTEN\s+\d+\s+\d+\s+(\S+)\s+\S+(?:\s+users:\(\("([^"]+)",pid=(\d+))?/.exec(
      line,
    )
    if (match === null) continue
    const socket = splitSocket(match[1])
    if (socket === null) continue
    rows.push({
      pid: match[3] === undefined ? 0 : Number(match[3]),
      user: '',
      family: socket.addr.includes(':') ? 'IPv6' : 'IPv4',
      addr: socket.addr,
      port: socket.port,
    })
  }
  return rows
}

function splitSocket(text) {
  const index = text.lastIndexOf(':')
  if (index <= 0) return null
  const port = Number.parseInt(text.slice(index + 1), 10)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  let addr = text.slice(0, index)
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1)
  return { addr, port }
}

async function describePids(pids, exec = execText) {
  const map = new Map()
  if (pids.length === 0) return map
  const output = await exec(
    'ps',
    ['-o', 'pid=,ppid=,uid=,user=,etime=,command=', '-p', pids.join(',')],
    CMD_TIMEOUT_MS,
  )
  if (output === null) return map
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line)
    if (match === null) continue
    map.set(Number(match[1]), {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      uid: Number(match[3]),
      user: match[4],
      etime: match[5],
      command: match[6].trim(),
    })
  }
  return map
}

/** 进程的工作目录：开发服务器通常在这里，用来给「按服务」分组一个比进程名更具体的名字。 */
async function describeCwd(pids, exec = execText) {
  const map = new Map()
  if (pids.length === 0) return map
  const output = await exec(
    'lsof',
    ['-a', '-Fn', '-p', pids.join(','), '-d', 'cwd'],
    CMD_TIMEOUT_MS,
  )
  if (output === null) return map
  let pid = 0
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      const parsed = Number(line.slice(1))
      pid = Number.isInteger(parsed) ? parsed : 0
      continue
    }
    if (line.startsWith('n') && pid > 0) {
      map.set(pid, line.slice(1).trim())
      pid = 0
    }
  }
  return map
}

async function dockerPublish(exec = execText) {
  const map = new Map()
  const output = await exec(
    'docker',
    ['ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Ports}}'],
    2500,
  )
  if (output === null) return map
  for (const line of output.split('\n')) {
    const [names, image, ports] = line.split('\t')
    if (names === undefined || names.trim() === '') continue
    for (const spec of (ports ?? '').split(',')) {
      const match = /(?:[\d.]+|\[[^\]]+\]):(\d+)->(\d+)\/tcp/.exec(spec)
      if (match === null) continue
      const hostPort = Number(match[1])
      if (map.has(hostPort)) continue
      map.set(hostPort, {
        container: names.trim(),
        image: (image ?? '').trim(),
        containerPort: Number(match[2]),
      })
    }
  }
  return map
}

// ---------------------------------------------------------------------------
// HTTP 探测
// ---------------------------------------------------------------------------

async function cachedProbe(port, hosts, force, cache, ttlMs, probe) {
  const targets = Array.isArray(hosts) && hosts.length > 0 ? hosts : ['127.0.0.1']
  const key = `${port}|${targets.join(',')}`
  const hit = cache.get(key)
  if (!force && hit !== undefined && Date.now() - hit.at < ttlMs) return hit.value
  let value = null
  for (const host of targets) {
    value = (await probe(port, false, host)) ?? (await probe(port, true, host))
    if (value !== null && value !== undefined) break
  }
  cache.set(key, { at: Date.now(), value })
  return value
}

function probePort(port, secure, host = '127.0.0.1') {
  return new Promise(resolve => {
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      resolve(value)
    }

    const transport = secure ? https : http
    let request
    try {
      request = transport.request(
        {
          host,
          port,
          path: '/',
          method: 'GET',
          timeout: PROBE_TIMEOUT_MS,
          rejectUnauthorized: false,
          headers: {
            accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
            'user-agent': `${PACKAGE}/0.1.0`,
          },
        },
        response => {
          let body = ''
          response.setEncoding('utf8')
          response.on('data', chunk => {
            if (body.length < PROBE_BODY_LIMIT) body += chunk
          })
          response.on('end', () => {
            finish({
              scheme: secure ? 'https' : 'http',
              status: response.statusCode ?? 0,
              server: headerText(response.headers.server),
              title: extractTitle(body),
            })
          })
          response.on('error', () => finish(null))
        },
      )
    } catch {
      finish(null)
      return
    }
    request.on('timeout', () => request.destroy())
    request.on('error', () => finish(null))
    request.end()
  })
}

function extractTitle(body) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)
  if (match === null) return ''
  const text = decodeEntities(match[1].replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim()
  return text.slice(0, 120)
}

function decodeEntities(text) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code) => {
    const lower = String(code).toLowerCase()
    if (lower.startsWith('#x')) {
      const value = Number.parseInt(lower.slice(2), 16)
      return Number.isInteger(value) ? String.fromCodePoint(value) : whole
    }
    if (lower.startsWith('#')) {
      const value = Number.parseInt(lower.slice(1), 10)
      return Number.isInteger(value) ? String.fromCodePoint(value) : whole
    }
    return ENTITIES[lower] ?? whole
  })
}

function headerText(value) {
  if (Array.isArray(value)) return value.join(', ')
  return typeof value === 'string' ? value : ''
}

// ---------------------------------------------------------------------------
// 停止进程
// ---------------------------------------------------------------------------

/**
 * 停止监听指定端口的进程。
 *
 * 与旧实现不同：force 不会直接发 SIGKILL，而是先 SIGTERM，进程在宽限期内
 * 未退出时才补发 SIGKILL。这样「强制结束」只用于真正卡住的进程。
 *
 * @param {{ pid?: unknown, port?: unknown, force?: unknown }} body
 */
export function stopPortProcess(body) {
  return stopProcess(body)
}

async function stopProcess(body, deps = {}) {
  const exec = deps.exec ?? execText
  const state = deps.state ?? { socketTool: null }
  const invalidate = deps.invalidate ?? (() => {})
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal))
  const alive = deps.isAlive ?? isAlive
  const wait = deps.delay ?? delay

  const pid = Number(body?.pid)
  const port = Number(body?.port)
  if (!Number.isInteger(pid) || pid <= 1) throw httpError(400, 'E_BAD_PID', '缺少有效的进程号')
  if (!Number.isInteger(port) || port <= 0 || port > 65535)
    throw httpError(400, 'E_BAD_PORT', '缺少有效的端口号')
  if (pid === process.pid || pid === process.ppid) {
    throw httpError(403, 'E_SELF', '这是 DSH 自身的进程，已拒绝停止')
  }

  const sockets = await listSockets(exec, state)
  if (sockets === null) throw httpError(503, 'E_NO_TOOL', '无法枚举本地监听端口')
  const owns = sockets.some(socket => socket.pid === pid && socket.port === port)
  if (!owns)
    throw httpError(409, 'E_NOT_OWNER', `进程 ${pid} 已经不在端口 ${port} 上监听，可能已经停止`)

  const force = body?.force === true
  signalOrThrow(kill, pid, 'SIGTERM')
  invalidate()
  if (await waitForExit(alive, wait, pid, 1500)) {
    return { stopped: true, pid, port, force, process: '' }
  }
  // 宽限期内没退出：只有显式 force 才升级为 SIGKILL。
  if (force) {
    signalOrThrow(kill, pid, 'SIGKILL')
    invalidate()
    if (await waitForExit(alive, wait, pid, 1500)) {
      return { stopped: true, pid, port, force, process: '' }
    }
  }
  return { stopped: false, pid, port, force }
}

function signalOrThrow(kill, pid, signal) {
  try {
    kill(pid, signal)
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      throw httpError(403, 'E_PERM', '没有权限停止这个进程（可能属于其他用户或系统）')
    }
    if (error?.code === 'ESRCH') throw httpError(409, 'E_GONE', '进程已经退出')
    throw error
  }
}

async function waitForExit(alive, wait, pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await wait(150)
    if (!alive(pid)) return true
  }
  return !alive(pid)
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

// ---------------------------------------------------------------------------
// 项目关联（纯函数）
// ---------------------------------------------------------------------------

/**
 * 把端口服务关联到项目。匹配优先级：
 *   1. cwd 前缀命中 project.localPath；
 *   2. 端口命中项目 Compose 已发布端口；
 *   3. Docker 容器名命中项目名。
 *
 * @param {Array<object>} projects 项目快照或配置列表
 * @param {Array<object>} services 端口服务列表
 * @returns {Array<{ projectId: string|null, reason: 'cwd'|'compose-port'|'docker'|null }>}
 */
export function associate(projects, services) {
  const projectList = Array.isArray(projects) ? projects : []
  const serviceList = Array.isArray(services) ? services : []
  return serviceList.map(service => {
    const cwd = normalizeFsPath(service?.cwd)
    if (cwd) {
      for (const project of projectList) {
        const base = normalizeFsPath(project?.localPath)
        if (base && isWithin(cwd, base)) {
          return { projectId: project?.id ?? null, reason: 'cwd' }
        }
      }
    }

    const port = Number(service?.port)
    if (Number.isInteger(port) && port > 0) {
      for (const project of projectList) {
        if (composePortsOf(project).has(port)) {
          return { projectId: project?.id ?? null, reason: 'compose-port' }
        }
      }
    }

    const container = service?.docker?.container
    if (typeof container === 'string' && container.trim()) {
      for (const project of projectList) {
        if (containerMatchesProject(container, project)) {
          return { projectId: project?.id ?? null, reason: 'docker' }
        }
      }
    }

    return { projectId: null, reason: null }
  })
}

/** 规范化文件系统路径：去空白、去尾部斜杠（根路径保留）。 */
function normalizeFsPath(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text) return ''
  return text.length > 1 ? text.replace(/[\\/]+$/, '') : text
}

/** cwd 是否位于 base 之内（含 base 本身），按路径分隔符做边界判断。 */
function isWithin(cwd, base) {
  if (cwd === base) return true
  return cwd.startsWith(`${base}/`) || cwd.startsWith(`${base}\\`)
}

/** 收集项目 Compose 已发布端口；兼容项目快照与 Compose 详情两种结构。 */
function composePortsOf(project) {
  const ports = new Set()
  const groups = []
  if (Array.isArray(project?.services)) groups.push(project.services)
  if (Array.isArray(project?.compose?.services)) groups.push(project.compose.services)
  if (Array.isArray(project?.running?.services)) groups.push(project.running.services)
  for (const group of groups) {
    for (const service of group) {
      for (const entry of Array.isArray(service?.ports) ? service.ports : []) {
        const published = Number(entry?.published ?? entry)
        if (Number.isInteger(published) && published > 0) ports.add(published)
      }
    }
  }
  return ports
}

/** Docker 容器名与项目名匹配：兼容 `name-service-1`、`name_service_1` 等写法。 */
function containerMatchesProject(container, project) {
  const candidate = normalizeContainerName(container)
  if (!candidate) return false
  for (const raw of [project?.name, project?.repo]) {
    const name = normalizeContainerName(raw)
    if (!name) continue
    if (
      candidate === name ||
      candidate.startsWith(`${name}-`) ||
      candidate.endsWith(`-${name}`) ||
      candidate.includes(`-${name}-`)
    ) {
      return true
    }
  }
  return false
}

function normalizeContainerName(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

async function execText(command, args, timeoutMs) {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    })
    return typeof stdout === 'string' ? stdout : ''
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    if (typeof error?.stdout === 'string') return error.stdout
    return ''
  }
}

async function pool(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

function commandOf(info) {
  if (info === undefined || info === null) return ''
  return typeof info.command === 'string' ? info.command : ''
}

function basename(command) {
  if (typeof command !== 'string' || command === '') return ''
  // macOS 的 .app 包命令行里带空格（/Applications/Visual Studio Code.app/...），
  // 先认 .app 再退回首个参数，避免把 "Visual" 当成进程名。
  const app = /^(.*?\.app)\//.exec(command)
  if (app !== null) {
    const parts = app[1].split('/')
    return (parts[parts.length - 1] ?? '').replace(/\.app$/, '')
  }
  const first = command.trim().split(/\s+/)[0]
  const parts = first.split('/')
  return parts[parts.length - 1] ?? ''
}

function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function httpError(status, code, message) {
  const error = new Error(message)
  error.status = status
  error.code = code
  return error
}

// ---------------------------------------------------------------------------
// 测试入口
// ---------------------------------------------------------------------------

export const __internals = {
  scan,
  serviceHosts,
  formatHostForUrl,
  listSockets,
  parseLsof,
  parseSs,
  splitSocket,
  describePids,
  describeCwd,
  dockerPublish,
  probePort,
  cachedProbe,
  extractTitle,
  decodeEntities,
  headerText,
  stopProcess,
  isAlive,
  pool,
  execText,
  delay,
  truncate,
  basename,
  commandOf,
  associate,
  composePortsOf,
  containerMatchesProject,
}
