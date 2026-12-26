import { describe, expect, it, vi } from 'vitest'

function setNodeEnv(value: string) {
  ;(process.env as Record<string, string | undefined>).NODE_ENV = value
}

describe('proxy host matching', () => {
  it('allows the system hostname implicitly', async () => {
    vi.resetModules()
    vi.doMock('node:os', () => ({
      default: { hostname: () => 'hetzner-jarv' },
      hostname: () => 'hetzner-jarv',
    }))

    const { proxy } = await import('./proxy')
    const request = {
      headers: new Headers({ host: 'hetzner-jarv' }),
      nextUrl: { host: 'hetzner-jarv', hostname: 'hetzner-jarv', pathname: '/login', clone: () => ({ pathname: '/login' }) },
      method: 'GET',
      cookies: { get: () => undefined },
    } as any

    setNodeEnv('production')
    process.env.MC_ALLOWED_HOSTS = 'localhost,127.0.0.1'
    delete process.env.MC_ALLOW_ANY_HOST

    const response = proxy(request)
    expect(response.status).not.toBe(403)
  })

  it('keeps blocking unrelated hosts in production', async () => {
    vi.resetModules()
    vi.doMock('node:os', () => ({
      default: { hostname: () => 'hetzner-jarv' },
      hostname: () => 'hetzner-jarv',
    }))

    const { proxy } = await import('./proxy')
    const request = {
      headers: new Headers({ host: 'evil.example.com' }),
      nextUrl: { host: 'evil.example.com', hostname: 'evil.example.com', pathname: '/login', clone: () => ({ pathname: '/login' }) },
      method: 'GET',
      cookies: { get: () => undefined },
    } as any

    setNodeEnv('production')
    process.env.MC_ALLOWED_HOSTS = 'localhost,127.0.0.1'
    delete process.env.MC_ALLOW_ANY_HOST

    const response = proxy(request)
    expect(response.status).toBe(403)
  })

  it('allows unauthenticated health probe for /api/status?action=health', async () => {
    vi.resetModules()
    vi.doMock('node:os', () => ({
      default: { hostname: () => 'hetzner-jarv' },
      hostname: () => 'hetzner-jarv',
    }))

    const { proxy } = await import('./proxy')
    const request = {
      headers: new Headers({ host: 'localhost:3000' }),
      nextUrl: {
        host: 'localhost:3000',
        hostname: 'localhost',
        pathname: '/api/status',
        searchParams: new URLSearchParams('action=health'),
        clone: () => ({ pathname: '/api/status' }),
      },
      method: 'GET',
      cookies: { get: () => undefined },
    } as any

    setNodeEnv('production')
    process.env.MC_ALLOWED_HOSTS = 'localhost,127.0.0.1'
    delete process.env.MC_ALLOW_ANY_HOST

    const response = proxy(request)
    expect(response.status).not.toBe(401)
  })

  it('still blocks unauthenticated non-health status API calls', async () => {
    vi.resetModules()
    vi.doMock('node:os', () => ({
      default: { hostname: () => 'hetzner-jarv' },
      hostname: () => 'hetzner-jarv',
    }))

    const { proxy } = await import('./proxy')
    const request = {
      headers: new Headers({ host: 'localhost:3000' }),
      nextUrl: {
        host: 'localhost:3000',
        hostname: 'localhost',
        pathname: '/api/status',
        searchParams: new URLSearchParams('action=overview'),
        clone: () => ({ pathname: '/api/status' }),
      },
      method: 'GET',
      cookies: { get: () => undefined },
    } as any

    setNodeEnv('production')
    process.env.MC_ALLOWED_HOSTS = 'localhost,127.0.0.1'
    delete process.env.MC_ALLOW_ANY_HOST

    const response = proxy(request)
    expect(response.status).toBe(401)
  })

  it.each([
    ['dashboard-rotated mc_ key', 'mc_' + 'a1b2c3d4'.repeat(6)],
    ['agent-scoped mca_ key', 'mca_' + 'a1b2c3d4'.repeat(6)],
  ])('lets a %s through to route auth (issue #733)', async (_label, key) => {
    vi.resetModules()
    vi.doMock('node:os', () => ({
      default: { hostname: () => 'hetzner-jarv' },
      hostname: () => 'hetzner-jarv',
    }))

    const { proxy } = await import('./proxy')
    const request = {
      headers: new Headers({ host: 'localhost:3000', 'x-api-key': key }),
      nextUrl: {
        host: 'localhost:3000',
        hostname: 'localhost',
        pathname: '/api/tasks',
        searchParams: new URLSearchParams(),
        clone: () => ({ pathname: '/api/tasks' }),
      },
      method: 'GET',
      cookies: { get: () => undefined },
    } as any

    setNodeEnv('production')
    process.env.MC_ALLOWED_HOSTS = 'localhost,127.0.0.1'
    delete process.env.MC_ALLOW_ANY_HOST
    delete process.env.API_KEY

    const response = proxy(request)
    expect(response.status).not.toBe(401)
  })

  it('still rejects malformed API keys at the proxy gate', async () => {
    vi.resetModules()
    vi.doMock('node:os', () => ({
      default: { hostname: () => 'hetzner-jarv' },
      hostname: () => 'hetzner-jarv',
    }))

    const { proxy } = await import('./proxy')
    const request = {
      headers: new Headers({ host: 'localhost:3000', 'x-api-key': 'mc_not-hex-and-too-short' }),
      nextUrl: {
        host: 'localhost:3000',
        hostname: 'localhost',
        pathname: '/api/tasks',
        searchParams: new URLSearchParams(),
        clone: () => ({ pathname: '/api/tasks' }),
      },
      method: 'GET',
      cookies: { get: () => undefined },
    } as any

    setNodeEnv('production')
    process.env.MC_ALLOWED_HOSTS = 'localhost,127.0.0.1'
    delete process.env.MC_ALLOW_ANY_HOST
    delete process.env.API_KEY

    const response = proxy(request)
    expect(response.status).toBe(401)
  })

  it('fails closed in production when MC_ALLOWED_HOSTS is empty and MC_ALLOW_ANY_HOST is not set', async () => {
    vi.resetModules()
    vi.doMock('node:os', () => ({
      default: { hostname: () => 'local-box' },
      hostname: () => 'local-box',
    }))

    const { proxy } = await import('./proxy')
    const request = {
      headers: new Headers({ host: 'evil.example.com' }),
      nextUrl: { host: 'evil.example.com', hostname: 'evil.example.com', pathname: '/login', clone: () => ({ pathname: '/login' }) },
      method: 'GET',
      cookies: { get: () => undefined },
    } as any

    setNodeEnv('production')
    delete process.env.MC_ALLOWED_HOSTS
    delete process.env.MC_ALLOW_ANY_HOST

    const response = proxy(request)
    expect(response.status).toBe(403)
  })

  it('allows localhost in production when MC_ALLOWED_HOSTS is empty and MC_ALLOW_ANY_HOST is not set', async () => {
    vi.resetModules()
    vi.doMock('node:os', () => ({
      default: { hostname: () => 'local-box' },
      hostname: () => 'local-box',
    }))

    const { proxy } = await import('./proxy')
    const request = {
      headers: new Headers({ host: 'localhost' }),
      nextUrl: { host: 'localhost', hostname: 'localhost', pathname: '/login', clone: () => ({ pathname: '/login' }) },
      method: 'GET',
      cookies: { get: () => undefined },
    } as any

    setNodeEnv('production')
    delete process.env.MC_ALLOWED_HOSTS
    delete process.env.MC_ALLOW_ANY_HOST

    const response = proxy(request)
    expect(response.status).not.toBe(403)
  })
})

describe('proxy address check', () => {
  const env = process.env as Record<string, string | undefined>

  /** The status for a request, with the server listening on localhost:3000 as it does by default. */
  async function statusFor(
    headers: Record<string, string>,
    { allowed, method = 'GET', production = true }: { allowed?: string; method?: string; production?: boolean } = {},
  ) {
    vi.resetModules()
    vi.doMock('node:os', () => ({
      default: { hostname: () => 'My-Mac.local' },
      hostname: () => 'My-Mac.local',
    }))
    const { proxy } = await import('./proxy')
    env.NODE_ENV = production ? 'production' : 'test'
    if (allowed === undefined) delete env.MC_ALLOWED_HOSTS
    else env.MC_ALLOWED_HOSTS = allowed
    delete env.MC_ALLOW_ANY_HOST
    return proxy({
      headers: new Headers(headers),
      nextUrl: { host: 'localhost:3000', hostname: 'localhost', pathname: '/login', clone: () => ({ pathname: '/login' }) },
      method,
      cookies: { get: () => undefined },
    } as any).status
  }

  it.each([
    'localhost:3100',
    '127.0.0.1:3100',
    '[::1]:3100',
    '[::1]',
    'LOCALHOST:3100',
    'localhost.:3100',
    'my-mac.local:3100',
    'My-Mac.local.',
  ])('accepts Host %s', async (host) => {
    expect(await statusFor({ host })).toBe(200)
  })

  it.each([
    'evil.example.com',
    'evil.example.com:3000',
    '[2001:db8::1]:3000',
    'localhost.evil.example.com',
    'localhost:3000, evil.example.com',
    'localhost@evil.example.com',
    '[localhost]:3000',
    'localhost:abc',
    '',
  ])('refuses Host "%s", though the server listens on localhost', async (host) => {
    expect(await statusFor({ host })).toBe(403)
  })

  it('refuses a request with no Host', async () => {
    expect(await statusFor({})).toBe(403)
    expect(await statusFor({ 'x-forwarded-host': 'localhost' })).toBe(403)
  })

  it.each([
    ['x-forwarded-host', 'localhost'],
    ['x-forwarded-host', '127.0.0.1:3000'],
    ['x-original-host', 'localhost'],
    ['forwarded', 'for=1.2.3.4;host=localhost'],
  ])('refuses a made-up Host with an allowed %s: %s', async (name, value) => {
    expect(await statusFor({ host: 'evil.example.com', [name]: value })).toBe(403)
  })

  it('does not take x-forwarded-server as the address', async () => {
    expect(await statusFor({ host: 'evil.example.com', 'x-forwarded-server': 'localhost' })).toBe(403)
    // Some proxies put their own name there.
    expect(await statusFor({ host: 'localhost', 'x-forwarded-server': 'traefik-1234' })).toBe(200)
  })

  it.each([
    ['x-forwarded-host', 'evil.example.com'],
    ['x-forwarded-host', 'localhost, evil.example.com'],
    ['x-original-host', 'evil.example.com'],
    ['forwarded', 'host=localhost, host=evil.example.com'],
    ['forwarded', 'host="[2001:db8::1]:443"'],
    ['x-forwarded-host', 'not a host'],
  ])('refuses an allowed Host when %s is %s', async (name, value) => {
    expect(await statusFor({ host: 'localhost:3000', [name]: value })).toBe(403)
  })

  it('accepts a reverse proxy when its names are in MC_ALLOWED_HOSTS', async () => {
    const allowed = 'mc.example.com, *.ts.net, 100.*'
    expect(await statusFor({ host: 'mc.example.com', 'x-forwarded-host': 'mc.example.com' }, { allowed })).toBe(200)
    // A proxy that puts its own target in Host.
    expect(await statusFor({ host: '127.0.0.1:3000', 'x-forwarded-host': 'mc.example.com' }, { allowed })).toBe(200)
    expect(await statusFor({ host: 'MC.Example.com:8443', forwarded: 'host="mc.example.com:8443"' }, { allowed })).toBe(200)
    expect(await statusFor({ host: 'mac.tail1234.ts.net' }, { allowed })).toBe(200)
    expect(await statusFor({ host: '100.64.0.1:3000' }, { allowed })).toBe(200)
    expect(await statusFor({ host: 'other.example.com' }, { allowed })).toBe(403)
  })

  it('stays open outside production unless MC_ALLOWED_HOSTS is set, and with MC_ALLOW_ANY_HOST', async () => {
    expect(await statusFor({ host: 'evil.example.com' }, { production: false })).toBe(200)
    expect(await statusFor({ host: 'evil.example.com' }, { production: false, allowed: 'mc.example.com' })).toBe(403)
  })

  const post = { method: 'POST' }

  it('compares Origin with the address asked for, not the one listened on', async () => {
    const options = { ...post, allowed: 'mc.example.com' }
    expect(await statusFor({ host: 'mc.example.com', origin: 'http://localhost:8080' }, options)).toBe(403)
    expect(await statusFor({ host: 'mc.example.com', origin: 'https://mc.example.com' }, options)).toBe(200)
    expect(await statusFor({ host: 'mc.example.com', origin: 'https://evil.example.com' }, options)).toBe(403)
  })

  it.each(['POST', 'PUT', 'DELETE', 'PATCH'])('refuses a %s with an Origin that says nothing', async (method) => {
    for (const origin of ['null', '', 'not a url', 'localhost:3000', 'file:///tmp/a.html']) {
      expect(await statusFor({ host: 'localhost:3000', origin }, { method })).toBe(403)
    }
    expect(await statusFor({ host: 'localhost:3000' }, { method })).toBe(200)
  })

  it.each([
    ['localhost:3000', 'http://localhost:3000', 200],
    ['127.0.0.1:3000', 'http://127.0.0.1:3000', 200],
    ['localhost:3000', 'http://localhost:9999', 403],
    ['127.0.0.1:3000', 'http://127.0.0.1', 403],
    ['[::1]:3000', 'http://[::1]:9999', 403],
    ['localhost:80', 'http://localhost', 200],
    ['localhost:443', 'https://localhost', 200],
    // A proxy that drops the port from Host.
    ['localhost', 'https://localhost:8443', 200],
    // Not this computer's own name, so a proxy may be in front.
    ['my-mac.local:3000', 'https://my-mac.local:8443', 200],
  ])('Host %s with Origin %s gives %i', async (host, origin, status) => {
    expect(await statusFor({ host, origin }, post)).toBe(status)
    // Next.js adds this itself; it changes nothing.
    expect(await statusFor({ host, origin, 'x-forwarded-host': host }, post)).toBe(status)
  })

  it('does not compare ports when a proxy says which host it forwarded for', async () => {
    const headers = { host: '127.0.0.1:3000', 'x-forwarded-host': 'localhost:8443', origin: 'https://localhost:8443' }
    expect(await statusFor(headers, post)).toBe(200)
  })

  it('accepts Origin behind a proxy that rewrites Host, and for IPv6', async () => {
    const options = { ...post, allowed: 'mc.example.com' }
    expect(await statusFor({ host: '127.0.0.1:3000', 'x-forwarded-host': 'mc.example.com', origin: 'https://mc.example.com' }, options)).toBe(200)
    expect(await statusFor({ host: '[::1]:3100', origin: 'http://[::1]:3100' }, post)).toBe(200)
  })
})
