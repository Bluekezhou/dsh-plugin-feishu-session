import { randomUUID } from 'node:crypto'
import { canRenderDecision } from './decision-cards.mjs'

const kinds = new Map([['user-questions/request', 'question'], ['approval/request', 'approval']])
const aborted = () => Object.assign(new Error('ask_user_question was aborted before the user answered'), { name:'UserQuestionError', code:'ASK_ABORTED' })

function validAnswer(item, answer) {
  if (!canRenderDecision(item)) return false
  if (item.kind === 'approval') return answer === 'allowed-once' || answer === 'rejected'
  const batch = answer?.answers
  if (!Array.isArray(batch) || batch.length !== item.questions.length || new Set(batch.map(a => a?.id)).size !== batch.length) return false
  return item.questions.every(q => {
    const a = batch.find(a => a?.id === q.id)
    if (!a || !Array.isArray(a.selected) || new Set(a.selected).size !== a.selected.length || !a.selected.every(v => q.options?.some(o => o.label === v))) return false
    if (a.custom !== undefined && typeof a.custom !== 'string') return false
    if (!q.multiSelect && (a.selected.length > 1 || (a.selected.length && a.custom))) return false
    return q.intent?.kind !== 'approval' || (a.selected.length === 1 && a.custom === undefined)
  })
}

// These are native waterfall results, never injected chat messages or synthetic audit events.
export function createDecisionHost(ctx, { maxWaitMs = 15 * 60_000 } = {}) {
  const observers = new Set(), pending = new Map(), branches = new WeakMap(), continued = new WeakMap()
  // Only the exact live tool call can supply arguments. Never inspect a full
  // transcript or guess from a neighboring call, reason text, or tool name.
  const calls = new WeakMap()
  ctx.on('session/event', (session, { type, data }) => {
    if (type === 'turn/start' || type === 'turn/end') { calls.delete(session); return }
    if (type === 'tool/result') { calls.get(session)?.delete(data.message.toolCallId); return }
    if (type !== 'tool/call' || typeof data.arguments !== 'string' || data.arguments.length > 16000) return
    let live = calls.get(session)
    if (!live) calls.set(session, live = new Map())
    live.set(data.callId, { name:data.name, text:data.arguments })
  }, { global:true })
  let closed = false, reconcileTimer
  const fallbacks = new Set()
  // Only prompts that have lost their browser answerer need this watchdog.
  function watch(entry) {
    fallbacks.add(entry)
    if (reconcileTimer) return
    reconcileTimer = setInterval(() => { for (const e of fallbacks) e.reconcile() }, 1000)
    reconcileTimer.unref?.()
  }
  function eligible(agent) {
    return !!agent?.session?.header && ctx.agents.get(agent.id) === agent && agent.session.header.origin !== 'subagent' && !(agent.session.header.delegationDepth > 0) && !ctx.workspaceRegistry.archivedSessionIds.includes(agent.id)
  }
  function observed(agent) {
    return !closed && eligible(agent) && [...observers].some(o => { try { return o.active(agent.id) === true } catch { return false } })
  }
  function notify() { for (const o of observers) { try { o.changed() } catch { /* presentation cannot affect native settlement */ } } }

  // DSH 0.2.2-rc.5 / Cordis 4.1.0 waterfall continuations take NO arguments. Its dispatch
  // instrumentation receives the actual invocation argument array before listeners.
  // Give this one delivery a cancellable copy, without mutating the caller's
  // (possibly frozen) request or aborting its Turn. Without this seam we delegate.
  ctx.on('internal/dispatch', (mode, event, args) => {
    if (closed || mode !== 'waterfall' || !kinds.has(event)) return
    const req = args[0]
    if (!eligible(req?.agent) || req.signal?.aborted) return
    const controller = new AbortController()
    const copy = { ...req, signal: req.signal ? AbortSignal.any([controller.signal, req.signal]) : controller.signal }
    branches.set(copy, { controller, parent: req.signal }); args[0] = copy
  }, { global:true })

  for (const [event, kind] of kinds) ctx.on(event, (req, next) => {
    const branch = branches.get(req)
    if (!branch || closed || req.signal.aborted) return next()
    const agent = req.agent
    const item = kind === 'question' ? { id:randomUUID(), kind, questions:req.questions, callId:req.wait?.callId } :
      { id:randomUUID(), kind, toolName:req.toolName, callId:req.callId, reason:req.reason, displayReason:req.displayReason }
    const call = kind === 'approval' && req.callId && calls.get(agent.session)?.get(req.callId)
    if (call && call.name === req.toolName) item.argumentsText = call.text
    let resolve, reject, fallback, timer
    const result = new Promise((yes, no) => { resolve = yes; reject = no })
    function finish(value, error = false, cancelWeb = false) {
      if (!pending.delete(item.id)) return false
      if (fallbacks.delete(entry) && !fallbacks.size) { clearInterval(reconcileTimer); reconcileTimer = undefined }
      clearTimeout(timer); branch.parent?.removeEventListener('abort', cancel)
      if (cancelWeb) branch.controller.abort(aborted())
      if (error) reject(value); else resolve(value)
      notify(); return true
    }
    function cancel() { return kind === 'approval' ? finish('cancelled', false, true) : finish(aborted(), true, true) }
    const entry = { agent, item, finish, cancel, reconcile:() => { if (fallback && !observed(agent)) finish(...fallback) } }
    pending.set(item.id, entry)
    branch.parent?.addEventListener('abort', cancel, { once:true })
    // Call the original continuation exactly once. A prompt may remain live at
    // the Web Gateway with zero clients, to support normal browser reconnection.
    let web
    try { web = Promise.resolve(next()) } catch (err) { web = Promise.reject(err) }
    function webDone(value, error) {
      if (!pending.has(item.id)) return
      const absent = kind === 'approval' ? !error && value === 'unavailable' : error && value?.code === 'NO_PROVIDER'
      if (!absent || !observed(agent) || !canRenderDecision(item)) { finish(value, error); return }
      fallback = [value, error]
      watch(entry)
      timer = setTimeout(() => finish(value, error), maxWaitMs); timer.unref?.()
    }
    web.then(v => webDone(v, false), e => webDone(e, true))
    entry.detach = () => finish(web) // unload preserves any independent browser answerer
    notify(); return result
  }, { prepend:true, global:true })

  function late(agent) {
    const active = ctx.sessionProjections.snapshot(agent.session, ['userQuestions']).values.userQuestions?.active ?? []
    let cache = continued.get(agent)
    if (!cache) continued.set(agent, cache = new Map())
    const queued = new Set([...agent.inbox.nextTurn, ...agent.inbox.nextStep].filter(m => m.source.kind === 'user-question-reply').map(m => m.source.callId))
    const current = new Set()
    for (const q of active) if (q.state === 'continued' && !queued.has(q.callId)) {
      current.add(q.callId)
      if (!cache.has(q.callId)) cache.set(q.callId, {id:randomUUID(), kind:'question', callId:q.callId, questions:q.questions})
    }
    for (const id of cache.keys()) if (!current.has(id)) cache.delete(id)
    return cache
  }
  ctx.on('agent/disposed', ({agent}) => { for (const e of pending.values()) if (e.agent === agent) e.cancel() }, {global:true})
  ctx.sessionProjections.onChanged((_session, key) => { if (key === 'userQuestions') notify() })
  ctx.effect(() => {
    return () => { closed = true; clearInterval(reconcileTimer); observers.clear(); for (const e of pending.values()) e.detach() }
  })
  return {
    subscribe(changed, active = () => false) {
      const o = {changed, active}; observers.add(o)
      return () => { observers.delete(o); for (const e of pending.values()) e.reconcile() }
    },
    list(id) {
      const agent = ctx.agents.get(id)
      if (!observed(agent)) return []
      return [...[...pending.values()].filter(e => e.agent === agent).map(e => e.item), ...late(agent).values()]
    },
    submit(id, item, answer) {
      const agent = ctx.agents.get(id)
      if (!observed(agent) || !item) return false
      const e = pending.get(item.id)
      if (e) return e.agent === agent && validAnswer(e.item, answer) && e.finish(answer, false, true)
      const cache = late(agent), actual = cache.get(item.callId)
      if (!actual || actual.id !== item.id || !validAnswer(actual, answer)) return false
      try {
        const accepted = ctx.userQuestions.answer(agent, actual.callId, answer)
        if (accepted) { cache.delete(actual.callId); notify() }
        return accepted === true
      } catch (err) { if (err?.code === 'REPLY_QUEUED') return false; throw err }
    },
  }
}
