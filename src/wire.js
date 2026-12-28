/**
 * Mapping between DeepSeek Harness session data and the OpenCode V2 wire shape
 * used by the Android and iOS OpenCode Mobile clients.
 *
 * This module is deliberately free of Cordis and HTTP concerns. It only
 * translates values; the bridge owns services, storage and transport.
 */

import { createHash } from 'node:crypto'
import path from 'node:path'

export const OPENCODE_VERSION = '2.4.2'

const ABSENT = Object.freeze({})

export function sha1Hex(value) {
  return createHash('sha1').update(String(value)).digest('hex')
}

export function hashId(prefix, ...parts) {
  return `${prefix}_${createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 24)}`
}

/** Directory spelling used for project identity and session locations. */
export function normalizeDirectory(directory) {
  return path.resolve(String(directory))
}

export function projectIdFor(directory) {
  const resolved = normalizeDirectory(directory)
  return sha1Hex(process.platform === 'win32' ? resolved.toLowerCase() : resolved)
}

/**
 * Stable OpenCode message id for one committed DSH assistant message.
 *
 * DSH generates its own random message id at commit time, which is not known
 * while the response is streaming. OpenCode clients reconcile a live bubble
 * with durable history by assistant message id. We therefore derive the id
 * from turn, step and the zero-based attempt ordinal within that step, which
 * are reconstructible from the durable log as well as from live frames.
 */
export function assistantMessageId(sessionId, turn, step, attemptOrdinal = 0) {
  return hashId('msg', 'assistant', sessionId, turn, step, attemptOrdinal)
}

export function idleMessageId(sessionId, turn, seq) {
  return hashId('idle', sessionId, turn, seq)
}

export function messageTime(value, fallback = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return Math.trunc(numeric)
  }
  return fallback
}

function projectionValues(summary) {
  const projections = summary?.projections
  if (!projections || typeof projections !== 'object') return ABSENT
  if (projections.values && typeof projections.values === 'object') return projections.values
  return projections
}

export function titleOf(summary) {
  const values = projectionValues(summary)
  const raw = values.title ?? summary?.title
  if (typeof raw !== 'string') return null
  const title = raw.trim()
  return title.length > 0 ? title : null
}

export function modelSelectionOf(summary) {
  const values = projectionValues(summary)
  const raw = values.modelSelection ?? summary?.modelSelection
  if (!raw || typeof raw !== 'object') return null

  // The summary projection carries the wire view { lastUsed, next }. Accept
  // both that and a direct ModelSelection to keep this mapper tolerant.
  let candidate = raw
  if ('next' in raw || 'lastUsed' in raw) candidate = raw.next ?? raw.lastUsed
  if (!candidate || typeof candidate !== 'object') return null

  const provider = candidate.provider ?? candidate.providerID
  const model = candidate.model ?? candidate.id
  if (typeof provider !== 'string' || provider.length === 0) return null
  if (typeof model !== 'string' || model.length === 0) return null
  const variant = candidate.reasoningEffort ?? candidate.variant
  return {
    id: model,
    providerID: provider,
    ...(typeof variant === 'string' && variant.length > 0 ? { variant } : {}),
  }
}

export function agentPresetOf(summary) {
  const values = projectionValues(summary)
  const raw = values.agentPreset ?? summary?.agentPreset
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}

function lookupArchivedAt(context, sessionId) {
  const at = context.archivedAt
  if (at instanceof Map) return at.get(sessionId)
  if (at && typeof at === 'object') return at[sessionId]
  return undefined
}

/**
 * Map a DSH SessionSummary to OpenCode Session.Info.
 * `context` supplies archive/read state that DSH list rows do not carry.
 */
export function mapSessionPayload(summary, context = {}) {
  const id = String(summary?.sessionId ?? summary?.id ?? '')
  const directory = normalizeDirectory(summary?.cwd || context.defaultDirectory || process.cwd())
  const updated = messageTime(summary?.updatedAt)
  const archivedIds = context.archivedIds
  const archived = archivedIds instanceof Set
    ? archivedIds.has(id)
    : Array.isArray(archivedIds) ? archivedIds.includes(id) : false
  const archivedAt = lookupArchivedAt(context, id)
  const viewed = context.viewed instanceof Map
    ? context.viewed.get(id)
    : context.viewed && typeof context.viewed === 'object' ? context.viewed[id] : undefined
  const model = modelSelectionOf(summary)

  return {
    id,
    projectID: projectIdFor(directory),
    title: titleOf(summary),
    time: {
      updated,
      ...(archived
        ? { archived: typeof archivedAt === 'number' && Number.isFinite(archivedAt) ? archivedAt : updated }
        : {}),
      ...(typeof viewed === 'number' && Number.isFinite(viewed) && viewed > 0 ? { viewed: Math.trunc(viewed) } : {}),
    },
    location: { directory },
    ...(model ? { model } : {}),
    parentID: typeof summary?.parentSessionId === 'string' ? summary.parentSessionId : null,
    ...(agentPresetOf(summary) ? { agent: agentPresetOf(summary) } : {}),
  }
}

/** OpenCode /api/session/active payload. */
export function mapActiveSessions(summaries) {
  const data = {}
  for (const summary of summaries) {
    if (summary?.running === true) data[summary.sessionId] = { type: 'running' }
  }
  return { data }
}

export function mapProject(directory, options = {}) {
  const canonical = normalizeDirectory(directory)
  const now = options.now ?? Date.now()
  const name = typeof options.name === 'string' && options.name.trim().length > 0
    ? options.name.trim()
    : path.basename(canonical) || canonical
  return {
    id: projectIdFor(canonical),
    name,
    canonical,
    directory: canonical,
    time: { created: now, updated: now, active: now },
    sandboxes: [],
  }
}

export function mapAgentPresets(roster) {
  const presets = Array.isArray(roster) ? roster : Array.isArray(roster?.presets) ? roster.presets : []
  const agents = []
  for (const preset of presets) {
    if (!preset || typeof preset !== 'object' || typeof preset.id !== 'string' || preset.id.length === 0) continue
    if (preset.broken) continue
    agents.push({
      id: preset.id,
      name: typeof preset.name === 'string' && preset.name.trim().length > 0 ? preset.name.trim() : preset.id,
      ...(typeof preset.description === 'string' && preset.description.trim().length > 0
        ? { description: preset.description.trim() }
        : {}),
      mode: 'primary',
      hidden: false,
    })
  }
  if (agents.length === 0) {
    agents.push({ id: 'build', name: 'Build', mode: 'primary', hidden: false })
  }
  return agents
}

function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0
}

/**
 * Map ctx.modelController.catalog() to the OpenCode catalog payloads.
 * Only routable providers are exposed. DSH's model catalog carries no media
 * capabilities, so only text input is advertised.
 */
export function mapModelCatalog(catalog) {
  const allowed = Array.isArray(catalog?.routableProviders) ? new Set(catalog.routableProviders) : null
  const groups = (Array.isArray(catalog?.groups) ? catalog.groups : [])
    .filter(group => group && typeof group.id === 'string' && (!allowed || allowed.has(group.id)))
  const providers = []
  const models = []

  for (const group of groups) {
    providers.push({
      id: group.id,
      name: nonEmpty(group.name) ? group.name : group.id,
    })
    for (const model of Array.isArray(group.models) ? group.models : []) {
      if (!model || !nonEmpty(model.id)) continue
      const variants = [{ id: 'default' }]
      const efforts = Array.isArray(model.reasoning?.efforts) ? model.reasoning.efforts : []
      for (const effort of efforts) {
        if (!effort || !nonEmpty(effort.id) || effort.id === 'default') continue
        if (!variants.some(item => item.id === effort.id)) variants.push({ id: effort.id })
      }
      models.push({
        id: model.id,
        modelID: model.id,
        providerID: group.id,
        name: nonEmpty(model.name) ? model.name : model.id,
        enabled: true,
        status: 'active',
        capabilities: { input: ['text'] },
        variants,
      })
    }
  }

  let defaultModel = null
  const selection = catalog?.default
  if (selection && nonEmpty(selection.provider) && nonEmpty(selection.model)) {
    defaultModel = models.find(item => item.providerID === selection.provider && item.modelID === selection.model) ?? null
    if (!defaultModel) {
      defaultModel = {
        id: selection.model,
        modelID: selection.model,
        providerID: selection.provider,
        name: selection.model,
        enabled: true,
        status: 'active',
        capabilities: { input: ['text'] },
        variants: [{ id: 'default' }],
      }
    }
  }

  const config = []
  if (selection && nonEmpty(selection.provider) && nonEmpty(selection.model)) {
    config.push({
      type: 'document',
      info: {
        model: {
          providerID: selection.provider,
          model: selection.model,
          ...(nonEmpty(selection.reasoningEffort) ? { variant: selection.reasoningEffort } : {}),
        },
      },
    })
  }

  return { providers, models, defaultModel, config }
}

export function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const num = value => typeof value === 'number' && Number.isFinite(value) ? value : 0
  return {
    input: num(usage.inputTokens),
    output: num(usage.outputTokens),
    reasoning: num(usage.reasoningTokens),
    cache: {
      read: num(usage.cacheReadTokens),
      write: num(usage.cacheWriteTokens),
    },
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

export function parseToolArguments(raw) {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (trimmed.length === 0) return {}
  try {
    return JSON.parse(trimmed)
  } catch {
    // Keep malformed arguments visible rather than silently inventing input.
    return raw
  }
}

function stepKey(turn, step) {
  return `${turn}:${step}`
}

/**
 * Assign OpenCode ids to durable assistant messages. The ordinal is the
 * number of preceding assistant/attempt settlements for the same turn+step.
 */
export function buildAssistantIdMap(sessionId, eventsAscending) {
  const attemptsByStep = new Map()
  const ids = new Map()
  for (const event of eventsAscending) {
    const data = event?.data ?? {}
    if (event.type === 'assistant/attempt') {
      if (Number.isFinite(data.turn) && Number.isFinite(data.step)) {
        const key = stepKey(data.turn, data.step)
        attemptsByStep.set(key, (attemptsByStep.get(key) ?? 0) + 1)
      }
    } else if (event.type === 'assistant/message') {
      if (Number.isFinite(data.turn) && Number.isFinite(data.step)) {
        const key = stepKey(data.turn, data.step)
        ids.set(event.seq, assistantMessageId(sessionId, data.turn, data.step, attemptsByStep.get(key) ?? 0))
      } else if (nonEmpty(data.message?.id)) {
        ids.set(event.seq, data.message.id)
      }
    }
  }
  return ids
}

function modelRefFromAssistant(data) {
  const source = data?.message?.source
  if (!source || !nonEmpty(source.provider) || !nonEmpty(source.model)) return null
  return { id: source.model, providerID: source.provider }
}

function errorTextFromTool(event, texts) {
  const failure = event?.data?.error
  if (failure && typeof failure.reason === 'string' && failure.reason.trim().length > 0) return failure.reason
  if (failure && typeof failure.message === 'string' && failure.message.trim().length > 0) return failure.message
  if (texts.length > 0) return texts.join('\n')
  return 'Tool failed'
}

function errorTypeFromTool(event) {
  const failure = event?.data?.error
  if (failure && typeof failure.code === 'string' && failure.code.length > 0) return failure.code
  if (failure && typeof failure.name === 'string' && failure.name.length > 0) return failure.name
  return 'tool-error'
}

function toolPartOf({ block, callEvent, resultEvent, turnEnd, assistantTime }) {
  const id = nonEmpty(block.id) ? block.id : nonEmpty(callEvent?.data?.callId) ? callEvent.data.callId : 'tool'
  const name = nonEmpty(block.name) ? block.name : nonEmpty(callEvent?.data?.name) ? callEvent.data.name : 'tool'
  const input = parseToolArguments(block.arguments ?? callEvent?.data?.arguments)
  const created = messageTime(callEvent?.time ?? assistantTime)
  const state = { status: 'running', input }
  const time = { created }

  if (resultEvent) {
    const resultMessage = resultEvent.data?.message ?? {}
    const texts = []
    for (const content of Array.isArray(resultMessage.content) ? resultMessage.content : []) {
      if (content?.type === 'text' && typeof content.text === 'string') texts.push(content.text)
    }
    const isError = resultMessage.isError === true || resultEvent.data?.error !== undefined
    state.status = isError ? 'error' : 'completed'
    state.content = texts.length > 0
      ? texts.map(text => ({ type: 'text', text }))
      : [{ type: 'text', text: '' }]
    if (isError) {
      state.error = { message: errorTextFromTool(resultEvent, texts), type: errorTypeFromTool(resultEvent) }
    }
    const metadata = plainObject(resultEvent.data?.meta)
    if (metadata) state.metadata = metadata
    time.ran = messageTime(resultEvent.time)
    time.completed = messageTime(resultEvent.time)
  } else if (turnEnd) {
    state.status = 'error'
    const kind = turnEnd.data?.reason?.kind ?? 'completed'
    state.content = [{ type: 'text', text: '' }]
    state.error = {
      message: kind === 'aborted' || kind === 'interrupted'
        ? 'Tool call was interrupted'
        : 'Tool result was not recorded',
      type: kind === 'aborted' || kind === 'interrupted' ? 'aborted' : 'missing-result',
    }
  }

  return { type: 'tool', id, name, state, time }
}

function assistantErrorFromTurn(reason) {
  const kind = reason?.kind
  if (kind === 'error') {
    return {
      message: typeof reason.error?.message === 'string' && reason.error.message.length > 0
        ? reason.error.message
        : 'Run failed',
      type: typeof reason.error?.code === 'string' && reason.error.code.length > 0 ? reason.error.code : 'error',
    }
  }
  if (kind === 'blocked') return { message: 'Run was blocked', type: 'blocked' }
  return null
}

async function mapUserMessage(event, sessionId, resolveAttachment) {
  const data = event.data ?? {}
  const texts = []
  const files = []
  let imageIndex = 0
  for (const block of Array.isArray(data.content) ? data.content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text)
    } else if (block?.type === 'image' && block.attachment && typeof resolveAttachment === 'function') {
      try {
        const resolved = await resolveAttachment({ sessionId, attachment: block.attachment })
        if (resolved && typeof resolved.data === 'string') {
          const mime = block.attachment.mediaType
          const attachment = resolved.attachment ?? block.attachment
          files.push({
            data: resolved.data,
            mime,
            name: block.attachment.name ?? attachment.name ?? `image-${++imageIndex}`,
            ...(Number.isFinite(block.attachment.bytes) ? { bytes: block.attachment.bytes } : {}),
            ...(Number.isFinite(block.attachment.width) ? { width: block.attachment.width } : {}),
            ...(Number.isFinite(block.attachment.height) ? { height: block.attachment.height } : {}),
          })
        }
      } catch {
        // A missing durable attachment must not fail the whole transcript.
      }
    }
  }
  const source = data.source ?? {}
  const id = nonEmpty(source.rpcId) ? source.rpcId : nonEmpty(data.id) ? data.id : hashId('msg', 'user', sessionId, event.seq)
  return {
    id,
    type: 'user',
    text: texts.join('\n\n'),
    ...(files.length > 0 ? { files } : {}),
    time: { created: messageTime(event.time) },
  }
}

function mapAssistantMessage(event, sessionId, id, context) {
  const data = event.data ?? {}
  const message = data.message ?? {}
  const content = []
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      content.push({ type: 'text', text: block.text })
    } else if (block?.type === 'reasoning' && typeof block.text === 'string') {
      content.push({ type: 'reasoning', text: block.text })
    } else if (block?.type === 'tool-call') {
      const callId = nonEmpty(block.id) ? block.id : ''
      content.push(toolPartOf({
        block,
        callEvent: callId ? context.toolCalls.get(callId) : undefined,
        resultEvent: callId ? context.toolResults.get(callId) : undefined,
        turnEnd: context.turnEnds.get(data.turn),
        assistantTime: event.time,
      }))
    }
  }
  const tokens = mapUsage(data.usage)
  const model = modelRefFromAssistant(data)
  const result = {
    id,
    type: 'assistant',
    content,
    time: { created: messageTime(event.time) },
  }
  if (tokens) result.tokens = tokens
  if (model) result.model = model
  if (nonEmpty(context.agent)) result.agent = context.agent
  return result
}

function mapIdleMessage(event, sessionId) {
  const data = event.data ?? {}
  const reason = data.reason ?? { kind: 'completed' }
  let outcome
  if (reason.kind === 'error' || reason.kind === 'blocked') outcome = 'failed'
  else if (reason.kind === 'aborted' || reason.kind === 'interrupted') outcome = 'interrupted'
  else outcome = 'succeeded'
  const message = {
    id: idleMessageId(sessionId, data.turn ?? 0, event.seq ?? 0),
    type: 'idle',
    outcome,
    time: { created: messageTime(event.time) },
  }
  if (outcome === 'failed') {
    const error = assistantErrorFromTurn(reason)
    message.error = error ?? { message: 'Run failed', type: 'error' }
  }
  return message
}

/**
 * Map a complete DSH log to OpenCode messages in ascending event order.
 *
 * rawEvents is the full readSession() log. surfaceEvents is readSurface()'s
 * current model surface; only user/assistant messages on that surface are
 * exposed. Tool results stay attached to their assistant tool parts, and a
 * turn/end becomes an idle marker.
 */
export async function mapHistory({ sessionId, rawEvents, surfaceEvents, summary, resolveAttachment }) {
  const events = Array.isArray(rawEvents) ? [...rawEvents].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)) : []
  const surface = Array.isArray(surfaceEvents) ? surfaceEvents : events
  const surfaceSeqs = new Set(surface.map(event => event.seq))
  const assistantIds = buildAssistantIdMap(sessionId, events)
  const turnEnds = new Map()
  const toolCalls = new Map()
  const toolResults = new Map()

  for (const event of events) {
    const data = event.data ?? {}
    if (event.type === 'turn/end') turnEnds.set(data.turn, event)
    else if (event.type === 'tool/call') {
      const id = data.callId
      if (nonEmpty(id)) toolCalls.set(id, event)
    } else if (event.type === 'tool/result') {
      const id = data.message?.toolCallId ?? data.message?.source?.callId
      if (nonEmpty(id)) toolResults.set(id, event)
    }
  }

  const context = {
    toolCalls,
    toolResults,
    turnEnds,
    agent: agentPresetOf(summary),
  }
  const messages = []
  for (const event of events) {
    const data = event.data ?? {}
    if (event.type === 'user/message') {
      if (!surfaceSeqs.has(event.seq) || data.source?.kind !== 'user') continue
      messages.push(await mapUserMessage(event, sessionId, resolveAttachment))
    } else if (event.type === 'assistant/message') {
      if (!surfaceSeqs.has(event.seq)) continue
      const id = assistantIds.get(event.seq) ?? data.message?.id ?? hashId('msg', sessionId, event.seq)
      messages.push(mapAssistantMessage(event, sessionId, id, context))
    } else if (event.type === 'turn/end') {
      messages.push(mapIdleMessage(event, sessionId))
    }
  }
  return messages
}

/** Results of the OpenCode V2 REST endpoints that expose copies of model data. */
export function located(directory, data) {
  return { location: { directory }, data }
}
