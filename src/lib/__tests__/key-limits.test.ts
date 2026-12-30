// @vitest-environment node
// In jsdom the mocks of 'fs' and 'child_process' miss routes that import 'node:fs' and so on.
/**
 * What the global API key and agent keys may not do, and the agent work they must still do.
 * Everything that would run a program, write or call out is a spy, so nothing really happens.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const path = require('node:path') as typeof import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-key-limits-'))
  Object.assign(process.env, {
    HOME: dir,
    MISSION_CONTROL_DATA_DIR: dir,
    OPENCLAW_HOME: dir,
    OPENCLAW_STATE_DIR: dir,
    MISSION_CONTROL_TEST_MODE: '1',
  })

  const effects: ReturnType<typeof vi.fn>[] = []
  /** A spy for something with an effect. By default it fails, so a handler stops there. */
  const effect = (name: string, run: (...args: any[]) => any = () => { throw new Error(`${name} called`) }) => {
    const spy = vi.fn(run)
    effects.push(spy)
    return spy
  }
  const quiet = () => undefined
  const processes = () => ({
    exec: effect('exec'), execSync: effect('execSync'), execFile: effect('execFile'),
    execFileSync: effect('execFileSync'), spawn: effect('spawn'), spawnSync: effect('spawnSync'),
  })
  return {
    dir,
    effects,
    effect,
    quiet,
    processes,
    user: null as any,
    database: effect('getDatabase'),
  }
})

vi.mock('child_process', async (original) => {
  const mocked = { ...await original<object>(), ...h.processes() }
  return { ...mocked, default: mocked }
})

vi.mock('fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  const mocked = {
    ...actual,
    writeFileSync: h.effect('writeFileSync', h.quiet), appendFileSync: h.effect('appendFileSync', h.quiet),
    mkdirSync: h.effect('mkdirSync', h.quiet), rmSync: h.effect('rmSync', h.quiet),
    unlinkSync: h.effect('unlinkSync', h.quiet), chmodSync: h.effect('chmodSync', h.quiet),
    renameSync: h.effect('renameSync', h.quiet),
  }
  return { ...mocked, default: mocked }
})

vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  const done = async () => undefined
  const mocked = {
    ...actual,
    writeFile: h.effect('writeFile', done), mkdir: h.effect('mkdir', done), rm: h.effect('rm', done),
    unlink: h.effect('unlink', done), rename: h.effect('rename', done),
  }
  return { ...mocked, default: mocked }
})

vi.mock('@/lib/auth', async (original) => ({
  ...await original<object>(),
  requireRole: () => ({ user: h.user }),
  getUserFromRequest: () => h.user,
}))
vi.mock('@/lib/db', async (original) => ({
  ...await original<object>(),
  getDatabase: h.database,
  logAuditEvent: h.effect('logAuditEvent', h.quiet),
}))
vi.mock('@/lib/command', async (original) => ({
  ...await original<object>(),
  runCommand: h.effect('runCommand'), runOpenClaw: h.effect('runOpenClaw'), runClawdbot: h.effect('runClawdbot'),
}))
vi.mock('@/lib/openclaw-gateway', async (original) => ({
  ...await original<object>(),
  callOpenClawGateway: h.effect('callOpenClawGateway'),
}))
vi.mock('@/lib/agent-runtimes', async (original) => ({
  ...await original<object>(),
  startInstall: h.effect('startInstall'),
  // Detection loads child_process with require, which no mock reaches: it would run the real programs.
  detectRuntime: vi.fn(() => ({})),
}))
vi.mock('@/lib/skill-registry', async (original) => ({
  ...await original<object>(),
  installFromRegistry: h.effect('installFromRegistry'),
}))
vi.mock('@/lib/workspace-isolation', async (original) => ({
  ...await original<object>(),
  denyUnscopedResourceForStrictWorkspace: () => null,
}))
vi.mock('@/lib/pty-manager', () => ({ createPtySession: h.effect('createPtySession'), getPtySession: vi.fn() }))

const fetchSpy = h.effect('fetch')
vi.stubGlobal('fetch', fetchSpy)

afterAll(async () => {
  vi.unstubAllGlobals()
  // rmSync is a spy here, so take the real one to remove the test's folder.
  const fs = await vi.importActual<typeof import('node:fs')>('fs')
  fs.rmSync(h.dir, { recursive: true, force: true })
})

// A route that writes under the working folder (.env) must not reach this checkout.
vi.spyOn(process, 'cwd').mockReturnValue(h.dir)

const person = { id: 1, username: 'joe', role: 'admin', workspace_id: 1, tenant_id: 1 }
const KEYS = [
  ['the global API key', { ...person, id: 0, username: 'api' }],
  ['an agent key with admin scope', { ...person, id: -7, username: 'agent:worker', agent_id: 3, agent_name: 'worker' }],
] as const

const REFUSAL = 'Sign in as an admin. API and agent keys cannot do this.'

/** [route under src/app/api, method, body, query] */
type Call = [string, string, unknown?, string?]

const routes = import.meta.glob('../../app/api/**/route.ts')

async function call([route, method, body, query]: Call): Promise<{ refused: boolean; status: number | null }> {
  const load = routes[`../../app/api/${route}/route.ts`]
  if (!load) throw new Error(`No route ${route}`)
  const handler = (await load() as Record<string, any>)[method]
  if (!handler) throw new Error(`No ${method} in ${route}`)
  const request = new NextRequest(`http://localhost/api/${route}${query ? `?${query}` : ''}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-real-ip': `10.0.0.${Math.floor(Math.random() * 250)}` },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
  })
  h.effects.forEach(spy => spy.mockClear())
  try {
    const response: Response = await handler(request, { params: Promise.resolve({ id: '1', run_id: 'r1' }) })
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      await response.body?.cancel()
      return { refused: false, status: response.status }
    }
    const answer = await response.clone().json().catch(() => null)
    return { refused: response.status === 403 && answer?.error === REFUSAL, status: response.status }
  } catch {
    // It got as far as a spy that fails: not refused.
    return { refused: false, status: null }
  }
}

const NEEDS_A_PERSON: Call[] = [
  ['settings', 'PUT', { settings: { 'security.hook_profile': 'strict' } }],
  ['settings', 'PUT', { settings: { 'gateway.host': 'example.com' } }],
  ['settings', 'PUT', { settings: { 'retention.audit_log_days': '1' } }],
  ['settings', 'PUT', { settings: { 'custom.github_token': 'x' } }],
  ['settings', 'DELETE', { key: 'general.auto_cleanup' }],
  ['integrations', 'GET'],
  ['integrations', 'PUT', { vars: { BRAVE_API_KEY: 'x' } }],
  ['integrations', 'DELETE', { keys: 'BRAVE_API_KEY' }],
  ['integrations', 'POST', { action: 'test', integrationId: 'github' }],
  ['gateways', 'POST', { name: 'g', host: '127.0.0.1', port: 1 }],
  ['gateways', 'PUT', { id: 1, name: 'g' }],
  ['gateways', 'DELETE', { id: 1 }],
  ['gateways/connect', 'POST', { id: 1 }],
  ['gateways/control', 'POST', { gateway: 'openclaw', action: 'restart' }],
  ['gateway-config', 'GET'],
  ['gateway-config', 'PUT', { updates: { 'a.b': 1 } }],
  ['webhooks', 'GET'],
  ['webhooks', 'POST', { name: 'w', url: 'https://example.com' }],
  ['webhooks', 'PUT', { id: 1, url: 'https://example.com' }],
  ['webhooks', 'DELETE', { id: 1 }],
  ['webhooks/deliveries', 'GET'],
  ['webhooks/retry', 'POST', { delivery_id: 1 }],
  ['webhooks/test', 'POST', { id: 1 }],
  ['exec-approvals', 'PUT', { agents: {} }],
  ['exec-approvals', 'POST', { id: 'a', action: 'approve' }],
  ['channels', 'POST', { action: 'whatsapp-link' }],
  ['nodes', 'POST', { action: 'approve', requestId: 'r' }],
  ['debug', 'POST', { method: 'GET', path: '/api/config' }, 'action=call'],
  ['security-scan/fix', 'POST', {}],
  ['security-scan/agent', 'POST', { action: 'fix' }],
  ['security-scan/agent', 'POST', { action: 'scan-and-fix' }],
  ['releases/update', 'POST', { targetVersion: '2.0.0' }],
  ['openclaw/update', 'POST', {}],
  ['openclaw/doctor', 'POST', {}],
  ['agent-runtimes', 'POST', { action: 'install', runtime: 'claude', mode: 'docker' }],
  ['hermes', 'POST', { action: 'install-hook' }],
  ['hermes', 'POST', { action: 'set-env', key: 'OPENAI_API_KEY', value: 'x' }],
  ['pty/setup', 'POST', {}],
  ['local/terminal', 'POST', { cwd: h.dir }],
  ['local/flight-deck', 'POST', {}],
  ['skills/registry', 'POST', { source: 'clawhub', slug: 's', targetRoot: 'openclaw' }],
  ['backup', 'DELETE', { name: 'mc-backup-x.db' }],
  ['cleanup', 'POST', {}],
  ['workspaces', 'POST', { name: 'w', slug: 'w' }],
  ['workspaces/[id]', 'PUT', { name: 'w' }],
  ['workspaces/[id]', 'DELETE'],
  ['auth/me', 'PATCH', { display_name: 'x' }],
  ['agents/[id]/keys', 'DELETE', { key_id: 1 }],
  // These refused keys before.
  ['agents/[id]/keys', 'POST', { name: 'k', scopes: ['viewer'] }],
  ['auth/users', 'POST', {}],
  ['auth/users', 'PUT', {}],
  ['auth/users', 'DELETE', {}],
  ['auth/access-requests', 'POST', {}],
  ['tokens/rotate', 'POST', {}],
  ['sync/settings', 'PUT', {}],
  ['off-switch', 'POST', {}],
  ['approvals', 'POST', {}],
  ['super/os-users', 'POST', {}],
  ['super/tenants', 'POST', {}],
]

/** What agents, schedules, the MCP server, the CLI and the TUI use. */
const AGENT_WORK: Call[] = [
  ['tasks', 'GET'], ['tasks', 'POST', { title: 't' }], ['tasks', 'PUT', { tasks: [{ id: 1, status: 'done' }] }],
  ['tasks/[id]', 'GET'], ['tasks/[id]', 'PUT', { title: 't' }], ['tasks/[id]', 'DELETE'],
  ['tasks/[id]/comments', 'GET'], ['tasks/[id]/comments', 'POST', { content: 'c' }],
  ['tasks/[id]/broadcast', 'POST', { message: 'm' }], ['tasks/queue', 'GET', undefined, 'agent=worker'],
  ['quality-review', 'GET', undefined, 'taskId=1'], ['quality-review', 'POST', {}],
  ['agents', 'GET'], ['agents', 'POST', { name: 'a', role: 'r' }], ['agents', 'PUT', { name: 'a' }],
  ['agents/[id]', 'GET'], ['agents/[id]', 'PUT', {}], ['agents/[id]', 'DELETE'],
  ['agents/[id]/heartbeat', 'GET'], ['agents/[id]/heartbeat', 'POST'], ['agents/[id]/wake', 'POST'],
  ['agents/[id]/memory', 'GET'], ['agents/[id]/memory', 'PUT', { working_memory: 'm' }], ['agents/[id]/memory', 'DELETE'],
  ['agents/[id]/soul', 'GET'], ['agents/[id]/soul', 'PUT', { soul_content: 's' }], ['agents/[id]/soul', 'PATCH'],
  ['agents/[id]/diagnostics', 'GET'], ['agents/[id]/attribution', 'GET'],
  ['agents/message', 'POST', { to: 'a', message: 'm' }], ['chat/messages', 'POST', { to: 'a', content: 'm' }],
  ['sessions', 'GET'], ['sessions/[id]/control', 'POST', { action: 'pause' }],
  ['sessions/continue', 'POST', { kind: 'claude-code', id: 's1', prompt: 'p' }],
  ['sessions/transcript', 'GET', undefined, 'kind=claude-code&id=s1'], ['spawn', 'POST', { task: 't', label: 'l' }],
  ['connect', 'GET'], ['connect', 'POST', { tool_name: 't', agent_name: 'a' }], ['connect', 'DELETE', { connection_id: 'c' }],
  ['adapters', 'POST', { framework: 'generic', action: 'register', payload: { agentId: 'a', name: 'a' } }],
  ['tokens', 'GET'], ['tokens', 'POST', {}], ['tokens/by-agent', 'GET'], ['tokens/rotate', 'GET'],
  ['skills', 'GET'], ['skills', 'POST', { source: 'openclaw', name: 's', content: 'c' }],
  ['skills', 'PUT', { source: 'openclaw', name: 's', content: 'c' }], ['skills', 'DELETE', undefined, 'source=openclaw&name=s'],
  ['cron', 'GET', undefined, 'action=list'],
  ...['add', 'toggle', 'trigger', 'remove', 'clone'].map((action): Call => ['cron', 'POST', { action, jobName: 'j', schedule: '0 9 * * *', command: 'c' }]),
  ['scheduler', 'GET'], ['scheduler', 'POST', { task_id: 'auto_backup' }],
  ['pipelines', 'GET'], ['pipelines', 'POST', {}], ['pipelines', 'PUT', {}], ['pipelines', 'DELETE', { id: '1' }],
  ['pipelines/run', 'POST', { action: 'start', pipeline_id: 1 }],
  ['workflows', 'GET'], ['workflows', 'POST', {}],
  ['v1/runs', 'GET'], ['v1/runs', 'POST', {}], ['v1/runs/[run_id]', 'GET'], ['v1/runs/[run_id]', 'PATCH', {}],
  ['v1/runs/[run_id]/eval', 'PUT', {}], ['v1/runs/[run_id]/provenance', 'GET'], ['v1/evals/leaderboard', 'GET'],
  ['agents/evals', 'POST', {}],
  ['memory', 'GET'], ['memory', 'POST', { action: 'save', path: 'a.md', content: 'c' }], ['memory', 'DELETE', { action: 'delete', path: 'a.md' }],
  ['memory/search', 'GET', undefined, 'q=x'], ['memory/search', 'POST', { action: 'rebuild' }],
  ['memory/process', 'POST', { action: 'gap-detect' }], ['memory/health', 'GET'],
  ['status', 'GET', undefined, 'action=health'], ['events', 'GET'], ['activities', 'GET'], ['export', 'GET', undefined, 'type=tasks'],
  ['notifications', 'GET', undefined, 'recipient=a'], ['notifications', 'PUT', { ids: [1] }], ['notifications/deliver', 'POST', {}],
  ['auth/me', 'GET'],
  // The open halves of the routes that are split.
  ['settings', 'GET'], ['settings', 'PUT', { settings: { 'general.site_name': 'x' } }],
  ['security-scan/agent', 'POST', { action: 'scan' }],
  ['cleanup', 'POST', { dry_run: true }],
  ['agent-runtimes', 'POST', { action: 'detect', runtime: 'claude' }],
  ['hermes', 'POST', { action: 'set-soul', content: 's' }],
  ['backup', 'POST'],
]

const title = ([route, method, body, query]: Call) =>
  `${method} ${route}${query ? `?${query}` : ''} ${body ? JSON.stringify(body) : ''}`

it('has its spies in place for both spellings of the built-in modules', async () => {
  const fs = await import('node:fs')
  const promises = await import('node:fs/promises')
  const processes = await import('node:child_process')
  expect([fs.writeFileSync, promises.writeFile, processes.execFileSync].map(vi.isMockFunction)).toEqual([true, true, true])
})

describe.each(NEEDS_A_PERSON.map(c => [title(c), c] as const))('%s', (_title, route) => {
  it.each(KEYS)('refuses %s before doing anything', async (_who, key) => {
    h.user = key
    expect(await call(route)).toEqual({ refused: true, status: 403 })
    expect(h.effects.filter(spy => spy.mock.calls.length > 0)).toEqual([])
  })

  it('does not refuse a signed-in admin for that', async () => {
    h.user = person
    expect((await call(route)).refused).toBe(false)
  })
})

describe('agent work stays open to keys', () => {
  it.each(AGENT_WORK.map(c => [title(c), c] as const))('%s', async (_title, route) => {
    for (const [, key] of KEYS) {
      h.user = key
      expect((await call(route)).refused).toBe(false)
    }
  })
})

describe('settings that are secrets', () => {
  const rows = ['security.api_key_hash', 'custom.github_token', 'custom.client_secret', 'general.site_name', 'retention.token_usage_days']
    .map(key => ({ key, value: `value of ${key}`, description: null, category: 'custom', updated_by: null, updated_at: 1 }))

  beforeEach(() => {
    h.database.mockImplementation(() => ({ prepare: () => ({ all: () => rows }) }) as never)
  })

  async function keysSeen(user: object) {
    h.user = user
    const { GET } = await import('@/app/api/settings/route')
    const body = await (await GET(new NextRequest('http://localhost/api/settings'))).text()
    return rows.map(r => r.key).filter(key => body.includes(`value of ${key}`))
  }

  it.each(KEYS)('are left out for %s', async (_who, key) => {
    expect(await keysSeen(key)).toEqual(['general.site_name', 'retention.token_usage_days'])
  })

  it('are shown to a signed-in admin, except the API key hash', async () => {
    expect(await keysSeen(person)).toEqual(rows.map(r => r.key).filter(key => key !== 'security.api_key_hash'))
  })
})

describe('the terminal socket', () => {
  it.each(KEYS)('refuses %s', async (_who, key) => {
    h.user = key
    const { handlePtyUpgrade } = await import('@/lib/pty-websocket')
    const socket = { write: vi.fn(), destroy: vi.fn() }
    const url = '/ws/pty?session=s1&kind=claude-code&mode=interactive'
    handlePtyUpgrade({ url, method: 'GET', headers: { host: 'localhost' }, socket: {} } as never, socket, Buffer.alloc(0))
    expect(socket.write.mock.calls[0][0]).toContain('403 Forbidden')
    expect(socket.destroy).toHaveBeenCalled()
  })
})
