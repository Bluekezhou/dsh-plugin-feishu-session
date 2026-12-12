import { createSessions } from './session.mjs'
import { mountSessionAdmin } from './session-admin.mjs'
import { resolveSessionBinding, sessionDir } from './session-binding.mjs'
import { createSelectionStore } from './selection-store.mjs'
import { startBoundBridge } from './sdk-transport.mjs'
import { supervise } from './supervisor.mjs'
import { createPermissionHost } from './permission-host.mjs'
import { createProgressHost } from './progress-host.mjs'
import { createDecisionHost } from './decision-host.mjs'

export const inject = ['agents', 'sessionTitle', 'workspaceRegistry', 'connection', 'webServer', 'attachments', 'llm', 'userQuestions', 'sessionProjections', 'commands', 'permissionPresets']
export function apply(ctx) {
  mountSessionAdmin(ctx)
  const sessions = createSessions(ctx)
  sessions.decisions = createDecisionHost(ctx)
  sessions.progress = createProgressHost(ctx, sessions.isFeishuMessage)
  sessions.permissions = createPermissionHost(ctx)
  ctx.effect(() => {
    const supervisor = supervise({load: resolveSessionBinding, start: args => startBoundBridge({...args, selections: createSelectionStore(sessionDir(), args.binding)}), sessions, report: message => console.warn('[dsh-feishu-session]', message)})
    ctx.provide('feishuInboundReceipts', { reply: sessions.replyToInbound, channelOf: sessions.inboundChannel, task: sessions.taskToInbound })
    ctx.provide('feishuOwnerMessenger', {sendOwnerText: supervisor.sendOwnerText})
    return () => supervisor.stop()
  })
}
