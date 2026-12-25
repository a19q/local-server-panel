/**
 * GitHub host credentials for the Local deployments bundle.
 *
 * A credential is a `(host, token)` pair. Tokens live in their own file
 * (`credentials.json`, mode 0600 inside a 0700 directory) so they are never
 * mixed into the project registry or into any snapshot sent to the browser.
 *
 * The module also owns host canonicalisation: every network request picks its
 * API base from the canonical host, so a token can only ever be sent to the
 * host it was stored for.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MAX_CREDENTIALS = 20
export const MAX_TOKEN_LENGTH = 1024
export const MAX_CREDENTIAL_NAME_LENGTH = 100
const MIN_TOKEN_LENGTH = 8

export class CredentialError extends Error {
  /**
   * @param {string} code stable machine-readable error code
   * @param {string} message human-readable fallback
   * @param {unknown} [detail] extra safe detail
   */
  constructor(code, message, detail) {
    super(message)
    this.name = 'CredentialError'
    this.code = code
    this.detail = detail ?? null
  }
}

/** Resolve the credential file, with a test-only environment override. */
export function defaultCredentialsFile() {
  if (process.env.DSH_DEPLOYMENT_CREDENTIALS_FILE) {
    return path.resolve(process.env.DSH_DEPLOYMENT_CREDENTIALS_FILE)
  }
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'deployment-manager', 'credentials.json')
}

/**
 * Canonicalise a GitHub host.
 *
 * Accepts `github.com`, `ghe.example.com`, `https://ghe.example.com`,
 * `https://ghe.example.com:8443/` and returns `hostname[:port]` in lower case.
 * Only HTTPS is accepted; userinfo, paths, queries and fragments are rejected
 * so a pasted URL can never smuggle a token into the stored host.
 */
export function normalizeHost(input) {
  if (typeof input !== 'string') return null
  const raw = input.trim()
  if (!raw || raw.length > 255) return null
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return null
  let text = raw
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  if (url.search || url.hash) return null
  if (url.pathname !== '/' && url.pathname !== '') return null
  let hostname = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!hostname) return null
  if (hostname === 'www.github.com' || hostname === 'api.github.com') hostname = 'github.com'
  return url.port ? `${hostname}:${url.port}` : hostname
}

/** True when the canonical host is the public github.com service. */
export function isGitHubDotCom(host) {
  return normalizeHost(host) === 'github.com'
}

/**
 * True when a host identifies GitLab.com or a conventional self-managed GitLab
 * hostname. Self-managed instances commonly use `gitlab.<domain>`; matching a
 * hostname label avoids treating unrelated hosts such as `notgitlab.example`
 * as GitLab.
 */
export function isGitLabHost(host) {
  const canonical = normalizeHost(host)
  if (!canonical) return false
  const hostname = new URL(`https://${canonical}`).hostname.toLowerCase()
  return hostname.split('.').includes('gitlab')
}

/** API base URL for a canonical host. */
export function apiBaseForHost(host) {
  const canonical = normalizeHost(host)
  if (!canonical) return null
  // Split the optional port without re-parsing IPv6 literals incorrectly.
  const parsed = new URL(`https://${canonical}`)
  const hostname = parsed.hostname.toLowerCase()
  const port = parsed.port
  if (isGitLabHost(canonical)) return `https://${canonical}/api/v4`
  if (!port && hostname === 'github.com') return 'https://api.github.com'
  // GitHub Enterprise Cloud with data residency (`acme.ghe.com`).
  if (!port && hostname.endsWith('.ghe.com')) return `https://api.${hostname}`
  // GitHub Enterprise Server.
  return `https://${canonical}/api/v3`
}

/** Web base URL (for release/tag links) for a canonical host. */
export function webBaseForHost(host) {
  const canonical = normalizeHost(host)
  return canonical === null ? null : `https://${canonical}`
}

/** Validate and trim a pasted token; return null when it cannot be used. */
export function normalizeToken(input) {
  if (typeof input !== 'string') return null
  const token = input.trim()
  if (token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) return null
  if (/[\s\u0000-\u001f\u007f]/.test(token)) return null
  return token
}

/** Validate and trim an optional credential display name. */
export function normalizeCredentialName(input) {
  if (input === undefined || input === null) return ''
  if (typeof input !== 'string') return null
  const name = input.trim()
  if (name.length > MAX_CREDENTIAL_NAME_LENGTH) return null
  if (/[\u0000-\u001f\u007f]/.test(name)) return null
  return name
}

/**
 * Resolve the environment token for github.com and the variable it came from.
 * Environment tokens are only considered for github.com.
 */
export function resolveEnvironmentToken(host) {
  if (!isGitHubDotCom(host)) return null
  const variable = process.env.GITHUB_TOKEN
    ? 'GITHUB_TOKEN'
    : process.env.GH_TOKEN
      ? 'GH_TOKEN'
      : null
  if (!variable) return null
  const token = normalizeToken(process.env[variable])
  return token ? { token, variable } : null
}

/**
 * The environment token is a fallback for github.com only. It is never sent
 * to another host, even when a project points at one.
 */
export function environmentTokenFor(host) {
  return resolveEnvironmentToken(host)?.token ?? null
}

/** Replace every occurrence of each secret in `text`. */
export function redact(text, secrets = []) {
  let output = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      output = output.split(secret).join('[redacted]')
    }
  }
  return output
}

function nowIso() {
  return new Date().toISOString()
}

function safeIso(value) {
  if (typeof value !== 'string') return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

/**
 * Durable `(host, token)` registry.
 *
 * `list()` deliberately returns metadata only; there is no method that hands
 * a stored token back over HTTP, and no error message ever contains one.
 */
export class CredentialStore {
  constructor({ dataFile = defaultCredentialsFile() } = {}) {
    this.dataFile = dataFile
    this.entries = new Map()
    this.initError = null
    this.load()
  }

  load() {
    const directory = path.dirname(this.dataFile)
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      // The directory may predate this plugin; keep it private as well. Skip
      // a bare filename so a relative test path never chmods the cwd.
      if (directory !== '.') {
        try {
          fs.chmodSync(directory, 0o700)
        } catch {
          /* best effort */
        }
      }
    } catch (error) {
      this.initError = {
        code: 'credentials_unavailable',
        message: 'The credential directory could not be created',
        detail: String(error?.message ?? error),
      }
      return
    }

    if (!fs.existsSync(this.dataFile)) return

    let text
    try {
      text = fs.readFileSync(this.dataFile, 'utf8')
    } catch (error) {
      this.initError = {
        code: 'credentials_unavailable',
        message: 'The credential file could not be read',
        detail: String(error?.message ?? error),
      }
      return
    }
    // Tighten permissions before parsing anything so a legacy file is fixed
    // even if it turns out to be invalid.
    try {
      fs.chmodSync(this.dataFile, 0o600)
    } catch {
      /* best effort */
    }

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      this.backupInvalidFile()
      return
    }
    const list = Array.isArray(parsed?.credentials) ? parsed.credentials : []
    for (const raw of list) {
      const host = normalizeHost(raw?.host)
      const token = normalizeToken(raw?.token)
      if (!host || !token) continue
      const createdAt = safeIso(raw?.createdAt) ?? nowIso()
      this.entries.set(host, {
        host,
        name: normalizeCredentialName(raw?.name) ?? '',
        token,
        createdAt,
        updatedAt: safeIso(raw?.updatedAt) ?? createdAt,
      })
    }
  }

  backupInvalidFile() {
    try {
      fs.renameSync(this.dataFile, `${this.dataFile}.invalid-${Date.now()}`)
    } catch {
      // Leave the original in place when a backup is impossible.
    }
    this.entries.clear()
  }

  ensureReady() {
    if (!this.initError) return
    throw new CredentialError(
      'credentials_unavailable',
      'The credential store is unavailable',
      this.initError,
    )
  }

  /** Metadata for the UI. Never includes the token. */
  list() {
    this.ensureReady()
    return [...this.entries.values()]
      .sort((left, right) => left.host.localeCompare(right.host))
      .map(entry => ({
        host: entry.host,
        name: entry.name,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      }))
  }

  has(host) {
    const canonical = normalizeHost(host)
    return canonical !== null && this.entries.has(canonical)
  }

  /** Stored token for a host, or null. Never returned to the browser. */
  tokenFor(host) {
    const canonical = normalizeHost(host)
    return canonical === null ? null : (this.entries.get(canonical)?.token ?? null)
  }

  /**
   * Resolve the token used for a request, plus where it came from.
   * Environment variables are only considered for github.com.
   */
  resolveToken(host) {
    const canonical = normalizeHost(host)
    const entry = canonical === null ? null : this.entries.get(canonical)
    if (entry?.token) {
      return { token: entry.token, source: 'credential', name: entry.name ?? '' }
    }
    const environment = resolveEnvironmentToken(host)
    if (environment) {
      return { token: environment.token, source: 'environment', variable: environment.variable }
    }
    return null
  }

  set({ host, token, name } = {}) {
    this.ensureReady()
    const canonical = normalizeHost(host)
    if (!canonical) {
      throw new CredentialError('invalid_host', 'Enter a valid HTTPS host name without a path')
    }
    const existing = this.entries.get(canonical)
    // 更新已有凭证时省略 token 表示只改名称，保留原令牌；提供 token 则校验并替换。
    const keepsToken = existing !== undefined && token === undefined
    const value = keepsToken ? existing.token : normalizeToken(token)
    if (!value) {
      throw new CredentialError(
        'invalid_token',
        'Enter a valid token (8–1024 printable characters)',
      )
    }
    const normalizedName = normalizeCredentialName(name)
    if (normalizedName === null || normalizedName === '') {
      throw new CredentialError(
        'invalid_name',
        `Enter a credential name of up to ${MAX_CREDENTIAL_NAME_LENGTH} characters`,
      )
    }
    if (!existing && this.entries.size >= MAX_CREDENTIALS) {
      throw new CredentialError(
        'credential_limit',
        `At most ${MAX_CREDENTIALS} hosts can be configured`,
      )
    }
    const nextName = normalizedName
    const now = nowIso()
    this.entries.set(canonical, {
      host: canonical,
      name: nextName,
      token: value,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
    this.save()
    return {
      host: canonical,
      name: nextName,
      createdAt: this.entries.get(canonical).createdAt,
      updatedAt: now,
    }
  }

  remove(host) {
    this.ensureReady()
    const canonical = normalizeHost(host)
    if (!canonical || !this.entries.has(canonical)) {
      throw new CredentialError('unknown_credential', 'No credential is stored for this host')
    }
    this.entries.delete(canonical)
    this.save()
  }

  save() {
    this.ensureReady()
    const directory = path.dirname(this.dataFile)
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    } catch (error) {
      throw new CredentialError(
        'credentials_unavailable',
        'The credential directory could not be created',
        String(error?.message ?? error),
      )
    }
    if (directory !== '.') {
      try {
        fs.chmodSync(directory, 0o700)
      } catch {
        /* best effort */
      }
    }

    const payload = { schemaVersion: 1, credentials: [...this.entries.values()] }
    const temp = `${this.dataFile}.tmp-${process.pid}-${Date.now()}`
    try {
      fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
      fs.renameSync(temp, this.dataFile)
      try {
        fs.chmodSync(this.dataFile, 0o600)
      } catch {
        /* best effort */
      }
    } catch (error) {
      try {
        fs.unlinkSync(temp)
      } catch {
        /* the temp file may not exist */
      }
      throw new CredentialError(
        'credentials_unavailable',
        'The credential file could not be saved',
        String(error?.message ?? error),
      )
    }
  }
}
