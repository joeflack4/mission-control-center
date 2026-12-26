import crypto from 'node:crypto'
import os from 'node:os'
import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { buildMissionControlCsp, buildNonceRequestHeaders } from '@/lib/csp'
import { MC_SESSION_COOKIE_NAME, LEGACY_MC_SESSION_COOKIE_NAME } from '@/lib/session-cookie'

/** Constant-time string comparison using Node.js crypto. */
function safeCompare(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function envFlag(name: string): boolean {
  const raw = process.env[name]
  if (raw === undefined) return false
  const v = String(raw).trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

/**
 * The name in "host" or "host:port", lower case, with no brackets, port or last dot.
 * Empty when it can't be read.
 */
function normalizeHostname(raw: string): string {
  const value = raw.trim().toLowerCase()
  const bracketed = /^\[([0-9a-f.]*:[0-9a-f:.]*)\](?::\d*)?$/.exec(value)
  // Two or more colons without brackets: an IPv6 address with no port.
  const bare = value.indexOf(':') !== value.lastIndexOf(':') ? value : value.replace(/:\d*$/, '')
  const name = (bracketed ? bracketed[1] : bare).replace(/\.$/, '')
  // "*" is for the patterns in MC_ALLOWED_HOSTS.
  return /^([a-z0-9_*.-]+|[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*)$/.test(name) ? name : ''
}

function parseForwardedHost(forwarded: string | null): string[] {
  if (!forwarded) return []
  const hosts: string[] = []
  for (const part of forwarded.split(',')) {
    const match = /(?:^|;)\s*host="?([^";]+)"?/i.exec(part)
    if (match?.[1]) hosts.push(match[1])
  }
  return hosts
}

/**
 * The Host header first, then every host a reverse proxy says it forwarded for.
 * A name that can't be read, or a missing Host, is ''. The address the server listens on
 * (request.nextUrl) is not what the caller asked for, so it isn't one of these.
 */
function getRequestHosts(request: NextRequest): string[] {
  return [request.headers.get('host') || '', ...getForwardedHosts(request)].map(normalizeHostname)
}

function getForwardedHosts(request: NextRequest): string[] {
  return [
    ...(request.headers.get('x-forwarded-host') || '').split(','),
    ...(request.headers.get('x-original-host') || '').split(','),
    ...parseForwardedHost(request.headers.get('forwarded')),
  ].filter((value) => value.trim())
}

/**
 * Whether a browser's Origin is this app. Ports are not compared behind a reverse proxy,
 * which may change or drop them. On this computer with no proxy they are, so that another
 * local app doesn't count as this one.
 */
function isSameOrigin(request: NextRequest, requestHosts: string[], origin: string): boolean {
  let url: URL
  try { url = new URL(origin) } catch { return false }
  const originName = normalizeHostname(url.host)
  if (!originName || !requestHosts.includes(originName)) return false

  const host = (request.headers.get('host') || '').trim().toLowerCase()
  const port = /(?:\]|^[^:]*):(\d+)$/.exec(host)?.[1]
  // Next.js fills in x-forwarded-host with the Host itself, which is not a proxy.
  const proxied = getForwardedHosts(request).some((value) => value.trim().toLowerCase() !== host)
  if (proxied || !port || !LOCAL_NAMES.includes(normalizeHostname(host))) return true
  return (url.port || (url.protocol === 'https:' ? '443' : '80')) === port
}

/** The names of this computer to itself. */
const LOCAL_NAMES = ['localhost', '127.0.0.1', '::1']

function getImplicitAllowedHosts(): string[] {
  const candidates = [
    ...LOCAL_NAMES,
    normalizeHostname(os.hostname()),
  ].filter(Boolean)

  return [...new Set(candidates)]
}

function hostMatches(pattern: string, hostname: string): boolean {
  const p = normalizeHostname(pattern)
  const h = normalizeHostname(hostname)
  if (!p || !h) return false

  // "*.example.com" matches "a.example.com" (but not bare "example.com")
  if (p.startsWith('*.')) {
    const suffix = p.slice(2)
    return h.endsWith(`.${suffix}`)
  }

  // "100.*" matches "100.64.0.1"
  if (p.endsWith('.*')) {
    const prefix = p.slice(0, -1)
    return h.startsWith(prefix)
  }

  return h === p
}

function nextResponseWithNonce(request: NextRequest): { response: NextResponse; nonce: string } {
  const nonce = crypto.randomBytes(16).toString('base64')
  const googleEnabled = !!(process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID)
  const requestHeaders = buildNonceRequestHeaders({
    headers: request.headers,
    nonce,
    googleEnabled,
  })
  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  })
  // Debug log retained (commented) for future CSP/nonce flow troubleshooting.
  // console.log(`[DEBUG csp] proxy generated nonce for ${request.nextUrl.pathname}: ${nonce.slice(0, 8)}...`)
  return { response, nonce }
}

function addSecurityHeaders(response: NextResponse, _request: NextRequest, nonce?: string): NextResponse {
  const requestId = crypto.randomUUID()
  response.headers.set('X-Request-Id', requestId)
  response.headers.set('X-Content-Type-Options', 'nosniff')
  response.headers.set('X-Frame-Options', 'DENY')
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')

  const googleEnabled = !!(process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID)
  const effectiveNonce = nonce || crypto.randomBytes(16).toString('base64')
  response.headers.set('Content-Security-Policy', buildMissionControlCsp({ nonce: effectiveNonce, googleEnabled }))

  return response
}

function extractApiKeyFromRequest(request: NextRequest): string {
  const direct = (request.headers.get('x-api-key') || '').trim()
  if (direct) return direct

  const authorization = (request.headers.get('authorization') || '').trim()
  if (!authorization) return ''

  const [scheme, ...rest] = authorization.split(/\s+/)
  if (!scheme || rest.length === 0) return ''
  const normalized = scheme.toLowerCase()
  if (normalized === 'bearer' || normalized === 'apikey' || normalized === 'token') {
    return rest.join(' ').trim()
  }
  return ''
}

export function proxy(request: NextRequest) {
  // Network access control.
  // In production: default-deny unless explicitly allowed.
  // In dev/test: allow all hosts unless overridden.
  const requestHosts = getRequestHosts(request)
  const allowAnyHost = envFlag('MC_ALLOW_ANY_HOST')
  const allowedPatterns = String(process.env.MC_ALLOWED_HOSTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const implicitAllowedHosts = getImplicitAllowedHosts()

  // Production must fail closed: when MC_ALLOW_ANY_HOST is not set,
  // only implicit local hosts plus any explicit MC_ALLOWED_HOSTS patterns are allowed.
  // Non-production keeps current looser behavior (allow all unless MC_ALLOWED_HOSTS is set).
  const isProduction = process.env.NODE_ENV === 'production'
  const enforceAllowlist = isProduction ? !allowAnyHost : allowedPatterns.length > 0
  // The Host header and every forwarded host must be allowed, not just one of them.
  const isAllowedHost = !enforceAllowlist
    || requestHosts.every((hostName) =>
      implicitAllowedHosts.some((candidate) => hostMatches(candidate, hostName))
      || allowedPatterns.some((pattern) => hostMatches(pattern, hostName))
    )

  if (!isAllowedHost) {
    return addSecurityHeaders(new NextResponse('Forbidden', { status: 403 }), request)
  }

  const { pathname } = request.nextUrl

  // CSRF Origin validation for mutating requests
  const method = request.method.toUpperCase()
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
    // A browser sends Origin. curl, the MCP server and the CLI don't.
    const origin = request.headers.get('origin')
    if (origin !== null && !isSameOrigin(request, requestHosts, origin)) {
      return addSecurityHeaders(NextResponse.json({ error: 'CSRF origin mismatch' }, { status: 403 }), request)
    }
  }

  // Allow login, setup, auth API, docs, and container health probes without session
  const isPublicHealthProbe = pathname === '/api/status' && request.nextUrl.searchParams.get('action') === 'health'
  // Exact-match only (no prefix/wildcard) so this exempts just the two health routes.
  const isPublicHealthRoute = pathname === '/api/health' || pathname === '/health'
  // Updates from other computers carry a computer key, which only that route can check.
  // Exact match: the key gets a 401 everywhere else.
  const isSyncUpdates = pathname === '/api/sync/updates'
  if (isSyncUpdates || pathname === '/login' || pathname === '/setup' || pathname.startsWith('/api/auth/') || pathname === '/api/setup' || pathname === '/api/docs' || pathname === '/docs' || isPublicHealthProbe || isPublicHealthRoute) {
    const { response, nonce } = nextResponseWithNonce(request)
    return addSecurityHeaders(response, request, nonce)
  }

  // Check for session cookie
  const sessionToken = request.cookies.get(MC_SESSION_COOKIE_NAME)?.value || request.cookies.get(LEGACY_MC_SESSION_COOKIE_NAME)?.value

  // API routes: accept session cookie OR API key
  if (pathname.startsWith('/api/')) {
    const configuredApiKey = (process.env.API_KEY || '').trim()
    const apiKey = extractApiKeyFromRequest(request)
    const hasValidApiKey = Boolean(configuredApiKey && apiKey && safeCompare(apiKey, configuredApiKey))

    // DB-backed keys (dashboard-rotated `mc_` global keys and `mca_` agent
    // keys) are validated in route auth — the edge runtime cannot query
    // SQLite, so the proxy only shape-checks them and lets route auth decide.
    // Both formats are exactly 48 hex chars after the prefix.
    const looksLikeDbBackedApiKey = /^mca?_[a-f0-9]{48}$/i.test(apiKey)

    if (sessionToken || hasValidApiKey || looksLikeDbBackedApiKey) {
      const { response, nonce } = nextResponseWithNonce(request)
      return addSecurityHeaders(response, request, nonce)
    }

    return addSecurityHeaders(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }), request)
  }

  // Page routes: redirect to login if no session
  if (sessionToken) {
    const { response, nonce } = nextResponseWithNonce(request)
    return addSecurityHeaders(response, request, nonce)
  }

  // Redirect to login
  const loginUrl = request.nextUrl.clone()
  loginUrl.pathname = '/login'
  return addSecurityHeaders(NextResponse.redirect(loginUrl), request)
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|brand/).*)']
}
