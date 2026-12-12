import { createSessions } from './session.mjs'
import { sessionDir } from './selection-dir.mjs'
import { createSelectionStore } from './selection-store.mjs'
import { startBoundBridge } from './sdk-transport.mjs'
import { supervise } from './supervisor.mjs'
import { createPermissionHost } from './permission-host.mjs'
import { createProgressHost } from './progress-host.mjs'
import { createDecisionHost } from './decision-host.mjs'

// The bot binding belongs to dsh-plugin-feishu-bot; this plugin only runs the private chat bridge on it.
export const inject = ['agents', 'sessionTitle', 'workspaceRegistry', 'attachments', 'llm', 'userQuestions', 'sessionProjections', 'commands', 'permissionPresets', 'feishuBotSdk']
export function apply(ctx) {
  const sessions = createSessions(ctx)
  sessions.decisions = createDecisionHost(ctx)
  sessions.progress = createProgressHost(ctx, sessions.isFeishuMessage)
  sessions.permissions = createPermissionHost(ctx)
  ctx.effect(() => {
    const bot = ctx.feishuBotSdk
    const supervisor = supervise({load: () => bot.binding(), start: args => startBoundBridge({...args, selections: createSelectionStore(sessionDir(), args.binding)}), sessions, report: message => console.warn('[dsh-feishu-session]', message)})
    const off = bot.onChange(() => supervisor.refresh())
    ctx.provide('feishuInboundReceipts', { reply: sessions.replyToInbound, channelOf: sessions.inboundChannel, task: sessions.taskToInbound })
    return () => { off(); supervisor.stop() }
  })
}
