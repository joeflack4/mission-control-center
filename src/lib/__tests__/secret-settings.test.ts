// @vitest-environment node
/** Secret settings: what a key may read or change, and what the audit log shows. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import Database from 'better-sqlite3'

const h = vi.hoisted(() => ({ db: null as any, user: null as any }))

vi.mock('@/lib/auth', async (original) => ({
  ...await original<object>(),
  requireRole: () => ({ user: h.user }),
}))
vi.mock('@/lib/db', async (original) => ({
  ...await original<object>(),
  getDatabase: () => h.db,
  logAuditEvent: (event: any) => h.db.prepare('INSERT INTO audit_log (action, actor, detail) VALUES (?, ?, ?)')
    .run(event.action, event.actor, JSON.stringify(event.detail)),
}))
vi.mock('@/lib/rate-limit', async (original) => ({
  ...await original<object>(),
  mutationLimiter: () => null,
  heavyLimiter: () => null,
}))

const person = { id: 1, username: 'joe', role: 'admin', workspace_id: 1, tenant_id: 1 }
const key = { ...person, id: 0, username: 'api' }

const SECRETS = [
  'receipt_signing_private_key', 'receipt_signing_other', 'custom.private_key', 'custom.privatekey',
  'custom.credentials', 'custom.credential_file', 'custom.db_password_x', 'custom.token_github',
  'custom.api_key_2', 'security.api_key_hash',
]
const READABLE = ['retention.token_usage_days', 'receipt_signing_public_key', 'general.site_name', 'hook_profile']
const PERSON_ONLY = [...SECRETS, 'retention.token_usage_days', 'receipt_signing_public_key', 'hook_profile', 'general.auto_backup']

function setUp() {
  h.db = new Database(':memory:')
  h.db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, description TEXT, category TEXT, updated_by TEXT, updated_at INTEGER);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, action TEXT, actor TEXT, actor_id INTEGER, target_type TEXT,
      target_id INTEGER, detail TEXT, ip_address TEXT, user_agent TEXT, workspace_id INTEGER DEFAULT 1,
      created_at INTEGER DEFAULT (unixepoch()));
    CREATE TABLE workspaces (id INTEGER PRIMARY KEY, tenant_id INTEGER, isolation TEXT);
    INSERT INTO workspaces VALUES (1, 1, 'shared');
  `)
}

function request(path: string, method = 'GET', body?: unknown) {
  return new NextRequest(`http://localhost/api/${path}`, {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  })
}

async function change(settings: Record<string, string>) {
  const { PUT } = await import('@/app/api/settings/route')
  return PUT(request('settings', 'PUT', { settings }))
}

/** Everything the routes that show audit details answer with. */
async function auditAnswers() {
  const audit = await import('@/app/api/audit/route')
  const exporter = await import('@/app/api/export/route')
  const search = await import('@/app/api/search/route')
  const answers = await Promise.all([
    audit.GET(request('audit')),
    exporter.GET(request('export?type=audit&format=json')),
    exporter.GET(request('export?type=audit&format=csv')),
    search.GET(request('search?q=settings&type=audit')),
  ])
  return Promise.all(answers.map(a => a.text()))
}

describe('secret settings', () => {
  beforeEach(() => {
    setUp()
    const insert = h.db.prepare("INSERT INTO settings (key, value, category) VALUES (?, ?, 'custom')")
    for (const name of [...SECRETS, ...READABLE]) insert.run(name, `value-of-${name}`)
  })

  it('are not sent to a key', async () => {
    h.user = key
    const { GET } = await import('@/app/api/settings/route')
    const text = await (await GET(request('settings'))).text()
    expect(SECRETS.filter(name => text.includes(`value-of-${name}`))).toEqual([])
    expect(READABLE.filter(name => text.includes(`value-of-${name}`))).toEqual(READABLE)
  })

  it.each(PERSON_ONLY.filter(name => name !== 'security.api_key_hash'))('%s is changed by a signed-in person only', async (name) => {
    h.user = key
    expect((await change({ [name]: 'x' })).status).toBe(403)
    h.user = person
    expect((await change({ [name]: 'x' })).status).toBe(200)
  })

  it('leave the API key hash to key rotation', async () => {
    for (const user of [key, person]) {
      h.user = user
      expect((await change({ 'security.api_key_hash': 'x' })).status).toBe(403)
    }
  })

  it('do not let the API key hash be deleted, also not inside an array', async () => {
    const { DELETE } = await import('@/app/api/settings/route')
    h.user = person
    for (const name of ['security.api_key_hash', ['security.api_key_hash']]) {
      expect((await DELETE(request('settings', 'DELETE', { key: name }))).status).toBe(403)
    }
  })

  it('leave no value in the audit log', async () => {
    h.user = person
    const { DELETE } = await import('@/app/api/settings/route')
    await change({ 'custom.private_key': 'new-hidden', 'general.site_name': 'new-shown' })
    await DELETE(request('settings', 'DELETE', { key: 'custom.credentials' }))
    const stored = h.db.prepare('SELECT detail FROM audit_log').all().map((r: any) => r.detail).join()
    expect(stored).not.toContain('new-hidden')
    expect(stored).not.toContain('value-of-custom.private_key')
    expect(stored).not.toContain('value-of-custom.credentials')
    expect(stored).toContain('"custom.private_key":{"changed":true}')
    expect(stored).toContain('new-shown')
  })

  it.each([['a signed-in admin', person], ['the API key', key]])('in older audit rows are not shown to %s', async (_who, user) => {
    const insert = h.db.prepare("INSERT INTO audit_log (action, actor, detail) VALUES (?, 'joe', ?)")
    insert.run('settings_update', JSON.stringify({
      updated_keys: ['custom.private_key', 'general.site_name'],
      changes: { 'custom.private_key': { old: 'old-hidden', new: 'new-hidden' }, 'general.site_name': { old: 'a', new: 'new-shown' } },
    }))
    insert.run('settings_reset', JSON.stringify({ key: 'custom.credentials', old_value: 'old-hidden' }))
    insert.run('settings_update', 'old-hidden {not json')
    h.user = user
    for (const answer of await auditAnswers()) {
      expect(answer).not.toMatch(/old-hidden|new-hidden/)
      expect(answer).toContain('custom.private_key')
    }
  })

  it('cannot be found by searching for their value', async () => {
    h.db.prepare("INSERT INTO audit_log (action, actor, detail) VALUES ('settings_reset', 'joe', ?)")
      .run(JSON.stringify({ key: 'custom.credentials', old_value: 'old-hidden' }))
    h.user = key
    const { GET } = await import('@/app/api/search/route')
    const body = await (await GET(request('search?q=old-hid&type=audit'))).json()
    expect(body.results).toEqual([])
  })
})
