// Live metadata only. Session events are committed boundaries, not token streams.
// Never keep event objects: tool args/results, questions, and failure reasons may contain secrets.
const tracked = new Set(['user/message','turn/start','turn/end','step/start','step/end','tool/call','tool/result',
  'tool/ptc-dispatch-start','tool/ptc-dispatch','approval/asked','approval/decided'])
const identifier = name => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(name) ? name : undefined
const endPhase = kind => kind === 'completed' ? 'completed' :
  ['interrupted','aborted','forked'].includes(kind) ? 'interrupted' : 'failed'

export function createProgressHost(ctx, isFeishuMessage) {
  const observers = new Set()
  let states = new WeakMap(), closed = false
  function eligible(session) {
    return session?.header && session.header.origin !== 'subagent' && !(session.header.delegationDepth > 0)
      && ctx.agents.get(session.id)?.session === session && !ctx.workspaceRegistry.archivedSessionIds.includes(session.id)
  }
  function notify(id) {
    for (const fn of observers) { try { fn(id) } catch { /* never affect the agent loop */ } }
  }
  function publish(session, s, phase, tool, endedAt) {
    const old = s.view
    if (old && old.phase === phase && old.tool === tool && old.step === s.step && old.endedAt === endedAt) return
    s.view = Object.freeze({fromFeishu:old?.fromFeishu ?? false, turn:s.turn, phase, ...(s.step !== undefined && {step:s.step}), ...(tool && {tool}),
      startedAt:s.startedAt, ...(endedAt !== undefined && {endedAt})})
    notify(session.id)
  }
  ctx.on('session/event', (session, event) => {
    if (closed || !tracked.has(event.type) || !eligible(session)) return
    const {type, data, time} = event
    let s = states.get(session)
    if (type === 'turn/start') {
      if (s && data.turn <= s.turn) return
      s = {turn:data.turn, startedAt:time, calls:new Map(), approvals:new Map()}
      states.set(session,s)
      publish(session,s,'running')
      return
    }
    if (!s || s.view.endedAt !== undefined || (data.turn !== undefined && data.turn !== s.turn)) return
    if (type === 'user/message') {
      if (data.source?.kind !== 'user') return
      const fromFeishu = isFeishuMessage(session, data.id)
      if (s.view.fromFeishu !== fromFeishu) {
        s.view = Object.freeze({...s.view, fromFeishu})
        notify(session.id)
      }
      return
    }
    if (type === 'turn/end') {
      s.calls.clear(); s.approvals.clear()
      publish(session,s,endPhase(data.reason.kind),undefined,time)
      return
    }
    if (type === 'step/start') {
      s.step = data.step; s.calls.clear(); s.approvals.clear()
    } else if (data.step !== undefined && data.step !== s.step) return
    switch (type) {
      case 'step/end': s.calls.clear(); s.approvals.clear(); break
      case 'tool/call': s.calls.set(data.callId, identifier(data.name)); break
      case 'tool/result': s.calls.delete(data.message.toolCallId); break
      case 'tool/ptc-dispatch-start': s.calls.set(data.subCallId, identifier(data.name)); break
      case 'tool/ptc-dispatch': s.calls.delete(data.subCallId); break
      case 'approval/asked': s.approvals.set(data.id, identifier(data.toolName)); break
      case 'approval/decided': s.approvals.delete(data.id); break
    }
    // Tool calls (including PTC) and approvals can overlap. Never clear another pending wait.
    let tool, waiting = false
    for (const name of s.calls.values()) {
      tool = name
      if (name === 'ask_user_question') { waiting = true; break }
    }
    for (const name of s.approvals.values()) { waiting = true; tool = name }
    publish(session,s,waiting ? 'waiting' : s.calls.size ? 'tool' : 'running',tool)
  }, {global:true})
  ctx.on('agent/disposed', ({agent}) => {
    if (states.delete(agent.session)) notify(agent.id)
  }, {global:true})
  // Both Cordis listeners are owned by ctx; this effect releases remaining observer/state references.
  ctx.effect(() => () => { closed = true; observers.clear(); states = new WeakMap() })
  return {
    subscribe(fn) {
      if (closed) return () => {}
      const observer = id => fn(id)
      observers.add(observer)
      return () => observers.delete(observer)
    },
    current(id) {
      if (closed) return undefined
      const session = ctx.agents.get(id)?.session
      return eligible(session) ? states.get(session)?.view : undefined
    },
  }
}
