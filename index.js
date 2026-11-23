import { createSessions } from './session.mjs'
import { mountSessionAdmin } from './session-admin.mjs'
import { resolveSessionBinding } from './session-binding.mjs'
import { startBoundBridge } from './sdk-transport.mjs'
import { supervise } from './supervisor.mjs'

export const inject = ['agents', 'sessionTitle', 'workspaceRegistry', 'connection', 'webServer', 'attachments', 'llm']
export function apply(ctx) {
  mountSessionAdmin(ctx)
  const sessions = createSessions(ctx)
  ctx.effect(() => {
    const supervisor = supervise({load: resolveSessionBinding, start: startBoundBridge, sessions, report: message => console.warn('[dsh-feishu-session]', message)})
    return () => supervisor.stop()
  })
}
