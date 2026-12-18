import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../index.js'

const PREFIX = '/api/local-server-panel'

/** 端口扫描桩：不执行任何外部命令，返回固定契约数据。 */
function stubScanner() {
  const state = { invalidated: 0, calls: [] }
  return {
    state,
    async list(force) {
      state.calls.push(force === true)
      return {
        generatedAt: '2026-01-01T00:00:00.000Z',
        tool: 'lsof',
        services: [
          {
            port: 3000,
            addresses: ['127.0.0.1'],
            scope: 'local',
            pid: 4242,
            process: 'node',
            command: 'node server.js',
            user: 'tester',
            uid: 501,
            uptime: '00:10',
            cwd: '/tmp/example',
            self: false,
            http: { scheme: 'http', status: 200, server: 'node', title: 'Example' },
            web: true,
            url: 'http://localhost:3000',
            docker: null,
          },
        ],
        totals: { ports: 1, web: 1 },
      }
    },
    invalidate() {
      state.invalidated += 1
    },
  }
}

function startServer(config = {}) {
  const routes = []
  const ctx = {
    get() {
      return undefined
    },
    effect(callback) {
      return callback()
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
  apply(ctx, { seed: false, ...config })
  assert.equal(routes.length, 1)
  const server = http.createServer((request, response) => {
    routes[0].handler(request, response)
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ server, base: `http://127.0.0.1:${port}${PREFIX}` })
    })
  })
}

/** 设置新插件的测试环境变量，并返回恢复函数。 */
function useTempStorage() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lsdm-api-test-'))
  const names = [
    'DSH_LOCAL_SERVER_PANEL_DATA_FILE',
    'DSH_LOCAL_SERVER_PANEL_CREDENTIALS_FILE',
    'DSH_DEPLOYMENT_DATA_FILE',
    'DSH_DEPLOYMENT_CREDENTIALS_FILE',
  ]
  const previous = names.map(name => [name, process.env[name]])
  process.env.DSH_LOCAL_SERVER_PANEL_DATA_FILE = path.join(directory, 'projects.json')
  process.env.DSH_LOCAL_SERVER_PANEL_CREDENTIALS_FILE = path.join(directory, 'credentials.json')
  // 确保旧名不会覆盖新名。
  delete process.env.DSH_DEPLOYMENT_DATA_FILE
  delete process.env.DSH_DEPLOYMENT_CREDENTIALS_FILE
  return {
    directory,
    restore() {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    },
  }
}

test('credential API never returns the token', async () => {
  const storage = useTempStorage()
  const { server, base } = await startServer({ scanner: stubScanner() })
  const token = 'token-value-123456'
  try {
    const empty = await fetch(`${base}/credentials`).then(response => response.text())
    assert.equal(empty.includes(token), false)
    assert.deepEqual(JSON.parse(empty).credentials, [])

    const savedResponse = await fetch(`${base}/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: 'https://ghe.example.com/', token, name: 'Work account' }),
    })
    assert.equal(savedResponse.status, 200)
    const savedText = await savedResponse.text()
    assert.equal(savedText.includes(token), false)
    const saved = JSON.parse(savedText)
    assert.equal(saved.credentials.length, 1)
    assert.equal(saved.credentials[0].host, 'ghe.example.com')
    assert.equal(saved.credentials[0].name, 'Work account')
    assert.equal(saved.credentials[0].token, undefined)

    const file = process.env.DSH_LOCAL_SERVER_PANEL_CREDENTIALS_FILE
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(fs.readFileSync(file, 'utf8').includes(token), true)

    const listedText = await fetch(`${base}/credentials`).then(response => response.text())
    assert.equal(listedText.includes(token), false)

    const renamedResponse = await fetch(`${base}/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: 'ghe.example.com', name: 'Renamed account' }),
    })
    assert.equal(renamedResponse.status, 200)
    const renamedText = await renamedResponse.text()
    assert.equal(renamedText.includes(token), false)
    const renamed = JSON.parse(renamedText)
    assert.equal(renamed.credentials[0].name, 'Renamed account')
    assert.equal(fs.readFileSync(file, 'utf8').includes(token), true)

    const unnamedResponse = await fetch(`${base}/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: 'ghe.example.com', token }),
    })
    assert.equal(unnamedResponse.status, 400)
    assert.equal((await unnamedResponse.json()).error.code, 'invalid_name')

    const removed = await fetch(`${base}/credentials/remove`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: 'ghe.example.com' }),
    }).then(response => response.json())
    assert.deepEqual(removed.credentials, [])
    assert.equal(JSON.stringify(removed).includes(token), false)
  } finally {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(storage.directory, { recursive: true, force: true })
    storage.restore()
  }
})

test('anonymous GitHub quota ignores environment and saved tokens and isolates network failures', async t => {
  const storage = useTempStorage()
  const previous = process.env.GITHUB_TOKEN
  process.env.GITHUB_TOKEN = 'environment-token-123456'
  const { server, base } = await startServer({ scanner: stubScanner() })
  const localFetch = globalThis.fetch
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, authorized: new Headers(options.headers).has('authorization') })
    if (calls.length > 2) throw new Error('offline')
    const remaining = calls.length === 1 ? 42 : 0
    return Response.json({ resources: { core: { limit: 60, remaining } } })
  })
  try {
    const quota = `${base}/credentials/anonymous-rate-limit`
    const first = await localFetch(quota)
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { limit: 60, remaining: 42, resetAt: null })

    const saved = await localFetch(`${base}/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: 'github.com', token: 'saved-token-123456', name: 'GitHub' }),
    })
    assert.equal(saved.status, 200)
    assert.equal((await localFetch(quota).then(response => response.json())).remaining, 0)
    assert.equal((await localFetch(quota)).status, 502)
    const listed = await localFetch(`${base}/credentials`).then(response => response.json())
    assert.equal(listed.credentials[0].host, 'github.com')
    assert.deepEqual(
      calls,
      Array(3).fill({ url: 'https://api.github.com/rate_limit', authorized: false }),
    )
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previous
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(storage.directory, { recursive: true, force: true })
    storage.restore()
  }
})

test('credential API rejects an embedded-credential host without echoing it', async () => {
  const storage = useTempStorage()
  const { server, base } = await startServer({ scanner: stubScanner() })
  const secret = 'embedded-secret-value'
  try {
    const response = await fetch(`${base}/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: `https://user:${secret}@ghe.example.com`,
        token: 'token-value-123456',
        name: 'Work account',
      }),
    })
    assert.equal(response.status, 400)
    const text = await response.text()
    assert.equal(text.includes(secret), false)
    assert.equal(JSON.parse(text).error.code, 'invalid_host')
  } finally {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(storage.directory, { recursive: true, force: true })
    storage.restore()
  }
})

test('/ports returns the dsh-local-services contract without projects', async () => {
  const storage = useTempStorage()
  const scanner = stubScanner()
  const { server, base } = await startServer({ scanner })
  try {
    const response = await fetch(`${base}/ports`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(Array.isArray(body.data.services), true)
    assert.equal(body.data.services.length, 1)
    assert.equal(body.data.services[0].port, 3000)
    assert.equal(body.data.services[0].web, true)
    assert.equal(body.data.services[0].url, 'http://localhost:3000')
    assert.equal(body.data.services[0].docker, null)
    assert.deepEqual(body.data.totals, { ports: 1, web: 1 })
    // 端口数据不能混进 projects 快照。
    assert.equal('projects' in body.data, false)
    // 关联字段必须存在；无项目时全部为 null。
    assert.equal(Array.isArray(body.data.associations), true)
    assert.deepEqual(body.data.associations, [{ port: 3000, projectId: null, reason: null }])

    const forced = await fetch(`${base}/ports?refresh=1`).then(item => item.json())
    assert.equal(forced.ok, true)
    assert.deepEqual(scanner.state.calls, [false, true])
  } finally {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(storage.directory, { recursive: true, force: true })
    storage.restore()
  }
})

test('non-loopback Origin is rejected', async () => {
  const storage = useTempStorage()
  const { server, base } = await startServer({ scanner: stubScanner() })
  try {
    const response = await fetch(`${base}/health`, {
      headers: { origin: 'https://evil.example' },
    })
    assert.equal(response.status, 403)
    const body = await response.json()
    assert.equal(body.error.code, 'forbidden')
  } finally {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(storage.directory, { recursive: true, force: true })
    storage.restore()
  }
})

test('/ports/stop rejects a request without a valid pid', async () => {
  const storage = useTempStorage()
  const { server, base } = await startServer({ scanner: stubScanner() })
  try {
    const response = await fetch(`${base}/ports/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ port: 3000 }),
    })
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'E_BAD_PID')
  } finally {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(storage.directory, { recursive: true, force: true })
    storage.restore()
  }
})

test('/ports/stop refuses to stop the DSH process itself', async () => {
  const storage = useTempStorage()
  const scanner = stubScanner()
  const { server, base } = await startServer({ scanner })
  try {
    const response = await fetch(`${base}/ports/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pid: process.pid, port: 3000 }),
    })
    assert.equal(response.status, 403)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'E_SELF')
    // 拒绝发生在枚举之前，扫描缓存不应被作废。
    assert.equal(scanner.state.invalidated, 0)
  } finally {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(storage.directory, { recursive: true, force: true })
    storage.restore()
  }
})

test('/health responds ok', async () => {
  const storage = useTempStorage()
  const { server, base } = await startServer({ scanner: stubScanner() })
  try {
    const response = await fetch(`${base}/health`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
  } finally {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(storage.directory, { recursive: true, force: true })
    storage.restore()
  }
})
