import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { OpenCodeBridge } from '../src/bridge.js'
import { assistantMessageId, projectIdFor } from '../src/wire.js'

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-mobile-bridge-test-'))
after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))

function basicAuth(token, username = 'opencode') {
  return `Basic ${Buffer.from(`${username}:${token}`, 'utf8').toString('base64')}`
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function createFakeDsh(workspaceDirectory) {
  const sessions = new Map()
  const rawEvents = new Map()
  const surfaceEvents = new Map()
  const archived = new Set()
  const attachments = new Map()
  const calls = {
    create: [], prompt: [], cancel: [], rename: [], selectModel: [],
    fork: [], wait: [], archive: [], unarchive: [], delete: [], attachment: [],
  }
  const baseTime = Date.now()
  let clock = 0
  let autoSession = 0
  const tick = () => baseTime + ++clock

  function addSession(options = {}) {
    const sessionId = options.sessionId ?? `ses_auto_${++autoSession}`
    const state = {
      sessionId,
      cwd: options.cwd ?? workspaceDirectory,
      title: options.title ?? null,
      blank: options.blank ?? true,
      running: options.running ?? false,
      agentPreset: options.agentPreset ?? 'default',
      model: options.model ?? null,
      parentSessionId: options.parentSessionId ?? null,
      updatedAt: tick(),
      nextSeq: 0,
      waitResult: null,
    }
    sessions.set(sessionId, state)
    rawEvents.set(sessionId, [])
    surfaceEvents.set(sessionId, new Set())
    return state
  }

  function appendEvent(sessionId, type, data, options = {}) {
    const state = sessions.get(sessionId)
    if (!state) throw Object.assign(new Error('session not found'), { code: 'session-not-found' })
    const event = {
      type,
      data,
      seq: ++state.nextSeq,
      time: options.time ?? tick(),
    }
    rawEvents.get(sessionId).push(event)
    if (options.surface !== false) surfaceEvents.get(sessionId).add(event.seq)
    state.updatedAt = event.time
    return event
  }

  function setSurface(sessionId, seqs) {
    surfaceEvents.set(sessionId, new Set(seqs))
  }

  function summary(state) {
    return {
      sessionId: state.sessionId,
      updatedAt: state.updatedAt,
      running: state.running,
      blank: state.blank,
      cwd: state.cwd,
      agentPreset: state.agentPreset,
      ...(state.parentSessionId ? { parentSessionId: state.parentSessionId } : {}),
      projections: {
        values: {
          title: state.title,
          agentPreset: state.agentPreset,
          modelSelection: state.model ? { lastUsed: state.model, next: state.model } : null,
        },
      },
    }
  }

  function requireSession(sessionId) {
    const state = sessions.get(sessionId)
    if (!state) throw Object.assign(new Error('session not found'), { code: 'session-not-found' })
    return state
  }

  const workspaceRegistry = {
    async list() {
      return [{ id: 'ws_test', title: 'Test workspace', defaultEnvironmentId: 'env_test' }]
    },
    environments: {
      mainDirectory(environmentId) {
        if (environmentId !== 'env_test') throw new Error('unknown environment')
        return workspaceDirectory
      },
    },
    async archiveSession(sessionId) {
      requireSession(sessionId)
      calls.archive.push(sessionId)
      archived.add(sessionId)
    },
    async unarchiveSession(sessionId) {
      requireSession(sessionId)
      calls.unarchive.push(sessionId)
      archived.delete(sessionId)
    },
    async deleteSession(sessionId) {
      requireSession(sessionId)
      calls.delete.push(sessionId)
      const ids = []
      const visit = id => {
        for (const state of sessions.values()) {
          if (state.parentSessionId === id) visit(state.sessionId)
        }
        ids.push(id)
      }
      visit(sessionId)
      for (const id of ids) {
        sessions.delete(id)
        rawEvents.delete(id)
        surfaceEvents.delete(id)
        archived.delete(id)
      }
      return ids
    },
  }
  Object.defineProperty(workspaceRegistry, 'archivedSessionIds', {
    enumerable: true,
    get: () => [...archived],
  })

  const sessionController = {
    async list() {
      return { items: [...sessions.values()].map(summary) }
    },
    async create(request) {
      calls.create.push(request)
      if (request.sessionId && sessions.has(request.sessionId)) {
        const state = requireSession(request.sessionId)
        if (!state.blank) throw Object.assign(new Error('session already started'), { code: 'session-started' })
        if (request.agentPreset) state.agentPreset = request.agentPreset
        state.updatedAt = tick()
        return { sessionId: state.sessionId, agentPreset: state.agentPreset }
      }
      const state = addSession({
        sessionId: request.sessionId,
        cwd: request.cwd,
        blank: true,
        agentPreset: request.agentPreset ?? 'default',
      })
      return { sessionId: state.sessionId, agentPreset: state.agentPreset }
    },
    async prompt(request) {
      assert.ok(request.signal === undefined || request.signal instanceof AbortSignal)
      calls.prompt.push({
        requestId: request.requestId,
        sessionId: request.sessionId,
        mode: request.mode,
        content: structuredClone(request.content),
      })
      const state = requireSession(request.sessionId)
      state.blank = false
      state.updatedAt = tick()
      return { accepted: true }
    },
    async cancel(request) {
      calls.cancel.push(request.sessionId)
      return { accepted: requireSession(request.sessionId).running === true }
    },
    async rename(request) {
      calls.rename.push(request)
      const state = requireSession(request.sessionId)
      state.title = request.title
      state.updatedAt = tick()
      return { title: request.title, seq: state.updatedAt }
    },
    async selectModel(request) {
      calls.selectModel.push(request)
      const state = requireSession(request.sessionId)
      state.model = {
        id: request.model,
        providerID: request.provider,
        ...(request.reasoningEffort ? { variant: request.reasoningEffort } : {}),
      }
      state.updatedAt = tick()
      return { accepted: true }
    },
    async fork(request) {
      calls.fork.push(request)
      const parent = requireSession(request.sessionId)
      const child = addSession({ cwd: parent.cwd, parentSessionId: parent.sessionId, blank: true })
      return { sessionId: child.sessionId }
    },
    async wait(request) {
      calls.wait.push(request)
      const state = requireSession(request.sessionId)
      if (state.waitResult) return state.waitResult
      // A real long-poll yields asynchronously. The empty request body must
      // not be mistaken for the client closing its connection.
      await delay(30)
      return { reason: 'idle', state: { running: state.running } }
    },
    async attachment(request) {
      calls.attachment.push(request)
      const found = attachments.get(request.attachment?.attachmentId)
      if (!found) throw Object.assign(new Error('attachment not found'), { code: 'attachment-not-found' })
      return { attachment: found.attachment, data: found.data }
    },
  }

  const sessionQuery = {
    async readSession(sessionId) {
      const state = requireSession(sessionId)
      return {
        session: { id: sessionId, cwd: state.cwd, agentPreset: state.agentPreset },
        inheritedEventCount: 0,
        events: structuredClone(rawEvents.get(sessionId)),
      }
    },
    async readSurface(sessionId) {
      const state = requireSession(sessionId)
      const visible = surfaceEvents.get(sessionId)
      const events = rawEvents.get(sessionId).filter(event => visible.has(event.seq))
      return {
        session: { id: sessionId, cwd: state.cwd, agentPreset: state.agentPreset },
        inheritedEventCount: 0,
        capturedThroughSeq: events.at(-1)?.seq ?? null,
        events: structuredClone(events),
      }
    },
  }

  const modelController = {
    async catalog() {
      return {
        default: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
        routableProviders: ['deepseek'],
        groups: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            models: [
              {
                id: 'deepseek-chat',
                name: 'DeepSeek Chat',
                reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' },
              },
              { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
            ],
          },
          {
            id: 'not-routable',
            name: 'Hidden',
            models: [{ id: 'hidden-model', name: 'Hidden model' }],
          },
        ],
        failures: [],
      }
    },
  }

  const agentPresets = {
    async remoteExportList() {
      return {
        presets: [
          { id: 'default', name: 'Default', description: 'General purpose', isDefault: true },
          { id: 'build', name: 'Build', description: 'Implementation' },
          { id: 'plan', name: 'Plan', description: 'Read-only planning' },
          { id: 'broken', name: 'Broken', broken: true },
        ],
      }
    },
  }

  const ctx = { sessionController, sessionQuery, workspaceRegistry, modelController, agentPresets }
  return {
    ctx, calls, attachments, addSession, appendEvent, setSurface, requireSession,
  }
}

async function createHarness(t) {
  const dsh = createFakeDsh(tempRoot)
  const bridge = new OpenCodeBridge(dsh.ctx, {
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    name: 'Bridge test',
    defaultDirectory: tempRoot,
    pollIntervalMs: 500,
    heartbeatMs: 2000,
    maxBodyBytes: 2 * 1024 * 1024,
  })
  await bridge.start()
  const streams = new Map()
  t.after(async () => {
    for (const stream of streams.values()) await stream.close()
    await bridge.stop()
  })

  const base = `http://127.0.0.1:${bridge.apiPort()}`
  const adminBase = `http://127.0.0.1:${bridge.adminPort()}`

  async function pair() {
    const { code } = bridge.issuePairCode()
    const response = await fetch(`${base}/auth/connect/${encodeURIComponent(code)}`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.match(body.token, /^\d{10,}\.[A-Za-z0-9_-]{40,}$/)
    return body.token
  }

  function emit(sessionId, type, data, options) {
    const event = dsh.appendEvent(sessionId, type, data, options)
    bridge.onSessionEvent({ id: sessionId }, event)
    return event
  }

  async function openStream(token, query = '') {
    const controller = new AbortController()
    const response = await fetch(`${base}/api/event${query}`, {
      headers: { Authorization: basicAuth(token), Accept: 'text/event-stream' },
      signal: controller.signal,
    })
    assert.equal(response.status, 200)
    const stream = {
      response,
      events: [],
      comments: [],
      finished: false,
      readError: null,
      closed: false,
    }
    const pump = (async () => {
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let boundary
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            const dataLines = []
            for (const line of block.split('\n')) {
              if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
              else if (line.startsWith(':')) stream.comments.push(line)
            }
            if (dataLines.length > 0) stream.events.push(JSON.parse(dataLines.join('\n')))
          }
        }
      } catch (error) {
        if (!stream.closed) stream.readError = error
      } finally {
        stream.finished = true
      }
    })()
    stream.waitFor = async (predicate, count = 1, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const matched = stream.events.filter(predicate)
        if (matched.length >= count) return matched
        await delay(10)
      }
      const types = [...new Set(stream.events.map(event => event.type))].join(', ')
      throw new Error(`SSE wait timed out; received types: ${types}`)
    }
    stream.waitType = (type, count = 1, timeoutMs = 4000) =>
      stream.waitFor(event => event.type === type, count, timeoutMs)
    stream.close = async () => {
      if (stream.closed) return
      stream.closed = true
      controller.abort()
      await pump.catch(() => {})
    }
    streams.set(stream, stream)
    return stream
  }

  return {
    bridge, dsh, base, adminBase, pair, emit, openStream, streams,
  }
}

async function call(h, token, method, requestPath, body, extraHeaders = {}) {
  const headers = { ...extraHeaders }
  if (token && !headers.Authorization) headers.Authorization = basicAuth(token)
  let payload
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const response = await fetch(h.base + requestPath, { method, headers, body: payload })
  const text = await response.text()
  let parsed = null
  if (text.length > 0) {
    try { parsed = JSON.parse(text) } catch { parsed = null }
  }
  return { status: response.status, headers: response.headers, body: parsed, text }
}

test('pairing, loopback admin page, and Basic authentication', async t => {
  const h = await createHarness(t)

  const root = await fetch(`${h.adminBase}/`, { redirect: 'manual' })
  assert.equal(root.status, 302)
  assert.equal(root.headers.get('location'), '/pairing')

  const pageResponse = await fetch(`${h.adminBase}/pairing?origin=${encodeURIComponent('http://10.0.2.2:4096')}`)
  assert.equal(pageResponse.status, 200)
  const html = await pageResponse.text()
  assert.match(html, /<svg[^>]*class="qr"/)
  assert.match(html, /auth\/connect\//)
  assert.ok(html.includes('http://10.0.2.2:4096'))
  assert.match(pageResponse.headers.get('content-security-policy') ?? '', /default-src 'none'/)
  assert.equal(pageResponse.headers.get('x-frame-options'), 'DENY')
  assert.equal(pageResponse.headers.get('referrer-policy'), 'no-referrer')

  const adminPort = h.bridge.adminPort()
  const forbiddenStatus = await new Promise((resolve, reject) => {
    const request = http.get({
      host: '127.0.0.1', port: adminPort, path: '/pairing', headers: { Host: `evil.example:${adminPort}` },
    }, response => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    })
    request.on('error', reject)
  })
  assert.equal(forbiddenStatus, 403)

  const apiWithoutAuth = await call(h, null, 'GET', '/api/info')
  assert.equal(apiWithoutAuth.status, 401)
  assert.equal(apiWithoutAuth.body._tag, 'UnauthorizedError')
  assert.equal(apiWithoutAuth.headers.get('www-authenticate'), 'Basic realm="OpenCode"')
  assert.equal((await call(h, null, 'GET', '/pairing')).status, 404)
  assert.equal((await call(h, null, 'POST', '/api/info', {})).status, 401)

  const { code } = h.bridge.issuePairCode()
  const connected = await call(h, null, 'GET', `/auth/connect/${encodeURIComponent(code)}`)
  assert.equal(connected.status, 200)
  assert.match(connected.body.token, /^\d{10,}\.[A-Za-z0-9_-]{40,}$/)
  assert.equal(connected.body.device.name, 'Bridge test')
  assert.equal((await call(h, null, 'GET', `/auth/connect/${encodeURIComponent(code)}`)).status, 401)
  assert.equal((await call(h, null, 'GET', '/auth/connect/not-a-real-code')).status, 401)

  const token = connected.body.token
  const info = await call(h, token, 'GET', '/api/info')
  assert.equal(info.status, 200)
  assert.equal(info.body.version, '2.4.2')
  assert.equal(info.body.pid, process.pid)
  assert.equal(typeof info.body.hostname, 'string')
  assert.ok(info.body.urls.includes(`http://127.0.0.1:${h.bridge.apiPort()}`))
  assert.equal(typeof info.body.paths.tmp, 'string')
  assert.deepEqual(info.body.capabilities, { persistentPty: false })
  assert.equal((await call(h, token, 'GET', '/api/info', undefined, { Authorization: basicAuth('wrong') })).status, 401)
  assert.equal((await call(h, token, 'GET', '/api/info', undefined, { Authorization: basicAuth(token, 'admin') })).status, 401)
  const method = await call(h, token, 'POST', '/api/info', {})
  assert.equal(method.status, 405)
  assert.equal(method.headers.get('allow'), 'GET')
})

test('projects, locations, models, agents, and empty optional catalogs', async t => {
  const h = await createHarness(t)
  const token = await h.pair()
  const locationQuery = `?location[directory]=${encodeURIComponent(tempRoot)}`

  const projects = await call(h, token, 'GET', '/api/project')
  assert.equal(projects.status, 200)
  assert.ok(Array.isArray(projects.body))
  const project = projects.body.find(item => item.canonical === tempRoot)
  assert.ok(project)
  assert.equal(project.id, projectIdFor(tempRoot))
  assert.equal(project.directory, tempRoot)
  assert.ok(Array.isArray(project.sandboxes))

  const location = await call(h, token, 'GET', `/api/location${locationQuery}`)
  assert.equal(location.status, 200)
  assert.equal(location.body.directory, tempRoot)
  assert.equal(location.body.project.id, projectIdFor(tempRoot))
  assert.equal(location.body.project.directory, tempRoot)
  assert.equal(location.body.project.canonical, tempRoot)
  assert.equal((await call(h, token, 'GET', '/api/location?location%5Bdirectory%5D=relative')).status, 400)

  const agents = await call(h, token, 'GET', `/api/agent${locationQuery}`)
  assert.equal(agents.status, 200)
  assert.equal(agents.body.location.directory, tempRoot)
  assert.deepEqual(agents.body.data.map(agent => agent.id), ['default', 'build', 'plan'])
  for (const agent of agents.body.data) {
    assert.equal(agent.mode, 'primary')
    assert.equal(agent.hidden, false)
  }
  assert.equal((await call(h, token, 'GET', `/api/agent/plan${locationQuery}`)).body.data.name, 'Plan')
  assert.equal((await call(h, token, 'GET', `/api/agent/broken${locationQuery}`)).status, 404)

  const models = await call(h, token, 'GET', `/api/model${locationQuery}`)
  assert.equal(models.status, 200)
  assert.equal(models.body.location.directory, tempRoot)
  assert.deepEqual(models.body.data.map(model => model.id), ['deepseek-chat', 'deepseek-reasoner'])
  const chat = models.body.data.find(model => model.id === 'deepseek-chat')
  assert.equal(chat.providerID, 'deepseek')
  assert.equal(chat.modelID, 'deepseek-chat')
  assert.equal(chat.enabled, true)
  assert.equal(chat.status, 'active')
  assert.deepEqual(chat.capabilities, { input: ['text'] })
  assert.deepEqual(chat.variants, [{ id: 'default' }, { id: 'low' }, { id: 'high' }])
  assert.ok(!models.body.data.some(model => model.providerID === 'not-routable'))

  const defaultModel = await call(h, token, 'GET', `/api/model/default${locationQuery}`)
  assert.equal(defaultModel.body.data.id, 'deepseek-chat')
  assert.equal(defaultModel.body.data.providerID, 'deepseek')

  const providers = await call(h, token, 'GET', `/api/provider${locationQuery}`)
  assert.deepEqual(providers.body.data.map(provider => provider.id), ['deepseek'])
  const provider = await call(h, token, 'GET', `/api/provider/deepseek${locationQuery}`)
  assert.equal(provider.body.data.name, 'DeepSeek')
  assert.equal((await call(h, token, 'GET', `/api/provider/not-routable${locationQuery}`)).status, 404)

  const config = await call(h, token, 'GET', '/api/config')
  assert.ok(Array.isArray(config.body))
  assert.equal(config.body.length, 1)
  assert.equal(config.body[0].type, 'document')
  assert.equal(config.body[0].info.model.providerID, 'deepseek')
  assert.equal(config.body[0].info.model.variant, 'high')
  assert.deepEqual((await call(h, token, 'GET', '/api/config/shell')).body, [])

  for (const endpoint of ['/api/command', '/api/skill', '/api/form', '/api/shell', '/api/plugin', '/api/permission/request']) {
    const response = await call(h, token, 'GET', `${endpoint}${locationQuery}`)
    assert.equal(response.status, 200, endpoint)
    assert.equal(response.body.location.directory, tempRoot, endpoint)
    assert.deepEqual(response.body.data, [], endpoint)
  }
  assert.deepEqual((await call(h, token, 'GET', '/api/experimental/job')).body, { data: [] })
  assert.deepEqual((await call(h, token, 'GET', '/api/integration')).body, { data: [] })
  assert.equal((await call(h, token, 'POST', '/api/command', {})).status, 405)
})

test('session creation, listing, archive, fork, active state, and deletion', async t => {
  const h = await createHarness(t)
  const token = await h.pair()

  const empty = await call(h, token, 'GET', '/api/session?parentID=null&archived=false&order=desc&limit=50')
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body, { data: [], cursor: { previous: null, next: null } })

  const created = await call(h, token, 'POST', '/api/session', {
    id: 'ses_client_1', location: { directory: tempRoot }, title: 'First session',
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.data.id, 'ses_client_1')
  assert.equal(created.body.data.title, 'First session')
  assert.equal(created.body.data.projectID, projectIdFor(tempRoot))
  assert.deepEqual(created.body.data.location, { directory: tempRoot })
  assert.equal(typeof created.body.data.time.updated, 'number')
  assert.equal(h.dsh.calls.create.length, 1)
  assert.equal(h.dsh.calls.create[0].cwd, tempRoot)

  const repeated = await call(h, token, 'POST', '/api/session', {
    id: 'ses_client_1', location: { directory: tempRoot },
  })
  assert.equal(repeated.status, 200)
  assert.equal(repeated.body.data.id, 'ses_client_1')
  assert.equal(h.dsh.calls.create.length, 1)

  assert.equal((await call(h, token, 'POST', '/api/session', {
    location: { directory: path.join(tempRoot, 'does-not-exist') },
  })).status, 400)
  assert.equal((await call(h, token, 'POST', '/api/session', {
    location: { directory: 'relative/path' },
  })).status, 400)
  assert.equal((await call(h, token, 'POST', '/api/session', {
    location: { directory: tempRoot }, parentID: 'ses_parent',
  })).status, 501)

  const second = await call(h, token, 'POST', '/api/session', { location: { directory: tempRoot } })
  assert.equal(second.status, 200)
  const secondId = second.body.data.id
  assert.notEqual(secondId, 'ses_client_1')

  const roots = await call(h, token, 'GET', '/api/session?parentID=null&archived=false&order=desc&limit=50')
  assert.deepEqual(new Set(roots.body.data.map(session => session.id)), new Set(['ses_client_1', secondId]))
  assert.equal(roots.body.cursor.next, null)

  h.dsh.requireSession('ses_client_1').running = true
  const active = await call(h, token, 'GET', '/api/session/active')
  assert.deepEqual(active.body, { data: { ses_client_1: { type: 'running' } } })
  h.dsh.requireSession('ses_client_1').running = false

  const patched = await call(h, token, 'PATCH', '/api/session/ses_client_1', { title: 'Renamed', archived: true })
  assert.equal(patched.status, 204)
  assert.equal(patched.text, '')
  let single = await call(h, token, 'GET', '/api/session/ses_client_1')
  assert.equal(single.body.data.title, 'Renamed')
  assert.equal(typeof single.body.data.time.archived, 'number')
  assert.equal(h.dsh.calls.archive.at(-1), 'ses_client_1')

  const archivedList = await call(h, token, 'GET', '/api/session?parentID=null&archived=true&order=desc&limit=50')
  assert.ok(archivedList.body.data.some(session => session.id === 'ses_client_1'))
  const activeList = await call(h, token, 'GET', '/api/session?parentID=null&archived=false&order=desc&limit=50')
  assert.ok(!activeList.body.data.some(session => session.id === 'ses_client_1'))
  assert.ok(activeList.body.data.some(session => session.id === secondId))

  const unarchived = await call(h, token, 'PATCH', '/api/session/ses_client_1', { archived: false })
  assert.equal(unarchived.status, 204)
  single = await call(h, token, 'GET', '/api/session/ses_client_1')
  assert.equal(single.body.data.time.archived, undefined)
  assert.equal(h.dsh.calls.unarchive.at(-1), 'ses_client_1')

  const forked = await call(h, token, 'POST', '/api/session/ses_client_1/fork', {})
  assert.equal(forked.status, 200)
  const childId = forked.body.data.id
  assert.notEqual(childId, 'ses_client_1')
  assert.equal(forked.body.data.parentID, 'ses_client_1')
  assert.equal((await call(h, token, 'POST', '/api/session/ses_client_1/fork', { atSeq: 1 })).status, 501)

  const children = await call(h, token, 'GET', '/api/session?parentID=ses_client_1&archived=false&order=asc&limit=50')
  assert.ok(children.body.data.some(session => session.id === childId))
  const rootsWithChild = await call(h, token, 'GET', '/api/session?parentID=null&archived=false&order=desc&limit=50')
  assert.ok(!rootsWithChild.body.data.some(session => session.id === childId))
  assert.ok(rootsWithChild.body.data.some(session => session.id === 'ses_client_1'))

  const deleteOriginal = h.dsh.ctx.workspaceRegistry.deleteSession
  h.dsh.ctx.workspaceRegistry.deleteSession = async () => {
    const error = new Error('session is already owned by an active write handle')
    error.name = 'SessionAlreadyOwnedError'
    throw error
  }
  const liveDelete = await call(h, token, 'DELETE', '/api/session/ses_client_1')
  assert.equal(liveDelete.status, 409)
  assert.equal(liveDelete.body._tag, 'ConflictError')
  assert.equal((await call(h, token, 'GET', '/api/session/ses_client_1')).status, 200)
  h.dsh.ctx.workspaceRegistry.deleteSession = deleteOriginal

  const deleted = await call(h, token, 'DELETE', '/api/session/ses_client_1')
  assert.equal(deleted.status, 204)
  assert.equal((await call(h, token, 'GET', '/api/session/ses_client_1')).status, 404)
  assert.equal((await call(h, token, 'GET', `/api/session/${encodeURIComponent(childId)}`)).status, 404)
  assert.equal((await call(h, token, 'PATCH', '/api/session/missing', { title: 'x' })).status, 404)
})

test('prompt admission, selection, wait, view, interrupt, background, and unsupported actions', async t => {
  const h = await createHarness(t)
  const token = await h.pair()
  const created = await call(h, token, 'POST', '/api/session', {
    id: 'ses_ops', location: { directory: tempRoot },
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.data.agent, 'default')

  const agent = await call(h, token, 'POST', '/api/session/ses_ops/agent', { agent: 'plan' })
  assert.equal(agent.status, 204)
  assert.equal(h.dsh.calls.create.at(-1).agentPreset, 'plan')
  let session = await call(h, token, 'GET', '/api/session/ses_ops')
  assert.equal(session.body.data.agent, 'plan')
  const createCount = h.dsh.calls.create.length
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/agent', { agent: 'plan' })).status, 204)
  assert.equal(h.dsh.calls.create.length, createCount)

  const model = await call(h, token, 'POST', '/api/session/ses_ops/model', {
    model: { id: 'deepseek-chat', providerID: 'deepseek', variant: 'high' },
  })
  assert.equal(model.status, 204)
  assert.deepEqual(h.dsh.calls.selectModel.at(-1), {
    sessionId: 'ses_ops', provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high',
  })
  session = await call(h, token, 'GET', '/api/session/ses_ops')
  assert.deepEqual(session.body.data.model, { id: 'deepseek-chat', providerID: 'deepseek', variant: 'high' })
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/model', {
    model: { id: 'deepseek-chat' },
  })).status, 400)

  const prompt = await call(h, token, 'POST', '/api/session/ses_ops/prompt', {
    id: 'msg_client_1',
    text: 'Hello',
    files: [{ uri: 'data:image/png;base64,QUJD', name: 'pic.png' }],
    delivery: 'queue',
  })
  assert.equal(prompt.status, 200)
  assert.equal(prompt.body.data.id, 'msg_client_1')
  assert.equal(prompt.body.data.sessionID, 'ses_ops')
  assert.equal(prompt.body.data.type, 'user')
  assert.equal(prompt.body.data.delivery, 'queue')
  assert.equal(prompt.body.data.payload.text, 'Hello')
  assert.equal(h.dsh.calls.prompt.length, 1)
  assert.deepEqual(h.dsh.calls.prompt[0], {
    requestId: 'msg_client_1',
    sessionId: 'ses_ops',
    mode: 'queue',
    content: [
      { type: 'text', text: 'Hello' },
      { type: 'image', mediaType: 'image/png', data: 'QUJD', name: 'pic.png' },
    ],
  })

  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/prompt', {
    id: 'msg_client_1', text: 'Hello', delivery: 'queue',
  })).status, 200)
  assert.equal(h.dsh.calls.prompt.length, 1)
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/prompt', {
    id: 'msg_client_2', text: 'x', files: [{ uri: 'data:application/pdf;base64,QUJD' }],
  })).status, 400)
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/prompt', { id: 'm3' })).status, 400)
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/prompt', {
    id: 'm4', text: 'x', delivery: 'later',
  })).status, 400)
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/prompt', {
    id: 'm5', text: 'x', resume: false,
  })).status, 501)

  const waited = await call(h, token, 'POST', '/api/experimental/session/ses_ops/wait')
  assert.equal(waited.status, 204)
  assert.equal(waited.text, '')
  assert.equal(h.dsh.calls.wait.at(-1).timeoutMs, 20000)

  h.dsh.requireSession('ses_ops').running = true
  h.dsh.requireSession('ses_ops').waitResult = { reason: 'timeout', state: { running: true } }
  const timedOut = await call(h, token, 'POST', '/api/experimental/session/ses_ops/wait')
  assert.equal(timedOut.status, 408)
  assert.equal(timedOut.body._tag, 'WaitTimeoutError')
  h.dsh.requireSession('ses_ops').waitResult = null
  h.dsh.requireSession('ses_ops').running = false
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/wait')).status, 204)

  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/view', { idle: 1700000000000 })).status, 204)
  session = await call(h, token, 'GET', '/api/session/ses_ops')
  assert.equal(session.body.data.time.viewed, 1700000000000)
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/view', { idle: 1600000000000 })).status, 204)
  session = await call(h, token, 'GET', '/api/session/ses_ops')
  assert.equal(session.body.data.time.viewed, 1700000000000)

  h.dsh.requireSession('ses_ops').running = true
  const interrupted = await call(h, token, 'POST', '/api/session/ses_ops/interrupt?resume=true')
  assert.equal(interrupted.status, 200)
  assert.deepEqual(interrupted.body, { interrupted: true })
  assert.equal(h.dsh.calls.cancel.at(-1), 'ses_ops')
  h.dsh.requireSession('ses_ops').running = false
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/interrupt?resume=true')).body.interrupted, false)

  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/background')).status, 204)
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/agent', { agent: 'build' })).status, 409)
  assert.equal((await call(h, token, 'PATCH', '/api/session/ses_ops', { agent: 'build' })).status, 409)
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/fork', {})).status, 200)

  assert.equal((await call(h, token, 'GET', '/api/session/ses_ops/inbox')).status, 200)
  assert.equal((await call(h, token, 'PATCH', '/api/session/ses_ops/inbox/item_1', { delivery: 'steer' })).status, 501)
  assert.equal((await call(h, token, 'DELETE', '/api/session/ses_ops/inbox/item_1')).status, 501)
  assert.equal((await call(h, token, 'GET', '/api/session/ses_ops/permission')).status, 200)
  assert.equal((await call(h, token, 'GET', '/api/session/ses_ops/form')).status, 200)
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/permission', {})).status, 501)
  assert.equal((await call(h, token, 'POST', '/api/session/ses_ops/form', {})).status, 501)
  for (const action of ['command', 'compact', 'revert', 'move', 'generate']) {
    const response = await call(h, token, 'POST', `/api/session/ses_ops/${action}`, {})
    assert.equal(response.status, 501, action)
  }
  assert.equal((await call(h, token, 'GET', '/api/experimental/session/ses_ops/export')).status, 501)
})

test('durable history maps users, assistant parts, tools, tokens, attachments, idle markers, and pagination', async t => {
  const h = await createHarness(t)
  const token = await h.pair()
  const sid = 'ses_history'
  h.dsh.addSession({ sessionId: sid, blank: false, title: 'History', agentPreset: 'plan' })
  h.dsh.attachments.set('att_1', {
    data: 'QUJD',
    attachment: {
      attachmentId: 'att_1', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'img.png',
    },
  })

  const seqs = {}
  seqs.user = h.dsh.appendEvent(sid, 'user/message', {
    id: 'dsh_user_random', role: 'user',
    content: [
      { type: 'text', text: 'Look' },
      { type: 'image', attachment: { attachmentId: 'att_1', mediaType: 'image/png', bytes: 3, width: 1, height: 1, name: 'img.png' } },
    ],
    source: { kind: 'user', rpcId: 'msg_prompt_1' },
  }).seq
  const internalSeq = h.dsh.appendEvent(sid, 'user/message', {
    id: 'dsh_internal', role: 'user', content: [{ type: 'text', text: 'internal context' }],
    source: { kind: 'runtime-context' },
  }).seq
  seqs.assistant1 = h.dsh.appendEvent(sid, 'assistant/message', {
    turn: 1, step: 1,
    message: {
      id: 'dsh_assistant_random_1', role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Thinking' },
        { type: 'text', text: 'I will read.' },
        { type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"path":"a.txt"}' },
      ],
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
    },
    usage: { inputTokens: 10, outputTokens: 4, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1 },
  }).seq
  h.dsh.appendEvent(sid, 'tool/call', {
    turn: 1, step: 1, callId: 'call_1', name: 'read', arguments: '{"path":"a.txt"}',
  }, { surface: false })
  h.dsh.appendEvent(sid, 'tool/result', {
    turn: 1, step: 1,
    message: {
      role: 'tool', source: { kind: 'tool', callId: 'call_1' },
      content: [{ type: 'text', text: 'file body' }],
    },
    meta: { path: 'a.txt' },
  }, { surface: false })
  seqs.assistant2 = h.dsh.appendEvent(sid, 'assistant/message', {
    turn: 1, step: 2,
    message: {
      id: 'dsh_assistant_random_2', role: 'assistant',
      content: [{ type: 'text', text: 'Done' }],
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
    },
    usage: { inputTokens: 20, outputTokens: 2 },
  }).seq
  seqs.turn1End = h.dsh.appendEvent(sid, 'turn/end', { turn: 1, reason: { kind: 'completed' } }).seq
  seqs.user2 = h.dsh.appendEvent(sid, 'user/message', {
    id: 'dsh_user_2', role: 'user', content: [{ type: 'text', text: 'Break' }],
    source: { kind: 'user', rpcId: 'msg_prompt_2' },
  }).seq
  seqs.assistant3 = h.dsh.appendEvent(sid, 'assistant/message', {
    turn: 2, step: 1,
    message: {
      id: 'dsh_assistant_random_3', role: 'assistant',
      content: [{ type: 'text', text: 'Partial' }],
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
    },
  }).seq
  seqs.turn2End = h.dsh.appendEvent(sid, 'turn/end', {
    turn: 2, reason: { kind: 'error', error: { message: 'Boom', code: 'E_TEST' } },
  }).seq
  h.dsh.setSurface(sid, [
    seqs.user, internalSeq, seqs.user2, seqs.assistant1, seqs.assistant2, seqs.assistant3,
    seqs.turn1End, seqs.turn2End,
  ])

  const listed = await call(h, token, 'GET', `/api/session/${sid}/message?order=asc&limit=50`)
  assert.equal(listed.status, 200)
  assert.equal(listed.body.data.length, 7)
  assert.deepEqual(listed.body.data.map(message => message.type), [
    'user', 'assistant', 'assistant', 'idle', 'user', 'assistant', 'idle',
  ])
  const [user1, assistant1, assistant2, idle1, user2, assistant3, idle2] = listed.body.data
  assert.equal(user1.id, 'msg_prompt_1')
  assert.equal(user1.text, 'Look')
  assert.equal(user1.files.length, 1)
  assert.equal(user1.files[0].data, 'QUJD')
  assert.equal(user1.files[0].mime, 'image/png')
  assert.equal(user1.files[0].name, 'img.png')
  assert.equal(h.dsh.calls.attachment.at(-1).attachment.attachmentId, 'att_1')

  assert.equal(assistant1.id, assistantMessageId(sid, 1, 1, 0))
  assert.equal(assistant1.agent, 'plan')
  assert.deepEqual(assistant1.model, { id: 'deepseek-chat', providerID: 'deepseek' })
  assert.deepEqual(assistant1.tokens, { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 1 } })
  assert.deepEqual(assistant1.content.map(part => part.type), ['reasoning', 'text', 'tool'])
  assert.equal(assistant1.content[0].text, 'Thinking')
  assert.equal(assistant1.content[1].text, 'I will read.')
  const tool = assistant1.content[2]
  assert.equal(tool.id, 'call_1')
  assert.equal(tool.name, 'read')
  assert.equal(tool.state.status, 'completed')
  assert.deepEqual(tool.state.input, { path: 'a.txt' })
  assert.deepEqual(tool.state.content, [{ type: 'text', text: 'file body' }])
  assert.deepEqual(tool.state.metadata, { path: 'a.txt' })
  assert.equal(typeof tool.time.created, 'number')
  assert.equal(typeof tool.time.completed, 'number')

  assert.equal(assistant2.id, assistantMessageId(sid, 1, 2, 0))
  assert.deepEqual(assistant2.tokens, { input: 20, output: 2, reasoning: 0, cache: { read: 0, write: 0 } })
  assert.equal(idle1.outcome, 'succeeded')
  assert.equal(user2.id, 'msg_prompt_2')
  assert.equal(assistant3.id, assistantMessageId(sid, 2, 1, 0))
  assert.equal(idle2.outcome, 'failed')
  assert.deepEqual(idle2.error, { message: 'Boom', type: 'E_TEST' })
  assert.ok(!listed.body.data.some(message => message.id === 'dsh_internal'))

  const desc1 = await call(h, token, 'GET', `/api/session/${sid}/message?order=desc&limit=3`)
  assert.deepEqual(desc1.body.data.map(message => message.id), [idle2.id, assistant3.id, user2.id])
  assert.equal(desc1.body.cursor.previous, null)
  assert.equal(typeof desc1.body.cursor.next, 'string')
  const desc2 = await call(h, token, 'GET', `/api/session/${sid}/message?limit=3&cursor=${encodeURIComponent(desc1.body.cursor.next)}`)
  assert.deepEqual(desc2.body.data.map(message => message.id), [idle1.id, assistant2.id, assistant1.id])
  assert.equal(typeof desc2.body.cursor.previous, 'string')
  assert.equal(typeof desc2.body.cursor.next, 'string')
  const desc3 = await call(h, token, 'GET', `/api/session/${sid}/message?limit=3&cursor=${encodeURIComponent(desc2.body.cursor.next)}`)
  assert.deepEqual(desc3.body.data.map(message => message.id), [user1.id])
  assert.equal(desc3.body.cursor.next, null)
  assert.equal((await call(h, token, 'GET', `/api/session/${sid}/message?order=desc&cursor=${encodeURIComponent(desc1.body.cursor.next)}`)).status, 400)
  assert.equal((await call(h, token, 'GET', `/api/session/${sid}/message?order=desc&cursor=${encodeURIComponent(desc1.body.cursor.next)}`)).body._tag, 'InvalidCursorError')
  assert.equal((await call(h, token, 'GET', `/api/session/${sid}/message?cursor=garbage`)).status, 400)

  const assistantsOnly = await call(h, token, 'GET', `/api/session/${sid}/message?type=assistant&order=asc&limit=50`)
  assert.equal(assistantsOnly.body.data.length, 3)
  assert.equal((await call(h, token, 'GET', `/api/session/${sid}/message?type=unknown&order=asc`)).status, 400)
  const point = await call(h, token, 'GET', `/api/session/${sid}/message/${assistant1.id}`)
  assert.equal(point.status, 200)
  assert.deepEqual(point.body.data, assistant1)
  assert.equal((await call(h, token, 'GET', `/api/session/${sid}/message/msg_missing`)).status, 404)
  assert.equal((await call(h, token, 'GET', `/api/session/${sid}/message/msg_missing`)).body._tag, 'MessageNotFoundError')
})

test('SSE live text, reasoning, tool input, durable reconciliation, replay, and execution events', async t => {
  const h = await createHarness(t)
  const token = await h.pair()
  const sid = 'ses_live'
  h.dsh.addSession({ sessionId: sid, blank: false, title: 'Live', agentPreset: 'build' })
  const stream = await h.openStream(token)
  assert.match(stream.response.headers.get('content-type') ?? '', /^text\/event-stream/)
  assert.match(stream.response.headers.get('cache-control') ?? '', /no-cache, no-transform/)
  assert.equal(stream.response.headers.get('x-accel-buffering'), 'no')
  await stream.waitType('server.connected')
  const connected = stream.events.find(event => event.type === 'server.connected')
  assert.match(connected.id, /^evt_/)
  assert.deepEqual(connected.data, {})

  h.emit(sid, 'turn/start', { turn: 1 })
  await stream.waitType('session.execution.started')

  const attemptId = `${sid}:1`
  let revision = 1
  const live = (agentId, frame) => h.bridge.onAssistantStream({ id: agentId }, frame)
  live(sid, { type: 'start', attemptId, revision, turn: 1, step: 1 })
  await stream.waitType('session.step.started')
  const liveMessageId = assistantMessageId(sid, 1, 1, 0)
  const started = stream.events.find(event => event.type === 'session.step.started')
  assert.equal(started.data.assistantMessageID, liveMessageId)

  const chunk = (frameIndex, body) => {
    live(sid, {
      type: 'chunk', attemptId, revision: ++revision, index: frameIndex, time: Date.now(), chunk: body,
    })
  }
  chunk(0, { type: 'reasoning-delta', index: 0, text: 'Think ' })
  chunk(1, { type: 'reasoning-delta', index: 0, text: 'more' })
  chunk(2, { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Think more' } })
  chunk(3, { type: 'text-delta', index: 1, text: 'Hel' })
  chunk(4, { type: 'text-delta', index: 1, text: 'lo' })
  chunk(5, { type: 'tool-call-delta', index: 2, id: 'call_x', name: 'grep', argumentsDelta: '{"q":' })
  chunk(6, { type: 'tool-call-delta', index: 2, id: 'call_x', argumentsDelta: '"x"}' })
  chunk(7, { type: 'block-end', index: 1, block: { type: 'text', text: 'Hello' } })
  chunk(8, { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'call_x', name: 'grep', arguments: '{"q":"x"}' } })
  await stream.waitType('session.tool.called')

  const ofType = type => stream.events.filter(event => event.type === type)
  assert.equal(ofType('session.step.started').length, 1)
  assert.equal(ofType('session.reasoning.started').length, 1)
  assert.equal(ofType('session.reasoning.started')[0].data.ordinal, 0)
  assert.equal(ofType('session.reasoning.started')[0].data.assistantMessageID, liveMessageId)
  assert.deepEqual(ofType('session.reasoning.delta').map(event => event.data.delta), ['Think ', 'more'])
  assert.equal(ofType('session.reasoning.ended').length, 1)
  assert.equal(ofType('session.reasoning.ended')[0].data.text, 'Think more')
  assert.equal(ofType('session.text.started').length, 1)
  assert.equal(ofType('session.text.started')[0].data.ordinal, 0)
  assert.equal(ofType('session.text.started')[0].data.assistantMessageID, liveMessageId)
  assert.deepEqual(ofType('session.text.delta').map(event => event.data.delta), ['Hel', 'lo'])
  assert.equal(ofType('session.text.ended')[0].data.text, 'Hello')
  assert.equal(ofType('session.tool.input.started').length, 1)
  assert.equal(ofType('session.tool.input.started')[0].data.id, 'call_x')
  assert.equal(ofType('session.tool.input.started')[0].data.name, 'grep')
  assert.deepEqual(ofType('session.tool.input.delta').map(event => event.data.delta), ['{"q":', '"x"}'])
  assert.equal(ofType('session.tool.input.ended')[0].data.text, '{"q":"x"}')
  assert.equal(ofType('session.tool.called').length, 1)
  assert.deepEqual(ofType('session.tool.called')[0].data.input, { q: 'x' })
  for (const event of stream.events) {
    assert.match(event.id, /^evt_/)
    assert.equal(typeof event.type, 'string')
    assert.equal(typeof event.data, 'object')
  }

  const replay = await h.openStream(token)
  await replay.waitType('session.execution.started')
  await replay.waitType('session.tool.called')
  const replayedText = await replay.waitType('session.text.ended')
  assert.equal(replayedText[0].data.text, 'Hello')
  assert.equal(replayedText[0].data.assistantMessageID, liveMessageId)
  assert.equal(replay.events.filter(event => event.type === 'session.text.started').length, 1)
  assert.equal(replay.events.filter(event => event.type === 'session.tool.input.started').length, 1)
  await replay.close()

  h.emit(sid, 'user/message', {
    id: 'dsh_user_live', role: 'user', content: [{ type: 'text', text: 'Hi' }],
    source: { kind: 'user', rpcId: 'msg_live_user' },
  })
  h.emit(sid, 'assistant/message', {
    turn: 1, step: 1,
    message: {
      id: 'dsh_assistant_live', role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Think more' },
        { type: 'text', text: 'Hello' },
        { type: 'tool-call', id: 'call_x', name: 'grep', arguments: '{"q":"x"}' },
      ],
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
    },
    usage: { inputTokens: 5, outputTokens: 3 },
  })
  await stream.waitType('session.message.content.updated', 2)
  live(sid, { type: 'end', attemptId, revision: ++revision, index: 9, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 3 } })
  await stream.waitType('session.step.ended')
  h.emit(sid, 'tool/result', {
    turn: 1, step: 1,
    message: {
      role: 'tool', source: { kind: 'tool', callId: 'call_x' },
      content: [{ type: 'text', text: 'match' }],
    },
  })
  h.emit(sid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await stream.waitType('session.idle')

  const types = stream.events.map(event => event.type)
  const at = type => types.indexOf(type)
  assert.ok(at('session.step.started') < at('session.text.started'))
  assert.ok(at('session.tool.called') < at('session.step.ended'))
  assert.ok(at('session.execution.started') < at('session.step.started'))
  assert.ok(at('session.step.ended') < at('session.execution.succeeded'))
  assert.ok(at('session.execution.succeeded') < at('session.idle'))
  assert.equal(stream.events.filter(event => event.type === 'session.step.ended').length, 1)
  assert.equal(stream.events.filter(event => event.type === 'session.step.failed').length, 0)
  assert.equal(stream.events.filter(event => event.type === 'session.execution.succeeded').length, 1)
  assert.equal(stream.events.filter(event => event.type === 'session.execution.failed').length, 0)
  assert.ok(stream.events.filter(event => event.type === 'session.message.content.updated').length >= 4)

  const history = await call(h, token, 'GET', `/api/session/${sid}/message?order=asc&limit=50`)
  assert.equal(history.status, 200)
  assert.deepEqual(history.body.data.map(message => message.type), ['user', 'assistant', 'idle'])
  assert.equal(history.body.data[0].id, 'msg_live_user')
  assert.equal(history.body.data[1].id, liveMessageId)
  assert.equal(history.body.data[1].content.find(part => part.type === 'text').text, 'Hello')
  const historyTool = history.body.data[1].content.find(part => part.type === 'tool')
  assert.equal(historyTool.id, 'call_x')
  assert.equal(historyTool.state.status, 'completed')
  assert.deepEqual(historyTool.state.content, [{ type: 'text', text: 'match' }])
  assert.equal(history.body.data[2].outcome, 'succeeded')
})

test('SSE supports type filters and heartbeat comments', async t => {
  const h = await createHarness(t)
  const token = await h.pair()
  const stream = await h.openStream(token, '?types=session.idle&types=session.text.delta')
  await stream.waitType('server.connected')
  await stream.waitFor(() => stream.comments.length > 0, 1, 3500)
  assert.ok(stream.comments.some(comment => comment.includes('heartbeat')))
  h.bridge.publish('session.renamed', { sessionID: 'ses_filtered', title: 'Filtered' })
  h.bridge.publish('session.text.delta', { sessionID: 'ses_filtered', assistantMessageID: 'msg_x', ordinal: 0, delta: 'x' })
  h.bridge.publish('session.idle', { sessionID: 'ses_filtered' })
  await stream.waitType('session.idle')
  assert.equal(stream.events.filter(event => event.type === 'session.renamed').length, 0)
  await stream.waitType('session.text.delta')
  assert.deepEqual(stream.events.map(event => event.type), ['server.connected', 'session.text.delta', 'session.idle'])
  assert.equal(stream.readError, null)
})
