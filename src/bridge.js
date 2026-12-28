/**
 * OpenCode Mobile V2 bridge for DeepSeek Harness.
 *
 * One loopback-only pairing page issues one-time codes. The API listener
 * speaks the OpenCode V2 REST/SSE contract backed by DSH sessions, and keeps
 * device tokens only in memory. Request bodies and message contents are never
 * logged.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import {
  isLoopbackOrigin,
  normalizeOrigin,
  renderPairingPage,
} from './pairing.js'
import {
  OPENCODE_VERSION,
  agentPresetOf,
  assistantMessageId,
  located,
  mapActiveSessions,
  mapAgentPresets,
  mapHistory,
  mapModelCatalog,
  mapProject,
  mapSessionPayload,
  messageTime,
  modelSelectionOf,
  normalizeDirectory,
  projectIdFor,
  titleOf,
} from './wire.js'

export const DEFAULT_CONFIG = Object.freeze({
  host: '0.0.0.0',
  port: 4096,
  adminPort: 4196,
  publicUrl: '',
  advertiseUrls: [],
  name: 'DSH OpenCode bridge',
  defaultDirectory: '',
  pairingTtlSeconds: 300,
  tokenTtlDays: 365,
  maxBodyBytes: 64 * 1024 * 1024,
  pollIntervalMs: 2000,
  heartbeatMs: 10000,
})

const MAX_PAIR_CODES = 1000
const MAX_TOKENS = 2000
const MAX_SSE_QUEUE_EVENTS = 4096
const MAX_SSE_QUEUE_BYTES = 4 * 1024 * 1024
const MESSAGE_TYPES = new Set([
  'agent-switched', 'model-switched', 'location-switched', 'user', 'synthetic',
  'system', 'skill', 'shell', 'assistant', 'compaction', 'idle',
])

function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

export function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const nameRaw = typeof source.name === 'string' && source.name.trim().length > 0
    ? source.name.trim()
    : DEFAULT_CONFIG.name
  const name = nameRaw.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 64)
  const advertiseUrls = []
  if (Array.isArray(source.advertiseUrls)) {
    for (const item of source.advertiseUrls) {
      const origin = normalizeOrigin(item)
      if (origin && !advertiseUrls.includes(origin)) advertiseUrls.push(origin)
    }
  }

  return {
    host: typeof source.host === 'string' && source.host.trim().length > 0 ? source.host.trim() : DEFAULT_CONFIG.host,
    port: source.port === undefined ? DEFAULT_CONFIG.port : clampInt(source.port, DEFAULT_CONFIG.port, 0, 65535),
    adminPort: source.adminPort === undefined
      ? DEFAULT_CONFIG.adminPort
      : clampInt(source.adminPort, DEFAULT_CONFIG.adminPort, 0, 65535),
    publicUrl: normalizeOrigin(source.publicUrl) ?? '',
    advertiseUrls,
    name,
    defaultDirectory: typeof source.defaultDirectory === 'string' ? source.defaultDirectory.trim() : '',
    pairingTtlSeconds: clampInt(source.pairingTtlSeconds, DEFAULT_CONFIG.pairingTtlSeconds, 30, 3600),
    tokenTtlDays: clampInt(source.tokenTtlDays, DEFAULT_CONFIG.tokenTtlDays, 1, 3650),
    maxBodyBytes: clampInt(source.maxBodyBytes, DEFAULT_CONFIG.maxBodyBytes, 1024 * 1024, 256 * 1024 * 1024),
    pollIntervalMs: clampInt(source.pollIntervalMs, DEFAULT_CONFIG.pollIntervalMs, 500, 60000),
    heartbeatMs: clampInt(source.heartbeatMs, DEFAULT_CONFIG.heartbeatMs, 2000, 30000),
  }
}

class HttpError extends Error {
  constructor(status, tag, message, options = {}) {
    super(message)
    this.status = status
    this.tag = tag
    this.headers = options.headers ?? undefined
  }
}

function errorCodeOf(error) {
  return String(error?.code ?? error?.tag ?? error?.name ?? 'Error')
}

function mapThrown(error) {
  if (error instanceof HttpError) {
    return { status: error.status, tag: error.tag, message: error.message, headers: error.headers }
  }
  const code = String(error?.code ?? '')
  const raw = typeof error?.message === 'string' ? error.message.slice(0, 500) : ''
  const status = Number(error?.status)
  if (/not[-_/ ]?found|missing|no-such/i.test(code)) {
    return { status: 404, tag: 'NotFoundError', message: raw || 'Not found' }
  }
  if (/bad[-_/ ]?request|invalid|validation|malformed|unsupported.*(field|param)/i.test(code)) {
    return { status: 400, tag: 'InvalidRequestError', message: raw || 'Invalid request' }
  }
  if (/conflict|locked|already|archive|not[-_/ ]?blank|busy|started/i.test(code)) {
    return { status: 409, tag: 'ConflictError', message: raw || 'Conflict' }
  }
  if (/not[-_/ ]?implemented|unsupported/i.test(code)) {
    return { status: 501, tag: 'NotImplementedError', message: raw || 'Not implemented' }
  }
  if (Number.isFinite(status) && status >= 400 && status < 500) {
    return { status, tag: status === 404 ? 'NotFoundError' : 'InvalidRequestError', message: raw || 'Request rejected' }
  }
  return { status: 500, tag: 'InternalError', message: 'Bridge request failed' }
}

function sendJson(res, status, payload, headers = {}) {
  if (res.writableEnded || res.destroyed) return
  if (res.headersSent) {
    res.end()
    return
  }
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  res.end(body)
}

function sendEmpty(res, status = 204, headers = {}) {
  if (res.writableEnded || res.destroyed) return
  if (res.headersSent) {
    res.end()
    return
  }
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers })
  res.end()
}

function sendApiError(res, status, tag, message, headers = {}) {
  sendJson(res, status, { _tag: tag, message }, headers)
}

function methodNotAllowed(methods) {
  return new HttpError(405, 'MethodNotAllowedError', 'Method not allowed', {
    headers: { Allow: methods.join(', ') },
  })
}

function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  const value = address.toLowerCase()
  return value === '::1' || value === '127.0.0.1' || value.startsWith('127.') || value === '::ffff:127.0.0.1'
}

function isDirectory(directory) {
  try {
    return fs.statSync(directory).isDirectory()
  } catch {
    return false
  }
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume()
      reject(new HttpError(413, 'PayloadTooLargeError', 'Request body is too large'))
      return
    }
    const chunks = []
    let size = 0
    let done = false
    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
    }
    const fail = error => {
      if (done) return
      done = true
      cleanup()
      reject(error)
    }
    const onData = chunk => {
      size += chunk.length
      if (size > maxBytes) {
        req.resume()
        fail(new HttpError(413, 'PayloadTooLargeError', 'Request body is too large'))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      if (done) return
      done = true
      cleanup()
      resolve(Buffer.concat(chunks))
    }
    const onError = error => {
      fail(new HttpError(400, 'BadRequestError', 'Request body could not be read'))
      void error
    }
    const onAborted = () => {
      fail(new HttpError(400, 'BadRequestError', 'Request aborted'))
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })
}

async function readJsonBody(req, maxBytes) {
  const raw = (await readRawBody(req, maxBytes)).toString('utf8').replace(/^\uFEFF/, '')
  if (raw.trim().length === 0) return {}
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    throw new HttpError(400, 'InvalidRequestError', 'Invalid JSON body')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'InvalidRequestError', 'JSON body must be an object')
  }
  return value
}

function safeDecodeSegment(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new HttpError(400, 'InvalidRequestError', 'Invalid URL encoding')
  }
}

function parseLimit(params, fallback, max = 500) {
  const raw = params.get('limit')
  if (raw === null) return fallback
  if (!/^\d+$/.test(raw)) throw new HttpError(400, 'InvalidRequestError', 'limit must be a positive integer')
  const limit = Number(raw)
  if (!Number.isFinite(limit) || limit <= 0) throw new HttpError(400, 'InvalidRequestError', 'limit must be a positive integer')
  if (limit > max) throw new HttpError(400, 'InvalidRequestError', `limit must not exceed ${max}`)
  return limit
}

function parseOrder(params, fallback = 'desc') {
  const raw = params.get('order')
  if (raw === null) return fallback
  if (raw !== 'asc' && raw !== 'desc') throw new HttpError(400, 'InvalidRequestError', 'order must be asc or desc')
  return raw
}

function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeCursor(value) {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) throw new Error('bad cursor')
    return parsed
  } catch {
    throw new HttpError(400, 'InvalidCursorError', 'Invalid cursor')
  }
}

function makeLogger(ctx) {
  const prefix = '[opencode-mobile-bridge]'
  let logger = null
  try {
    if (typeof ctx?.logger === 'function') logger = ctx.logger('opencode-mobile-bridge')
  } catch {
    logger = null
  }
  const emit = (level, fallback, ...args) => {
    if (logger && typeof logger[level] === 'function') logger[level](...args)
    else console[fallback](prefix, ...args)
  }
  return {
    info: (...args) => emit('info', 'log', ...args),
    warn: (...args) => emit('warn', 'warn', ...args),
    error: (...args) => emit('error', 'error', ...args),
  }
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

function closeServer(server) {
  if (!server) return Promise.resolve()
  return new Promise(resolve => {
    if (!server.listening) {
      try { server.close() } catch { /* already closed */ }
      resolve()
      return
    }
    try {
      server.close(() => resolve())
      server.closeAllConnections?.()
    } catch {
      resolve()
    }
  })
}

function socketHostForUrl(host) {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`
  return host
}

function qrOrigin(host, port) {
  return `http://${socketHostForUrl(host)}:${port}`
}

function sseFrame(envelope) {
  return `data: ${JSON.stringify(envelope)}\n\n`
}

function eventEnvelope(type, data) {
  return { id: `evt_${randomUUID()}`, type, data }
}

function stepOrdinalKey(sessionId, turn, step) {
  return `${sessionId}\0${turn}\0${step}`
}

export class OpenCodeBridge {
  constructor(ctx, rawConfig = {}) {
    this.ctx = ctx
    this.config = normalizeConfig(rawConfig)
    this.log = makeLogger(ctx)
    this.tokens = new Map()
    this.pairCodes = new Map()
    this.clients = new Set()
    this.liveBySession = new Map()
    this.liveOrdinals = new Map()
    this.viewed = new Map()
    this.archivedAt = new Map()
    this.sessionAliases = new Map()
    this.promptInflight = new Map()
    this.promptDone = new Map()
    this.pollTimer = null
    this.pollSnapshot = null
    this.pollInFlight = null
    this.apiServer = null
    this.adminServer = null
    this.abortController = null
    this.started = false
    this.starting = false
    this.stopping = false
    this.stopPromise = null
  }

  async start() {
    if (this.started) return
    if (this.starting) return
    this.starting = true
    this.stopping = false
    this.abortController = new AbortController()
    this.apiServer = this.createApiServer()
    this.adminServer = this.createAdminServer()
    try {
      await listen(this.apiServer, this.config.port, this.config.host)
      if (this.stopping) return
      await listen(this.adminServer, this.config.adminPort, '127.0.0.1')
      if (this.stopping) return
      this.started = true
      this.starting = false
      this.log.info(
        `API http://${socketHostForUrl(this.config.host)}:${this.apiPort()}; pairing http://127.0.0.1:${this.adminPort()}/pairing`,
      )
    } catch (error) {
      this.starting = false
      await Promise.all([closeServer(this.apiServer), closeServer(this.adminServer)])
      this.apiServer = null
      this.adminServer = null
      throw error
    }
  }

  stop() {
    if (this.stopPromise) return this.stopPromise
    this.stopping = true
    this.started = false
    this.starting = false
    this.abortController?.abort()
    this.clearPolling()
    for (const client of [...this.clients]) this.removeClient(client, true)
    this.promptInflight.clear()
    this.promptDone.clear()
    this.tokens.clear()
    this.pairCodes.clear()
    this.stopPromise = (async () => {
      await Promise.all([closeServer(this.apiServer), closeServer(this.adminServer)])
      this.apiServer = null
      this.adminServer = null
    })()
    return this.stopPromise
  }

  apiPort() {
    return this.apiServer?.address()?.port ?? this.config.port
  }

  adminPort() {
    return this.adminServer?.address()?.port ?? this.config.adminPort
  }

  lifecycleSignal(timeoutMs) {
    const signals = [this.abortController.signal]
    if (timeoutMs) signals.push(AbortSignal.timeout(timeoutMs))
    return AbortSignal.any(signals)
  }

  // ---------------------------------------------------------------------------
  // Servers and routing

  createApiServer() {
    const server = http.createServer((req, res) => {
      this.handleApi(req, res).catch(error => this.finishRequestError(res, error))
    })
    server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    })
    return server
  }

  createAdminServer() {
    const server = http.createServer((req, res) => {
      this.handleAdmin(req, res).catch(error => this.finishRequestError(res, error))
    })
    server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    })
    return server
  }

  finishRequestError(res, error) {
    if (res.headersSent) {
      if (!res.writableEnded) res.end()
      return
    }
    const mapped = mapThrown(error)
    if (mapped.status >= 500 && mapped.status !== 501) this.log.error(`request failed: ${errorCodeOf(error)}`)
    sendApiError(res, mapped.status, mapped.tag, mapped.message, mapped.headers ?? {})
  }

  parseRequestUrl(req) {
    try {
      return new URL(req.url ?? '/', 'http://localhost')
    } catch {
      throw new HttpError(400, 'InvalidRequestError', 'Invalid request URL')
    }
  }

  segmentsOf(url) {
    return url.pathname.split('/').filter(part => part.length > 0).map(safeDecodeSegment)
  }

  async handleApi(req, res) {
    const url = this.parseRequestUrl(req)
    const segments = this.segmentsOf(url)

    if (segments[0] === 'auth' && segments[1] === 'connect') {
      if (segments.length !== 3) {
        sendApiError(res, 404, 'NotFoundError', 'Not found')
        return
      }
      if (req.method !== 'GET') {
        const error = methodNotAllowed(['GET'])
        sendApiError(res, error.status, error.tag, error.message, error.headers)
        return
      }
      this.handleConnect(req, res, segments[2])
      return
    }

    if (segments[0] === 'api') {
      if (!this.authorize(req)) {
        sendApiError(res, 401, 'UnauthorizedError', 'Authentication required', {
          'WWW-Authenticate': 'Basic realm="OpenCode"',
        })
        return
      }
      await this.dispatchApi(req, res, url, segments)
      return
    }

    sendApiError(res, 404, 'NotFoundError', 'Not found')
  }

  async dispatchApi(req, res, url, segments) {
    const group = segments[1]

    if (group === 'info' && segments.length === 2) {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      sendJson(res, 200, this.buildInfo())
      return
    }
    if (group === 'event' && segments.length === 2) {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      this.handleEventStream(req, res, url)
      return
    }
    if (group === 'location' && segments.length === 2) {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      await this.handleLocation(req, res, url)
      return
    }
    if (group === 'project' && segments.length === 2) {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      sendJson(res, 200, await this.listProjects())
      return
    }
    if (group === 'session') {
      await this.dispatchSession(req, res, url, segments)
      return
    }
    if (group === 'experimental') {
      await this.dispatchExperimental(req, res, url, segments)
      return
    }
    if (group === 'agent') {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      const directory = await this.catalogDirectory(url)
      const agents = mapAgentPresets(await this.ctx.agentPresets.remoteExportList())
      if (segments.length === 2) {
        sendJson(res, 200, located(directory, agents))
      } else if (segments.length === 3) {
        const agent = agents.find(item => item.id === segments[2])
        if (!agent) throw new HttpError(404, 'AgentNotFoundError', 'Agent not found')
        sendJson(res, 200, located(directory, agent))
      } else {
        throw new HttpError(404, 'NotFoundError', 'Not found')
      }
      return
    }
    if (group === 'model') {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      await this.handleModel(req, res, url, segments)
      return
    }
    if (group === 'provider') {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      await this.handleProvider(req, res, url, segments)
      return
    }
    if (group === 'config') {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      if (segments.length === 3 && segments[2] === 'shell') {
        sendJson(res, 200, [])
        return
      }
      if (segments.length !== 2) throw new HttpError(404, 'NotFoundError', 'Not found')
      const catalog = mapModelCatalog(await this.ctx.modelController.catalog())
      sendJson(res, 200, catalog.config)
      return
    }
    if (group === 'command' || group === 'skill' || group === 'form' || group === 'plugin' || group === 'shell') {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      if (segments.length !== 2) throw new HttpError(404, 'NotFoundError', 'Not found')
      sendJson(res, 200, located(await this.catalogDirectory(url), []))
      return
    }
    if (group === 'permission' && segments.length === 3 && segments[2] === 'request') {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      sendJson(res, 200, located(await this.catalogDirectory(url), []))
      return
    }
    if (group === 'integration' && segments.length === 2) {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      sendJson(res, 200, { data: [] })
      return
    }

    throw new HttpError(404, 'NotFoundError', 'Not found')
  }

  async dispatchExperimental(req, res, url, segments) {
    if (segments[2] === 'job' && segments.length === 3) {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      sendJson(res, 200, { data: [] })
      return
    }
    if (segments[2] === 'session' && segments.length === 5 && segments[4] === 'wait') {
      if (req.method !== 'POST') throw methodNotAllowed(['POST'])
      await this.handleWait(req, res, url, segments[3])
      return
    }
    if (segments[2] === 'session' && segments.length === 5 && segments[4] === 'export') {
      throw new HttpError(501, 'NotImplementedError', 'Session export is not supported by the DSH bridge')
    }
    throw new HttpError(404, 'NotFoundError', 'Not found')
  }

  async dispatchSession(req, res, url, segments) {
    if (segments.length === 2) {
      if (req.method === 'GET') {
        await this.handleSessionList(req, res, url)
        return
      }
      if (req.method === 'POST') {
        await this.handleSessionCreate(req, res)
        return
      }
      throw methodNotAllowed(['GET', 'POST'])
    }

    const sessionId = segments[2]
    if (segments.length === 3 && sessionId === 'active') {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      const items = await this.listSessionSummaries()
      sendJson(res, 200, mapActiveSessions(items))
      return
    }
    if (segments.length === 3) {
      if (req.method === 'GET') {
        await this.handleSessionGet(req, res, sessionId)
        return
      }
      if (req.method === 'PATCH') {
        await this.handleSessionPatch(req, res, sessionId)
        return
      }
      if (req.method === 'DELETE') {
        await this.handleSessionDelete(req, res, sessionId)
        return
      }
      throw methodNotAllowed(['GET', 'PATCH', 'DELETE'])
    }

    const action = segments[3]
    if (action === 'message') {
      if (req.method !== 'GET') throw methodNotAllowed(['GET'])
      if (segments.length === 4) await this.handleMessageList(req, res, url, sessionId)
      else if (segments.length === 5) await this.handleMessageGet(req, res, sessionId, segments[4])
      else throw new HttpError(404, 'NotFoundError', 'Not found')
      return
    }
    if (action === 'prompt' && segments.length === 4) {
      if (req.method !== 'POST') throw methodNotAllowed(['POST'])
      await this.handlePrompt(req, res, sessionId)
      return
    }
    if (action === 'interrupt' && segments.length === 4) {
      if (req.method !== 'POST') throw methodNotAllowed(['POST'])
      await this.handleInterrupt(req, res, sessionId)
      return
    }
    if (action === 'agent' && segments.length === 4) {
      if (req.method !== 'POST') throw methodNotAllowed(['POST'])
      await this.handleAgentSelect(req, res, sessionId)
      return
    }
    if (action === 'model' && segments.length === 4) {
      if (req.method !== 'POST') throw methodNotAllowed(['POST'])
      await this.handleModelSelect(req, res, sessionId)
      return
    }
    if (action === 'fork' && segments.length === 4) {
      if (req.method !== 'POST') throw methodNotAllowed(['POST'])
      await this.handleFork(req, res, sessionId)
      return
    }
    if ((action === 'view' || action === 'viewed') && segments.length === 4) {
      if (req.method !== 'POST') throw methodNotAllowed(['POST'])
      await this.handleView(req, res, sessionId)
      return
    }
    if (action === 'background' && segments.length === 4) {
      if (req.method !== 'POST') throw methodNotAllowed(['POST'])
      req.resume()
      await this.findSummary(sessionId)
      sendEmpty(res, 204)
      return
    }
    if (action === 'inbox') {
      if (segments.length === 4) {
        if (req.method !== 'GET') throw methodNotAllowed(['GET'])
        await this.findSummary(sessionId)
        sendJson(res, 200, { data: [] })
        return
      }
      if (segments.length === 5) {
        if (req.method === 'DELETE' || req.method === 'PATCH') {
          throw new HttpError(501, 'NotImplementedError', 'Editing queued prompts is not supported by the DSH bridge')
        }
        throw methodNotAllowed(['DELETE', 'PATCH'])
      }
    }
    if ((action === 'permission' || action === 'form') && segments.length === 4) {
      if (req.method === 'GET') {
        await this.findSummary(sessionId)
        sendJson(res, 200, { data: [] })
        return
      }
      throw new HttpError(501, 'NotImplementedError', 'Permissions and forms are not supported by the DSH bridge')
    }
    if (action === 'wait' && segments.length === 4) {
      if (req.method !== 'POST') throw methodNotAllowed(['POST'])
      await this.handleWait(req, res, url, sessionId)
      return
    }
    if (['command', 'compact', 'revert', 'move', 'generate'].includes(action)) {
      throw new HttpError(501, 'NotImplementedError', `Session action "${action}" is not supported by the DSH bridge`)
    }

    throw new HttpError(404, 'NotFoundError', 'Not found')
  }

  // ---------------------------------------------------------------------------
  // Pairing and authentication

  isAdminRequestAllowed(req) {
    if (!isLoopbackAddress(req.socket.remoteAddress)) return false
    const host = String(req.headers.host ?? '').toLowerCase()
    const port = this.adminPort()
    const allowed = new Set([
      `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`,
      '127.0.0.1', 'localhost', '[::1]',
    ])
    return allowed.has(host)
  }

  async handleAdmin(req, res) {
    if (!this.isAdminRequestAllowed(req)) {
      sendApiError(res, 403, 'ForbiddenError', 'Pairing page is available only on loopback')
      return
    }
    const url = this.parseRequestUrl(req)
    if (req.method !== 'GET') {
      const error = methodNotAllowed(['GET'])
      sendApiError(res, error.status, error.tag, error.message, error.headers)
      return
    }
    if (url.pathname === '/' || url.pathname === '') {
      res.writeHead(302, { Location: '/pairing', 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    if (url.pathname !== '/pairing' && url.pathname !== '/pairing/') {
      sendApiError(res, 404, 'NotFoundError', 'Not found')
      return
    }

    const refresh = url.searchParams.get('refresh') === '1'
    if (refresh) this.pairCodes.clear()
    const record = this.currentPairCode() ?? this.issuePairCode()
    const overrideRaw = url.searchParams.get('origin')
    const override = overrideRaw ? normalizeOrigin(overrideRaw) : null
    const origins = this.pairingOrigins({ override })
    const qs = new URLSearchParams({ refresh: '1' })
    if (override) qs.set('origin', override)
    const html = renderPairingPage({
      name: this.config.name,
      code: record.code,
      expiresAt: record.expiresAt,
      origins,
      refreshHref: `/pairing?${qs.toString()}`,
      override,
    })
    const body = Buffer.from(html, 'utf8')
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    })
    res.end(body)
  }

  clearExpiredPairs() {
    const now = Date.now()
    for (const [code, expiresAt] of this.pairCodes) if (expiresAt <= now) this.pairCodes.delete(code)
  }

  issuePairCode() {
    this.clearExpiredPairs()
    if (this.pairCodes.size >= MAX_PAIR_CODES) {
      const first = this.pairCodes.keys().next().value
      if (first) this.pairCodes.delete(first)
    }
    const code = randomBytes(16).toString('base64url')
    const expiresAt = Date.now() + this.config.pairingTtlSeconds * 1000
    this.pairCodes.set(code, expiresAt)
    return { code, expiresAt }
  }

  currentPairCode() {
    this.clearExpiredPairs()
    const first = this.pairCodes.entries().next().value
    return first ? { code: first[0], expiresAt: first[1] } : null
  }

  consumePairCode(code) {
    this.clearExpiredPairs()
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]+$/.test(code)) return false
    if (!this.pairCodes.has(code)) return false
    this.pairCodes.delete(code)
    return true
  }

  hashToken(token) {
    return createHash('sha256').update(token).digest('hex')
  }

  pruneTokens() {
    const now = Date.now()
    for (const [hash, record] of this.tokens) if (record.expiresAt <= now) this.tokens.delete(hash)
    while (this.tokens.size >= MAX_TOKENS) {
      const first = this.tokens.keys().next().value
      if (!first) break
      this.tokens.delete(first)
    }
  }

  issueToken() {
    const expiresSec = Math.floor(Date.now() / 1000) + this.config.tokenTtlDays * 86400
    const token = `${expiresSec}.${randomBytes(32).toString('base64url')}`
    this.pruneTokens()
    this.tokens.set(this.hashToken(token), { expiresAt: expiresSec * 1000, name: this.config.name })
    return token
  }

  verifyToken(token) {
    if (typeof token !== 'string' || token.length === 0) return null
    const hash = this.hashToken(token)
    const record = this.tokens.get(hash)
    if (!record) return null
    if (record.expiresAt <= Date.now()) {
      this.tokens.delete(hash)
      return null
    }
    return record
  }

  authorize(req) {
    const header = req.headers.authorization
    if (typeof header !== 'string') return null
    const match = /^Basic\s+(\S+)\s*$/i.exec(header)
    if (!match) return null
    let decoded
    try {
      decoded = Buffer.from(match[1], 'base64').toString('utf8')
    } catch {
      return null
    }
    const separator = decoded.indexOf(':')
    if (separator < 0) return null
    const username = decoded.slice(0, separator)
    const password = decoded.slice(separator + 1)
    if (username !== 'opencode') return null
    return this.verifyToken(password)
  }

  handleConnect(_req, res, code) {
    if (!this.consumePairCode(code)) {
      sendApiError(res, 401, 'UnauthorizedError', 'Pairing link expired or already used')
      return
    }
    const token = this.issueToken()
    sendJson(res, 200, { token, device: { name: this.config.name } })
  }

  // ---------------------------------------------------------------------------
  // Origin, project and session helpers

  lanIPv4Addresses() {
    const addresses = []
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry && entry.family === 'IPv4' && !entry.internal && !addresses.includes(entry.address)) {
          addresses.push(entry.address)
        }
      }
    }
    return addresses
  }

  isWildcardHost() {
    return this.config.host === '0.0.0.0' || this.config.host === '::' || this.config.host === ''
  }

  infoUrls() {
    const port = this.apiPort()
    const urls = []
    const add = host => {
      const origin = qrOrigin(host, port)
      if (!urls.includes(origin)) urls.push(origin)
    }
    if (this.isWildcardHost()) {
      if (this.config.host === '::') add('::1')
      else add('127.0.0.1')
      for (const address of this.lanIPv4Addresses()) add(address)
    } else {
      add(this.config.host)
    }
    return urls
  }

  pairingOrigins({ override = null } = {}) {
    if (override) return [override]
    const port = this.apiPort()
    const all = []
    const add = origin => {
      const normalized = normalizeOrigin(origin)
      if (normalized && !all.includes(normalized)) all.push(normalized)
    }
    if (this.config.publicUrl) add(this.config.publicUrl)
    for (const origin of this.config.advertiseUrls) add(origin)
    if (this.isWildcardHost()) {
      for (const address of this.lanIPv4Addresses()) add(qrOrigin(address, port))
      if (!all.some(origin => !isLoopbackOrigin(origin))) add(qrOrigin('127.0.0.1', port))
    } else {
      add(qrOrigin(this.config.host, port))
    }
    const reachable = all.filter(origin => !isLoopbackOrigin(origin))
    if (reachable.length > 0) return reachable
    return all.length > 0 ? all : [qrOrigin('127.0.0.1', port)]
  }

  buildInfo() {
    return {
      version: OPENCODE_VERSION,
      pid: process.pid,
      hostname: os.hostname(),
      urls: this.infoUrls(),
      paths: { tmp: os.tmpdir() },
      capabilities: { persistentPty: false },
    }
  }

  archivedIds() {
    return new Set(this.ctx.workspaceRegistry.archivedSessionIds ?? [])
  }

  async listSessionSummaries(signal) {
    const result = await this.ctx.sessionController.list({}, signal)
    return Array.isArray(result?.items) ? result.items : []
  }

  async findSummary(sessionId) {
    let items
    try {
      items = await this.listSessionSummaries(this.lifecycleSignal(10000))
    } catch (error) {
      throw error
    }
    const summary = items.find(item => item.sessionId === sessionId)
    if (!summary) throw new HttpError(404, 'SessionNotFoundError', 'Session not found')
    return { items, summary }
  }

  async listWorkspaceDirectories() {
    let workspaces
    try {
      workspaces = await Promise.resolve(this.ctx.workspaceRegistry.list())
    } catch {
      return []
    }
    if (!Array.isArray(workspaces) && Array.isArray(workspaces?.items)) workspaces = workspaces.items
    if (!Array.isArray(workspaces)) return []
    const result = []
    for (const workspace of workspaces) {
      try {
        const directory = this.ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)
        if (typeof directory === 'string' && directory.length > 0) {
          result.push({ directory: normalizeDirectory(directory), name: workspace.title })
        }
      } catch {
        // A workspace with a missing environment is skipped for project listing.
      }
    }
    return result
  }

  async resolveDefaultDirectory(items = null) {
    if (this.config.defaultDirectory) {
      const configured = normalizeDirectory(this.config.defaultDirectory)
      if (isDirectory(configured)) return configured
    }
    const workspaces = await this.listWorkspaceDirectories()
    if (workspaces.length > 0) return workspaces[0].directory
    const rows = items ?? await this.listSessionSummaries(this.lifecycleSignal(10000))
    for (const row of rows) {
      if (typeof row.cwd === 'string' && row.cwd.length > 0) return normalizeDirectory(row.cwd)
    }
    return normalizeDirectory(process.cwd())
  }

  async sessionContext(items = null) {
    const defaultDirectory = await this.resolveDefaultDirectory(items)
    return {
      archivedIds: this.archivedIds(),
      defaultDirectory,
      viewed: this.viewed,
      archivedAt: this.archivedAt,
    }
  }

  async sessionPayloadFor(summary, items = null) {
    return mapSessionPayload(summary, await this.sessionContext(items))
  }

  async sessionPayloadForId(sessionId) {
    const { items, summary } = await this.findSummary(sessionId)
    return this.sessionPayloadFor(summary, items)
  }

  async listProjects() {
    const projects = []
    const seen = new Set()
    const add = (directory, name) => {
      const canonical = normalizeDirectory(directory)
      const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical
      if (seen.has(key)) return
      seen.add(key)
      projects.push(mapProject(canonical, { name }))
    }
    for (const workspace of await this.listWorkspaceDirectories()) add(workspace.directory, workspace.name)
    const items = await this.listSessionSummaries(this.lifecycleSignal(10000))
    for (const item of items) {
      if (typeof item.cwd === 'string' && item.cwd.length > 0) add(item.cwd)
    }
    add(await this.resolveDefaultDirectory(items))
    return projects
  }

  locationPayload(directory) {
    const canonical = normalizeDirectory(directory)
    return {
      directory: canonical,
      project: {
        id: projectIdFor(canonical),
        directory: canonical,
        canonical,
      },
    }
  }

  directoryFromQuery(url) {
    const raw = url.searchParams.get('location[directory]')
    if (raw === null || raw.length === 0) return null
    if (!path.isAbsolute(raw)) throw new HttpError(400, 'InvalidRequestError', 'Directory must be absolute')
    return normalizeDirectory(raw)
  }

  async catalogDirectory(url) {
    return this.directoryFromQuery(url) ?? await this.resolveDefaultDirectory()
  }

  async handleLocation(_req, res, url) {
    let directory = this.directoryFromQuery(url)
    if (directory === null) {
      directory = await this.resolveDefaultDirectory()
    } else if (!isDirectory(directory)) {
      throw new HttpError(404, 'LocationNotFoundError', 'Location not found')
    }
    sendJson(res, 200, this.locationPayload(directory))
  }

  validateSessionDirectory(directory) {
    if (typeof directory !== 'string' || directory.length === 0 || !path.isAbsolute(directory)) {
      throw new HttpError(400, 'InvalidRequestError', 'location.directory must be an absolute path')
    }
    const resolved = normalizeDirectory(directory)
    if (!isDirectory(resolved)) throw new HttpError(400, 'InvalidRequestError', 'Directory does not exist')
    return resolved
  }

  // ---------------------------------------------------------------------------
  // Sessions

  async handleSessionList(_req, res, url) {
    const params = url.searchParams
    const limit = parseLimit(params, 50)
    let order
    let offset = 0
    let parentID
    let archived
    let search
    const cursor = params.get('cursor')
    if (cursor !== null) {
      const decoded = decodeCursor(cursor)
      if (decoded.o !== 'asc' && decoded.o !== 'desc') throw new HttpError(400, 'InvalidCursorError', 'Invalid cursor')
      if (!Number.isInteger(decoded.off) || decoded.off < 0) throw new HttpError(400, 'InvalidCursorError', 'Invalid cursor')
      if (!decoded.f || typeof decoded.f !== 'object') throw new HttpError(400, 'InvalidCursorError', 'Invalid cursor')
      order = decoded.o
      offset = decoded.off
      parentID = decoded.f.p ?? null
      archived = decoded.f.a ?? null
      search = decoded.f.s ?? null
    } else {
      order = parseOrder(params)
      parentID = params.has('parentID') ? params.get('parentID') : null
      archived = params.has('archived') ? params.get('archived') : null
      search = params.has('search') ? params.get('search') : null
    }
    if (archived !== null && archived !== 'true' && archived !== 'false') {
      throw new HttpError(400, 'InvalidRequestError', 'archived must be true or false')
    }
    const archivedIds = this.archivedIds()
    const searchNeedle = typeof search === 'string' ? search.trim().toLowerCase() : ''
    let items = await this.listSessionSummaries(this.lifecycleSignal(15000))
    if (parentID !== null) {
      if (parentID === 'null') items = items.filter(item => !item.parentSessionId)
      else items = items.filter(item => item.parentSessionId === parentID)
    }
    if (archived === 'true') items = items.filter(item => archivedIds.has(item.sessionId))
    else if (archived === 'false') items = items.filter(item => !archivedIds.has(item.sessionId))
    if (searchNeedle.length > 0) {
      items = items.filter(item => {
        const haystack = `${titleOf(item) ?? ''}\n${item.sessionId}\n${item.cwd ?? ''}`.toLowerCase()
        return haystack.includes(searchNeedle)
      })
    }
    items = [...items].sort((a, b) => {
      const timeDiff = messageTime(a.updatedAt, 0) - messageTime(b.updatedAt, 0)
      if (timeDiff !== 0) return timeDiff
      return String(a.sessionId).localeCompare(String(b.sessionId))
    })
    if (order === 'desc') items.reverse()
    const page = items.slice(offset, offset + limit)
    const context = await this.sessionContext(items)
    const data = page.map(item => mapSessionPayload(item, context))
    const filters = { p: parentID, a: archived, s: search || null }
    const cursorPayload = {
      previous: offset > 0 ? encodeCursor({ v: 1, o: order, off: Math.max(0, offset - limit), f: filters }) : null,
      next: offset + page.length < items.length
        ? encodeCursor({ v: 1, o: order, off: offset + page.length, f: filters })
        : null,
    }
    sendJson(res, 200, { data, cursor: cursorPayload })
  }

  async handleSessionCreate(req, res) {
    const body = await readJsonBody(req, this.config.maxBodyBytes)
    if (body.parentID !== undefined && body.parentID !== null) {
      throw new HttpError(501, 'NotImplementedError', 'Creating child sessions is not supported by the DSH bridge')
    }
    const requestedId = typeof body.id === 'string' && body.id.length > 0 ? body.id : null
    if (requestedId && (requestedId.includes('/') || requestedId.includes('\\') || requestedId.includes('\0'))) {
      throw new HttpError(400, 'InvalidRequestError', 'Session id contains unsupported characters')
    }
    const directory = body.location?.directory !== undefined
      ? this.validateSessionDirectory(body.location.directory)
      : await this.resolveDefaultDirectory()

    const existingId = requestedId ? (this.sessionAliases.get(requestedId) ?? requestedId) : null
    if (existingId) {
      const summaries = await this.listSessionSummaries(this.lifecycleSignal(10000))
      const existing = summaries.find(item => item.sessionId === existingId)
      if (existing) {
        sendJson(res, 200, { data: await this.sessionPayloadFor(existing, summaries) })
        return
      }
      if (this.sessionAliases.has(requestedId)) this.sessionAliases.delete(requestedId)
    }

    const createRequest = { cwd: directory }
    if (requestedId) createRequest.sessionId = requestedId
    if (typeof body.agent === 'string' && body.agent.length > 0) createRequest.agentPreset = body.agent

    const created = await this.ctx.sessionController.create(createRequest)
    const actualId = String(created.sessionId)
    if (requestedId && actualId !== requestedId) this.sessionAliases.set(requestedId, actualId)

    this.publish('session.created', { sessionID: actualId })
    this.rememberSessionSnapshot(actualId, { title: null, archived: false })

    let title = null
    if (typeof body.title === 'string' && body.title.trim().length > 0) {
      title = body.title.trim()
      await this.ctx.sessionController.rename({ sessionId: actualId, title })
      this.publish('session.renamed', { sessionID: actualId, title })
      this.rememberSessionSnapshot(actualId, { title, archived: false })
    }

    if (body.model && typeof body.model === 'object' && typeof body.model.id === 'string'
      && typeof body.model.providerID === 'string' && body.model.id.length > 0 && body.model.providerID.length > 0) {
      const variant = typeof body.model.variant === 'string' && body.model.variant !== 'default' ? body.model.variant : undefined
      await this.ctx.sessionController.selectModel({
        sessionId: actualId,
        provider: body.model.providerID,
        model: body.model.id,
        ...(variant ? { reasoningEffort: variant } : {}),
      })
    }

    const summaries = await this.listSessionSummaries(this.lifecycleSignal(10000))
    let summary = summaries.find(item => item.sessionId === actualId)
    if (!summary) {
      summary = {
        sessionId: actualId,
        cwd: directory,
        updatedAt: Date.now(),
        running: false,
        blank: true,
        projections: { values: { ...(title ? { title } : {}), ...(created.agentPreset ? { agentPreset: created.agentPreset } : {}) } },
      }
    }
    sendJson(res, 200, { data: await this.sessionPayloadFor(summary, summaries) })
  }

  async handleSessionGet(_req, res, sessionId) {
    sendJson(res, 200, { data: await this.sessionPayloadForId(sessionId) })
  }

  async handleSessionPatch(req, res, sessionId) {
    const body = await readJsonBody(req, this.config.maxBodyBytes)
    let { items, summary } = await this.findSummary(sessionId)
    let snapshotTitle = titleOf(summary)
    let snapshotArchived = this.archivedIds().has(sessionId)
    let snapshotChanged = false

    if (Object.prototype.hasOwnProperty.call(body, 'title')) {
      if (typeof body.title !== 'string') throw new HttpError(400, 'InvalidRequestError', 'title must be a string')
      const title = body.title.trim()
      if (title.length > 0) {
        await this.ctx.sessionController.rename({ sessionId, title })
        this.publish('session.renamed', { sessionID: sessionId, title })
        snapshotTitle = title
        snapshotChanged = true
      }
      // An empty title asks OpenCode to generate one. DSH generates titles
      // itself, so this is a no-op rather than a destructive rename.
    }

    if (Object.prototype.hasOwnProperty.call(body, 'archived')) {
      if (typeof body.archived !== 'boolean') throw new HttpError(400, 'InvalidRequestError', 'archived must be a boolean')
      if (body.archived) {
        await this.ctx.workspaceRegistry.archiveSession(sessionId)
        this.archivedAt.set(sessionId, Date.now())
        this.publish('session.archived', { sessionID: sessionId })
      } else {
        await this.ctx.workspaceRegistry.unarchiveSession(sessionId)
        this.archivedAt.delete(sessionId)
        this.publish('session.unarchived', { sessionID: sessionId })
      }
      snapshotArchived = body.archived
      snapshotChanged = true
    }

    if (body.model && typeof body.model === 'object') {
      await this.applyModelSelection(sessionId, body.model)
    }
    if (typeof body.agent === 'string' && body.agent.length > 0) {
      await this.applyAgentSelection(sessionId, body.agent, { items, summary })
    }
    if (snapshotChanged) {
      this.rememberSessionSnapshot(sessionId, { title: snapshotTitle, archived: snapshotArchived })
    }
    // metadata (always-notify settings, etc.) is accepted but not persisted:
    // this bridge does not implement the OpenCode notification plugin.
    sendEmpty(res, 204)
  }

  async handleSessionDelete(_req, res, sessionId) {
    await this.findSummary(sessionId)
    let deleted
    try {
      deleted = await this.ctx.workspaceRegistry.deleteSession(sessionId)
    } catch (error) {
      const kind = String(error?.name ?? '')
      // DSH keeps a writer for every live Agent. Its own delete operation can
      // remove a cold Session, but refuses a live one until its owner releases
      // the write handle (for example after the DSH Host restarts).
      if (kind === 'SessionAlreadyOwnedError' || kind === 'WorkspaceSessionReleaseTimeoutError') {
        throw new HttpError(409, 'ConflictError', 'Session is still live in DSH and must be released before deletion')
      }
      if (kind === 'WorkspaceSessionDeleteOriginError') {
        throw new HttpError(409, 'ConflictError', 'A subagent session can only be deleted together with its parent')
      }
      if (kind === 'WorkspaceSessionDeleteUnsupportedError') {
        throw new HttpError(501, 'NotImplementedError', 'Session deletion is not supported by the active DSH persistence backend')
      }
      if (kind === 'WorkspaceUnknownSessionError') {
        throw new HttpError(404, 'SessionNotFoundError', 'Session not found')
      }
      throw error
    }
    const ids = Array.isArray(deleted) && deleted.length > 0 ? deleted : [sessionId]
    for (const id of ids) {
      this.publish('session.deleted', { sessionID: id })
      this.forgetSession(id)
      this.rememberSessionSnapshot(id, null)
    }
    if (!ids.includes(sessionId)) {
      this.publish('session.deleted', { sessionID: sessionId })
      this.forgetSession(sessionId)
      this.rememberSessionSnapshot(sessionId, null)
    }
    sendEmpty(res, 204)
  }

  async handleInterrupt(req, res, sessionId) {
    req.resume()
    const result = await this.ctx.sessionController.cancel({ sessionId })
    sendJson(res, 200, { interrupted: result?.accepted === true })
  }

  async handleFork(req, res, sessionId) {
    const body = await readJsonBody(req, this.config.maxBodyBytes)
    if (Object.keys(body).length > 0) {
      throw new HttpError(501, 'NotImplementedError', 'Fork boundaries are not supported by the DSH bridge')
    }
    await this.findSummary(sessionId)
    const created = await this.ctx.sessionController.fork({ sessionId })
    const newId = String(created.sessionId)
    this.publish('session.forked', { sessionID: newId, parentID: sessionId })
    this.rememberSessionSnapshot(newId, { title: null, archived: false })
    let payload
    try {
      payload = await this.sessionPayloadForId(newId)
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw error
    }
    sendJson(res, 200, { data: payload })
  }

  async handleView(req, res, sessionId) {
    const body = await readJsonBody(req, this.config.maxBodyBytes)
    await this.findSummary(sessionId)
    const idle = typeof body.idle === 'number' && Number.isFinite(body.idle)
      ? Math.max(0, Math.trunc(body.idle))
      : Date.now()
    const previous = this.viewed.get(sessionId) ?? 0
    const watermark = Math.max(previous, idle)
    this.viewed.set(sessionId, watermark)
    this.publish('session.viewed', { sessionID: sessionId, idle: watermark })
    sendEmpty(res, 204)
  }

  async handleWait(req, res, _url, sessionId) {
    req.resume()
    const clientAbort = new AbortController()
    // IncomingMessage emits "close" when a request body has been consumed,
    // which for an empty long-poll POST is immediately. Only the response
    // closing early means that the waiting client went away.
    const onClose = () => {
      if (!res.writableEnded) clientAbort.abort()
    }
    res.once('close', onClose)
    const waiterAbort = new AbortController()
    let hardTimer = null
    let hardTimedOut = false
    try {
      const signal = AbortSignal.any([
        this.abortController.signal,
        clientAbort.signal,
        waiterAbort.signal,
      ])
      const hardDeadline = new Promise(resolve => {
        hardTimer = setTimeout(() => {
          hardTimedOut = true
          waiterAbort.abort()
          resolve(null)
        }, 22500)
      })
      const result = await Promise.race([
        this.ctx.sessionController.wait({ sessionId, timeoutMs: 20000 }, signal),
        hardDeadline,
      ])
      if (res.writableEnded || res.destroyed) return
      if (result === null || result?.reason === 'timeout' || result?.state?.running === true) {
        sendApiError(res, 408, 'WaitTimeoutError', 'Session is still active')
        return
      }
      // OpenCode V2 answers the long-poll with an empty 204 as soon as the
      // session is idle. Both mobile clients only inspect the status.
      sendEmpty(res, 204)
    } catch (error) {
      if (res.writableEnded || res.destroyed) return
      const code = String(error?.code ?? '')
      if (clientAbort.signal.aborted || this.stopping) return
      if (hardTimedOut || /wait[-_/ ]?timeout|timeout/i.test(code)) {
        sendApiError(res, 408, 'WaitTimeoutError', 'Session is still active')
        return
      }
      throw error
    } finally {
      if (hardTimer) clearTimeout(hardTimer)
      res.off('close', onClose)
    }
  }

  // ---------------------------------------------------------------------------
  // Catalogs and selection

  async handleModel(_req, res, url, segments) {
    const directory = await this.catalogDirectory(url)
    const catalog = mapModelCatalog(await this.ctx.modelController.catalog())
    if (segments.length === 3 && segments[2] === 'default') {
      sendJson(res, 200, located(directory, catalog.defaultModel))
      return
    }
    if (segments.length !== 2) throw new HttpError(404, 'NotFoundError', 'Not found')
    sendJson(res, 200, located(directory, catalog.models))
  }

  async handleProvider(_req, res, url, segments) {
    const directory = await this.catalogDirectory(url)
    const catalog = mapModelCatalog(await this.ctx.modelController.catalog())
    if (segments.length === 2) {
      sendJson(res, 200, located(directory, catalog.providers))
      return
    }
    if (segments.length === 3) {
      const provider = catalog.providers.find(item => item.id === segments[2])
      if (!provider) throw new HttpError(404, 'ProviderNotFoundError', 'Provider not found')
      sendJson(res, 200, located(directory, provider))
      return
    }
    throw new HttpError(404, 'NotFoundError', 'Not found')
  }

  async applyModelSelection(sessionId, model) {
    if (typeof model?.id !== 'string' || model.id.length === 0
      || typeof model?.providerID !== 'string' || model.providerID.length === 0) {
      throw new HttpError(400, 'InvalidRequestError', 'model.id and model.providerID are required')
    }
    const variant = typeof model.variant === 'string' && model.variant !== 'default' ? model.variant : undefined
    await this.ctx.sessionController.selectModel({
      sessionId,
      provider: model.providerID,
      model: model.id,
      ...(variant ? { reasoningEffort: variant } : {}),
    })
    this.publish('session.model.selected', {
      sessionID: sessionId,
      model: {
        id: model.id,
        providerID: model.providerID,
        ...(variant ? { variant } : {}),
      },
    })
  }

  async handleModelSelect(req, res, sessionId) {
    const body = await readJsonBody(req, this.config.maxBodyBytes)
    await this.findSummary(sessionId)
    await this.applyModelSelection(sessionId, body.model)
    sendEmpty(res, 204)
  }

  async applyAgentSelection(sessionId, agentId, context = null) {
    if (typeof agentId !== 'string' || agentId.length === 0) {
      throw new HttpError(400, 'InvalidRequestError', 'agent is required')
    }
    let items
    let summary
    if (context) ({ items, summary } = context)
    else ({ items, summary } = await this.findSummary(sessionId))
    const current = agentPresetOf(summary)
    if (current === agentId) return
    if (summary.blank !== true) {
      throw new HttpError(409, 'ConflictError', 'Agent can only be changed before the first turn')
    }
    const directory = this.validateSessionDirectory(summary.cwd || await this.resolveDefaultDirectory(items))
    const created = await this.ctx.sessionController.create({ sessionId, cwd: directory, agentPreset: agentId })
    this.publish('session.agent.selected', { sessionID: String(created.sessionId), agent: agentId })
  }

  async handleAgentSelect(req, res, sessionId) {
    const body = await readJsonBody(req, this.config.maxBodyBytes)
    await this.applyAgentSelection(sessionId, body.agent)
    sendEmpty(res, 204)
  }

  // ---------------------------------------------------------------------------
  // Messages and prompts

  async readHistory(sessionId) {
    const signal = this.lifecycleSignal(20000)
    let log
    let surface
    try {
      ;[log, surface] = await Promise.all([
        this.ctx.sessionQuery.readSession(sessionId),
        this.ctx.sessionQuery.readSurface(sessionId),
      ])
    } catch (error) {
      throw error
    }
    const summary = {
      sessionId,
      cwd: log?.session?.cwd,
      agentPreset: log?.session?.agentPreset,
    }
    return mapHistory({
      sessionId,
      rawEvents: log?.events ?? [],
      surfaceEvents: surface?.events ?? log?.events ?? [],
      summary,
      resolveAttachment: async ({ sessionId: sid, attachment }) => {
        try {
          const result = await this.ctx.sessionController.attachment({ sessionId: sid, attachment })
          return result
        } catch {
          return null
        }
      },
    })
  }

  async handleMessageList(_req, res, url, sessionId) {
    const params = url.searchParams
    const limit = parseLimit(params, 50, 500)
    let order
    let offset = 0
    const cursor = params.get('cursor')
    if (cursor !== null) {
      if (params.has('order')) throw new HttpError(400, 'InvalidCursorError', 'Cursor cannot be combined with order')
      const decoded = decodeCursor(cursor)
      if (decoded.o !== 'asc' && decoded.o !== 'desc') throw new HttpError(400, 'InvalidCursorError', 'Invalid cursor')
      if (!Number.isInteger(decoded.off) || decoded.off < 0) throw new HttpError(400, 'InvalidCursorError', 'Invalid cursor')
      order = decoded.o
      offset = decoded.off
    } else {
      order = parseOrder(params)
    }
    const type = params.get('type')
    if (type !== null && !MESSAGE_TYPES.has(type)) {
      throw new HttpError(400, 'InvalidRequestError', 'Unknown message type filter')
    }
    let messages = await this.readHistory(sessionId)
    if (type !== null) messages = messages.filter(message => message.type === type)
    const ordered = order === 'desc' ? [...messages].reverse() : messages
    const page = ordered.slice(offset, offset + limit)
    sendJson(res, 200, {
      data: page,
      cursor: {
        previous: offset > 0 ? encodeCursor({ v: 1, o: order, off: Math.max(0, offset - limit) }) : null,
        next: offset + page.length < ordered.length ? encodeCursor({ v: 1, o: order, off: offset + page.length }) : null,
      },
    })
  }

  async handleMessageGet(_req, res, sessionId, messageId) {
    const messages = await this.readHistory(sessionId)
    const message = messages.find(item => item.id === messageId)
    if (!message) throw new HttpError(404, 'MessageNotFoundError', 'Message not found')
    sendJson(res, 200, { data: message })
  }

  promptKey(sessionId, requestId) {
    return `${sessionId}\0${requestId}`
  }

  decodePromptFiles(files, text) {
    const images = []
    if (!Array.isArray(files)) return images
    for (const file of files) {
      if (!file || typeof file !== 'object') continue
      const uri = typeof file.uri === 'string' ? file.uri : ''
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(uri)
      if (match) {
        images.push({
          type: 'image',
          mediaType: match[1].toLowerCase(),
          data: match[2].replace(/\s+/g, ''),
          ...(typeof file.name === 'string' && file.name.length > 0 ? { name: file.name } : {}),
        })
        continue
      }
      if (typeof file.data === 'string' && typeof file.mime === 'string'
        && /^image\/(?:png|jpeg|webp|gif)$/i.test(file.mime)) {
        images.push({
          type: 'image',
          mediaType: file.mime.toLowerCase(),
          data: file.data,
          ...(typeof file.name === 'string' && file.name.length > 0 ? { name: file.name } : {}),
        })
        continue
      }
      // Non-image attachments are uploaded out of band by OpenCode clients and
      // referenced in text; DSH tooling can open their path. media: references
      // are not implemented and are ignored here.
      if (uri.startsWith('data:') && !/^data:image\//i.test(uri)) {
        throw new HttpError(400, 'InvalidRequestError', 'Only inline image attachments are supported by the DSH bridge')
      }
    }
    void text
    return images
  }

  async handlePrompt(req, res, sessionId) {
    const body = await readJsonBody(req, this.config.maxBodyBytes)
    if (typeof body.text !== 'string') {
      throw new HttpError(400, 'InvalidRequestError', 'text must be a string')
    }
    if (body.resume !== undefined && body.resume !== true) {
      throw new HttpError(501, 'NotImplementedError', 'resume=false is not supported by the DSH bridge')
    }
    if (body.delivery !== undefined && body.delivery !== 'steer' && body.delivery !== 'queue') {
      throw new HttpError(400, 'InvalidRequestError', 'delivery must be steer or queue')
    }
    const images = this.decodePromptFiles(body.files, body.text)
    if (body.text.trim().length === 0 && images.length === 0) {
      throw new HttpError(400, 'InvalidRequestError', 'Prompt text or an image is required')
    }
    const requestId = typeof body.id === 'string' && body.id.length > 0 ? body.id : randomUUID()
    const mode = body.delivery === 'queue' ? 'queue' : 'steer'
    const content = []
    if (body.text.length > 0) content.push({ type: 'text', text: body.text })
    for (const image of images) content.push(image)
    const key = this.promptKey(sessionId, requestId)

    let inflight = this.promptInflight.get(key)
    if (!inflight && !this.promptDone.has(key)) {
      inflight = (async () => {
        const result = await this.ctx.sessionController.prompt(
          { requestId, sessionId, mode, content },
          AbortSignal.any([this.abortController.signal, AbortSignal.timeout(30000)]),
        )
        this.promptDone.set(key, true)
        while (this.promptDone.size > 2000) {
          const first = this.promptDone.keys().next().value
          if (!first) break
          this.promptDone.delete(first)
        }
        return result
      })()
      this.promptInflight.set(key, inflight)
      try {
        await inflight
      } finally {
        if (this.promptInflight.get(key) === inflight) this.promptInflight.delete(key)
      }
    } else if (inflight) {
      await inflight
    }
    sendJson(res, 200, {
      data: {
        id: requestId,
        sessionID: sessionId,
        time: { created: Date.now() },
        type: 'user',
        payload: { text: body.text, ...(images.length > 0 ? { files: images.map(item => ({ data: item.data, mime: item.mediaType, ...(item.name ? { name: item.name } : {}) })) } : {}) },
        delivery: mode,
      },
    })
  }

  // ---------------------------------------------------------------------------
  // SSE transport

  handleEventStream(req, res, url) {
    const types = url.searchParams.getAll('types').filter(value => value.length > 0)
    const filter = types.length > 0 ? new Set(types) : null
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    })
    res.flushHeaders?.()
    res.socket?.setNoDelay?.(true)
    res.socket?.setTimeout?.(0)

    const client = {
      res,
      types: filter,
      queue: [],
      queuedBytes: 0,
      blocked: false,
      closed: false,
      heartbeat: null,
    }
    this.clients.add(client)
    client.heartbeat = setInterval(() => {
      if (client.closed || client.blocked || client.queue.length > 0) return
      this.enqueueRaw(client, ': heartbeat\n\n')
    }, this.config.heartbeatMs)
    client.heartbeat.unref?.()

    const close = () => this.removeClient(client, false)
    req.once('close', close)
    res.once('close', close)
    res.once('error', close)

    this.sendEnvelopeToClient(client, 'server.connected', {}, { force: true })
    this.replayLiveState(client)
    void this.ensurePolling()
  }

  clientAccepts(client, type) {
    return client.types === null || client.types.has(type)
  }

  enqueueRaw(client, raw) {
    if (client.closed) return
    client.queue.push(raw)
    client.queuedBytes += Buffer.byteLength(raw)
    if (client.queue.length > MAX_SSE_QUEUE_EVENTS || client.queuedBytes > MAX_SSE_QUEUE_BYTES) {
      this.removeClient(client, true)
      return
    }
    this.flushClient(client)
  }

  flushClient(client) {
    if (client.closed || client.blocked) return
    while (client.queue.length > 0) {
      const raw = client.queue.shift()
      client.queuedBytes -= Buffer.byteLength(raw)
      let ok
      try {
        ok = client.res.write(raw)
      } catch {
        this.removeClient(client, true)
        return
      }
      if (ok === false) {
        client.blocked = true
        client.res.once('drain', () => {
          if (client.closed) return
          client.blocked = false
          this.flushClient(client)
        })
        return
      }
    }
  }

  removeClient(client, endResponse) {
    if (client.closed) return
    client.closed = true
    if (client.heartbeat) clearInterval(client.heartbeat)
    this.clients.delete(client)
    if (endResponse) {
      try { client.res.end() } catch { /* already closed */ }
    }
    if (this.clients.size === 0) this.clearPolling()
  }

  sendEnvelopeToClient(client, type, data, options = {}) {
    if (client.closed) return
    if (!options.force && !this.clientAccepts(client, type)) return
    this.enqueueRaw(client, sseFrame(eventEnvelope(type, data ?? {})))
  }

  publish(type, data) {
    if (this.clients.size === 0) return
    const raw = sseFrame(eventEnvelope(type, data ?? {}))
    for (const client of [...this.clients]) {
      if (client.closed || !this.clientAccepts(client, type)) continue
      this.enqueueRaw(client, raw)
    }
  }

  replayLiveState(client) {
    for (const live of this.liveBySession.values()) {
      if (!live || live.ended) continue
      this.sendEnvelopeToClient(client, 'session.execution.started', { sessionID: live.sessionId })
      this.sendEnvelopeToClient(client, 'session.step.started', {
        sessionID: live.sessionId,
        assistantMessageID: live.assistantMessageID,
      })
      for (const part of live.textParts.values()) {
        const base = {
          sessionID: live.sessionId,
          assistantMessageID: live.assistantMessageID,
          ordinal: part.ordinal,
        }
        this.sendEnvelopeToClient(client, 'session.text.started', base)
        if (part.text.length > 0) this.sendEnvelopeToClient(client, 'session.text.delta', { ...base, delta: part.text })
        if (part.ended) this.sendEnvelopeToClient(client, 'session.text.ended', { ...base, text: part.text })
      }
      for (const part of live.reasoningParts.values()) {
        const base = {
          sessionID: live.sessionId,
          assistantMessageID: live.assistantMessageID,
          ordinal: part.ordinal,
        }
        this.sendEnvelopeToClient(client, 'session.reasoning.started', base)
        if (part.text.length > 0) this.sendEnvelopeToClient(client, 'session.reasoning.delta', { ...base, delta: part.text })
        if (part.ended) this.sendEnvelopeToClient(client, 'session.reasoning.ended', { ...base, text: part.text })
      }
      for (const part of live.toolParts.values()) {
        const base = {
          sessionID: live.sessionId,
          assistantMessageID: live.assistantMessageID,
          id: part.id,
        }
        if (part.started) this.sendEnvelopeToClient(client, 'session.tool.input.started', { ...base, name: part.name })
        if (part.args.length > 0) this.sendEnvelopeToClient(client, 'session.tool.input.delta', { ...base, delta: part.args })
        if (part.ended) this.sendEnvelopeToClient(client, 'session.tool.input.ended', { ...base, text: part.args })
        if (part.called) this.sendEnvelopeToClient(client, 'session.tool.called', { ...base, input: part.input })
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Live assistant stream

  ensureTextPart(state, index) {
    let part = state.textParts.get(index)
    if (!part) {
      part = { index, ordinal: state.nextTextOrdinal, text: '', ended: false }
      state.nextTextOrdinal += 1
      state.textParts.set(index, part)
      this.publish('session.text.started', {
        sessionID: state.sessionId,
        assistantMessageID: state.assistantMessageID,
        ordinal: part.ordinal,
      })
    }
    return part
  }

  ensureReasoningPart(state, index) {
    let part = state.reasoningParts.get(index)
    if (!part) {
      part = { index, ordinal: state.nextReasoningOrdinal, text: '', ended: false }
      state.nextReasoningOrdinal += 1
      state.reasoningParts.set(index, part)
      this.publish('session.reasoning.started', {
        sessionID: state.sessionId,
        assistantMessageID: state.assistantMessageID,
        ordinal: part.ordinal,
      })
    }
    return part
  }

  ensureToolPart(state, index, id, name) {
    let part = state.toolParts.get(index)
    if (!part) {
      part = {
        index,
        id: typeof id === 'string' && id.length > 0 ? id : `tool-${index}`,
        name: typeof name === 'string' && name.length > 0 ? name : 'tool',
        args: '',
        input: {},
        started: false,
        ended: false,
        called: false,
      }
      state.toolParts.set(index, part)
    } else {
      if (typeof id === 'string' && id.length > 0 && part.id.startsWith('tool-')) part.id = id
      if (typeof name === 'string' && name.length > 0 && part.name === 'tool') part.name = name
    }
    if (!part.started) {
      part.started = true
      this.publish('session.tool.input.started', {
        sessionID: state.sessionId,
        assistantMessageID: state.assistantMessageID,
        id: part.id,
        name: part.name,
      })
    }
    return part
  }

  finalizeTextPart(state, part, fullText = null) {
    if (part.ended) return
    part.ended = true
    if (typeof fullText === 'string' && fullText.length >= 0) part.text = fullText
    this.publish('session.text.ended', {
      sessionID: state.sessionId,
      assistantMessageID: state.assistantMessageID,
      ordinal: part.ordinal,
      text: part.text,
    })
  }

  finalizeReasoningPart(state, part, fullText = null) {
    if (part.ended) return
    part.ended = true
    if (typeof fullText === 'string' && fullText.length >= 0) part.text = fullText
    this.publish('session.reasoning.ended', {
      sessionID: state.sessionId,
      assistantMessageID: state.assistantMessageID,
      ordinal: part.ordinal,
      text: part.text,
    })
  }

  finalizeToolPart(state, part, fullArguments = null) {
    if (!part.started) {
      part.started = true
      this.publish('session.tool.input.started', {
        sessionID: state.sessionId,
        assistantMessageID: state.assistantMessageID,
        id: part.id,
        name: part.name,
      })
    }
    if (!part.ended) {
      part.ended = true
      if (typeof fullArguments === 'string') part.args = fullArguments
      this.publish('session.tool.input.ended', {
        sessionID: state.sessionId,
        assistantMessageID: state.assistantMessageID,
        id: part.id,
        text: part.args,
      })
    }
    if (!part.called) {
      part.called = true
      try {
        part.input = part.args.trim().length > 0 ? JSON.parse(part.args) : {}
      } catch {
        part.input = {}
      }
      this.publish('session.tool.called', {
        sessionID: state.sessionId,
        assistantMessageID: state.assistantMessageID,
        id: part.id,
        input: part.input,
      })
    }
  }

  finishLiveState(state, committed) {
    if (!state || state.ended) return
    for (const part of state.textParts.values()) this.finalizeTextPart(state, part)
    for (const part of state.reasoningParts.values()) this.finalizeReasoningPart(state, part)
    for (const part of state.toolParts.values()) this.finalizeToolPart(state, part)
    state.ended = true
    this.publish(committed ? 'session.step.ended' : 'session.step.failed', {
      sessionID: state.sessionId,
      assistantMessageID: state.assistantMessageID,
    })
    if (this.liveBySession.get(state.sessionId) === state) this.liveBySession.delete(state.sessionId)
  }

  clearLiveOrdinals(sessionId) {
    const prefix = `${sessionId}\0`
    for (const key of this.liveOrdinals.keys()) if (key.startsWith(prefix)) this.liveOrdinals.delete(key)
  }

  onAssistantStream(agent, frame) {
    try {
      this.handleAssistantStream(agent, frame)
    } catch (error) {
      this.log.error(`live stream mapping failed: ${errorCodeOf(error)}`)
    }
  }

  handleAssistantStream(agent, frame) {
    const sessionId = agent?.id ?? agent?.sessionId
    if (typeof sessionId !== 'string' || !frame || typeof frame !== 'object') return
    if (frame.type === 'start') {
      if (typeof frame.attemptId !== 'string' || !Number.isFinite(frame.turn) || !Number.isFinite(frame.step)) return
      const previous = this.liveBySession.get(sessionId)
      if (previous && !previous.ended) {
        if (previous.attemptId === frame.attemptId) return
        this.finishLiveState(previous, false)
      }
      const key = stepOrdinalKey(sessionId, frame.turn, frame.step)
      const ordinal = this.liveOrdinals.get(key) ?? 0
      this.liveOrdinals.set(key, ordinal + 1)
      const state = {
        sessionId,
        attemptId: frame.attemptId,
        revision: Number.isFinite(frame.revision) ? frame.revision : 0,
        turn: frame.turn,
        step: frame.step,
        assistantMessageID: assistantMessageId(sessionId, frame.turn, frame.step, ordinal),
        textParts: new Map(),
        reasoningParts: new Map(),
        toolParts: new Map(),
        nextTextOrdinal: 0,
        nextReasoningOrdinal: 0,
        ended: false,
      }
      this.liveBySession.set(sessionId, state)
      this.publish('session.step.started', {
        sessionID: sessionId,
        assistantMessageID: state.assistantMessageID,
      })
      return
    }

    const state = this.liveBySession.get(sessionId)
    if (!state || state.ended || state.attemptId !== frame.attemptId) return
    if (Number.isFinite(frame.revision)) {
      if (frame.revision < state.revision) return
      state.revision = frame.revision
    }
    if (frame.type === 'end') {
      const outcome = frame.outcome ?? {}
      const committed = outcome.kind === 'committed' && outcome.eventType === 'assistant/message'
      this.finishLiveState(state, committed)
      return
    }
    if (frame.type !== 'chunk') return
    const chunk = frame.chunk
    if (!chunk) return
    // frame.index counts every transient frame, including usage and finish;
    // the OpenCode part grouping key is chunk.index (the assistant content
    // block index), which stays stable across deltas of one block.
    const index = Number.isFinite(chunk.index) ? chunk.index : frame.index
    if (!Number.isFinite(index)) return
    const base = { sessionID: sessionId, assistantMessageID: state.assistantMessageID }

    if (chunk.type === 'block-start') {
      if (chunk.blockType === 'text') this.ensureTextPart(state, index)
      else if (chunk.blockType === 'reasoning') this.ensureReasoningPart(state, index)
      return
    }
    if (chunk.type === 'text-delta') {
      const part = this.ensureTextPart(state, index)
      part.text += chunk.text ?? ''
      this.publish('session.text.delta', { ...base, ordinal: part.ordinal, delta: chunk.text ?? '' })
      return
    }
    if (chunk.type === 'reasoning-delta') {
      const part = this.ensureReasoningPart(state, index)
      part.text += chunk.text ?? ''
      this.publish('session.reasoning.delta', { ...base, ordinal: part.ordinal, delta: chunk.text ?? '' })
      return
    }
    if (chunk.type === 'tool-call-delta') {
      const part = this.ensureToolPart(state, index, chunk.id, chunk.name)
      const delta = chunk.argumentsDelta ?? ''
      part.args += delta
      if (delta.length > 0) {
        this.publish('session.tool.input.delta', { ...base, id: part.id, delta })
      }
      return
    }
    if (chunk.type === 'block-end') {
      const block = chunk.block
      if (!block || typeof block !== 'object') return
      if (block.type === 'text') {
        const part = this.ensureTextPart(state, index)
        this.finalizeTextPart(state, part, typeof block.text === 'string' ? block.text : null)
      } else if (block.type === 'reasoning') {
        const part = this.ensureReasoningPart(state, index)
        this.finalizeReasoningPart(state, part, typeof block.text === 'string' ? block.text : null)
      } else if (block.type === 'tool-call') {
        const part = this.ensureToolPart(state, index, block.id, block.name)
        this.finalizeToolPart(state, part, typeof block.arguments === 'string' ? block.arguments : null)
      }
    }
  }

  // ---------------------------------------------------------------------------
  // DSH durable events

  onSessionEvent(session, event) {
    try {
      this.handleSessionEvent(session, event)
    } catch (error) {
      this.log.error(`session event mapping failed: ${errorCodeOf(error)}`)
    }
  }

  handleSessionEvent(session, rawEvent) {
    const sessionId = session?.id ?? session?.sessionId
    if (typeof sessionId !== 'string') return
    const event = rawEvent?.event ?? rawEvent
    if (!event || typeof event.type !== 'string') return
    const data = event.data ?? {}
    switch (event.type) {
      case 'turn/start':
        this.clearLiveOrdinals(sessionId)
        this.publish('session.execution.started', { sessionID: sessionId })
        return
      case 'turn/end':
        this.finishOpenLiveStates(sessionId, false)
        this.clearLiveOrdinals(sessionId)
        this.publish('session.message.content.updated', { sessionID: sessionId })
        {
          const kind = data.reason?.kind ?? 'completed'
          if (kind === 'aborted') {
            const reason = data.reason?.reason?.kind ?? 'user'
            this.publish('session.execution.interrupted', { sessionID: sessionId, reason })
          } else if (kind === 'interrupted') {
            this.publish('session.execution.interrupted', { sessionID: sessionId, reason: 'interrupted' })
          } else if (kind === 'error' || kind === 'blocked') {
            this.publish('session.execution.failed', { sessionID: sessionId })
          } else {
            this.publish('session.execution.succeeded', { sessionID: sessionId })
          }
          this.publish('session.idle', { sessionID: sessionId })
        }
        return
      case 'user/message':
        if (data.source?.kind === 'user') {
          this.publish('session.message.content.updated', { sessionID: sessionId })
        }
        return
      case 'assistant/message':
        this.publish('session.message.content.updated', { sessionID: sessionId })
        return
      case 'tool/result':
        this.publish('session.message.content.updated', { sessionID: sessionId })
        return
      case 'session/title':
        if (typeof data.title === 'string') {
          this.publish('session.renamed', { sessionID: sessionId, title: data.title })
        }
        return
      case 'model/selection':
        if (typeof data.provider === 'string' && typeof data.model === 'string') {
          this.publish('session.model.selected', {
            sessionID: sessionId,
            model: {
              id: data.model,
              providerID: data.provider,
              ...(typeof data.reasoningEffort === 'string' ? { variant: data.reasoningEffort } : {}),
            },
          })
        }
        return
      case 'agent-preset/selected':
        if (typeof data.agentPreset === 'string') {
          this.publish('session.agent.selected', { sessionID: sessionId, agent: data.agentPreset })
        }
        return
      case 'compaction/start':
        this.publish('session.compaction.started', { sessionID: sessionId })
        this.publish('session.message.content.updated', { sessionID: sessionId })
        return
      case 'compaction/end':
        if (data.error) {
          this.publish('session.compaction.failed', {
            sessionID: sessionId,
            error: { message: typeof data.error.message === 'string' ? data.error.message : 'Compaction failed' },
          })
        } else {
          this.publish('session.compaction.ended', { sessionID: sessionId })
        }
        this.publish('session.message.content.updated', { sessionID: sessionId })
        return
      case 'compaction/summary':
      case 'compaction/prune':
        this.publish('session.message.content.updated', { sessionID: sessionId })
        return
      case 'llm/retry':
        this.publish('session.retry.scheduled', { sessionID: sessionId })
        return
      default:
        return
    }
  }

  finishOpenLiveStates(sessionId, committed) {
    const state = this.liveBySession.get(sessionId)
    if (state && !state.ended) this.finishLiveState(state, committed)
  }

  // ---------------------------------------------------------------------------
  // External session polling and state cleanup

  async ensurePolling() {
    if (this.stopping || this.pollTimer) return
    if (this.pollSnapshot === null) {
      try {
        await this.pollOnce(true)
      } catch {
        // A transient list failure is retried on the next tick.
      }
    }
    if (this.stopping || this.pollTimer) return
    this.pollTimer = setInterval(() => {
      void this.pollOnce().catch(() => {})
    }, this.config.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  clearPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
    this.pollSnapshot = null
  }

  async pollOnce(prime = false) {
    if (this.pollInFlight) return this.pollInFlight
    this.pollInFlight = (async () => {
      try {
        const items = await this.listSessionSummaries(this.lifecycleSignal(5000))
        if (this.clients.size === 0) return
        const archived = this.archivedIds()
        const next = new Map()
        for (const item of items) {
          next.set(item.sessionId, {
            title: titleOf(item),
            archived: archived.has(item.sessionId),
            parentID: item.parentSessionId ?? null,
          })
        }
        if (prime || !this.pollSnapshot) {
          this.pollSnapshot = next
          return
        }
        const previous = this.pollSnapshot
        for (const [id, row] of next) {
          const old = previous.get(id)
          if (!old) {
            this.publish('session.created', {
              sessionID: id,
              ...(row.parentID ? { parentID: row.parentID } : {}),
            })
            continue
          }
          if ((old.title ?? null) !== (row.title ?? null)) {
            this.publish('session.renamed', { sessionID: id, title: row.title ?? '' })
          }
          if (!old.archived && row.archived) this.publish('session.archived', { sessionID: id })
          else if (old.archived && !row.archived) this.publish('session.unarchived', { sessionID: id })
        }
        for (const id of previous.keys()) {
          if (!next.has(id)) this.publish('session.deleted', { sessionID: id })
        }
        this.pollSnapshot = next
      } finally {
        this.pollInFlight = null
      }
    })()
    return this.pollInFlight
  }

  rememberSessionSnapshot(sessionId, value) {
    if (!this.pollSnapshot) return
    if (value === null) this.pollSnapshot.delete(sessionId)
    else {
      const previous = this.pollSnapshot.get(sessionId)
      this.pollSnapshot.set(sessionId, {
        title: value.title === undefined ? previous?.title ?? null : value.title,
        archived: value.archived === undefined ? previous?.archived ?? false : value.archived,
        parentID: value.parentID === undefined ? previous?.parentID ?? null : value.parentID,
      })
    }
  }

  forgetSession(sessionId) {
    const live = this.liveBySession.get(sessionId)
    if (live && !live.ended) {
      live.ended = true
      this.liveBySession.delete(sessionId)
    }
    this.clearLiveOrdinals(sessionId)
    this.viewed.delete(sessionId)
    this.archivedAt.delete(sessionId)
    for (const [alias, actual] of this.sessionAliases) if (actual === sessionId) this.sessionAliases.delete(alias)
    for (const key of this.promptDone.keys()) {
      if (key.startsWith(`${sessionId}\0`)) this.promptDone.delete(key)
    }
  }
}
