/**
 * Host-side inspection for locally deployed GitHub projects.
 *
 * The module deliberately contains no plugin registration: `index.js` owns the
 * HTTP route and this module owns reading Git, Docker Compose, and GitHub state.
 * Every external command is an argument-array `execFile` with a timeout, so no
 * user-provided path is ever interpolated into a shell.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  apiBaseForHost,
  isGitLabHost,
  normalizeHost,
  redact,
  webBaseForHost,
} from './credentials.js'
import { recordOperation, withOperationProject } from './operations.js'

const GITHUB_TIMEOUT_MS = 15_000
const COMMAND_TIMEOUT_MS = 20_000
const MAX_OUTPUT = 2 * 1024 * 1024
const LOCAL_TTL_MS = 30_000
const LATEST_TTL_MS = 15 * 60 * 1000
const COMPARE_TTL_MS = 15 * 60 * 1000
const TAG_TTL_MS = 15 * 60 * 1000

export class DeploymentError extends Error {
  /**
   * @param {string} code stable machine-readable error code
   * @param {string} message human-readable fallback
   * @param {unknown} [detail] extra safe detail
   */
  constructor(code, message, detail) {
    super(message)
    this.name = 'DeploymentError'
    this.code = code
    this.detail = detail ?? null
  }
}

function errorInfo(error) {
  if (error instanceof DeploymentError) {
    return { code: error.code, message: error.message, detail: error.detail ?? null }
  }
  return {
    code: 'internal',
    message: String(error?.message ?? error ?? 'Unknown error').slice(0, 500),
  }
}

function firstLine(text) {
  return (
    String(text || '')
      .split(/\r?\n/)
      .find(line => line.trim())
      ?.trim()
      .slice(0, 300) ?? ''
  )
}

/** Run one command without a shell and resolve every outcome. */
function run(command, args, options = {}) {
  return new Promise(resolve => {
    const child = execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeout ?? COMMAND_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT,
        windowsHide: true,
        env: { ...process.env, ...(options.env ?? {}) },
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error?.code ?? null,
          signal: error?.signal ?? null,
          timedOut: Boolean(error?.killed),
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: error ?? null,
        })
      },
    )
    // A timeout sends SIGTERM; the callback above reports it. Keep the child
    // reference only so the function remains obviously bounded.
    void child
  })
}

function readSmallFile(file, limit = 1024 * 1024) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > limit) return null
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let index = 0
  const runWorker = async () => {
    while (index < items.length) {
      const current = index
      index += 1
      try {
        results[current] = await worker(items[current], current)
      } catch {
        results[current] = null
      }
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, runWorker)
  await Promise.all(workers)
  return results
}

/** Resolve the durable project store, with a test-only environment override. */
export function defaultDataFile() {
  if (process.env.DSH_DEPLOYMENT_DATA_FILE) {
    return path.resolve(process.env.DSH_DEPLOYMENT_DATA_FILE)
  }
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'deployment-manager', 'projects.json')
}

/** Parse a GitHub repository URL, SSH remote, or `owner/repo` shorthand. */
export function parseGitHubUrl(input) {
  if (typeof input !== 'string') return null
  const raw = input.trim()
  if (!raw || /[\s\u0000-\u001f\u007f]/.test(raw)) return null

  // `owner/repo` shorthand always means github.com.
  let match = raw.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/)
  if (match) return buildRepo('github.com', match[1], match[2])

  // SCP-style remote: `git@host:owner/repo.git`, `host:owner/repo`.
  match = raw.match(
    /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/,
  )
  if (match && !raw.includes('://')) return buildRepo(match[1], match[2], match[3])

  // URL form. A bare `host/owner/repo` is accepted only when the first
  // segment looks like a host, so `owner/repo/typo` is not mistaken for one.
  let text = raw
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const first = text.split('/')[0] || ''
    if (!first.includes(':') && !/^(?:www\.)?[A-Za-z0-9.-]+\.[A-Za-z0-9.-]+$/.test(first))
      return null
    text = `https://${text}`
  }
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  // A URL with embedded credentials would leak into project storage, the UI,
  // and update prompts. Refuse it and let the user move the token into the
  // credential store instead.
  if (url.username || url.password) return null
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length < 2) return null
  return buildRepo(url.host, segments[0], segments[1])
}

function buildRepo(host, owner, repo) {
  const canonical = normalizeHost(host)
  if (!canonical) return null
  const cleanedRepo = String(repo).replace(/\.git$/i, '')
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(cleanedRepo)) return null
  if (owner === '.' || owner === '..' || cleanedRepo === '.' || cleanedRepo === '..') return null
  const webBase = webBaseForHost(canonical)
  if (!webBase) return null
  return {
    host: canonical,
    owner,
    repo: cleanedRepo,
    url: `${webBase}/${owner}/${cleanedRepo}`,
    name: cleanedRepo,
  }
}

/** Validate a Git branch name used as the commit baseline. */
export function normalizeBranchName(input) {
  if (typeof input !== 'string') return null
  const value = input.trim().replace(/^refs\/heads\//i, '')
  if (!value || value.length > 255) return null
  if (/[\s\u0000-\u001f\u007f~^:?*[\\]/.test(value)) return null
  if (value.includes('..') || value.includes('@{') || value.includes('//')) return null
  if (value.startsWith('/') || value.endsWith('/')) return null
  if (value.endsWith('.') || value.endsWith('.lock')) return null
  if (value.split('/').some(part => part.startsWith('.'))) return null
  return value
}

/** Expand `~` and make a local path absolute. */
export function normalizeLocalPath(input) {
  if (typeof input !== 'string') return null
  let value = input.trim()
  if (!value) return null
  if (value === '~') value = os.homedir()
  else if (value.startsWith('~/') || value.startsWith('~\\'))
    value = path.join(os.homedir(), value.slice(2))
  return path.resolve(value)
}

/** Parse a semantic version embedded anywhere in a tag or image tag. */
export function parseSemver(value) {
  if (typeof value !== 'string') return null
  const cleaned = value.trim().replace(/^[vV]/, '')
  const match = cleaned.match(/(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?/)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/** Compare two semantic versions (or version strings) using SemVer precedence. */
export function compareSemver(leftValue, rightValue) {
  const left = typeof leftValue === 'string' ? parseSemver(leftValue) : leftValue
  const right = typeof rightValue === 'string' ? parseSemver(rightValue) : rightValue
  if (!left || !right) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const leftPart = left.prerelease[index]
    const rightPart = right.prerelease[index]
    if (leftPart === undefined) return -1
    if (rightPart === undefined) return 1
    const leftNumeric = /^\d+$/.test(leftPart)
    const rightNumeric = /^\d+$/.test(rightPart)
    if (leftNumeric && rightNumeric) {
      if (Number(leftPart) !== Number(rightPart))
        return Number(leftPart) > Number(rightPart) ? 1 : -1
    } else if (leftNumeric) {
      return -1
    } else if (rightNumeric) {
      return 1
    } else if (leftPart !== rightPart) {
      return leftPart > rightPart ? 1 : -1
    }
  }
  return 0
}

/** Pick the highest semantic tag, falling back to the first tag. */
export function pickBestTag(tags) {
  const list = (Array.isArray(tags) ? tags : []).filter(
    tag => typeof tag === 'string' && tag.trim(),
  )
  if (list.length === 0) return null
  const versioned = list
    .map(tag => ({ tag, semver: parseSemver(tag) }))
    .filter(entry => entry.semver !== null)
  if (versioned.length === 0) return list[0]
  versioned.sort((left, right) => compareSemver(right.semver, left.semver))
  return versioned[0].tag
}

function normalizeVersionKey(value) {
  return String(value ?? '')
    .trim()
    .replace(/^refs\/tags\//i, '')
    .replace(/^[vV]/, '')
    .replace(/\+.*$/, '')
    .toLowerCase()
}

/**
 * Match a deployed version string to a remote tag and its commit.
 * `tags` is the `{ name, sha }` list returned by `fetchTagsInfo`.
 */
export function matchTagCommit(tags, version) {
  const wanted = normalizeVersionKey(version)
  if (!wanted || !Array.isArray(tags)) return null
  for (const tag of tags) {
    const name = typeof tag?.name === 'string' ? tag.name : ''
    const sha = typeof tag?.sha === 'string' ? tag.sha : ''
    if (!name || !sha) continue
    if (normalizeVersionKey(name) === wanted) return { name, sha }
  }
  return null
}

/** A commit hash embedded in a describe-like version (`v1.2.3-4-gabc1234`). */
export function commitFromVersion(version) {
  if (typeof version !== 'string' || !version.trim()) return null
  const text = version.trim()
  const described = /-g([0-9a-f]{7,40})$/i.exec(text)
  if (described) return described[1]
  if (/^[0-9a-f]{7,40}$/i.test(text)) return text
  return null
}

/** Split a `git describe` result into its base tag and distance. */
export function parseDescribeVersion(value) {
  if (!value) return null
  const text = String(value)
    .trim()
    .replace(/-dirty$/i, '')
  const match = text.match(/^(.*?)-(\d+)-g([0-9a-f]+)$/i)
  if (match) {
    return {
      tag: match[1],
      distance: Number(match[2]),
      commit: match[3],
      semver: parseSemver(match[1]),
    }
  }
  return { tag: text, distance: 0, commit: null, semver: parseSemver(text) }
}

function imageTag(image) {
  if (!image || typeof image !== 'string') return null
  const withoutDigest = image.split('@')[0]
  const lastSlash = withoutDigest.lastIndexOf('/')
  const colon = withoutDigest.lastIndexOf(':')
  return colon > lastSlash ? withoutDigest.slice(colon + 1) : null
}

/**
 * Normalize Compose-configured published ports.
 *
 * Handles both the JSON shape of `docker compose config --format json`
 * (`{ target, published, protocol, host_ip }`) and short string specs from
 * the YAML fallback parser (`"5099:8080"`, `"127.0.0.1:5099:8080/tcp"`).
 */
export function normalizeComposePorts(value) {
  const ports = []
  if (!Array.isArray(value)) return ports
  const add = (published, target, hostIp) => {
    const publishedPort = Number(published)
    const targetPort = Number(target)
    if (!Number.isInteger(publishedPort) || publishedPort <= 0 || publishedPort > 65535) return
    if (ports.some(port => port.published === publishedPort)) return
    ports.push({
      published: publishedPort,
      target: Number.isInteger(targetPort) && targetPort > 0 ? targetPort : null,
      hostIp: typeof hostIp === 'string' && hostIp.trim() ? hostIp.trim() : null,
    })
  }
  for (const entry of value) {
    if (typeof entry === 'string' || typeof entry === 'number') {
      const text = String(entry).trim()
      const match = text.match(/^(?:([^:]+):)?(\d+):(\d+)(?:\/(tcp|udp))?$/i)
      if (!match || (match[4] && match[4].toLowerCase() !== 'tcp')) continue
      add(Number(match[2]), Number(match[3]), match[1] || null)
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    if (String(entry.protocol || 'tcp').toLowerCase() !== 'tcp') continue
    if (entry.published === undefined || entry.published === null || entry.published === '')
      continue
    add(entry.published, entry.target, typeof entry.host_ip === 'string' ? entry.host_ip : null)
  }
  return ports.sort((left, right) => left.published - right.published)
}

function containerPorts(container) {
  const ports = []
  const publishers = Array.isArray(container?.Publishers) ? container.Publishers : []
  for (const publisher of publishers) {
    const published = Number(publisher?.PublishedPort)
    const target = Number(publisher?.TargetPort)
    if (!Number.isFinite(published) || published <= 0) continue
    if (String(publisher?.Protocol || 'tcp').toLowerCase() !== 'tcp') continue
    ports.push({
      published,
      target: Number.isFinite(target) ? target : null,
      hostIp: typeof publisher?.URL === 'string' ? publisher.URL : null,
    })
  }
  if (ports.length === 0 && typeof container?.Ports === 'string') {
    for (const part of container.Ports.split(',')) {
      const match = part.trim().match(/^(?:([^:]+):)?(\d+)->(\d+)\/(tcp|udp)$/i)
      if (!match || match[4].toLowerCase() !== 'tcp') continue
      ports.push({
        hostIp: match[1] || null,
        published: Number(match[2]),
        target: Number(match[3]),
      })
    }
  }
  return ports.sort((left, right) => left.published - right.published)
}

function isLoopbackHost(value) {
  return value === 'localhost' || value === '127.0.0.1' || value === '::1' || value === '[::1]'
}

function isWildcardHost(value) {
  return !value || value === '0.0.0.0' || value === '::' || value === '[::]'
}

function hostTargets() {
  const targets = [
    { host: 'localhost', kind: 'local' },
    { host: '127.0.0.1', kind: 'local' },
  ]
  const hostname = os.hostname().trim()
  if (hostname) targets.push({ host: hostname, kind: 'hostname' })
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const address of list || []) {
      if (address.internal) continue
      if (address.family === 'IPv4' && !address.address.startsWith('169.254.')) {
        targets.push({ host: address.address, kind: 'lan', interface: name })
      } else if (address.family === 'IPv6' && !address.address.startsWith('fe80')) {
        targets.push({ host: address.address, kind: 'ipv6', interface: name })
      }
    }
  }
  return targets
}

function formatHost(host) {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`
  return host
}

function serviceAddresses(ports) {
  if (!Array.isArray(ports) || ports.length === 0) return []
  const allTargets = hostTargets()
  const result = []
  const seen = new Set()
  for (const port of ports) {
    const scheme = port.target === 443 ? 'https' : 'http'
    const targets = isLoopbackHost(port.hostIp)
      ? allTargets.filter(target => target.kind === 'local')
      : isWildcardHost(port.hostIp)
        ? allTargets
        : [{ host: port.hostIp, kind: 'direct' }]
    for (const target of targets) {
      const url = `${scheme}://${formatHost(target.host)}:${port.published}`
      if (seen.has(url)) continue
      seen.add(url)
      result.push({
        url,
        kind: target.kind,
        ...(target.interface ? { interface: target.interface } : {}),
      })
    }
  }
  return result
}

function labelValue(labels, key) {
  if (!labels) return null
  if (typeof labels === 'object') return typeof labels[key] === 'string' ? labels[key] : null
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = String(labels).match(new RegExp(`(?:^|,)${escaped}=([^,]*)`))
  return match ? match[1] : null
}

function imageSourceMatches(source, repoUrl) {
  const left = parseGitHubUrl(source)
  const right = parseGitHubUrl(repoUrl)
  return Boolean(
    left &&
    right &&
    left.host.toLowerCase() === right.host.toLowerCase() &&
    left.owner.toLowerCase() === right.owner.toLowerCase() &&
    left.repo.toLowerCase() === right.repo.toLowerCase(),
  )
}

function normalizeImagePart(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

function imageLooksLikeRepo(service, project) {
  const repoName = normalizeImagePart(project.repo)
  if (!repoName) return false
  const source = String(service.image || '').split('@')[0]
  const slash = source.lastIndexOf('/')
  const imageName = (slash >= 0 ? source.slice(slash + 1) : source).split(':')[0]
  return normalizeImagePart(imageName) === repoName || normalizeImagePart(service.name) === repoName
}

function readPackageVersion(dir) {
  const text = readSmallFile(path.join(dir, 'package.json'))
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

/**
 * Git remotes sometimes embed credentials (`https://user:token@host/repo`).
 * The raw remote is shown in snapshots, so strip userinfo and query strings
 * from HTTP(S) remotes before anything leaves the Host process.
 */
export function sanitizeRemoteUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return value
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = ''
      url.password = ''
    }
    if (url.search) url.search = ''
    if (url.hash) url.hash = ''
    return url.toString().replace(/\/$/, '')
  } catch {
    return value
  }
}

function runGit(cwd, args, timeout = 10_000) {
  const startedAt = Date.now()
  return run('git', ['-C', cwd, ...args], {
    timeout,
    env: {
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    },
  }).then(result => {
    recordOperation({
      at: startedAt,
      kind: 'git',
      args: [...args],
      ok: result.ok,
      code: result.code ?? null,
      timedOut: result.timedOut,
      durationMs: Date.now() - startedAt,
      error: result.ok
        ? null
        : result.timedOut
          ? 'timeout'
          : firstLine(result.stderr) || firstLine(result.error?.message) || null,
    })
    return result
  })
}

async function inspectGit(dir, expectedRepoUrl) {
  const base = {
    isGit: false,
    branch: null,
    commit: null,
    commitShort: null,
    commitDate: null,
    dirty: false,
    describe: null,
    describeTag: null,
    describeDistance: null,
    exactTag: null,
    tags: [],
    remoteUrl: null,
    remoteMatches: false,
    packageVersion: readPackageVersion(dir),
    repoVersion: null,
    error: null,
  }

  const inside = await runGit(dir, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    base.error = inside.ok
      ? { code: 'not_git', message: 'The local directory is not a Git repository' }
      : {
          code: 'git_failed',
          message:
            firstLine(inside.stderr || inside.error?.message) ||
            'git could not read the local directory',
        }
    return base
  }

  const [head, branch, describe, tags, remote, status, log] = await Promise.all([
    runGit(dir, ['rev-parse', 'HEAD']),
    runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(dir, ['describe', '--tags', '--always', '--dirty']),
    runGit(dir, ['tag', '--points-at', 'HEAD']),
    runGit(dir, ['remote', 'get-url', 'origin']),
    runGit(dir, ['status', '--porcelain']),
    runGit(dir, ['log', '-1', '--format=%cI']),
  ])

  base.isGit = true
  if (head.ok) {
    base.commit = head.stdout.trim() || null
    base.commitShort = base.commit ? base.commit.slice(0, 8) : null
  } else {
    base.error = {
      code: 'git_head_failed',
      message: firstLine(head.stderr || head.error?.message) || 'git could not resolve HEAD',
    }
  }
  if (branch.ok) {
    const value = branch.stdout.trim()
    base.branch = value && value !== 'HEAD' ? value : null
  }
  if (describe.ok) base.describe = describe.stdout.trim() || null
  if (tags.ok) {
    base.tags = tags.stdout
      .split(/\r?\n/)
      .map(tag => tag.trim())
      .filter(Boolean)
  }
  if (remote.ok) base.remoteUrl = sanitizeRemoteUrl(remote.stdout.trim()) || null
  if (status.ok) base.dirty = status.stdout.trim().length > 0
  if (log.ok) base.commitDate = log.stdout.trim() || null

  base.remoteMatches = imageSourceMatches(base.remoteUrl, expectedRepoUrl)
  base.exactTag = pickBestTag(base.tags)
  const described = parseDescribeVersion(base.describe)
  if (described && !/^[0-9a-f]{7,40}$/i.test(described.tag)) {
    base.describeTag = described.tag
    base.describeDistance = described.distance
  }
  base.repoVersion =
    base.exactTag || (base.describeTag ? base.describe : null) || base.commitShort || null
  return base
}

function normalizeDependsOn(value) {
  if (Array.isArray(value)) {
    return value
      .filter(name => typeof name === 'string' && name.trim())
      .map(name => ({ name: name.trim(), condition: 'service_started' }))
  }
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .filter(([name]) => Boolean(name))
      .map(([name, spec]) => ({
        name,
        condition: typeof spec?.condition === 'string' ? spec.condition : 'service_started',
      }))
  }
  return []
}

function parseComposeFallback(text) {
  const services = []
  const lines = text.split(/\r?\n/)
  let inServices = false
  let current = null
  let listKey = null
  for (const rawLine of lines) {
    const raw = rawLine.replace(/\t/g, '  ')
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = raw.match(/^\s*/)[0].length
    if (!inServices) {
      if (/^services\s*:\s*(?:#.*)?$/.test(trimmed)) inServices = true
      continue
    }
    if (indent === 0) {
      inServices = false
      current = null
      listKey = null
      continue
    }
    if (indent === 2) {
      const match = trimmed.match(/^(["']?)([A-Za-z0-9_.-]+)\1\s*:\s*(.*)$/)
      if (match) {
        current = { name: match[2], image: null, dependsOn: [], ports: [] }
        services.push(current)
        listKey = null
        const inline = match[3].trim()
        if (inline.startsWith('{')) {
          const image = inline.match(/image\s*:\s*["']?([^"',}\s]+)/)
          if (image) current.image = image[1]
          const depends = inline.match(/depends_on\s*:\s*\[([^\]]*)\]/)
          if (depends) {
            current.dependsOn = depends[1]
              .split(',')
              .map(name => name.trim().replace(/^["']|["']$/g, ''))
              .filter(Boolean)
              .map(name => ({ name, condition: 'service_started' }))
          }
        }
        continue
      }
    }
    if (!current) continue
    const keyMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/)
    if (keyMatch && indent > 2) {
      const key = keyMatch[1]
      const value = keyMatch[2].trim()
      if (key === 'image') {
        current.image = value
          .replace(/#.*$/, '')
          .trim()
          .replace(/^["']|["']$/g, '')
        listKey = null
      } else if (key === 'depends_on') {
        if (value.startsWith('[')) {
          current.dependsOn = value
            .slice(1, value.lastIndexOf(']'))
            .split(',')
            .map(name => name.trim().replace(/^["']|["']$/g, ''))
            .filter(Boolean)
            .map(name => ({ name, condition: 'service_started' }))
          listKey = null
        } else {
          listKey = 'depends_on'
        }
      } else if (key === 'ports') {
        if (value.startsWith('[')) {
          current.ports.push(
            ...value
              .slice(1, value.lastIndexOf(']'))
              .split(',')
              .map(item => item.trim().replace(/^["']|["']$/g, ''))
              .filter(Boolean),
          )
          listKey = null
        } else {
          listKey = 'ports'
        }
      } else {
        listKey = null
      }
      continue
    }
    if (listKey === 'ports' && trimmed.startsWith('- ')) {
      const item = trimmed
        .slice(2)
        .trim()
        .replace(/#.*$/, '')
        .trim()
        .replace(/^["']|["']$/g, '')
      if (item) current.ports.push(item)
      continue
    }
    if (listKey === 'depends_on' && trimmed.startsWith('- ')) {
      const name = trimmed
        .slice(2)
        .trim()
        .replace(/^["']|["']$/g, '')
        .split(':')[0]
        .trim()
      if (name) current.dependsOn.push({ name, condition: 'service_started' })
    }
  }
  return services
}

function parseComposePs(stdout) {
  const text = String(stdout || '').trim()
  if (!text) return []
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    const rows = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        rows.push(JSON.parse(trimmed))
      } catch {
        // Compose writes warnings to stdout on some versions; ignore them.
      }
    }
    return rows
  }
}

function groupContainers(containers) {
  const groups = new Map()
  for (const container of containers) {
    const service = container?.Service ?? container?.service
    if (typeof service !== 'string' || !service) continue
    const list = groups.get(service)
    if (list) list.push(container)
    else groups.set(service, [container])
  }
  return groups
}

function pickContainer(list) {
  if (!Array.isArray(list) || list.length === 0) return null
  const running = list.find(container => String(container?.State || '').toLowerCase() === 'running')
  if (running) return running
  const exited = list.find(container => String(container?.State || '').toLowerCase() === 'exited')
  return exited || list[0]
}

/** Directories searched for a Compose file, in priority order. */
const COMPOSE_DIRECTORIES = ['', 'docker', 'deploy', 'deployment']
const COMPOSE_FILE_NAMES = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
  'compose.dev.yaml',
  'compose.dev.yml',
]

/**
 * Locate the Compose file for a checkout.
 *
 * The project root wins, then the conventional `docker/`, `deploy/`, and
 * `deployment/` subdirectories. Returns the absolute path or null.
 */
export function findComposeFile(dir) {
  for (const child of COMPOSE_DIRECTORIES) {
    const base = child ? path.join(dir, child) : dir
    for (const name of COMPOSE_FILE_NAMES) {
      const file = path.join(base, name)
      try {
        if (fs.statSync(file).isFile()) return file
      } catch {
        // Try the next candidate.
      }
    }
  }
  return null
}

function runCompose(dir, composeFile, args) {
  return run('docker', ['compose', '-f', composeFile, ...args], {
    cwd: dir,
    timeout: 20_000,
  })
}

function isMissingCommand(result) {
  return (
    result?.code === 'ENOENT' ||
    /executable file not found|command not found|not recognized as an internal or external command/i.test(
      result?.stderr || '',
    )
  )
}

// 只读取运行容器绑定的不可变镜像 ID。镜像名可能已被重新构建或拉取覆盖。
async function inspectImage(dir, container) {
  let id = labelValue(container?.Labels, 'com.docker.compose.image')
  if (!id && /^[a-f0-9]{12,64}$/i.test(container?.ID || '')) {
    const result = await run(
      'docker',
      ['container', 'inspect', '--format', '{{.Image}}', container.ID],
      { cwd: dir, timeout: 5000 },
    )
    if (result.ok) id = result.stdout.trim()
  }
  if (!/^sha256:[a-f0-9]{64}$/i.test(id || '')) return {}
  // 不读取完整镜像配置，避免将环境变量或其他私有标签带入快照。
  const format =
    '{"created":{{json .Created}}{{with .Config.Labels}},"revision":{{json (index . "org.opencontainers.image.revision")}},"source":{{json (index . "org.opencontainers.image.source")}},"version":{{json (index . "org.opencontainers.image.version")}}{{end}}}'
  const result = await run('docker', ['image', 'inspect', '--format', format, id], {
    cwd: dir,
    timeout: 5000,
  })
  if (!result.ok) return {}
  try {
    const data = JSON.parse(result.stdout)
    return data && typeof data === 'object' ? data : {}
  } catch {
    return {}
  }
}

function localBuild(dir, spec) {
  const context = typeof spec?.build === 'string' ? spec.build : spec?.build?.context
  if (!context || typeof context !== 'string' || !path.isAbsolute(context)) return false
  const relative = path.relative(dir, context)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

// 使用检出时间而非提交的作者时间；历史已过期时不能采用 Git 返回的最早提交。
async function inferImageCommit(dir, created) {
  const time = Date.parse(created)
  if (!Number.isFinite(time) || time > Date.now()) return null
  const result = await runGit(dir, [
    'reflog',
    'show',
    '-64',
    '--date=unix',
    '--format=%H%x09%gD%x09%gs',
    `HEAD@{${new Date(time).toISOString()}}`,
  ])
  if (!result.ok) return null
  const lines = result.stdout.split(/\r?\n/)
  const match = /^([a-f0-9]{40})\tHEAD@\{(\d+)\}\t/.exec(lines[0])
  if (!match || Number(match[2]) * 1000 > time) return null
  const checkout = lines.find(line => line.includes('\tcheckout: moving from '))
  const branch = normalizeBranchName(checkout?.match(/ to (\S+)$/)?.[1])
  return {
    commit: match[1],
    source: 'reflog',
    branch: branch && !/^[a-f0-9]{7,40}$/i.test(branch) ? branch : null,
  }
}

async function inspectCompose(dir, project) {
  const composePath = findComposeFile(dir)
  if (!composePath) {
    // Compose 是可选配置，面板还会从端口快照发现本机进程和独立容器。
    return {
      composeFile: null,
      composePath: null,
      dockerAvailable: null,
      services: [],
      running: emptyRunning(),
    }
  }

  let configResult = await runCompose(dir, composePath, [
    '--profile',
    '*',
    'config',
    '--format',
    'json',
  ])
  if (!configResult.ok && /unknown flag|profile/i.test(configResult.stderr || '')) {
    // Older Compose releases do not accept the wildcard profile. Retry with the
    // default profile so status remains usable; profile-gated dependencies stay
    // visible through `ps` and the fallback Compose parser.
    configResult = await runCompose(dir, composePath, ['config', '--format', 'json'])
  }
  const psResult = await runCompose(dir, composePath, ['ps', '--all', '--format', 'json'])
  const dockerAvailable = !(isMissingCommand(configResult) && isMissingCommand(psResult))
  let config = null
  if (configResult.ok) {
    try {
      config = JSON.parse(configResult.stdout)
    } catch {
      config = null
    }
  }
  let fallback = null
  if (!config) {
    const text = readSmallFile(composePath)
    if (text) fallback = parseComposeFallback(text)
  }
  const containers = psResult.ok ? parseComposePs(psResult.stdout) : []
  const containerGroups = groupContainers(containers)

  const configured = []
  const configuredServices =
    config?.services && typeof config.services === 'object' ? config.services : null
  if (configuredServices) {
    for (const [name, spec] of Object.entries(configuredServices)) {
      configured.push({
        name,
        image: typeof spec?.image === 'string' ? spec.image : null,
        dependsOn: normalizeDependsOn(spec?.depends_on),
        publishedPorts: normalizeComposePorts(spec?.ports),
      })
    }
  } else if (fallback && fallback.length > 0) {
    configured.push(
      ...fallback.map(service => ({
        ...service,
        publishedPorts: normalizeComposePorts(service.ports),
      })),
    )
  }
  if (configured.length === 0) {
    for (const [name, list] of containerGroups) {
      const container = pickContainer(list)
      configured.push({
        name,
        image: typeof container?.Image === 'string' ? container.Image : null,
        dependsOn: [],
        publishedPorts: [],
      })
    }
  }

  const initNames = new Set()
  for (const service of configured) {
    for (const dependency of service.dependsOn) {
      if (dependency.condition === 'service_completed_successfully') initNames.add(dependency.name)
    }
  }

  const services = []
  const seen = new Set()
  for (const service of configured) {
    const container = pickContainer(containerGroups.get(service.name))
    const state = container ? String(container.State || '').toLowerCase() || 'unknown' : 'missing'
    const exitCode =
      container && container.ExitCode !== undefined ? Number(container.ExitCode) : null
    const kind = initNames.has(service.name) ? 'init' : 'service'
    const image = (typeof container?.Image === 'string' && container.Image) || service.image || null
    const completed = kind === 'init' && state === 'exited' && exitCode === 0
    const ports = containerPorts(container)
    const addresses = serviceAddresses(ports)
    services.push({
      name: service.name,
      source: 'compose',
      image,
      imageTag: imageTag(image),
      imageVersion: labelValue(container?.Labels, 'org.opencontainers.image.version'),
      imageSource: labelValue(container?.Labels, 'org.opencontainers.image.source'),
      dependsOn: service.dependsOn,
      kind,
      state,
      status: typeof container?.Status === 'string' ? container.Status : null,
      health: container?.Health ? String(container.Health).toLowerCase() : null,
      exitCode: Number.isFinite(exitCode) ? exitCode : null,
      containerName: typeof container?.Name === 'string' ? container.Name : null,
      completed,
      failed:
        !completed &&
        (state === 'exited' || state === 'dead') &&
        (Number.isFinite(exitCode) ? exitCode : 0) !== 0,
      ports,
      addresses,
      publishedPorts: Array.isArray(service.publishedPorts) ? service.publishedPorts : [],
      url: addresses[0]?.url || null,
    })
    seen.add(service.name)
  }
  for (const [name, list] of containerGroups) {
    if (seen.has(name)) continue
    const container = pickContainer(list)
    const state = container ? String(container.State || '').toLowerCase() || 'unknown' : 'missing'
    const exitCode =
      container && container.ExitCode !== undefined ? Number(container.ExitCode) : null
    const image = typeof container?.Image === 'string' ? container.Image : null
    const ports = containerPorts(container)
    const addresses = serviceAddresses(ports)
    services.push({
      name,
      source: 'compose',
      image,
      imageTag: imageTag(image),
      imageVersion: labelValue(container?.Labels, 'org.opencontainers.image.version'),
      imageSource: labelValue(container?.Labels, 'org.opencontainers.image.source'),
      dependsOn: [],
      kind: 'service',
      state,
      status: typeof container?.Status === 'string' ? container.Status : null,
      health: container?.Health ? String(container.Health).toLowerCase() : null,
      exitCode: Number.isFinite(exitCode) ? exitCode : null,
      containerName: typeof container?.Name === 'string' ? container.Name : null,
      completed: false,
      failed:
        (state === 'exited' || state === 'dead') &&
        (Number.isFinite(exitCode) ? exitCode : 0) !== 0,
      ports,
      addresses,
      publishedPorts: [],
      url: addresses[0]?.url || null,
    })
  }
  services.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'init' ? 1 : -1
    return left.name.localeCompare(right.name)
  })

  let error = null
  if (!dockerAvailable) {
    error = { code: 'docker_missing', message: 'The docker command was not found' }
  } else if (!configResult.ok && !psResult.ok) {
    error = {
      code: 'compose_unavailable',
      message:
        firstLine(configResult.stderr || psResult.stderr) ||
        'docker compose could not inspect the project',
    }
  } else if (!configResult.ok) {
    error = {
      code: 'compose_config_failed',
      message: firstLine(configResult.stderr) || 'docker compose config failed',
    }
  } else if (!psResult.ok) {
    error = {
      code: 'compose_ps_failed',
      message: firstLine(psResult.stderr) || 'docker compose ps failed',
    }
  }

  const longRunning = services.filter(service => service.kind !== 'init')
  // A service with no container is usually an optional Compose profile. Count
  // it only when a running service requires it, so unrelated optional profiles
  // do not turn an otherwise healthy stack into "partial".
  const considered = longRunning.filter(service => {
    if (service.state !== 'missing') return true
    return longRunning.some(
      other =>
        other.state === 'running' &&
        other.dependsOn.some(dependency => dependency.name === service.name),
    )
  })
  const runningCount = considered.filter(service => service.state === 'running').length
  const failed = services.filter(service => service.failed).length
  const total = considered.length
  const active = longRunning.filter(service => service.state === 'running')
  const buildsHere = service => localBuild(dir, configuredServices?.[service.name])
  const primary =
    active.find(service => imageSourceMatches(service.imageSource, project.repoUrl)) ||
    active.find(buildsHere) ||
    active.find(service => imageLooksLikeRepo(service, project)) ||
    longRunning.find(service => imageSourceMatches(service.imageSource, project.repoUrl)) ||
    longRunning.find(buildsHere) ||
    longRunning.find(service => imageLooksLikeRepo(service, project)) ||
    longRunning.find(service =>
      service.ports.some(port => [80, 8080, 8000, 3000, 5000, 5173, 9000].includes(port.target)),
    ) ||
    longRunning.find(service => service.dependsOn.length > 0) ||
    longRunning.find(service => service.state === 'running') ||
    longRunning[0] ||
    null
  let deployment = null
  if (active.length || !psResult.ok) {
    // 只从同一个主服务取版本、提交和时间，不能混用数据库等依赖的镜像信息。
    deployment = {}
    if (primary?.state === 'running') {
      const container = pickContainer(containerGroups.get(primary.name))
      const info = await inspectImage(dir, container)
      const source = info.source || primary.imageSource
      const matches = imageSourceMatches(source, project.repoUrl)
      const local = buildsHere(primary)
      if (
        (!source || matches) &&
        (matches ||
          local ||
          imageLooksLikeRepo(primary, project) ||
          longRunning.length === 1 ||
          primary.dependsOn.length)
      ) {
        const revision =
          info.revision || labelValue(container?.Labels, 'org.opencontainers.image.revision')
        deployment = {
          service: primary.name,
          revision:
            typeof revision === 'string' && /^[a-f0-9]{7,40}$/i.test(revision)
              ? revision.toLowerCase()
              : null,
          version: info.version || primary.imageVersion,
          tag: primary.imageTag,
          created: local && typeof info.created === 'string' ? info.created : null,
        }
      }
    }
  }
  const dependencyServices = []
  for (const dependency of primary?.dependsOn || []) {
    const service = services.find(item => item.name === dependency.name && item.kind !== 'init')
    if (service && !dependencyServices.includes(service)) dependencyServices.push(service)
  }
  if (dependencyServices.length === 0 && primary) {
    for (const service of longRunning) {
      if (service.name !== primary.name && !dependencyServices.includes(service))
        dependencyServices.push(service)
    }
  }
  for (const service of services) {
    if (service.kind === 'init' && service.failed && !dependencyServices.includes(service)) {
      dependencyServices.push(service)
    }
  }
  const dependencies = dependencyServices.map(service => ({
    name: service.name,
    state: service.state,
    health: service.health,
    completed: service.completed,
    failed: service.failed,
    exitCode: service.exitCode,
  }))
  let state = 'unknown'
  if (dockerAvailable) {
    if (total === 0) state = 'stopped'
    else if (runningCount === total && failed === 0) state = 'running'
    else if (runningCount > 0 || failed > 0) state = 'partial'
    else state = 'stopped'
  }

  return {
    composeFile: path.basename(composePath),
    composePath,
    dockerAvailable,
    deployment,
    services,
    running: {
      state,
      running: runningCount,
      total,
      error,
      composeFile: path.basename(composePath),
      dockerAvailable,
      initCount: services.filter(service => service.kind === 'init').length,
      completedInit: services.filter(service => service.completed).length,
      failed,
      primaryService: primary?.name || null,
      address: primary && primary.state === 'running' ? primary.url || null : null,
      addresses: primary && primary.state === 'running' ? primary.addresses || [] : [],
      dependencies,
    },
  }
}

function chooseVersion(git, compose) {
  const docker = compose.deployment

  const gitVersion = git.exactTag || git.describeTag || git.commitShort || null
  const packageVersion = git.packageVersion || null
  let version = null
  let versionSource = null
  let versionService = null
  if (docker) {
    versionService = docker.service || null
    if (parseSemver(docker.version)) {
      version = docker.version
      versionSource = 'docker-label'
    } else if (parseSemver(docker.tag)) {
      version = docker.tag
      versionSource = 'docker-tag'
    } else {
      versionSource = 'docker'
    }
  } else if (gitVersion) {
    version = gitVersion
    versionSource = git.exactTag ? 'git-tag' : git.describeTag ? 'git-describe' : 'commit'
  } else if (packageVersion) {
    version = packageVersion
    versionSource = 'package'
  }

  return {
    version,
    versionSource,
    versionService,
    semver: parseSemver(version),
    repoVersion: git.repoVersion || null,
    packageVersion,
    describe: git.describe || null,
    tag: git.exactTag || null,
    tags: git.tags || [],
    gitDistance: git.describeDistance ?? null,
  }
}

function emptyLocal() {
  return {
    exists: false,
    isGit: false,
    branch: null,
    commit: null,
    commitShort: null,
    commitDate: null,
    dirty: false,
    describe: null,
    describeTag: null,
    describeDistance: null,
    exactTag: null,
    tags: [],
    remoteUrl: null,
    remoteMatches: false,
    packageVersion: null,
    repoVersion: null,
    version: null,
    versionSource: null,
    versionService: null,
    semver: null,
    error: null,
  }
}

function emptyRunning() {
  return {
    state: 'unknown',
    running: 0,
    total: 0,
    error: null,
    composeFile: null,
    dockerAvailable: null,
    initCount: 0,
    completedInit: 0,
    failed: 0,
    primaryService: null,
    address: null,
    addresses: [],
    dependencies: [],
  }
}

/** Inspect one project's checkout, Compose services, and version. */
export async function inspectLocal(project) {
  const localPath = project.localPath
  let stat
  try {
    stat = fs.statSync(localPath)
  } catch {
    return {
      local: emptyLocal(),
      running: emptyRunning(),
      services: [],
      errors: [
        { scope: 'path', code: 'path_missing', message: 'The local directory does not exist' },
      ],
    }
  }
  if (!stat.isDirectory()) {
    return {
      local: { ...emptyLocal(), exists: true },
      running: emptyRunning(),
      services: [],
      errors: [
        { scope: 'path', code: 'path_not_directory', message: 'The local path is not a directory' },
      ],
    }
  }

  const [git, compose] = await Promise.all([
    inspectGit(localPath, project.repoUrl),
    inspectCompose(localPath, project),
  ])
  const version = chooseVersion(git, compose)
  const local = { exists: true, ...git, ...version }
  const image = compose.deployment
  if (image) {
    local.imageRevision = image.revision || null
    local.imageCommit = commitFromVersion(image.version) || commitFromVersion(image.tag)
    local.imageCreated = git.remoteMatches ? image.created || null : null
  }
  const errors = []
  if (!git.isGit && git.error) errors.push({ scope: 'git', ...git.error })
  if (compose.running.error) errors.push({ scope: 'compose', ...compose.running.error })
  return { local, running: compose.running, services: compose.services, errors }
}

/**
 * Perform one GitHub-compatible API request.
 *
 * `token` is optional and is only ever placed in the Authorization header for
 * the URL the caller derived from the token's own host. Redirects are refused
 * instead of followed, so a 30x from a host cannot forward the token
 * elsewhere. Error details are redacted before they reach the API response.
 */
async function githubJson(url, token = null, credential = null) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'DSH-Deployment-Manager/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  const startedAt = Date.now()
  const traceUrl = redact(url, [token])
  const operationCredential = credential
    ? {
        host: typeof credential.host === 'string' ? credential.host : null,
        source: typeof credential.source === 'string' ? credential.source : 'anonymous',
        ...(typeof credential.name === 'string' && credential.name
          ? { name: credential.name }
          : {}),
        ...(typeof credential.variable === 'string' && credential.variable
          ? { variable: credential.variable }
          : {}),
      }
    : null
  let response
  try {
    response = await fetch(url, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    })
  } catch (error) {
    const detail = redact(String(error?.message ?? error), [token])
    recordOperation({
      at: startedAt,
      kind: 'github',
      method: 'GET',
      url: traceUrl,
      status: null,
      durationMs: Date.now() - startedAt,
      error: detail,
      credential: operationCredential,
    })
    throw new DeploymentError('github_network', 'GitHub API request failed', detail)
  }
  recordOperation({
    at: startedAt,
    kind: 'github',
    method: 'GET',
    url: traceUrl,
    status: response.status,
    durationMs: Date.now() - startedAt,
    error: null,
    credential: operationCredential,
  })
  if (response.status >= 300 && response.status < 400) {
    // Never follow a redirect with an Authorization header attached. GitHub
    // does not need redirects for the endpoints used here; treat one as an
    // explicit failure rather than risking a token going to another origin.
    throw new DeploymentError(
      'github_redirect',
      'GitHub API returned a redirect; the request was not followed to protect the token',
    )
  }
  if (response.status === 404) return { status: 404, notFound: true }
  if (response.status === 403 || response.status === 429) {
    const remaining = response.headers.get('x-ratelimit-remaining')
    if (remaining === '0' || response.status === 429) {
      throw new DeploymentError(
        'github_rate_limit',
        'GitHub API rate limit reached. Add a credential for this host in the plugin, or set GITHUB_TOKEN for github.com.',
      )
    }
    throw new DeploymentError('github_forbidden', 'GitHub API refused the request')
  }
  if (response.status === 401) {
    throw new DeploymentError('github_auth', 'GitHub API token is invalid or expired')
  }
  if (!response.ok) {
    throw new DeploymentError('github_error', `GitHub API responded with ${response.status}`)
  }
  try {
    return { status: response.status, data: await response.json() }
  } catch (error) {
    throw new DeploymentError(
      'github_bad_response',
      'GitHub API returned invalid JSON',
      redact(String(error?.message ?? error), [token]),
    )
  }
}

/**
 * Perform one GitLab API request.
 *
 * GitLab authenticates with `PRIVATE-TOKEN` and, unlike GitHub, answers 404
 * both for a missing resource and for one the token cannot see. Callers that
 * can interpret 404 themselves pass `allowNotFound`.
 */
async function gitlabRequest(url, token, credential = null, options = null) {
  const allowNotFound = options?.allowNotFound === true
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'DSH-Deployment-Manager/1.0',
  }
  if (token) headers['PRIVATE-TOKEN'] = token
  const startedAt = Date.now()
  const traceUrl = redact(url, [token])
  const operationCredential = credential
    ? {
        host: typeof credential.host === 'string' ? credential.host : null,
        source: typeof credential.source === 'string' ? credential.source : 'credential',
        ...(typeof credential.name === 'string' && credential.name
          ? { name: credential.name }
          : {}),
      }
    : null
  let response
  try {
    response = await fetch(url, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    })
  } catch (error) {
    const detail = redact(String(error?.message ?? error), [token])
    recordOperation({
      at: startedAt,
      kind: 'gitlab',
      method: 'GET',
      url: traceUrl,
      status: null,
      durationMs: Date.now() - startedAt,
      error: detail,
      credential: operationCredential,
    })
    throw new DeploymentError('gitlab_network', 'GitLab API request failed', detail)
  }
  recordOperation({
    at: startedAt,
    kind: 'gitlab',
    method: 'GET',
    url: traceUrl,
    status: response.status,
    durationMs: Date.now() - startedAt,
    error: null,
    credential: operationCredential,
  })
  if (response.status >= 300 && response.status < 400) {
    throw new DeploymentError(
      'gitlab_redirect',
      'GitLab API returned a redirect; the request was not followed to protect the token',
    )
  }
  if (response.status === 404) {
    if (allowNotFound) return { status: 404, notFound: true }
    throw new DeploymentError('gitlab_not_found', 'GitLab project not found or inaccessible')
  }
  if (response.status === 401) {
    throw new DeploymentError('gitlab_auth', 'GitLab API token is invalid or expired')
  }
  if (response.status === 403) {
    throw new DeploymentError('gitlab_forbidden', 'GitLab API refused the request')
  }
  if (!response.ok) {
    throw new DeploymentError('gitlab_error', `GitLab API responded with ${response.status}`)
  }
  try {
    return { status: response.status, data: await response.json() }
  } catch (error) {
    throw new DeploymentError(
      'gitlab_bad_response',
      'GitLab API returned invalid JSON',
      redact(String(error?.message ?? error), [token]),
    )
  }
}

/** API project path for a parsed repository; the full namespace is encoded. */
function gitlabProjectBase(repo) {
  const path = encodeURIComponent(`${repo.owner}/${repo.repo}`)
  return `${apiBaseForHost(repo.host)}/projects/${path}`
}

/** Check a token against the provider's credential-validation endpoint. */
export async function testCredentialToken(host, token, source = 'credential') {
  const canonical = normalizeHost(host)
  if (!canonical) {
    throw new DeploymentError('invalid_host', 'Enter a valid HTTPS host name without a path')
  }
  if (isGitLabHost(canonical)) {
    await gitlabRequest(`https://${canonical}/api/v4/user`, token, {
      host: canonical,
      source,
    })
    return { host: canonical, valid: true, rateLimit: null }
  }
  const apiBase = apiBaseForHost(canonical)
  if (!apiBase) {
    throw new DeploymentError('invalid_host', 'Enter a valid HTTPS host name without a path')
  }
  const response = await githubJson(`${apiBase}/rate_limit`, token, { host: canonical, source })
  if (response.notFound) {
    throw new DeploymentError('github_not_found', 'GitHub API validation endpoint was not found')
  }
  const core = response?.data?.resources?.core ?? response?.data?.rate ?? {}
  return {
    host: canonical,
    valid: true,
    rateLimit: {
      limit: Number.isFinite(core.limit) ? core.limit : null,
      remaining: Number.isFinite(core.remaining) ? core.remaining : null,
      resetAt: Number.isFinite(core.reset) ? new Date(core.reset * 1000).toISOString() : null,
    },
  }
}

function emptyLatest(error = null) {
  return {
    kind: null,
    version: null,
    name: null,
    url: null,
    publishedAt: null,
    commit: null,
    commitShort: null,
    commitUrl: null,
    commitMessage: null,
    commitDate: null,
    error,
    versionError: error,
    commitError: null,
    stale: false,
    checkedAt: new Date().toISOString(),
  }
}

/** List remote branch names for the baseline picker. */
export async function fetchBranchesInfo(project, token = null, credential = null) {
  const repo = parseGitHubUrl(project.repoUrl)
  if (!repo) throw new DeploymentError('invalid_repo', 'Invalid GitHub repository URL')
  const apiBase = apiBaseForHost(repo.host)
  if (!apiBase) throw new DeploymentError('invalid_repo', 'Invalid GitHub host')
  const gitlab = isGitLabHost(repo.host)
  const repoPath = `${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`
  const githubUrl = `${apiBase}/repos/${repoPath}/branches?per_page=100`
  const response = gitlab
    ? await gitlabRequest(
        `${gitlabProjectBase(repo)}/repository/branches?per_page=100`,
        token,
        credential,
        { allowNotFound: true },
      )
    : await githubJson(githubUrl, token, credential)
  if (response.notFound) return { branches: [], truncated: false, notFound: true }
  const list = Array.isArray(response.data) ? response.data : []
  return {
    branches: list
      .map(entry => (typeof entry?.name === 'string' ? entry.name : ''))
      .filter(Boolean),
    truncated: list.length >= 100,
  }
}

/** Read remote tags with their commit SHAs, used to resolve a deployed version. */
export async function fetchTagsInfo(project, token = null, credential = null) {
  const repo = parseGitHubUrl(project.repoUrl)
  if (!repo) throw new DeploymentError('invalid_repo', 'Invalid GitHub repository URL')
  const apiBase = apiBaseForHost(repo.host)
  if (!apiBase) throw new DeploymentError('invalid_repo', 'Invalid GitHub host')
  const gitlab = isGitLabHost(repo.host)
  const repoPath = `${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`
  const githubUrl = `${apiBase}/repos/${repoPath}/tags?per_page=100`
  const response = gitlab
    ? await gitlabRequest(
        `${gitlabProjectBase(repo)}/repository/tags?per_page=100`,
        token,
        credential,
        { allowNotFound: true },
      )
    : await githubJson(githubUrl, token, credential)
  if (response.notFound) return { tags: [], notFound: true }
  const list = Array.isArray(response.data) ? response.data : []
  return {
    tags: list
      .map(entry => {
        const name = typeof entry?.name === 'string' ? entry.name : ''
        // GitLab tags expose the commit SHA as `commit.id`.
        const sha = gitlab ? entry?.commit?.id : entry?.commit?.sha
        return { name, sha: typeof sha === 'string' ? sha : '' }
      })
      .filter(entry => entry.name && entry.sha),
  }
}

/**
 * Read the latest release/tag from the remote service, plus the HEAD of the
 * selected baseline branch. Without a baseline no commit request is made: the
 * release axis does not need one, and the commit axis is disabled.
 */
export async function fetchLatestInfo(
  project,
  { baseline = null, token = null, credential = null } = {},
) {
  const repo = parseGitHubUrl(project.repoUrl)
  if (!repo) throw new DeploymentError('invalid_repo', 'Invalid GitHub repository URL')
  const apiBase = apiBaseForHost(repo.host)
  if (!apiBase) throw new DeploymentError('invalid_repo', 'Invalid GitHub host')
  const gitlab = isGitLabHost(repo.host)
  const base = gitlab
    ? gitlabProjectBase(repo)
    : `${apiBase}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`
  const request = (url, options) =>
    gitlab ? gitlabRequest(url, token, credential, options) : githubJson(url, token, credential)
  // GitLab has no "latest release" endpoint, and its releases carry no
  // `published_at`; the tag name and `released_at` are all the axes need.
  const releaseUrl = gitlab ? `${base}/releases?per_page=1` : `${base}/releases/latest`
  const tagsUrl = gitlab ? `${base}/repository/tags?per_page=100` : `${base}/tags?per_page=100`
  const result = emptyLatest()
  result.baseline = baseline || null

  const [releaseSettled, commitsSettled] = await Promise.allSettled([
    request(releaseUrl, { allowNotFound: true }),
    baseline
      ? request(
          gitlab
            ? `${base}/repository/branches/${encodeURIComponent(baseline)}`
            : `${base}/commits?per_page=1&sha=${encodeURIComponent(baseline)}`,
          { allowNotFound: true },
        )
      : Promise.resolve(null),
  ])

  let versionError = null
  let release = null
  let releaseNotFound = false
  if (releaseSettled.status === 'fulfilled') {
    const value = releaseSettled.value
    if (value && value.notFound) releaseNotFound = true
    else if (value && value.data) {
      // GitLab lists releases newest-first, so the first entry is the latest.
      // An empty list is a real "no releases" answer and must still fall
      // through to the tag lookup below.
      if (gitlab) release = Array.isArray(value.data) ? (value.data[0] ?? null) : null
      else release = value.data
    }
  } else {
    versionError = errorInfo(releaseSettled.reason)
  }

  let tagsNotFound = false
  if (!release && !versionError) {
    try {
      const tags = await request(tagsUrl, { allowNotFound: true })
      if (tags && tags.notFound) tagsNotFound = true
      const list = Array.isArray(tags?.data) ? tags.data : []
      const tag = pickBestTag(list.map(entry => entry?.name).filter(Boolean))
      if (tag) {
        result.kind = 'tag'
        result.version = tag
        result.name = tag
        result.url = gitlab
          ? `${repo.url}/-/tags/${encodeURIComponent(tag)}`
          : `${repo.url}/releases/tag/${encodeURIComponent(tag)}`
      }
    } catch (error) {
      versionError = errorInfo(error)
    }
  }

  if (release) {
    result.kind = 'release'
    result.version = typeof release.tag_name === 'string' ? release.tag_name : null
    result.name = typeof release.name === 'string' ? release.name : result.version
    let url = null
    if (typeof release.html_url === 'string') url = release.html_url
    else if (result.version) {
      url = gitlab
        ? `${repo.url}/-/releases/${encodeURIComponent(result.version)}`
        : `${repo.url}/releases/tag/${encodeURIComponent(result.version)}`
    }
    result.url = url
    const publishedAt = gitlab ? release.released_at : release.published_at
    result.publishedAt = typeof publishedAt === 'string' ? publishedAt : null
  }

  let commitsNotFound = false
  if (commitsSettled.status === 'rejected') {
    result.commitError = errorInfo(commitsSettled.reason)
  } else {
    const value = commitsSettled.value
    // GitLab returns the branch object directly; GitHub returns a list with
    // the newest commit first.
    const commit = gitlab ? value?.data : value?.data?.[0]
    if (value === null) {
      // No baseline configured; the commit axis is disabled.
    } else if (value && value.notFound) {
      commitsNotFound = true
    } else if (commit && typeof commit === 'object') {
      const sha = gitlab ? commit.commit?.id : commit.sha
      if (typeof sha === 'string') {
        result.commit = sha
        result.commitShort = sha.slice(0, 8)
        if (gitlab) result.commitUrl = `${repo.url}/-/commit/${sha}`
      }
      if (typeof commit.html_url === 'string') result.commitUrl = commit.html_url
      const message = commit.commit?.message
      if (typeof message === 'string') {
        result.commitMessage = message.split(/\r?\n/)[0].slice(0, 500)
      }
      const date = gitlab ? commit.commit?.committed_date : commit.commit?.committer?.date
      if (typeof date === 'string') result.commitDate = date
    } else if (value && Array.isArray(value.data) && value.data.length === 0) {
      commitsNotFound = true
    }
  }
  if (commitsNotFound && baseline) {
    result.commitError = {
      code: 'baseline_not_found',
      message: `Baseline branch ${baseline} was not found or is inaccessible`,
    }
  }

  if (!result.version && result.commitShort) {
    result.kind = 'commit'
    result.version = result.commitShort
    result.name = result.commitMessage
    result.url = result.commitUrl
  }
  result.versionError = versionError
  // GitLab answers 404 for a project the token cannot see, so both list
  // endpoints failing is the only signal available when a baseline is set.
  const repositoryNotFound = gitlab
    ? releaseNotFound && tagsNotFound
    : Boolean(
        !baseline &&
        !result.version &&
        !result.commit &&
        releaseNotFound &&
        tagsNotFound &&
        commitsNotFound,
      )
  // A missing baseline branch is a commit-axis problem, not a repository
  // failure; keep it in `commitError` instead of failing the whole check.
  const axisError =
    versionError ||
    (result.commitError && result.commitError.code !== 'baseline_not_found'
      ? result.commitError
      : null)
  let error = null
  if (!result.version) {
    if (repositoryNotFound) {
      error = {
        code: gitlab ? 'gitlab_not_found' : 'github_not_found',
        message: gitlab
          ? 'GitLab project not found or inaccessible'
          : 'GitHub repository not found or inaccessible',
      }
    } else {
      error = axisError
    }
  }
  result.error = error
  result.checkedAt = new Date().toISOString()
  return result
}

export async function fetchCompareInfo(project, base, head, token = null, credential = null) {
  const repo = parseGitHubUrl(project.repoUrl)
  if (!repo) {
    return {
      status: 'unknown',
      error: { code: 'invalid_repo', message: 'Invalid GitHub repository URL' },
    }
  }
  const apiBase = apiBaseForHost(repo.host)
  if (!apiBase) {
    return { status: 'unknown', error: { code: 'invalid_repo', message: 'Invalid GitHub host' } }
  }
  try {
    if (isGitLabHost(repo.host)) {
      // GitLab has no ahead/behind fields; its compare endpoint returns the
      // commit list for one direction. `straight=true` keeps the set
      // difference (like GitHub's compare) instead of diffing from the merge
      // base, so commits merged in from the baseline are not counted as ahead.
      const projectBase = gitlabProjectBase(repo)
      const compareUrl = (from, to) => {
        const query = `straight=true&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
        return `${projectBase}/repository/compare?${query}`
      }
      const notFound = () => ({
        status: 'unknown',
        error: {
          code: 'compare_not_found',
          message: 'GitLab could not compare the deployed commit with the baseline',
        },
      })
      const forward = await gitlabRequest(compareUrl(base, head), token, credential, {
        allowNotFound: true,
      })
      if (forward.notFound) return notFound()
      const reverse = await gitlabRequest(compareUrl(head, base), token, credential, {
        allowNotFound: true,
      })
      if (reverse.notFound) return notFound()
      const aheadBy = Array.isArray(forward.data?.commits) ? forward.data.commits.length : null
      const behindBy = Array.isArray(reverse.data?.commits) ? reverse.data.commits.length : null
      // `compare_timeout` means GitLab gave up and returned a partial list;
      // a partial count would misreport the gap, so report it as unknown.
      if (forward.data?.compare_timeout || reverse.data?.compare_timeout) {
        return {
          status: 'unknown',
          error: {
            code: 'compare_timeout',
            message: 'GitLab could not compare the deployed commit with the baseline in time',
          },
        }
      }
      let status = 'unknown'
      if (aheadBy === 0 && behindBy === 0) status = 'identical'
      else if (aheadBy > 0 && behindBy > 0) status = 'diverged'
      else if (aheadBy > 0) status = 'ahead'
      else if (behindBy > 0) status = 'behind'
      return {
        status,
        aheadBy,
        behindBy,
        totalCommits: aheadBy === null || behindBy === null ? null : aheadBy + behindBy,
        htmlUrl: `${repo.url}/-/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      }
    }
    const response = await githubJson(
      `${apiBase}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/compare/${base}...${head}`,
      token,
      credential,
    )
    if (response.notFound) {
      return {
        status: 'unknown',
        error: {
          code: 'compare_not_found',
          message: 'GitHub could not compare the deployed commit with the baseline',
        },
      }
    }
    const data = response.data ?? {}
    return {
      status: typeof data.status === 'string' ? data.status : 'unknown',
      aheadBy: Number.isFinite(data.ahead_by) ? data.ahead_by : null,
      behindBy: Number.isFinite(data.behind_by) ? data.behind_by : null,
      totalCommits: Number.isFinite(data.total_commits) ? data.total_commits : null,
      htmlUrl: typeof data.html_url === 'string' ? data.html_url : null,
    }
  } catch (error) {
    return { status: 'unknown', error: errorInfo(error) }
  }
}

/**
 * The deployed version if it represents a published release/tag.
 *
 * `git-describe` builds are deliberately excluded: `v1.3.0-114-gabc` is 114
 * commits *after* v1.3.0, so comparing it as a version would report a false
 * "behind v1.3.0". Those builds use the commit axis instead.
 */
export function deployedReleaseVersion(local, deployed) {
  if (!local) return null
  if (local.versionSource === 'git-tag') {
    return local.exactTag || local.version || null
  }
  if (local.versionSource === 'docker-label' || local.versionSource === 'docker-tag') {
    if (deployed?.tag) return deployed.tag
    if (local.version && /-\d+-g[0-9a-f]{7,40}$/i.test(local.version)) return null
    if (local.version && parseSemver(local.version)) return local.version
    return null
  }
  return null
}

/**
 * Evaluate the two independent axes.
 *
 * Release: deployed release/tag version vs the repository's latest release
 * (or tag, when the repository has no releases).
 *
 * Commit: deployed commit vs the HEAD of the manually selected baseline
 * branch. No baseline means no commit comparison.
 */
export function evaluateUpdate(local, latest, compare, deployed, baseline = null) {
  const latestVersion =
    latest?.kind === 'release' || latest?.kind === 'tag' ? (latest.version ?? null) : null
  const deployedVersion = deployedReleaseVersion(local, deployed)
  const releaseComparable = Boolean(deployedVersion && latestVersion)
  const releaseAvailable = Boolean(
    releaseComparable && compareSemver(latestVersion, deployedVersion) > 0,
  )
  const release = {
    comparable: releaseComparable,
    available: releaseAvailable,
    deployedVersion,
    latestVersion,
    kind: latest?.kind ?? null,
    url: latest?.url ?? null,
    publishedAt: latest?.publishedAt ?? null,
    error: latest?.versionError ?? null,
  }

  const deployedCommit = deployed?.commit ?? null
  const deployedCommitShort = deployedCommit ? deployedCommit.slice(0, 8) : null
  const commitBaseline = baseline || null
  const baselineCommit = commitBaseline ? (latest?.commit ?? null) : null
  const baselineCommitShort = baselineCommit ? baselineCommit.slice(0, 8) : null
  const sameCommit = Boolean(deployedCommit && baselineCommit && deployedCommit === baselineCommit)
  const status = compare?.status || (sameCommit ? 'identical' : 'unknown')
  const behindBy = compare?.behindBy ?? null
  const aheadBy = compare?.aheadBy ?? null
  const commitAvailable = Boolean(
    deployedCommit &&
    baselineCommit &&
    !sameCommit &&
    (status === 'behind' || status === 'diverged' || (Number.isFinite(behindBy) && behindBy > 0)),
  )
  let commitError = null
  if (deployed?.unresolved) {
    commitError = {
      code: 'deployed_commit_unknown',
      message: 'The deployed version could not be mapped to a commit',
    }
  } else if (compare?.error) {
    commitError = compare.error
  } else if (commitBaseline && deployedCommit && !baselineCommit) {
    commitError = latest?.commitError ?? {
      code: 'baseline_unavailable',
      message: `Baseline branch ${commitBaseline} is unavailable`,
    }
  }
  const commit = {
    comparable: Boolean(deployedCommit && baselineCommit),
    available: commitAvailable,
    baseline: commitBaseline,
    deployedCommit,
    deployedCommitShort,
    deployedCommitSource: deployed?.source ?? null,
    deployedBranch: deployed?.branch ?? null,
    deployedTag: deployed?.tag ?? null,
    deployedUnresolved: Boolean(deployed?.unresolved),
    baselineCommit,
    baselineCommitShort,
    baselineCommitMessage: commitBaseline ? (latest?.commitMessage ?? null) : null,
    baselineCommitDate: commitBaseline ? (latest?.commitDate ?? null) : null,
    status,
    aheadBy,
    behindBy,
    totalCommits: compare?.totalCommits ?? null,
    error: commitError,
  }

  return {
    available: releaseAvailable || commitAvailable,
    release,
    commit,
  }
}

function normalizeProject(raw) {
  if (!raw || typeof raw !== 'object') return null
  const repo = parseGitHubUrl(raw.repoUrl)
  if (!repo) return null
  const localPath = normalizeLocalPath(raw.localPath)
  if (!localPath) return null
  const now = new Date().toISOString()
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : randomUUID(),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : repo.name,
    owner: repo.owner,
    repo: repo.repo,
    host: repo.host,
    repoUrl: repo.url,
    localPath,
    // The commit axis defaults to main. Users can change it per project.
    commitBaseline: normalizeBranchName(raw.commitBaseline) || 'main',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : now,
  }
}

/**
 * Durable project registry plus per-project inspection caches.
 *
 * `snapshot()` is safe to call concurrently: one full snapshot shares its
 * in-flight work, while a single-project refresh updates only that entry.
 */
export class ProjectStore {
  constructor({ dataFile = defaultDataFile(), seed = true, credentials = null } = {}) {
    this.dataFile = dataFile
    this.seed = seed
    this.credentials = credentials
    this.data = { schemaVersion: 1, projects: [] }
    this.ready = null
    this.initError = null
    this.projectCache = new Map()
    this.localCache = new Map()
    this.latestCache = new Map()
    this.compareCache = new Map()
    this.tagCache = new Map()
    this.branchCache = new Map()
    this.allInFlight = new Map()
  }

  init(seedDirs = []) {
    this.ready = this.load(seedDirs)
    return this.ready
  }

  async load(seedDirs) {
    try {
      fs.mkdirSync(path.dirname(this.dataFile), { recursive: true })
    } catch (error) {
      this.initError = errorInfo(error)
      return
    }

    let fileExisted = false
    let shouldSeed = false
    if (fs.existsSync(this.dataFile)) {
      fileExisted = true
      const text = readSmallFile(this.dataFile, 4 * 1024 * 1024)
      if (text !== null) {
        try {
          const parsed = JSON.parse(text)
          const rawProjects = Array.isArray(parsed?.projects) ? parsed.projects : []
          const projects = rawProjects.map(normalizeProject).filter(Boolean)
          this.data = {
            schemaVersion: 1,
            projects,
            updatedAt:
              typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
          }
        } catch {
          this.backupInvalidFile()
          shouldSeed = true
        }
      } else {
        this.backupInvalidFile()
        shouldSeed = true
      }
    } else {
      shouldSeed = true
    }

    // Seed only when the store did not exist or was invalid. An explicitly
    // emptied array is a user decision and must survive a plugin restart.
    if (shouldSeed && this.seed) {
      const seeded = await this.seedProjects(seedDirs)
      if (seeded > 0 || !fileExisted) this.save()
    } else if (!fileExisted) {
      this.save()
    }
  }

  backupInvalidFile() {
    try {
      fs.renameSync(this.dataFile, `${this.dataFile}.invalid-${Date.now()}`)
    } catch {
      // The original file stays untouched when a backup is impossible.
    }
    this.data = { schemaVersion: 1, projects: [] }
  }

  async seedProjects(seedDirs) {
    const candidates = [
      ...(Array.isArray(seedDirs) ? seedDirs : []),
      path.join(os.homedir(), 'Desktop', 'LoopForge'),
    ]
      .filter(value => typeof value === 'string' && value.trim())
      .map(value => normalizeLocalPath(value))
      .filter((value, index, all) => value && all.indexOf(value) === index)

    let added = 0
    for (const dir of candidates) {
      try {
        if (!fs.statSync(dir).isDirectory()) continue
      } catch {
        continue
      }
      const remote = await runGit(dir, ['remote', 'get-url', 'origin'])
      if (!remote.ok) continue
      const repo = parseGitHubUrl(remote.stdout.trim())
      if (!repo) continue
      if (repo.owner.toLowerCase() !== 'tencent' || repo.repo.toLowerCase() !== 'loopforge')
        continue
      const project = normalizeProject({
        repoUrl: repo.url,
        localPath: dir,
        name: repo.name,
      })
      if (!project) continue
      if (
        this.data.projects.some(
          existing =>
            existing.repoUrl === project.repoUrl && existing.localPath === project.localPath,
        )
      )
        continue
      this.data.projects.push(project)
      added += 1
    }
    return added
  }

  save() {
    this.data.schemaVersion = 1
    this.data.updatedAt = new Date().toISOString()
    const temp = `${this.dataFile}.tmp-${process.pid}`
    fs.writeFileSync(temp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8')
    fs.renameSync(temp, this.dataFile)
  }

  listConfigs() {
    return this.data.projects.map(project => ({ ...project }))
  }

  projectById(id) {
    return this.data.projects.find(project => project.id === id) || null
  }

  async addProject({ repoUrl, localPath, name, commitBaseline = null } = {}) {
    await this.ready
    const repo = parseGitHubUrl(repoUrl)
    if (!repo) throw new DeploymentError('invalid_repo', 'Enter a valid GitHub repository URL')
    const resolved = normalizeLocalPath(localPath)
    if (!resolved) throw new DeploymentError('invalid_path', 'Choose a local directory')
    let stat
    try {
      stat = fs.statSync(resolved)
    } catch {
      throw new DeploymentError('invalid_path', 'The local directory does not exist', resolved)
    }
    if (!stat.isDirectory())
      throw new DeploymentError('invalid_path', 'The local path is not a directory', resolved)
    if (
      this.data.projects.some(
        project => project.repoUrl === repo.url && project.localPath === resolved,
      )
    ) {
      throw new DeploymentError('duplicate', 'This project is already added')
    }
    const now = new Date().toISOString()
    const project = normalizeProject({
      id: randomUUID(),
      name: typeof name === 'string' && name.trim() ? name.trim() : repo.name,
      repoUrl: repo.url,
      localPath: resolved,
      commitBaseline,
      createdAt: now,
      updatedAt: now,
    })
    this.data.projects.push(project)
    this.save()
    return project
  }

  async removeProject(id) {
    await this.ready
    const index = this.data.projects.findIndex(project => project.id === id)
    if (index < 0) throw new DeploymentError('unknown_project', 'Project not found')
    const [removed] = this.data.projects.splice(index, 1)
    this.save()
    this.projectCache.delete(id)
    this.localCache.delete(`${id}\u0000${removed.localPath}`)
    return removed
  }

  async setBaseline(id, branch) {
    await this.ready
    const project = this.projectById(id)
    if (!project) throw new DeploymentError('unknown_project', 'Project not found')
    if (branch !== undefined && branch !== null && typeof branch !== 'string') {
      throw new DeploymentError('invalid_branch', 'Enter a valid branch name')
    }
    let value = 'main'
    if (typeof branch === 'string' && branch.trim()) {
      value = normalizeBranchName(branch)
      if (!value) throw new DeploymentError('invalid_branch', 'Enter a valid branch name')
    }
    if (project.commitBaseline === value) return project
    project.commitBaseline = value
    project.updatedAt = new Date().toISOString()
    this.save()
    this.projectCache.delete(id)
    return project
  }

  /** Drop every remote-derived cache after credentials change. */
  clearRemoteCaches() {
    this.projectCache.clear()
    this.latestCache.clear()
    this.compareCache.clear()
    this.tagCache.clear()
    this.branchCache.clear()
  }

  /**
   * Resolve how GitHub requests for this project are authenticated.
   *
   * The host is re-derived from `repoUrl`, which is the same input that
   * `fetchLatestInfo` uses to build the request URL. A stored `host` field
   * that disagrees with the URL therefore cannot redirect a token to a
   * different host. When no credential (or environment fallback) applies the
   * request is sent anonymously, which GitHub's public REST API allows for
   * public repositories. Never expose the token to callers outside the Host.
   */
  authFor(project) {
    const repo = parseGitHubUrl(project?.repoUrl)
    if (!repo) return { token: null, credential: null }
    const resolved = this.credentials ? this.credentials.resolveToken(repo.host) : null
    if (resolved) {
      const credential = { host: repo.host, source: resolved.source }
      if (resolved.source === 'credential') credential.name = resolved.name ?? ''
      if (resolved.source === 'environment' && resolved.variable)
        credential.variable = resolved.variable
      return { token: resolved.token, credential }
    }
    return {
      token: null,
      credential: { host: repo.host, source: 'anonymous' },
    }
  }

  /** Token for this project, or null when the request is anonymous. */
  tokenFor(project) {
    return this.authFor(project).token
  }

  async fetchTags(project, force, token, credential = null) {
    const key = project.repoUrl
    const cached = this.tagCache.get(key)
    if (!force && cached && Date.now() - cached.at < TAG_TTL_MS) return cached.value
    const value = await fetchTagsInfo(project, token, credential)
    this.tagCache.set(key, { at: Date.now(), value })
    return value
  }

  async fetchBranches(project, force, token, credential = null) {
    const key = project.repoUrl
    const cached = this.branchCache.get(key)
    if (!force && cached && Date.now() - cached.at < TAG_TTL_MS) return cached.value
    const value = await fetchBranchesInfo(project, token, credential)
    this.branchCache.set(key, { at: Date.now(), value })
    return value
  }

  /**
   * Resolve the commit that the reported deployed version refers to.
   *
   * Git-derived versions use the checkout HEAD. Version strings that came
   * from Docker labels or image tags are resolved against remote tags, so
   * switching the local branch does not move the comparison anchor.
   */
  async resolveDeployedCommit(project, local, force, token, credential = null) {
    if (!local || !local.exists) return null
    const version = typeof local.version === 'string' ? local.version.trim() : ''
    const source = local.versionSource

    if (source === 'docker' || source === 'docker-label' || source === 'docker-tag') {
      if (local.imageRevision) return { commit: local.imageRevision, source: 'docker-revision' }
      const embedded = local.imageCommit || commitFromVersion(version)
      if (embedded) return { commit: embedded, source: 'version', tag: null }
      const unknown = {
        commit: null,
        source: version ? 'tag' : 'docker',
        tag: null,
        unresolved: true,
      }
      if (version) {
        try {
          const result = await this.fetchTags(project, force, token, credential)
          const match = matchTagCommit(result.tags, version)
          if (match) return { commit: match.sha, source: 'tag', tag: match.name }
        } catch (error) {
          unknown.error = errorInfo(error)
        }
      }
      if (local.imageCreated) {
        const inferred = await inferImageCommit(project.localPath, local.imageCreated)
        if (inferred) return inferred
      }
      return unknown
    }

    if (local.commit) {
      return { commit: local.commit, source: 'git', tag: local.exactTag ?? null }
    }
    return null
  }

  async compare(project, base, head, force, token = null, credential = null) {
    const key = `${project.repoUrl}\u0000${base}\u0000${head}`
    const cached = this.compareCache.get(key)
    if (!force && cached && Date.now() - cached.at < COMPARE_TTL_MS) return cached.value
    const value = await fetchCompareInfo(project, base, head, token, credential)
    this.compareCache.set(key, { at: Date.now(), value })
    return value
  }

  async inspect(project, force) {
    const localKey = `${project.id}\u0000${project.localPath}`
    let localEntry = this.localCache.get(localKey)
    if (force || !localEntry || Date.now() - localEntry.at > LOCAL_TTL_MS) {
      try {
        localEntry = { at: Date.now(), value: await inspectLocal(project) }
      } catch (error) {
        localEntry = {
          at: Date.now(),
          value: {
            local: { ...emptyLocal(), exists: true },
            running: emptyRunning(),
            services: [],
            errors: [{ scope: 'internal', ...errorInfo(error) }],
          },
        }
      }
      this.localCache.set(localKey, localEntry)
    }
    const localResult = localEntry.value

    const { token, credential } = this.authFor(project)
    const baseline = project.commitBaseline || 'main'
    const latestKey = `${project.repoUrl}\u0000${baseline}`
    const latestCached = this.latestCache.get(latestKey)
    let latest
    if (force || !latestCached || Date.now() - latestCached.at > LATEST_TTL_MS) {
      try {
        latest = await fetchLatestInfo(project, { baseline, token, credential })
        this.latestCache.set(latestKey, { at: Date.now(), value: latest })
      } catch (error) {
        const info = errorInfo(error)
        latest = latestCached?.value
          ? { ...latestCached.value, error: info, stale: true }
          : emptyLatest(info)
        if (latestCached?.value) this.latestCache.set(latestKey, { at: Date.now(), value: latest })
      }
    } else {
      latest = latestCached.value
    }

    const local = localResult.local
    const deployed = await this.resolveDeployedCommit(project, local, force, token, credential)
    let compare = null
    if (baseline && deployed?.commit && latest?.commit) {
      if (deployed.commit === latest.commit) {
        compare = { status: 'identical', aheadBy: 0, behindBy: 0, totalCommits: 0 }
      } else {
        // base = baseline branch HEAD, head = deployed commit:
        // behindBy is the number of baseline commits the deployment lacks.
        compare = await this.compare(
          project,
          latest.commit,
          deployed.commit,
          force,
          token,
          credential,
        )
      }
    }

    const update = evaluateUpdate(local, latest, compare, deployed, baseline)
    const view = {
      id: project.id,
      name: project.name,
      owner: project.owner,
      repo: project.repo,
      repoUrl: project.repoUrl,
      localPath: project.localPath,
      commitBaseline: baseline,
      addedAt: project.createdAt,
      updatedAt: project.updatedAt,
      local,
      latest,
      update,
      running: localResult.running,
      services: localResult.services,
      errors: localResult.errors,
      checkedAt: new Date().toISOString(),
    }
    this.projectCache.set(project.id, view)
    return view
  }

  async buildSnapshot() {
    const missing = this.data.projects.filter(project => !this.projectCache.has(project.id))
    if (missing.length > 0) {
      await mapLimit(missing, 3, project =>
        withOperationProject(project.id, () => this.inspect(project, false)),
      )
    }
    const projects = this.data.projects
      .map(project => this.projectCache.get(project.id))
      .filter(Boolean)
    const summary = {
      total: projects.length,
      updates: projects.filter(project => project.update?.available).length,
      running: projects.filter(project => project.running?.state === 'running').length,
      partial: projects.filter(project => project.running?.state === 'partial').length,
      stopped: projects.filter(project => project.running?.state === 'stopped').length,
      unknown: projects.filter(project => !project.running || project.running.state === 'unknown')
        .length,
      withErrors: projects.filter(
        project => Array.isArray(project.errors) && project.errors.length > 0,
      ).length,
      checkedAt: new Date().toISOString(),
    }
    return {
      schemaVersion: 1,
      projects,
      summary,
      generatedAt: summary.checkedAt,
    }
  }

  async snapshot({ force = false, projectId = null } = {}) {
    await this.ready
    if (this.initError) {
      throw new DeploymentError(
        'store_unavailable',
        'The project store could not be initialized',
        this.initError,
      )
    }
    if (projectId) {
      const project = this.projectById(projectId)
      if (!project) throw new DeploymentError('unknown_project', 'Project not found')
      await withOperationProject(project.id, () => this.inspect(project, force))
      return this.buildSnapshot()
    }
    const key = force ? 'force' : 'normal'
    const existing = this.allInFlight.get(key)
    if (existing) return existing
    const request = (async () => {
      await mapLimit(this.data.projects, 3, project =>
        withOperationProject(project.id, () => this.inspect(project, force)),
      )
      return this.buildSnapshot()
    })().finally(() => {
      if (this.allInFlight.get(key) === request) this.allInFlight.delete(key)
    })
    this.allInFlight.set(key, request)
    return request
  }
}
