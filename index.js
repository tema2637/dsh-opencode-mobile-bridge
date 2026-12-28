/**
 * DeepSeek Harness host plugin that exposes DSH sessions through the
 * OpenCode Mobile V2 HTTP/SSE protocol.
 */

import { OpenCodeBridge } from './src/bridge.js'

export const inject = [
  'sessionController',
  'sessionQuery',
  'workspaceRegistry',
  'modelController',
  'agentPresets',
]

export function apply(ctx, config = {}) {
  const bridge = new OpenCodeBridge(ctx, config)

  ctx.effect(() => {
    let disposed = false
    void bridge.start().catch(error => {
      if (disposed) return
      const code = error?.code ?? error?.name ?? 'Error'
      console.error(`[opencode-mobile-bridge] start failed (${code})`)
    })
    return () => {
      disposed = true
      void bridge.stop()
    }
  }, 'opencode-mobile-bridge servers')

  ctx.on('session/event', (session, event) => bridge.onSessionEvent(session, event), { global: true })
  ctx.on('agent/assistant-stream', ({ agent, frame }) => bridge.onAssistantStream(agent, frame), { global: true })
}
