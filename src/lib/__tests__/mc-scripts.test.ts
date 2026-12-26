/** The CLI and the MCP server against a stand-in server. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'

const CLI = path.resolve(process.cwd(), 'scripts/mc-cli.cjs')
const MCP = path.resolve(process.cwd(), 'scripts/mc-mcp-server.cjs')

const seen: string[] = []
const server = http.createServer((req, res) => {
  seen.push(req.url || '')
  const stream = req.url?.startsWith('/api/events')
  res.setHeader('content-type', stream ? 'text/event-stream' : 'application/json')
  res.end(stream ? '' : '{"jobs":[]}')
})
let url = ''

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  url = `http://127.0.0.1:${(server.address() as any).port}`
})
afterAll(() => { server.close() })
beforeEach(() => { seen.length = 0 })

/** Run a script, send it the input, and return what it printed. */
function run(script: string, args: string[], input = ''): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [script, ...args], {
      env: { ...process.env, MC_URL: url, MC_API_KEY: 'k', HOME: '/nonexistent' },
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout')) }, 15000)
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output }) })
    if (!input) return
    child.stdin.write(input)
    setTimeout(() => child.stdin.end(), 1500)
  })
}

describe('mc scripts', () => {
  it('cron list asks for the list', async () => {
    const { code } = await run(CLI, ['cron', 'list', '--url', url, '--api-key', 'k', '--json'])
    expect(code).toBe(0)
    expect(seen).toEqual(['/api/cron?action=list'])
  })

  it('mc_list_cron asks for the list', async () => {
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mc_list_cron', arguments: {} } }
    await run(MCP, [], `${JSON.stringify(call)}\n`)
    expect(seen).toEqual(['/api/cron?action=list'])
  })

  it('events watch starts without --json', async () => {
    const { output } = await run(CLI, ['events', 'watch', '--url', url, '--api-key', 'k'])
    expect(output).toContain(`Watching events at ${url}/api/events`)
    expect(seen).toEqual(['/api/events'])
  })
})
