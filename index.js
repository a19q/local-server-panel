/**
 * Host half of the Local server panel bundle.
 *
 * 合并两套能力：
 *   - 本地部署项目追踪（Git / GitHub / Compose / 凭证），来自 deployment-manager；
 *   - 本机监听端口发现、HTTP 探测与停止进程，来自 dsh-local-services。
 *
 * 所有路由挂在 webServer 的 `/api/local-server-panel` 前缀下，只接受 loopback
 * 客户端，并校验 Host / Origin / Sec-Fetch-Site。项目与端口数据分开返回，
 * 不混进同一个快照。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DeploymentError, ProjectStore, testCredentialToken } from './core.js'
import { withOperationLog } from './operations.js'
import {
  CredentialError,
  CredentialStore,
  MAX_CREDENTIALS,
  normalizeHost,
  redact,
} from './credentials.js'
import { associate, createPortScanner, stopPortProcess } from './ports.js'

const API_PREFIX = '/api/local-server-panel'
const MAX_BODY_BYTES = 64 * 1024
const PANEL_DIR_NAME = 'local-server-panel'
const LEGACY_DIR_NAME = 'deployment-manager'

export const inject = ['webServer']

// ---------------------------------------------------------------------------
// 数据目录与首次迁移
// ---------------------------------------------------------------------------

/**
 * 解析数据文件位置。
 *
 * 优先级：新环境变量 > 旧环境变量 > 新默认目录。只有两个文件都走默认路径时
 * 才允许从旧目录迁移，避免把测试或自定义路径意外覆盖。
 */
export function resolveStoragePaths(env = process.env) {
  const home = env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const directory = path.join(home, PANEL_DIR_NAME)
  const dataOverride = env.DSH_LOCAL_SERVER_PANEL_DATA_FILE || env.DSH_DEPLOYMENT_DATA_FILE
  const credentialsOverride =
    env.DSH_LOCAL_SERVER_PANEL_CREDENTIALS_FILE || env.DSH_DEPLOYMENT_CREDENTIALS_FILE
  return {
    directory,
    legacyDirectory: path.join(home, LEGACY_DIR_NAME),
    dataFile: dataOverride ? path.resolve(dataOverride) : path.join(directory, 'projects.json'),
    credentialsFile: credentialsOverride
      ? path.resolve(credentialsOverride)
      : path.join(directory, 'credentials.json'),
    usingDefaults: !dataOverride && !credentialsOverride,
  }
}

/**
 * 首次启动迁移：复制（绝不移动或删除）旧目录的项目与凭证文件。
 *
 * @returns {{ migrated: boolean, reason?: string }}
 */
export function migrateLegacyData(paths, deps = {}) {
  const io = deps.fs ?? fs
  if (!paths.usingDefaults) return { migrated: false, reason: 'overridden' }
  if (io.existsSync(paths.dataFile)) return { migrated: false, reason: 'exists' }

  const legacyData = path.join(paths.legacyDirectory, 'projects.json')
  if (!io.existsSync(legacyData)) return { migrated: false, reason: 'no-legacy' }

  io.mkdirSync(paths.directory, { recursive: true, mode: 0o700 })
  try {
    io.chmodSync(paths.directory, 0o700)
  } catch {
    /* best effort */
  }

  io.copyFileSync(legacyData, paths.dataFile)
  try {
    io.chmodSync(paths.dataFile, 0o600)
  } catch {
    /* best effort */
  }

  const legacyCredentials = path.join(paths.legacyDirectory, 'credentials.json')
  if (io.existsSync(legacyCredentials)) {
    io.copyFileSync(legacyCredentials, paths.credentialsFile)
    try {
      io.chmodSync(paths.credentialsFile, 0o600)
    } catch {
      /* best effort */
    }
  }
  return { migrated: true }
}

// ---------------------------------------------------------------------------
// HTTP 工具
// ---------------------------------------------------------------------------

function sendJson(response, status, body) {
  if (response.headersSent || response.writableEnded) return
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

async function snapshotWithOperations(store, options = {}) {
  const { value, operations } = await withOperationLog(() => store.snapshot(options))
  return { ...value, operations }
}

/** 端口路由的错误结构沿用 dsh-local-services：`{ ok: false, error }`。 */
function isPortError(error) {
  return (
    Number.isInteger(error?.status) &&
    typeof error?.code === 'string' &&
    error.code.startsWith('E_')
  )
}

function sendError(response, error) {
  if (isPortError(error)) {
    sendJson(response, error.status, {
      ok: false,
      error: { code: error.code, message: String(error.message ?? 'Unknown error') },
    })
    return
  }
  const known = error instanceof DeploymentError || error instanceof CredentialError
  const info = known
    ? { code: error.code, message: error.message, detail: error.detail ?? null }
    : {
        code: 'internal',
        message: String(error?.message ?? error ?? 'Unknown error'),
        detail: null,
      }
  let status = 500
  if (
    info.code === 'invalid_repo' ||
    info.code === 'invalid_path' ||
    info.code === 'invalid_json' ||
    info.code === 'body_too_large' ||
    info.code === 'invalid_host' ||
    info.code === 'invalid_token' ||
    info.code === 'invalid_name' ||
    info.code === 'credential_limit' ||
    info.code === 'invalid_branch'
  ) {
    status = 400
  } else if (info.code === 'duplicate') {
    status = 409
  } else if (info.code === 'unknown_project' || info.code === 'unknown_credential') {
    status = 404
  } else if (
    info.code.startsWith('github_') ||
    info.code.startsWith('gitlab_') ||
    info.code === 'compose_unavailable'
  ) {
    status = 502
  } else if (info.code === 'store_unavailable' || info.code === 'credentials_unavailable') {
    status = 503
  }
  sendJson(response, status, { error: info })
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new DeploymentError('body_too_large', 'Request body is too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(text)
        resolve(parsed && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(new DeploymentError('invalid_json', 'Request body must be valid JSON'))
      }
    })
    request.on('error', error => {
      reject(
        new DeploymentError(
          'invalid_json',
          'The request body could not be read',
          String(error?.message ?? error),
        ),
      )
    })
  })
}

function isLoopback(address) {
  if (typeof address !== 'string' || !address) return true
  return (
    address === '::1' ||
    address === '127.0.0.1' ||
    address.startsWith('127.') ||
    address.startsWith('::ffff:127.')
  )
}

function isLoopbackHostname(hostname) {
  return (
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    hostname === '127.0.0.1' ||
    hostname.startsWith('127.')
  )
}

function isLoopbackHostHeader(value) {
  if (!value) return true
  try {
    return isLoopbackHostname(new URL(`http://${value}`).hostname)
  } catch {
    return false
  }
}

function forbidden(response, message) {
  sendJson(response, 403, { error: { code: 'forbidden', message } })
}

function pathnameOf(request) {
  try {
    return new URL(request.url || '/', 'http://localhost').pathname
  } catch {
    return ''
  }
}

function searchParamsOf(request) {
  try {
    return new URL(request.url || '/', 'http://localhost').searchParams
  } catch {
    return new URLSearchParams()
  }
}

function forceRequested(request) {
  return searchParamsOf(request).get('force') === '1'
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const paths = resolveStoragePaths()
  try {
    const result = migrateLegacyData(paths)
    if (result.migrated) {
      console.info(
        '[local-server-panel] copied legacy deployment-manager data into',
        paths.directory,
      )
    }
  } catch (error) {
    // 迁移失败不阻塞启动：旧数据保持原样，新目录稍后由存储模块自行创建。
    console.warn('[local-server-panel] legacy data migration failed:', error?.message ?? error)
  }

  const credentials = config.credentials ?? new CredentialStore({ dataFile: paths.credentialsFile })
  const store =
    config.store ??
    new ProjectStore({
      dataFile: paths.dataFile,
      credentials,
      seed: config.seed !== false,
    })
  // 允许测试注入扫描器，生产环境使用真实实现（缓存与去重由扫描器自己维护）。
  const scanner = config.scanner ?? createPortScanner()

  const seedDirectories = []
  try {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory?.defaultDirectory) seedDirectories.push(workingDirectory.defaultDirectory)
  } catch {
    // 工作目录服务是可选的；没有它插件也能正常工作。
  }
  store.init(seedDirectories).catch(error => {
    console.warn('[local-server-panel] project store initialization failed:', error)
  })

  /**
   * 端口载荷：扫描结果 + 端口到项目的关联。
   *
   * 关联用项目快照的缓存视图（`store.projectCache`），不触发新的 Git/GitHub 检查；
   * 这样 5 秒轮询端口时不会连带发起网络请求。
   */
  async function portPayload(force) {
    const data = await scanner.list(force)
    let projects
    try {
      await store.ready
      // 快照缓存是 ProjectStore 的只读视图；缺失时退回配置项（只有 localPath）。
      const cache = store.projectCache instanceof Map ? store.projectCache : null
      projects = store.listConfigs().map(config => cache?.get(config.id) ?? config)
    } catch {
      // 项目仓库不可用时端口照常返回，只是没有关联。
      projects = []
    }
    const associations = associate(projects, data.services)
    return {
      ...data,
      associations: data.services.map((service, index) => ({
        port: service.port,
        projectId: associations[index].projectId,
        reason: associations[index].reason,
      })),
    }
  }

  /**
   * 只返回凭证元数据。Token 永不出现在任何响应里，浏览器无法持有。
   */
  function credentialSnapshot() {
    return {
      credentials: credentials.list(),
      maxHosts: MAX_CREDENTIALS,
      environmentFallback: {
        host: 'github.com',
        available: credentials.resolveToken('github.com')?.source === 'environment',
      },
    }
  }

  async function testCredential(hostInput) {
    const host = normalizeHost(hostInput)
    if (!host) {
      throw new CredentialError('invalid_host', 'Enter a valid HTTPS host name without a path')
    }
    const resolved = credentials.resolveToken(host)
    if (!resolved) {
      throw new CredentialError('unknown_credential', 'No credential is stored for this host')
    }
    try {
      const result = await testCredentialToken(host, resolved.token, resolved.source)
      return { ...result, source: resolved.source }
    } catch (error) {
      if (error instanceof DeploymentError) {
        // 纵深防御：任何错误详情都不能回显 token。
        throw new DeploymentError(
          error.code,
          error.message,
          error.detail === undefined || error.detail === null
            ? null
            : redact(String(error.detail), [resolved.token]),
        )
      }
      throw error
    }
  }

  async function handle(request, response) {
    if (!isLoopback(request.socket?.remoteAddress)) {
      forbidden(response, 'This API is available to loopback clients only')
      return
    }
    if (!isLoopbackHostHeader(request.headers.host)) {
      forbidden(response, 'This API is available through a loopback host name only')
      return
    }
    const origin = request.headers.origin
    if (origin && origin !== 'null') {
      try {
        const parsed = new URL(origin)
        if (!isLoopbackHostname(parsed.hostname)) {
          forbidden(response, 'Cross-origin access is not allowed')
          return
        }
        if (request.headers.host && parsed.host !== request.headers.host) {
          forbidden(response, 'Cross-origin access is not allowed')
          return
        }
      } catch {
        forbidden(response, 'Cross-origin access is not allowed')
        return
      }
    }
    const fetchSite = request.headers['sec-fetch-site']
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      forbidden(response, 'Cross-site access is not allowed')
      return
    }

    const pathname = pathnameOf(request)
    if (!pathname.startsWith(API_PREFIX)) {
      sendJson(response, 404, {
        error: { code: 'not_found', message: 'Unknown local-server-panel route' },
      })
      return
    }
    const suffix = pathname.slice(API_PREFIX.length).replace(/\/+$/, '') || '/'
    const method = String(request.method || 'GET').toUpperCase()

    if (method === 'OPTIONS') {
      response.writeHead(204, {
        allow: 'GET, POST, OPTIONS',
        'cache-control': 'no-store',
      })
      response.end()
      return
    }

    // ---- 健康检查 ---------------------------------------------------------

    if (method === 'GET' && suffix === '/health') {
      sendJson(response, 200, { ok: true })
      return
    }

    // ---- 项目 -------------------------------------------------------------

    if (method === 'GET' && suffix === '/projects') {
      const snapshot = await snapshotWithOperations(store, { force: forceRequested(request) })
      sendJson(response, 200, snapshot)
      return
    }

    if (method === 'GET' && suffix === '/projects/branches') {
      await store.ready
      if (store.initError) {
        throw new DeploymentError(
          'store_unavailable',
          'The project store could not be initialized',
          store.initError,
        )
      }
      const projectId = searchParamsOf(request).get('id') || ''
      const project = store.projectById(projectId)
      if (!project) throw new DeploymentError('unknown_project', 'Project not found')
      const auth = store.authFor(project)
      const info = await store.fetchBranches(
        project,
        forceRequested(request),
        auth.token,
        auth.credential,
      )
      sendJson(response, 200, info)
      return
    }

    if (method === 'POST' && suffix === '/projects') {
      const body = await readJsonBody(request)
      await store.addProject({
        repoUrl: body.repoUrl,
        localPath: body.localPath,
        name: body.name,
      })
      const snapshot = await snapshotWithOperations(store)
      sendJson(response, 200, snapshot)
      return
    }

    if (method === 'POST' && suffix === '/projects/baseline') {
      const body = await readJsonBody(request)
      if (typeof body.id !== 'string' || !body.id) {
        throw new DeploymentError('unknown_project', 'Project not found')
      }
      await store.setBaseline(body.id, body.branch)
      const snapshot = await snapshotWithOperations(store)
      sendJson(response, 200, snapshot)
      return
    }

    if (method === 'POST' && suffix === '/remove') {
      const body = await readJsonBody(request)
      if (typeof body.id !== 'string' || !body.id) {
        throw new DeploymentError('unknown_project', 'Project not found')
      }
      await store.removeProject(body.id)
      const snapshot = await store.snapshot()
      sendJson(response, 200, snapshot)
      return
    }

    if (method === 'POST' && suffix === '/refresh') {
      const body = await readJsonBody(request)
      const projectId = typeof body.id === 'string' && body.id ? body.id : null
      const snapshot = await snapshotWithOperations(store, { force: true, projectId })
      sendJson(response, 200, snapshot)
      return
    }

    // ---- 凭证 -------------------------------------------------------------

    if (method === 'GET' && suffix === '/credentials/anonymous-rate-limit') {
      // 匿名额度按出口 IP 共享，不能解析已保存的凭证或环境令牌。
      const { rateLimit } = await testCredentialToken('github.com', null, 'anonymous')
      sendJson(response, 200, rateLimit)
      return
    }

    if (method === 'GET' && suffix === '/credentials') {
      sendJson(response, 200, credentialSnapshot())
      return
    }

    if (method === 'POST' && suffix === '/credentials') {
      const body = await readJsonBody(request)
      credentials.set({ host: body.host, token: body.token, name: body.name })
      // 旧 token 拉取的 release/compare 缓存必须丢弃，下次快照用新 token。
      store.clearRemoteCaches()
      sendJson(response, 200, credentialSnapshot())
      return
    }

    if (method === 'POST' && suffix === '/credentials/remove') {
      const body = await readJsonBody(request)
      credentials.remove(body.host)
      store.clearRemoteCaches()
      sendJson(response, 200, credentialSnapshot())
      return
    }

    if (method === 'POST' && suffix === '/credentials/test') {
      const body = await readJsonBody(request)
      sendJson(response, 200, await testCredential(body.host))
      return
    }

    // ---- 端口与本地服务 ---------------------------------------------------

    if (method === 'GET' && suffix === '/ports') {
      const force = searchParamsOf(request).get('refresh') === '1'
      sendJson(response, 200, { ok: true, data: await portPayload(force) })
      return
    }

    if (method === 'POST' && suffix === '/ports/refresh') {
      sendJson(response, 200, { ok: true, data: await portPayload(true) })
      return
    }

    if (method === 'POST' && suffix === '/ports/stop') {
      const body = await readJsonBody(request)
      const result = await stopPortProcess(body)
      // 停止请求成功后立刻作废缓存，下一次读取必须重新枚举，避免显示已退出进程。
      scanner.invalidate()
      sendJson(response, 200, { ok: true, data: result })
      return
    }

    sendJson(response, 404, {
      error: { code: 'not_found', message: 'Unknown local-server-panel route' },
    })
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: (request, response) => {
          handle(request, response).catch(error => {
            console.warn('[local-server-panel] request failed:', error?.message ?? error)
            try {
              sendError(response, error)
            } catch {
              // socket 可能已经断开，没有其他需要清理的资源。
            }
          })
        },
      }),
    'local-server-panel: HTTP API',
  )
}
