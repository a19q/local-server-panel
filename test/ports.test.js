import test from 'node:test'
import assert from 'node:assert/strict'

import { __internals, associate, createPortScanner, stopPortProcess } from '../ports.js'

const {
  scan,
  serviceHosts,
  parseLsof,
  parseSs,
  splitSocket,
  extractTitle,
  stopProcess,
  associate: associateInternal,
} = __internals

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

const LSOF_SAMPLE = [
  'COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME',
  'node      501 levi   23u  IPv4 0x1234567890abcdef      0t0  TCP 127.0.0.1:3000 (LISTEN)',
  'node      501 levi   24u  IPv4 0x1234567890abcdea      0t0  TCP *:3000 (LISTEN)',
  'postgres  600 levi    7u  IPv6 0x1234567890abcdeb      0t0  TCP [::1]:5432 (LISTEN)',
].join('\n')

test('parseLsof extracts pid, family, address and port', () => {
  const rows = parseLsof(LSOF_SAMPLE)
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], {
    pid: 501,
    user: 'levi',
    family: 'IPv4',
    addr: '127.0.0.1',
    port: 3000,
  })
  assert.equal(rows[1].addr, '*')
  assert.equal(rows[2].addr, '::1')
  assert.equal(rows[2].port, 5432)
  assert.equal(rows[2].family, 'IPv6')
})

test('parseLsof ignores header and non-TCP rows', () => {
  assert.deepEqual(parseLsof('COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME'), [])
  assert.deepEqual(parseLsof(''), [])
})

test('parseLsof restores IPv6 wildcard addresses from lsof TYPE column', () => {
  const rows = parseLsof(
    [
      'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME',
      'node 501 levi 20u IPv4 0x1 0t0 TCP *:3000 (LISTEN)',
      'node 501 levi 21u IPv6 0x2 0t0 TCP *:5173 (LISTEN)',
    ].join('\n'),
  )
  assert.equal(rows[0].addr, '*')
  assert.equal(rows[1].addr, '::')
  assert.equal(rows[1].family, 'IPv6')
})

const SS_SAMPLE = [
  'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
  'LISTEN 0      128          127.0.0.1:3000       0.0.0.0:*     users:(("node",pid=501,fd=23))',
  'LISTEN 0      128                [::]:8080          [::]:*     users:(("docker-proxy",pid=700,fd=4))',
  'LISTEN 0      128                 *:9000             *:*',
].join('\n')

test('parseSs extracts pid, family, address and port', () => {
  const rows = parseSs(SS_SAMPLE)
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], { pid: 501, user: '', family: 'IPv4', addr: '127.0.0.1', port: 3000 })
  assert.equal(rows[1].addr, '::')
  assert.equal(rows[1].pid, 700)
  assert.equal(rows[1].family, 'IPv6')
  assert.equal(rows[2].pid, 0)
  assert.equal(rows[2].port, 9000)
})

test('splitSocket validates the port range', () => {
  assert.deepEqual(splitSocket('127.0.0.1:3000'), { addr: '127.0.0.1', port: 3000 })
  assert.deepEqual(splitSocket('[::1]:8080'), { addr: '::1', port: 8080 })
  assert.equal(splitSocket('nonsense'), null)
  assert.equal(splitSocket('127.0.0.1:0'), null)
  assert.equal(splitSocket('127.0.0.1:70000'), null)
})

test('extractTitle decodes entities and strips tags', () => {
  assert.equal(extractTitle('<html><title> Hello &amp; World </title></html>'), 'Hello & World')
  assert.equal(extractTitle('<title><b>Bold</b> title</title>'), 'Bold title')
  assert.equal(extractTitle('<title>&#65;&#x42;</title>'), 'AB')
  assert.equal(extractTitle('<html></html>'), '')
})

test('serviceHosts expands wildcard binds into real local addresses', () => {
  const interfaces = {
    lo0: [
      { family: 'IPv4', address: '127.0.0.1', internal: true },
      { family: 'IPv6', address: '::1', internal: true },
    ],
    en0: [
      { family: 'IPv4', address: '192.168.1.20', internal: false },
      { family: 'IPv6', address: 'fe80::1', internal: false },
      { family: 'IPv6', address: 'fd00::20', internal: false },
    ],
  }
  assert.deepEqual(serviceHosts(['127.0.0.1'], interfaces), ['127.0.0.1'])
  assert.deepEqual(serviceHosts(['::1'], interfaces), ['::1'])
  assert.deepEqual(serviceHosts(['192.168.1.20'], interfaces), ['192.168.1.20'])
  assert.deepEqual(serviceHosts(['0.0.0.0'], interfaces), ['127.0.0.1', '192.168.1.20'])
  assert.deepEqual(serviceHosts(['::'], interfaces), [
    '127.0.0.1',
    '::1',
    '192.168.1.20',
    'fd00::20',
  ])
  assert.deepEqual(serviceHosts(['0.0.0.0', '127.0.0.1'], interfaces), [
    '127.0.0.1',
    '192.168.1.20',
  ])
})

// ---------------------------------------------------------------------------
// 扫描聚合（全部使用可注入桩，不执行真实命令）
// ---------------------------------------------------------------------------

function fakeExec() {
  return async (command, args) => {
    if (command === 'lsof' && args.includes('-iTCP')) return LSOF_SAMPLE
    if (command === 'lsof') {
      // describeCwd：p<pid> 后紧跟 n<cwd>。
      return 'p501\nn/Users/example/app\n'
    }
    if (command === 'ps') return '  501   1  501 levi 00:10 node server.js\n'
    if (command === 'docker') return 'app-web-1\tapp:latest\t0.0.0.0:3000->3000/tcp\n'
    return null
  }
}

function fakeProbe() {
  return async (port, secure) =>
    port === 3000 && !secure
      ? { scheme: 'http', status: 200, server: 'node', title: 'Example' }
      : null
}

test('scan aggregates sockets by port and fills process, cwd and docker data', async () => {
  const state = { socketTool: null }
  const networkInterfaces = () => ({
    en0: [{ family: 'IPv4', address: '192.168.1.20', internal: false }],
  })
  const payload = await scan(false, {
    exec: fakeExec(),
    probe: fakeProbe(),
    probeTtlMs: 0,
    state,
    probeCache: new Map(),
    networkInterfaces,
  })

  assert.equal(state.socketTool, 'lsof')
  assert.equal(payload.tool, 'lsof')
  assert.equal(typeof payload.generatedAt, 'string')
  assert.deepEqual(payload.totals, { ports: 2, web: 1 })

  const [web, pg] = payload.services
  assert.equal(web.port, 3000)
  assert.equal(web.pid, 501)
  assert.equal(web.process, 'node')
  assert.equal(web.command, 'node server.js')
  assert.equal(web.cwd, '/Users/example/app')
  assert.equal(web.self, false)
  assert.equal(web.web, true)
  assert.equal(web.url, 'http://localhost:3000/')
  assert.deepEqual(web.urls, [
    'http://localhost:3000/',
    'http://127.0.0.1:3000/',
    'http://192.168.1.20:3000/',
  ])
  assert.deepEqual(web.hosts, ['127.0.0.1', '192.168.1.20'])
  assert.equal(web.scope, 'all') // 0.0.0.0 与 127.0.0.1 同时出现
  assert.deepEqual(web.addresses, ['0.0.0.0', '127.0.0.1'])
  assert.deepEqual(web.docker, { container: 'app-web-1', image: 'app:latest', containerPort: 3000 })

  assert.equal(pg.port, 5432)
  assert.equal(pg.web, false)
  assert.equal(pg.url, null)
  assert.deepEqual(pg.urls, [])
  assert.deepEqual(pg.hosts, ['::1'])
  assert.equal(pg.http, null)
  // Web 服务排在前面，其余按端口升序。
  assert.deepEqual(
    payload.services.map(item => item.port),
    [3000, 5432],
  )
})

test('scan probes IPv6 loopback bindings and exposes bracketed URLs', async () => {
  const lsof = [
    'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME',
    'node 700 levi 20u IPv6 0x1 0t0 TCP [::1]:5173 (LISTEN)',
  ].join('\n')
  const calls = []
  const exec = async (command, args) => {
    if (command === 'lsof' && args.includes('-iTCP')) return lsof
    if (command === 'ps') return '  700   1  501 levi 00:05 node vite\n'
    if (command === 'lsof') return 'p700\nn/Users/example/vite-app\n'
    if (command === 'docker') return ''
    return null
  }
  const probe = async (port, secure, host) => {
    calls.push({ port, secure, host })
    return port === 5173 && !secure && host === '::1'
      ? { scheme: 'http', status: 200, server: 'vite', title: 'Vite App' }
      : null
  }
  const payload = await scan(false, {
    exec,
    probe,
    probeTtlMs: 0,
    state: { socketTool: null },
    probeCache: new Map(),
    networkInterfaces: () => ({}),
  })

  assert.equal(payload.services[0].web, true)
  assert.deepEqual(payload.services[0].urls, ['http://localhost:5173/', 'http://[::1]:5173/'])
  assert.equal(
    calls.some(call => call.host === '::1'),
    true,
  )
})

test('createPortScanner caches until invalidated', async () => {
  let calls = 0
  const scanner = createPortScanner({
    ttlMs: 60_000,
    exec: async () => {
      calls += 1
      return LSOF_SAMPLE
    },
    probe: async () => null,
  })
  const first = await scanner.list(false)
  const second = await scanner.list(false)
  assert.equal(first, second)
  assert.equal(calls >= 3, true) // lsof + ps + lsof(cwd) 至少各一次
  const before = calls
  scanner.invalidate()
  await scanner.list(false)
  assert.equal(calls > before, true)
})

// ---------------------------------------------------------------------------
// 停止进程
// ---------------------------------------------------------------------------

test('stopProcess validates pid, port and refuses the DSH process', async () => {
  await assert.rejects(
    () => stopProcess({ port: 3000 }),
    error => error.code === 'E_BAD_PID' && error.status === 400,
  )
  await assert.rejects(
    () => stopProcess({ pid: 4242 }),
    error => error.code === 'E_BAD_PORT' && error.status === 400,
  )
  await assert.rejects(
    () => stopPortProcess({ pid: process.pid, port: 3000 }),
    error => error.code === 'E_SELF' && error.status === 403,
  )
  await assert.rejects(
    () => stopProcess({ pid: process.ppid, port: 3000 }),
    error => error.code === 'E_SELF' && error.status === 403,
  )
})

test('stopProcess refuses a pid that does not own the port', async () => {
  let killed = 0
  await assert.rejects(
    () =>
      stopProcess(
        { pid: 9999, port: 3000 },
        {
          exec: fakeExec(),
          state: { socketTool: null },
          kill: () => {
            killed += 1
          },
        },
      ),
    error => error.code === 'E_NOT_OWNER' && error.status === 409,
  )
  assert.equal(killed, 0)
})

test('stopProcess sends SIGTERM and stops once the process exits', async () => {
  const signals = []
  const invalidations = []
  const result = await stopProcess(
    { pid: 501, port: 3000 },
    {
      exec: fakeExec(),
      state: { socketTool: null },
      kill: (pid, signal) => {
        signals.push([pid, signal])
      },
      isAlive: () => false,
      delay: async () => {},
      invalidate: () => {
        invalidations.push(true)
      },
    },
  )
  assert.deepEqual(signals, [[501, 'SIGTERM']])
  assert.equal(result.stopped, true)
  assert.equal(result.force, false)
  assert.equal(invalidations.length, 1)
})

test('stopProcess only escalates to SIGKILL when force is set', async () => {
  const signals = []
  // SIGTERM 后仍然存活，SIGKILL 后才退出。
  const alive = () => !signals.some(([, signal]) => signal === 'SIGKILL')
  const result = await stopProcess(
    { pid: 501, port: 3000, force: true },
    {
      exec: fakeExec(),
      state: { socketTool: null },
      kill: (pid, signal) => {
        signals.push([pid, signal])
      },
      isAlive: alive,
      delay: async () => {},
    },
  )
  assert.deepEqual(
    signals.map(([, signal]) => signal),
    ['SIGTERM', 'SIGKILL'],
  )
  assert.equal(result.stopped, true)
  assert.equal(result.force, true)
})

// ---------------------------------------------------------------------------
// 项目关联
// ---------------------------------------------------------------------------

const PROJECTS = [
  { id: 'p1', name: 'my-app', localPath: '/Users/x/projects/my-app', services: [] },
  {
    id: 'p2',
    name: 'api',
    localPath: '/Users/x/projects/api/',
    services: [{ ports: [{ published: 8080 }] }],
  },
  { id: 'p3', name: 'web', localPath: '/Users/x/projects/web', services: [] },
]

test('associate matches cwd prefixes before Compose ports', () => {
  const services = [
    { port: 3000, cwd: '/Users/x/projects/my-app/src', docker: null },
    { port: 8080, cwd: '/somewhere/else', docker: null },
    { port: 9000, cwd: '/elsewhere', docker: { container: 'web-1' } },
    { port: 9999, cwd: '', docker: null },
  ]
  const result = associate(PROJECTS, services)
  assert.deepEqual(result, [
    { projectId: 'p1', reason: 'cwd' },
    { projectId: 'p2', reason: 'compose-port' },
    { projectId: 'p3', reason: 'docker' },
    { projectId: null, reason: null },
  ])
})

test('associate normalises trailing slashes and does not match siblings', () => {
  const projects = [{ id: 'p1', name: 'app', localPath: '/Users/x/app/' }]
  // 前缀相同但目录不同（app-v2 不是 app 的子目录）。
  assert.deepEqual(associate(projects, [{ port: 1, cwd: '/Users/x/app-v2' }]), [
    { projectId: null, reason: null },
  ])
  assert.deepEqual(associate(projects, [{ port: 1, cwd: '/Users/x/app/sub' }]), [
    { projectId: 'p1', reason: 'cwd' },
  ])
})

test('associate is exported as a pure function and from __internals', () => {
  assert.equal(associate, associateInternal)
  assert.deepEqual(associate([], []), [])
  // 输入不被修改。
  const projects = structuredClone(PROJECTS)
  const services = [{ port: 8080, cwd: '' }]
  associate(projects, services)
  assert.deepEqual(projects, PROJECTS)
  assert.deepEqual(services, [{ port: 8080, cwd: '' }])
})
