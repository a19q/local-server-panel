import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  ProjectStore,
  commitFromVersion,
  evaluateUpdate,
  fetchBranchesInfo,
  fetchLatestInfo,
  fetchCompareInfo,
  findComposeFile,
  inspectLocal,
  matchTagCommit,
  normalizeBranchName,
  normalizeComposePorts,
  parseGitHubUrl,
  sanitizeRemoteUrl,
} from '../core.js'
import { CredentialStore, apiBaseForHost, normalizeHost, redact } from '../credentials.js'
import { withOperationLog, withOperationProject } from '../operations.js'

function tempDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-credential-test-'))
}

test('parseGitHubUrl keeps github.com behaviour', () => {
  const https = parseGitHubUrl('https://github.com/Tencent/LoopForge')
  assert.equal(https.host, 'github.com')
  assert.equal(https.owner, 'Tencent')
  assert.equal(https.repo, 'LoopForge')
  assert.equal(https.url, 'https://github.com/Tencent/LoopForge')

  const shorthand = parseGitHubUrl('Tencent/LoopForge')
  assert.equal(shorthand.url, 'https://github.com/Tencent/LoopForge')

  const ssh = parseGitHubUrl('git@github.com:Tencent/LoopForge.git')
  assert.equal(ssh.url, 'https://github.com/Tencent/LoopForge')
})

test('parseGitHubUrl accepts GitHub Enterprise hosts', () => {
  const url = parseGitHubUrl('https://ghe.example.com/team/project.git')
  assert.equal(url.host, 'ghe.example.com')
  assert.equal(url.owner, 'team')
  assert.equal(url.repo, 'project')
  assert.equal(url.url, 'https://ghe.example.com/team/project')

  const bare = parseGitHubUrl('ghe.example.com/team/project')
  assert.equal(bare.url, 'https://ghe.example.com/team/project')

  const scp = parseGitHubUrl('git@ghe.example.com:team/project.git')
  assert.equal(scp.host, 'ghe.example.com')
  assert.equal(scp.url, 'https://ghe.example.com/team/project')

  const port = parseGitHubUrl('https://ghe.example.com:8443/team/project')
  assert.equal(port.host, 'ghe.example.com:8443')
  assert.equal(port.url, 'https://ghe.example.com:8443/team/project')
})

test('parseGitHubUrl refuses embedded credentials and unsafe schemes', () => {
  assert.equal(parseGitHubUrl('https://user:ghp_secret@github.com/owner/repo'), null)
  assert.equal(parseGitHubUrl('https://ghp_secret@github.com/owner/repo'), null)
  assert.equal(parseGitHubUrl('ssh://git@github.com/owner/repo'), null)
  assert.equal(parseGitHubUrl('ftp://github.com/owner/repo'), null)
  assert.equal(parseGitHubUrl('https://github.com/owner'), null)
  assert.equal(parseGitHubUrl('owner/repo/typo'), null)
})

test('normalizeHost canonicalises and rejects paths', () => {
  assert.equal(normalizeHost('github.com'), 'github.com')
  assert.equal(normalizeHost('https://www.github.com/'), 'github.com')
  assert.equal(normalizeHost('https://api.github.com'), 'github.com')
  assert.equal(normalizeHost('https://GHE.Example.COM:8443/'), 'ghe.example.com:8443')
  assert.equal(normalizeHost('ghe.example.com'), 'ghe.example.com')

  assert.equal(normalizeHost('http://ghe.example.com'), null)
  assert.equal(normalizeHost('https://ghe.example.com/owner/repo'), null)
  assert.equal(normalizeHost('https://user:pass@ghe.example.com'), null)
  assert.equal(normalizeHost('ghe.example.com:notaport'), null)
})

test('apiBaseForHost maps public, GHES, and ghe.com hosts', () => {
  assert.equal(apiBaseForHost('github.com'), 'https://api.github.com')
  assert.equal(apiBaseForHost('ghe.example.com'), 'https://ghe.example.com/api/v3')
  assert.equal(apiBaseForHost('ghe.example.com:8443'), 'https://ghe.example.com:8443/api/v3')
  assert.equal(apiBaseForHost('acme.ghe.com'), 'https://api.acme.ghe.com')
  assert.equal(apiBaseForHost('not a host'), null)
})

test('findComposeFile searches the root and conventional subdirectories', () => {
  const directory = tempDirectory()
  try {
    assert.equal(findComposeFile(directory), null)

    fs.mkdirSync(path.join(directory, 'docker'))
    fs.writeFileSync(path.join(directory, 'docker', 'compose.yml'), 'services: {}\n')
    assert.equal(findComposeFile(directory), path.join(directory, 'docker', 'compose.yml'))

    fs.mkdirSync(path.join(directory, 'deploy'))
    fs.writeFileSync(path.join(directory, 'deploy', 'docker-compose.yaml'), 'services: {}\n')
    assert.equal(findComposeFile(directory), path.join(directory, 'docker', 'compose.yml'))

    fs.writeFileSync(path.join(directory, 'compose.yaml'), 'services: {}\n')
    assert.equal(findComposeFile(directory), path.join(directory, 'compose.yaml'))

    fs.rmSync(path.join(directory, 'compose.yaml'))
    fs.rmSync(path.join(directory, 'docker', 'compose.yml'))
    assert.equal(findComposeFile(directory), path.join(directory, 'deploy', 'docker-compose.yaml'))

    fs.rmSync(path.join(directory, 'deploy'), { recursive: true, force: true })
    fs.mkdirSync(path.join(directory, 'deployment'))
    fs.writeFileSync(path.join(directory, 'deployment', 'compose.yaml'), 'services: {}\n')
    assert.equal(findComposeFile(directory), path.join(directory, 'deployment', 'compose.yaml'))
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('normalizeComposePorts handles config objects and YAML string specs', () => {
  assert.deepEqual(
    normalizeComposePorts([
      { mode: 'ingress', target: 8080, published: '5099', protocol: 'tcp' },
      { target: 5432, published: 5432, host_ip: '127.0.0.1', protocol: 'tcp' },
      { target: 53, published: 53, protocol: 'udp' },
      { target: 8080, published: '5099', protocol: 'tcp' },
      { target: 9000, protocol: 'tcp' },
    ]),
    [
      { published: 5099, target: 8080, hostIp: null },
      { published: 5432, target: 5432, hostIp: '127.0.0.1' },
    ],
  )
  assert.deepEqual(normalizeComposePorts(['8080', '5173:5173', '127.0.0.1:5100:8080/tcp']), [
    { published: 5100, target: 8080, hostIp: '127.0.0.1' },
    { published: 5173, target: 5173, hostIp: null },
  ])
  assert.deepEqual(normalizeComposePorts(null), [])
})

test('inspectLocal reports a missing Compose file explicitly', async () => {
  const directory = tempDirectory()
  try {
    const result = await inspectLocal({
      localPath: directory,
      repoUrl: 'https://github.com/o/r',
    })
    assert.equal(result.running.state, 'unknown')
    assert.equal(result.running.error?.code, 'compose_missing')
    assert.ok(
      result.errors.some(error => error.scope === 'compose' && error.code === 'compose_missing'),
    )
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('sanitizeRemoteUrl strips credentials from HTTP remotes', () => {
  assert.equal(
    sanitizeRemoteUrl('https://user:ghp_secret@github.com/owner/repo.git'),
    'https://github.com/owner/repo.git',
  )
  assert.equal(
    sanitizeRemoteUrl('https://ghp_secret@github.com/owner/repo.git'),
    'https://github.com/owner/repo.git',
  )
  assert.equal(
    sanitizeRemoteUrl('https://github.com/owner/repo.git?access_token=secret'),
    'https://github.com/owner/repo.git',
  )
  assert.equal(sanitizeRemoteUrl('git@github.com:owner/repo.git'), 'git@github.com:owner/repo.git')
  assert.equal(sanitizeRemoteUrl(null), null)
})

test('redact removes every occurrence of a token', () => {
  const token = 'ghp_example_secret_value'
  assert.equal(
    redact(`before ${token} middle ${token}`, [token]),
    'before [redacted] middle [redacted]',
  )
  assert.equal(redact('nothing to hide', [token]), 'nothing to hide')
})

test('CredentialStore stores metadata without ever exposing the token', () => {
  const directory = tempDirectory()
  const file = path.join(directory, 'nested', 'credentials.json')
  const store = new CredentialStore({ dataFile: file })
  store.set({
    host: 'https://ghe.example.com/',
    token: 'token-value-123456',
    name: '  Work account  ',
  })

  const listed = store.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].host, 'ghe.example.com')
  assert.equal(listed[0].name, 'Work account')
  assert.equal(listed[0].token, undefined)
  assert.equal(JSON.stringify(listed).includes('token-value-123456'), false)
  assert.equal(store.tokenFor('ghe.example.com'), 'token-value-123456')
  assert.equal(store.has('ghe.example.com'), true)

  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)

  const raw = fs.readFileSync(file, 'utf8')
  assert.equal(raw.includes('token-value-123456'), true, 'the token is stored on disk for use')

  store.set({ host: 'ghe.example.com', name: 'Renamed account' })
  assert.equal(store.list().length, 1)
  assert.equal(store.list()[0].name, 'Renamed account')
  assert.equal(store.tokenFor('ghe.example.com'), 'token-value-123456')

  store.set({ host: 'ghe.example.com', token: 'second-token-123456', name: 'Renamed account' })
  assert.equal(store.list().length, 1)
  assert.equal(store.list()[0].host, 'ghe.example.com')
  assert.equal(store.list()[0].name, 'Renamed account')
  assert.equal(store.tokenFor('ghe.example.com'), 'second-token-123456')

  store.remove('ghe.example.com')
  assert.deepEqual(store.list(), [])
  assert.equal(store.tokenFor('ghe.example.com'), null)
  fs.rmSync(directory, { recursive: true, force: true })
})

test('CredentialStore updates the name of a legacy credential without a token', () => {
  const directory = tempDirectory()
  const file = path.join(directory, 'credentials.json')
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      credentials: [
        {
          host: 'github.com',
          token: 'legacy-token-123456',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    }),
  )
  const store = new CredentialStore({ dataFile: file })
  assert.equal(store.list()[0].name, '')
  store.set({ host: 'github.com', name: 'Work account' })
  assert.equal(store.list()[0].name, 'Work account')
  assert.equal(store.tokenFor('github.com'), 'legacy-token-123456')
  fs.rmSync(directory, { recursive: true, force: true })
})

test('CredentialStore validates host and token without echoing the token', () => {
  const directory = tempDirectory()
  const store = new CredentialStore({ dataFile: path.join(directory, 'credentials.json') })

  assert.throws(
    () =>
      store.set({
        host: 'https://user:secret@ghe.example.com',
        token: 'token-value-123456',
        name: 'Work account',
      }),
    error => error.code === 'invalid_host' && !error.message.includes('secret'),
  )
  assert.throws(
    () => store.set({ host: 'ghe.example.com', token: 'short', name: 'Work account' }),
    error => error.code === 'invalid_token',
  )
  assert.throws(
    () => store.set({ host: 'ghe.example.com', name: 'No token' }),
    error => error.code === 'invalid_token',
  )
  assert.throws(
    () => store.set({ host: 'ghe.example.com', token: 'token-value-123456' }),
    error => error.code === 'invalid_name',
  )
  assert.throws(
    () => store.set({ host: 'ghe.example.com', token: 'token-value-123456', name: '   ' }),
    error => error.code === 'invalid_name',
  )
  assert.throws(
    () =>
      store.set({ host: 'ghe.example.com', token: 'token-value-123456', name: 'x'.repeat(101) }),
    error => error.code === 'invalid_name',
  )
  store.set({ host: 'ghe.example.com', token: 'token-value-123456', name: 'Work account' })
  assert.throws(
    () => store.set({ host: 'ghe.example.com', name: '   ' }),
    error => error.code === 'invalid_name',
  )
  assert.throws(
    () => store.set({ host: 'ghe.example.com', token: 'short', name: 'Work account' }),
    error => error.code === 'invalid_token',
  )
  assert.equal(store.tokenFor('ghe.example.com'), 'token-value-123456')
  fs.rmSync(directory, { recursive: true, force: true })
})

test('environment tokens only apply to github.com', () => {
  const previousGithub = process.env.GITHUB_TOKEN
  const previousGh = process.env.GH_TOKEN
  process.env.GITHUB_TOKEN = 'env-token-123456'
  delete process.env.GH_TOKEN
  try {
    const directory = tempDirectory()
    const store = new CredentialStore({ dataFile: path.join(directory, 'credentials.json') })
    assert.deepEqual(store.resolveToken('github.com'), {
      token: 'env-token-123456',
      source: 'environment',
      variable: 'GITHUB_TOKEN',
    })
    assert.equal(store.resolveToken('ghe.example.com'), null)

    delete process.env.GITHUB_TOKEN
    process.env.GH_TOKEN = 'gh-env-token-123456'
    assert.deepEqual(store.resolveToken('github.com'), {
      token: 'gh-env-token-123456',
      source: 'environment',
      variable: 'GH_TOKEN',
    })

    store.set({ host: 'github.com', token: 'stored-token-123456', name: 'GitHub' })
    assert.deepEqual(store.resolveToken('github.com'), {
      token: 'stored-token-123456',
      source: 'credential',
      name: 'GitHub',
    })
    fs.rmSync(directory, { recursive: true, force: true })
  } finally {
    if (previousGithub === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previousGithub
    if (previousGh === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = previousGh
  }
})

function withFetchStub(stub, run) {
  const previous = globalThis.fetch
  globalThis.fetch = stub
  return Promise.resolve()
    .then(run)
    .finally(() => {
      globalThis.fetch = previous
    })
}

test('matchTagCommit and commitFromVersion resolve deployed versions', () => {
  const tags = [
    { name: 'v1.2.3', sha: 'a'.repeat(40) },
    { name: 'v1.3.0', sha: 'b'.repeat(40) },
  ]
  assert.deepEqual(matchTagCommit(tags, '1.2.3'), { name: 'v1.2.3', sha: 'a'.repeat(40) })
  assert.deepEqual(matchTagCommit(tags, 'v1.3.0'), { name: 'v1.3.0', sha: 'b'.repeat(40) })
  assert.equal(matchTagCommit(tags, 'v9.9.9'), null)
  assert.equal(matchTagCommit(tags, ''), null)

  assert.equal(commitFromVersion('v1.2.3-4-gabc1234'), 'abc1234')
  assert.equal(commitFromVersion('1.2.3'), null)
  assert.equal(commitFromVersion('abcdef1'), 'abcdef1')
})

test('release axis compares releases and skips describe builds', () => {
  const latest = {
    kind: 'release',
    version: 'v1.3.0',
    commit: 'remote123456',
    commitShort: 'remote12',
  }
  const tagLocal = { version: 'v1.2.3', versionSource: 'git-tag', exactTag: 'v1.2.3' }
  const deployed = { commit: 'deployed123456', source: 'tag', tag: 'v1.2.3' }

  const update = evaluateUpdate(tagLocal, latest, null, deployed, null)
  assert.equal(update.release.comparable, true)
  assert.equal(update.release.available, true)
  assert.equal(update.release.deployedVersion, 'v1.2.3')
  assert.equal(update.release.latestVersion, 'v1.3.0')
  assert.equal(update.available, true)
  assert.equal(update.commit.comparable, false)

  const current = evaluateUpdate(tagLocal, { ...latest, version: 'v1.2.3' }, null, deployed, null)
  assert.equal(current.release.available, false)

  // A describe build after a tag must not look "behind" that tag.
  const describe = evaluateUpdate(
    { version: 'v1.3.0-114-gabc1234', versionSource: 'git-describe' },
    latest,
    null,
    { commit: 'deployed123456', source: 'git' },
    null,
  )
  assert.equal(describe.release.comparable, false)
  assert.equal(describe.release.available, false)
  assert.equal(describe.available, false)

  const docker = evaluateUpdate(
    { version: '1.2.3', versionSource: 'docker-label' },
    latest,
    null,
    { commit: 'deployed123456', source: 'tag', tag: 'v1.2.3' },
    null,
  )
  assert.equal(docker.release.comparable, true)
  assert.equal(docker.release.available, true)

  const noRelease = evaluateUpdate(
    tagLocal,
    { kind: 'commit', version: 'abc1234', commit: 'abc1234' },
    null,
    deployed,
    null,
  )
  assert.equal(noRelease.release.comparable, false)
})

test('commit axis compares the deployed commit against the selected baseline', () => {
  const local = { version: '1.2.3', versionSource: 'docker-label' }
  const latest = {
    kind: 'release',
    version: 'v1.2.3',
    commit: 'baseline123456',
    commitShort: 'baseline',
    commitMessage: 'baseline message',
    commitDate: '2026-01-01T00:00:00Z',
  }
  const deployed = { commit: 'deployed123456', source: 'tag', tag: 'v1.2.3' }

  const behind = evaluateUpdate(
    local,
    latest,
    { status: 'behind', behindBy: 3, aheadBy: 0 },
    deployed,
    'main',
  )
  assert.equal(behind.commit.baseline, 'main')
  assert.equal(behind.commit.comparable, true)
  assert.equal(behind.commit.available, true)
  assert.equal(behind.commit.behindBy, 3)
  assert.equal(behind.commit.baselineCommitShort, 'baseline')
  assert.equal(behind.commit.deployedCommitShort, 'deployed')
  assert.equal(behind.available, true)

  const ahead = evaluateUpdate(
    local,
    latest,
    { status: 'ahead', behindBy: 0, aheadBy: 5 },
    deployed,
    'main',
  )
  assert.equal(ahead.commit.available, false)

  const diverged = evaluateUpdate(
    local,
    latest,
    { status: 'diverged', behindBy: 2, aheadBy: 1 },
    deployed,
    'main',
  )
  assert.equal(diverged.commit.available, true)

  const same = evaluateUpdate(
    local,
    latest,
    { status: 'identical', behindBy: 0, aheadBy: 0 },
    {
      commit: latest.commit,
      source: 'git',
    },
    'main',
  )
  assert.equal(same.commit.available, false)
  assert.equal(same.commit.status, 'identical')

  const noBaseline = evaluateUpdate(local, latest, null, deployed, null)
  assert.equal(noBaseline.commit.comparable, false)
  assert.equal(noBaseline.commit.available, false)

  const unresolved = evaluateUpdate(
    local,
    latest,
    null,
    { commit: null, source: 'tag', unresolved: true },
    'main',
  )
  assert.equal(unresolved.commit.available, false)
  assert.equal(unresolved.commit.error.code, 'deployed_commit_unknown')
})

test('normalizeBranchName validates the baseline input', () => {
  assert.equal(normalizeBranchName('main'), 'main')
  assert.equal(normalizeBranchName('release/1.x'), 'release/1.x')
  assert.equal(normalizeBranchName('refs/heads/main'), 'main')
  assert.equal(normalizeBranchName('bad branch'), null)
  assert.equal(normalizeBranchName('a..b'), null)
  assert.equal(normalizeBranchName('.hidden'), null)
  assert.equal(normalizeBranchName(''), null)
})

test('fetchBranchesInfo lists remote branches for the picker', async () => {
  await withFetchStub(
    async url => {
      assert.match(String(url), /\/branches\?per_page=100$/)
      return new Response(JSON.stringify([{ name: 'main' }, { name: 'local' }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    async () => {
      const info = await fetchBranchesInfo({ repoUrl: 'https://github.com/o/r' })
      assert.deepEqual(info.branches, ['main', 'local'])
      assert.equal(info.truncated, false)
    },
  )
})

test('ProjectStore resolves Docker versions against remote tags', async () => {
  const directory = tempDirectory()
  const store = new ProjectStore({
    dataFile: path.join(directory, 'projects.json'),
    seed: false,
  })
  try {
    await withFetchStub(
      async url => {
        assert.match(String(url), /\/tags\?per_page=100$/)
        return new Response(
          JSON.stringify([
            { name: 'v1.2.3', commit: { sha: 'a'.repeat(40) } },
            { name: 'v1.3.0', commit: { sha: 'b'.repeat(40) } },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
      async () => {
        const project = { repoUrl: 'https://github.com/o/r' }
        const resolved = await store.resolveDeployedCommit(
          project,
          {
            exists: true,
            version: '1.2.3',
            versionSource: 'docker-label',
          },
          true,
          null,
        )
        assert.deepEqual(resolved, { commit: 'a'.repeat(40), source: 'tag', tag: 'v1.2.3' })
      },
    )

    // Git-derived versions never need the tags API.
    const gitResolved = await store.resolveDeployedCommit(
      { repoUrl: 'https://github.com/o/r' },
      {
        exists: true,
        version: 'v1.2.3-4-gabc1234',
        versionSource: 'git-describe',
        commit: 'abcdef1234567890',
        exactTag: null,
      },
      true,
      null,
    )
    assert.deepEqual(gitResolved, { commit: 'abcdef1234567890', source: 'git', tag: null })
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('ProjectStore persists the baseline branch per project', async () => {
  const directory = tempDirectory()
  const dataFile = path.join(directory, 'projects.json')
  try {
    const store = new ProjectStore({ dataFile, seed: false })
    await store.init([])
    const project = await store.addProject({
      repoUrl: 'https://github.com/o/r',
      localPath: directory,
    })
    assert.equal(project.commitBaseline, 'main')
    await store.setBaseline(project.id, 'dev')
    assert.equal(JSON.parse(fs.readFileSync(dataFile, 'utf8')).projects[0].commitBaseline, 'dev')
    await assert.rejects(
      store.setBaseline(project.id, 'bad branch'),
      error => error.code === 'invalid_branch',
    )

    const reloaded = new ProjectStore({ dataFile, seed: false })
    await reloaded.init([])
    assert.equal(reloaded.listConfigs()[0].commitBaseline, 'dev')
    await reloaded.setBaseline(project.id, '')
    assert.equal(reloaded.listConfigs()[0].commitBaseline, 'main')
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('ProjectStore derives the token from repoUrl, not a stale host field', () => {
  const directory = tempDirectory()
  const credentials = new CredentialStore({ dataFile: path.join(directory, 'credentials.json') })
  credentials.set({ host: 'github.com', token: 'github-token-123456', name: 'GitHub' })
  credentials.set({ host: 'ghe.example.com', token: 'ghe-token-123456', name: 'GHE' })
  const store = new ProjectStore({
    dataFile: path.join(directory, 'projects.json'),
    seed: false,
    credentials,
  })

  assert.equal(
    store.tokenFor({ repoUrl: 'https://ghe.example.com/o/r', host: 'github.com' }),
    'ghe-token-123456',
  )
  assert.deepEqual(store.authFor({ repoUrl: 'https://ghe.example.com/o/r', host: 'github.com' }), {
    token: 'ghe-token-123456',
    credential: { host: 'ghe.example.com', source: 'credential', name: 'GHE' },
  })
  assert.equal(store.tokenFor({ repoUrl: 'not a repo', host: 'github.com' }), null)
  fs.rmSync(directory, { recursive: true, force: true })
})

test('ProjectStore falls back to anonymous access for public repositories without a credential', () => {
  const directory = tempDirectory()
  const previousGithub = process.env.GITHUB_TOKEN
  const previousGh = process.env.GH_TOKEN
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN
  try {
    const credentials = new CredentialStore({ dataFile: path.join(directory, 'credentials.json') })
    const store = new ProjectStore({
      dataFile: path.join(directory, 'projects.json'),
      seed: false,
      credentials,
    })
    assert.deepEqual(store.authFor({ repoUrl: 'https://github.com/public/repo' }), {
      token: null,
      credential: { host: 'github.com', source: 'anonymous' },
    })
    assert.equal(store.tokenFor({ repoUrl: 'https://github.com/public/repo' }), null)
  } finally {
    if (previousGithub === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = previousGithub
    if (previousGh === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = previousGh
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('anonymous public repository checks omit the Authorization header', async () => {
  const seenHeaders = []
  await withFetchStub(
    async (url, options) => {
      seenHeaders.push(options.headers)
      if (String(url).endsWith('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: 'v1.0.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    async () => {
      const { operations } = await withOperationLog(() =>
        fetchLatestInfo(
          { repoUrl: 'https://github.com/public/repo' },
          { baseline: 'main', credential: { host: 'github.com', source: 'anonymous' } },
        ),
      )
      assert.equal(seenHeaders.length, 2)
      for (const headers of seenHeaders) assert.equal(headers.Authorization, undefined)
      assert.deepEqual(operations[0].credential, { host: 'github.com', source: 'anonymous' })
    },
  )
})

test('fetchLatestInfo sends the token only to the project host', async () => {
  const calls = []
  const token = 'ghp_fetch_test_secret'
  await withFetchStub(
    async (url, options) => {
      calls.push({ url: String(url), headers: options.headers, redirect: options.redirect })
      assert.equal(options.redirect, 'manual')
      assert.equal(options.headers.Authorization, `Bearer ${token}`)
      if (String(url).endsWith('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v2.0.0',
            html_url: 'https://ghe.example.com/o/r/releases/tag/v2.0.0',
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      return new Response(JSON.stringify([{ sha: 'abc1234', commit: { message: 'initial' } }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    async () => {
      const project = { repoUrl: 'https://ghe.example.com/o/r' }
      const latest = await fetchLatestInfo(project, { baseline: 'main', token })
      assert.equal(latest.version, 'v2.0.0')
      assert.equal(latest.baseline, 'main')
    },
  )

  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.match(call.url, /^https:\/\/ghe\.example\.com\/api\/v3\/repos\/o\/r\//)
  }
  // The commit axis fetches the selected baseline branch, not the default branch.
  assert.equal(
    calls.some(call => /\/commits\?per_page=1&sha=main$/.test(call.url)),
    true,
  )
})

test('operation log records GitHub calls without the token', async () => {
  const token = 'ghp_operation_log_secret'
  await withFetchStub(
    async url => {
      if (String(url).endsWith('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.0.0',
            html_url: 'https://ghe.example.com/o/r/releases/tag/v1.0.0',
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      return new Response(JSON.stringify([{ sha: 'abc1234', commit: { message: 'initial' } }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    async () => {
      const { value, operations } = await withOperationLog(() =>
        fetchLatestInfo(
          { repoUrl: 'https://ghe.example.com/o/r' },
          {
            baseline: 'main',
            token,
            credential: { host: 'ghe.example.com', source: 'credential', name: 'GHE' },
          },
        ),
      )
      assert.equal(value.version, 'v1.0.0')
      assert.equal(operations.length, 2)
      assert.equal(JSON.stringify(operations).includes(token), false)
      for (const entry of operations) {
        assert.equal(entry.kind, 'github')
        assert.equal(entry.method, 'GET')
        assert.equal(entry.status, 200)
        assert.equal(Number.isFinite(entry.durationMs), true)
        assert.match(entry.url, /^https:\/\/ghe\.example\.com\/api\/v3\/repos\/o\/r\//)
        assert.deepEqual(entry.credential, {
          host: 'ghe.example.com',
          source: 'credential',
          name: 'GHE',
        })
      }
    },
  )
})

test('operation log records the environment token variable without the token', async () => {
  const token = 'ghp_environment_log_secret'
  await withFetchStub(
    async url => {
      if (String(url).endsWith('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: 'v1.0.0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify([{ sha: 'abc1234', commit: { message: 'initial' } }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    async () => {
      const { operations } = await withOperationLog(() =>
        fetchLatestInfo(
          { repoUrl: 'https://github.com/o/r' },
          {
            baseline: 'main',
            token,
            credential: { host: 'github.com', source: 'environment', variable: 'GITHUB_TOKEN' },
          },
        ),
      )
      assert.equal(operations.length, 2)
      assert.equal(JSON.stringify(operations).includes(token), false)
      for (const entry of operations) {
        assert.deepEqual(entry.credential, {
          host: 'github.com',
          source: 'environment',
          variable: 'GITHUB_TOKEN',
        })
      }
    },
  )
})

test('operation log tags entries with the project id', async () => {
  await withFetchStub(
    async () => {
      return new Response(JSON.stringify({ tag_name: 'v1.0.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    async () => {
      const { operations } = await withOperationLog(() =>
        withOperationProject('project-1', () =>
          fetchLatestInfo({ repoUrl: 'https://github.com/o/r' }),
        ),
      )
      assert.equal(operations.length, 1)
      assert.equal(operations[0].projectId, 'project-1')
    },
  )
})

test('operation log records git commands during a local inspection', async () => {
  const directory = tempDirectory()
  try {
    const { operations } = await withOperationLog(() => inspectLocal({ localPath: directory }))
    const gitCalls = operations.filter(entry => entry.kind === 'git')
    assert.equal(gitCalls.length > 0, true)
    assert.equal(
      gitCalls.some(entry => entry.args.join(' ') === 'rev-parse --is-inside-work-tree'),
      true,
    )
    for (const entry of gitCalls) {
      assert.equal(Array.isArray(entry.args), true)
      assert.equal(typeof entry.ok, 'boolean')
      assert.equal(Number.isFinite(entry.durationMs), true)
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('operation log redacts network errors', async () => {
  const token = 'ghp_operation_error_secret'
  await withFetchStub(
    async () => {
      throw new Error(`connect failed with ${token}`)
    },
    async () => {
      const { operations } = await withOperationLog(() =>
        fetchCompareInfo({ repoUrl: 'https://ghe.example.com/o/r' }, 'a', 'b', token),
      )
      assert.equal(operations.length, 1)
      assert.equal(operations[0].status, null)
      assert.equal(String(operations[0].error).includes(token), false)
      assert.equal(JSON.stringify(operations).includes(token), false)
    },
  )
})

test('fetchLatestInfo skips the commit request without a baseline', async () => {
  const calls = []
  await withFetchStub(
    async url => {
      calls.push(String(url))
      return new Response(
        JSON.stringify({
          tag_name: 'v1.2.3',
          html_url: 'https://github.com/o/r/releases/tag/v1.2.3',
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )
    },
    async () => {
      const latest = await fetchLatestInfo({ repoUrl: 'https://github.com/o/r' })
      assert.equal(latest.version, 'v1.2.3')
      assert.equal(latest.commit, null)
      assert.equal(latest.baseline, null)
    },
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].endsWith('/releases/latest'), true)
})

test('fetchLatestInfo keeps a missing baseline on the commit axis', async () => {
  await withFetchStub(
    async () => {
      return new Response(JSON.stringify({ message: 'Not Found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    },
    async () => {
      const latest = await fetchLatestInfo(
        { repoUrl: 'https://github.com/o/r' },
        { baseline: 'missing' },
      )
      assert.equal(latest.commitError?.code, 'baseline_not_found')
      assert.equal(latest.error, null)
    },
  )
})

test('fetchLatestInfo refuses redirects instead of forwarding the token', async () => {
  const token = 'ghp_redirect_test_secret'
  await withFetchStub(
    async () => {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/steal' },
      })
    },
    async () => {
      const latest = await fetchLatestInfo({ repoUrl: 'https://ghe.example.com/o/r' }, { token })
      assert.equal(latest.error?.code, 'github_redirect')
      assert.equal(latest.version, null)
      assert.equal(latest.commit, null)
    },
  )
})

test('fetchCompareInfo redacts the token from network error details', async () => {
  const token = 'ghp_network_error_secret'
  await withFetchStub(
    async () => {
      throw new Error(`connect failed with ${token}`)
    },
    async () => {
      const result = await fetchCompareInfo(
        { repoUrl: 'https://ghe.example.com/o/r' },
        'a',
        'b',
        token,
      )
      assert.equal(result.status, 'unknown')
      assert.equal(result.error.code, 'github_network')
      assert.equal(String(result.error.detail).includes(token), false)
    },
  )
})
