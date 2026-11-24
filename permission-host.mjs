import { randomUUID } from 'node:crypto'

// DSH web profile's three shipped presets. A profile can add or redefine keys;
// never present such a remapping under a trusted product label.
const native = new Map([
  ['read-only', ['仅可查看', 'ask']],
  ['workspace-write', ['工作区内修改', 'ask']],
  ['danger-full-access', ['完全权限', 'never']],
])
const permissionEvents = new Set(['permission/preset', 'sandbox/mode', 'approval/policy'])
const definitionId = '@deepseek-ai/dsh-permission-presets'
const fail = (code, message) => { throw Object.assign(new Error(message), { code }) }

export function createPermissionHost(ctx) {
  const listeners = new Set()
  let versions = new WeakMap(), closed = false
  function invalidate(id, agent) {
    if (id === undefined) versions = new WeakMap()
    else if (agent) versions.delete(agent)
    for (const fn of [...listeners]) { try { fn(id) } catch { /* presentation cannot veto a native event */ } }
  }
  const on = (name, fn) => ctx.on(name, fn, { global:true })
  on('session/event', (session, event) => {
    if (permissionEvents.has(event.type)) invalidate(session.id, ctx.agents.get(session.id))
  })
  for (const event of ['agent/status', 'agent/disposed']) on(event, ({agent}) => invalidate(agent.id, agent))
  on('workspace/session-archived', ({sessionId}) => invalidate(sessionId, ctx.agents.get(sessionId)))
  on('permission-presets/catalog-changed', () => invalidate())
  ctx.effect(() => () => { closed = true; invalidate(); listeners.clear() })

  function inspect(id) {
    const agent = !closed && typeof id === 'string' && ctx.agents.get(id)
    const header = agent?.session?.header
    if (!header || agent.id !== id || agent.session.id !== id || header.origin !== undefined || (header.delegationDepth ?? 0) !== 0 || ctx.workspaceRegistry.archivedSessionIds.includes(id)) {
      fail('SESSION_UNAVAILABLE', '会话不可用或已归档。')
    }
    const command = ctx.commands?.find(agent, 'permission'), presets = ctx.permissionPresets
    if (!presets || command?.definitionId !== definitionId) fail('PERMISSION_UNAVAILABLE', '原生权限命令不可用。')
    const current = presets.current(agent.session), modes = []
    for (const {value:id} of presets.catalog().options) {
      const entry = native.get(id)
      if (!entry) continue
      const spec = presets.resolve(id)
      if (spec.sandbox === id && spec.approval === entry[1]) modes.push({id, label:entry[0]})
    }
    const idle = agent.status === 'idle'
    const fingerprint = JSON.stringify([current, modes, idle])
    let version = versions.get(agent)
    if (!version || version.fingerprint !== fingerprint || version.command !== command) {
      version = {expected:randomUUID(), fingerprint, command}; versions.set(agent, version)
    }
    return {agent, state:{current, modes, idle, expected:version.expected, title:ctx.sessionTitle?.get(agent.session)?.title || id}}
  }
  return {
    read: id => inspect(id).state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async set(id, mode, expected, confirmed) {
      const {agent, state} = inspect(id)
      if (state.expected !== expected) fail('PERMISSION_STALE', '权限卡已过期，请重新查看。')
      if (!state.idle) fail('SESSION_BUSY', '会话运行中，不能修改权限。')
      if (![mode, state.current].every(value => state.modes.some(m => m.id === value))) fail('PERMISSION_UNAVAILABLE', '权限模式不可用。')
      if (mode === state.current) return state
      if (mode === 'danger-full-access' && confirmed !== true) fail('CONFIRMATION_REQUIRED', '完全权限需要再次确认。')
      // The browser's live.command() uses this exact writer. No attachments:
      // the native handler runs synchronously before execute's first await;
      // only settlement / command audit completion is asynchronous.
      versions.delete(agent)
      const execution = await ctx.commands.execute(agent, `/permission ${mode}`, [], new AbortController().signal)
      if (execution?.result?.kind !== 'success') fail('PERMISSION_FAILED', '原生权限命令执行失败。')
      const result = inspect(id)
      if (result.agent !== agent || result.state.current !== mode) fail('PERMISSION_STALE', '会话权限已变化，请重新查看。')
      return result.state
    },
  }
}
