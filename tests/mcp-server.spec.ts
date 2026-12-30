import { expect, test } from '@playwright/test'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { API_KEY_HEADER, createTestAgent, deleteTestAgent, createTestTask, deleteTestTask } from './helpers'

const MCP = path.resolve('scripts/mc-mcp-server.cjs')
const PACKAGE_VERSION = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8')).version
const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3005'
const API_KEY = 'test-api-key-e2e-12345'
const ANSWER_TIMEOUT_MS = 15_000

/**
 * Send JSON-RPC messages to the MCP server and collect its responses. The server exits
 * as soon as stdin ends, so stdin stays open until every request with an id is answered.
 */
async function mcpCall(messages: Array<{ id?: number; method: string; [key: string]: unknown }>): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [MCP], {
      // No profile or cookie from whoever runs the tests: only the test server and key.
      env: { ...process.env, HOME: '/nonexistent', MC_COOKIE: '', MC_URL: BASE_URL, MC_API_KEY: API_KEY },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const waiting = new Set(messages.flatMap((msg) => (msg.id === undefined ? [] : [msg.id])))
    const responses: any[] = []
    let buffer = ''
    let stderr = ''
    let failure: string | undefined

    const fail = (reason: string) => {
      failure ??= reason
      child.kill()
    }
    const timer = setTimeout(() => fail(`timed out after ${ANSWER_TIMEOUT_MS}ms`), ANSWER_TIMEOUT_MS)

    child.stdout.on('data', (data: Buffer) => {
      const lines = (buffer + data.toString()).split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines.filter((l) => l.trim())) {
        try {
          const response = JSON.parse(line)
          responses.push(response)
          waiting.delete(response.id)
        } catch {
          fail(`printed a line that is not JSON: ${line}`)
        }
      }
      if (waiting.size === 0) child.stdin.end()
    })
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString() })
    child.stdin.on('error', (err) => fail(`stdin failed: ${err.message}`))
    child.on('error', (err) => fail(`could not start: ${err.message}`))

    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (!failure && waiting.size === 0) return resolve(responses)
      const reason = failure ?? `exited early (code ${code}, signal ${signal})`
      reject(new Error(`MCP server ${reason}. Unanswered ids: [${[...waiting].join(', ')}]. stderr: ${stderr}`))
    })

    for (const msg of messages) {
      child.stdin.write(JSON.stringify(msg) + '\n')
    }
  })
}

/** Send a single MCP JSON-RPC request and return the response */
async function mcpRequest(method: string, params: object = {}, id = 1): Promise<any> {
  const responses = await mcpCall([
    { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0' }, capabilities: {} } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id, method, params },
  ])
  return responses.find(r => r.id === id)
}

/** Call an MCP tool and return the text it answered with */
async function mcpToolText(name: string, args: object = {}): Promise<{ text: string; isError: boolean }> {
  const response = await mcpRequest('tools/call', { name, arguments: args }, 99)
  expect(response.error).toBeUndefined()
  expect(response.result.content).toEqual([{ type: 'text', text: expect.any(String) }])
  return { text: response.result.content[0].text, isError: response.result.isError === true }
}

/** Call an MCP tool that must succeed, and return its parsed JSON */
async function mcpTool(name: string, args: object = {}): Promise<any> {
  const { text, isError } = await mcpToolText(name, args)
  expect(isError, `${name} answered: ${text}`).toBe(false)
  return JSON.parse(text)
}

test.describe('MCP Server Integration', () => {
  // --- Protocol ---

  test('initialize returns server info and capabilities', async () => {
    const responses = await mcpCall([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1.0' }, capabilities: {} } },
    ])
    expect(responses).toHaveLength(1)
    expect(responses[0].result.serverInfo.name).toBe('mission-control')
    expect(responses[0].result.serverInfo.version).toBe(PACKAGE_VERSION)
    expect(responses[0].result.capabilities.tools).toBeDefined()
  })

  test('tools/list returns all tools with schemas', async () => {
    const response = await mcpRequest('tools/list')
    const tools = response.result.tools
    expect(tools.length).toBeGreaterThan(30)

    // Every tool should have name, description, and inputSchema
    for (const tool of tools) {
      expect(tool.name).toBeTruthy()
      expect(tool.description).toBeTruthy()
      expect(tool.inputSchema).toBeDefined()
      expect(tool.inputSchema.type).toBe('object')
    }

    // Check key tools exist
    const names = tools.map((t: any) => t.name)
    expect(names).toContain('mc_list_agents')
    expect(names).toContain('mc_poll_task_queue')
    expect(names).toContain('mc_heartbeat')
    expect(names).toContain('mc_read_memory')
    expect(names).toContain('mc_write_memory')
    expect(names).toContain('mc_add_comment')
    expect(names).toContain('mc_health')
  })

  test('unknown tool returns isError', async () => {
    const { text, isError } = await mcpToolText('mc_nonexistent')
    expect(isError).toBe(true)
    expect(text).toBe('Unknown tool: mc_nonexistent')
  })

  test('ping responds', async () => {
    const response = await mcpRequest('ping')
    expect(response.result).toEqual({})
  })

  test('unknown method returns error code', async () => {
    const response = await mcpRequest('foo/bar')
    expect(response.error.code).toBe(-32601)
    expect(response.error.message).toContain('foo/bar')
  })

  // --- Status tools ---

  test('mc_health returns status', async () => {
    const health = await mcpTool('mc_health')
    expect(health.version).toBe(PACKAGE_VERSION)
    expect(health.checks).toContainEqual(expect.objectContaining({ name: 'Database', status: 'healthy' }))
  })

  // --- Agent tools ---

  test.describe('agent tools', () => {
    const agentIds: number[] = []

    test.afterEach(async ({ request }) => {
      for (const id of agentIds.splice(0)) {
        await deleteTestAgent(request, id).catch(() => {})
      }
    })

    async function newAgent(request: Parameters<typeof createTestAgent>[0]) {
      const agent = await createTestAgent(request)
      expect(agent.id, `agent not created: ${JSON.stringify(agent.body)}`).toBeDefined()
      agentIds.push(agent.id)
      return agent
    }

    test('mc_dashboard returns system summary', async ({ request }) => {
      await newAgent(request)

      const dashboard = await mcpTool('mc_dashboard')
      expect(dashboard.db.agents.total).toBeGreaterThan(0)
      expect(dashboard.memory.total).toBeGreaterThan(0)
    })

    test('mc_list_agents returns agents', async ({ request }) => {
      const agent = await newAgent(request)

      const { agents } = await mcpTool('mc_list_agents')
      expect(agents).toContainEqual(expect.objectContaining({ id: agent.id, name: agent.name, role: 'tester' }))
    })

    test('mc_heartbeat sends heartbeat', async ({ request }) => {
      const agent = await newAgent(request)

      const heartbeat = await mcpTool('mc_heartbeat', { id: agent.id })
      expect(heartbeat.agent).toBe(agent.name)
      expect(['HEARTBEAT_OK', 'WORK_ITEMS_FOUND']).toContain(heartbeat.status)
      expect(heartbeat.token_recorded).toBe(false)
    })

    test('mc_write_memory writes and mc_read_memory reads', async ({ request }) => {
      const agent = await newAgent(request)

      const written = await mcpTool('mc_write_memory', {
        id: agent.id,
        working_memory: 'MCP test memory content',
      })
      expect(written.success).toBe(true)

      const read = await mcpTool('mc_read_memory', { id: agent.id })
      expect(read.agent.name).toBe(agent.name)
      expect(read.working_memory).toBe('MCP test memory content')
    })

    test('mc_clear_memory clears', async ({ request }) => {
      const agent = await newAgent(request)
      await mcpTool('mc_write_memory', { id: agent.id, working_memory: 'to be cleared' })

      const cleared = await mcpTool('mc_clear_memory', { id: agent.id })
      expect(cleared.success).toBe(true)

      const read = await mcpTool('mc_read_memory', { id: agent.id })
      expect(read.working_memory).toBe('')
    })

    test('mc_token_stats returns stats', async ({ request }) => {
      const agent = await newAgent(request)
      const model = `e2e-model-${randomUUID().slice(0, 8)}`
      const recorded = await request.post(`/api/agents/${agent.id}/heartbeat`, {
        headers: API_KEY_HEADER,
        data: { token_usage: { model, inputTokens: 11, outputTokens: 7 } },
      })
      expect((await recorded.json()).token_recorded).toBe(true)

      const stats = await mcpTool('mc_token_stats', { timeframe: 'all' })
      expect(stats.timeframe).toBe('all')
      expect(stats.models[model]).toMatchObject({ totalTokens: 18, requestCount: 1 })
    })
  })

  // --- Task tools ---

  test.describe('task tools', () => {
    const taskIds: number[] = []

    test.afterEach(async ({ request }) => {
      for (const id of taskIds.splice(0)) {
        await deleteTestTask(request, id).catch(() => {})
      }
    })

    async function newTask(
      request: Parameters<typeof createTestTask>[0],
      overrides: Record<string, unknown> = {},
    ) {
      const task = await createTestTask(request, overrides)
      expect(task.id, `task not created: ${JSON.stringify(task.body)}`).toBeDefined()
      taskIds.push(task.id)
      return task
    }

    test('mc_list_tasks returns tasks', async ({ request }) => {
      const task = await newTask(request)

      const { tasks } = await mcpTool('mc_list_tasks')
      expect(tasks).toContainEqual(expect.objectContaining({ id: task.id, title: task.title }))
    })

    test('mc_poll_task_queue hands the agent its task', async ({ request }) => {
      const agent = `e2e-mcp-agent-${randomUUID().slice(0, 8)}`
      // Critical and long overdue, so that it goes ahead of unassigned tasks left by other tests.
      const task = await newTask(request, { assigned_to: agent, status: 'assigned', priority: 'critical', due_date: 1 })

      const polled = await mcpTool('mc_poll_task_queue', { agent })
      expect(polled.agent).toBe(agent)
      expect(polled.reason).toBe('assigned')
      expect(polled.task).toMatchObject({ id: task.id, assigned_to: agent, status: 'in_progress' })
    })

    test('mc_create_task creates a task', async ({ request }) => {
      const title = `MCP e2e test task ${randomUUID().slice(0, 8)}`
      const { task } = await mcpTool('mc_create_task', { title })
      expect(task.id).toEqual(expect.any(Number))
      taskIds.push(task.id)
      expect(task.title).toBe(title)

      const stored = await request.get(`/api/tasks/${task.id}`, { headers: API_KEY_HEADER })
      expect((await stored.json()).task.title).toBe(title)
    })

    test('mc_add_comment succeeds', async ({ request }) => {
      const task = await newTask(request)

      const { comment } = await mcpTool('mc_add_comment', {
        id: task.id,
        content: 'MCP comment test',
      })
      expect(comment).toMatchObject({ task_id: task.id, content: 'MCP comment test' })
    })

    test('mc_list_comments returns array', async ({ request }) => {
      const task = await newTask(request)
      const { comment } = await mcpTool('mc_add_comment', { id: task.id, content: 'MCP listed comment' })

      const listed = await mcpTool('mc_list_comments', { id: task.id })
      expect(listed.total).toBe(1)
      expect(listed.comments).toEqual([expect.objectContaining({ id: comment.id, content: 'MCP listed comment' })])
    })
  })

  // --- Skill tools ---

  test('mc_list_skills returns data', async () => {
    const { skills, groups, total } = await mcpTool('mc_list_skills')
    expect(total).toBe(skills.length)
    expect(groups.map((g: any) => g.source)).toContain('project-codex')
  })

  // --- Cron tools ---

  test('mc_list_cron returns data', async () => {
    const { jobs } = await mcpTool('mc_list_cron')
    const names = jobs.map((j: any) => j.name)
    expect(names).toContain('daily engineering standup')
    expect(names).toContain('hourly trend scan')
  })
})
