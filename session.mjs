import { randomUUID } from 'node:crypto'

const isMain = agent => agent?.session?.header && agent.session.header.origin !== 'subagent' && !(agent.session.header.delegationDepth > 0)

const sourceLabel = '【来自飞书】'
const rejected = (code, message) => Object.assign(new Error(message), { code })
const imageFailure = () => rejected('IMAGE_ADMISSION_FAILED', '图片格式、大小不受支持，或附件服务暂不可用。')
const routeMatches = (a,b) => a?.provider === b?.provider && a?.model === b?.model

async function imageContent(ctx, agent, parts, checkCurrent) {
  const images = []
  for (const p of parts) {
    if (p?.type === 'text' && typeof p.text === 'string') continue
    if (p?.type !== 'image' || !Buffer.isBuffer(p.bytes) || !p.bytes.length || !ctx.attachments.imageLimits.mediaTypes.includes(p.mediaType)) throw imageFailure()
    images.push({data:p.bytes, mediaType:p.mediaType})
  }
  const current = agent.model.current()
  if (current) {
    const info = await ctx.llm.resolveModelInfo(current.provider,current.model)
    checkCurrent()
    if (info.inputModalities !== undefined && !info.inputModalities.includes('image')) throw rejected('IMAGE_MODEL_UNSUPPORTED','当前模型不支持图片输入。')
  }
  checkCurrent()
  if (!routeMatches(current,agent.model.current())) throw imageFailure()
  // This is the binary batch API underlying DSH prompt admission. It validates
  // all rasters and batch limits, then returns normalized immutable refs in order.
  let refs
  try { refs = await ctx.attachments.saveImages(images) } catch { throw imageFailure() }
  checkCurrent()
  if (refs.length !== images.length || !routeMatches(current,agent.model.current())) throw imageFailure()
  let i = 0
  return parts.map(p => p.type === 'image' ? {type:'image',attachment:refs[i++]} : {type:'text',text:p.text})
}

// Persisted sessions that no Agent has loaded yet (every session but the
// restored one after a DSH restart) change slowly, while the Session
// controller listing reads storage; one result is shared across the cards
// that poll every 5 seconds.
const coldTtlMs = 15000, listTimeoutMs = 30000

export function createSessions(ctx) {
  const pending = new Set(), receipts = new Map(), taskChannels = new Map()
  const outboundIds = new Map()
  const disposed = new WeakSet()
  let watchDisposals, closed = false
  ctx.effect(() => () => {
    closed = true
    watchDisposals?.()
    receipts.clear()
    taskChannels.clear()
    cold.items = undefined; cold.at = 0
    for (const stop of pending) stop()
  })
  const archived = id => ctx.workspaceRegistry.archivedSessionIds.includes(id)
  const liveRows = () => ctx.agents.list().filter(agent => isMain(agent) && !archived(agent.id))
    .map(agent => ({ id: agent.id, title: ctx.sessionTitle.get(agent.session)?.title || agent.id }))
  const cold = { items: undefined, at: 0, loading: undefined }
  // The web sidebar lists persisted sessions the same way: header-only reads,
  // titles from the projection cache, never activating an Agent.
  async function coldItems() {
    const controller = ctx.get?.('sessionController')
    if (typeof controller?.list !== 'function') return []
    if (cold.items && Date.now() - cold.at < coldTtlMs) return cold.items
    cold.loading ??= (async () => {
      // SessionController.list answers { items } (its Remote wire value).
      const { items } = await controller.list({}, AbortSignal.timeout(listTimeoutMs))
      cold.items = items
      cold.at = Date.now()
      return items
    })().finally(() => { cold.loading = undefined })
    return cold.loading
  }
  // A session without a live Agent is opened exactly as the web sidebar opens
  // it: the Session controller resumes it with its recorded agent preset and
  // model selection, deduplicating concurrent resumes.
  async function resume(id, isCurrent) {
    const controller = ctx.get?.('sessionController')
    if (closed || archived(id) || isCurrent() !== true || typeof controller?.resolveAgent !== 'function') return undefined
    const result = await controller.resolveAgent(id)
    if (!('error' in result)) return result.agent
    ctx.logger?.warn?.(`[dsh-feishu-session] 无法打开会话 ${id}：${result.error.message}`)
    return undefined
  }
  return {
    isFeishuMessage(session, id) { return outboundIds.get(id) === session },
    // Most recently active first, as in the web sidebar; live sessions keep
    // their position but always carry their current title.
    async list() {
      const rows = new Map()
      for (const item of await coldItems()) {
        // Archiving hides a persisted row at once, even from a cached listing.
        if (!(item.agentAvailable || item.cwd !== undefined) || item.origin === 'subagent' || archived(item.sessionId)) continue
        rows.set(item.sessionId, { id: item.sessionId, title: item.projections?.values.title || (item.blank ? '新会话' : item.sessionId) })
      }
      for (const row of liveRows()) rows.set(row.id, row)
      return [...rows.values()]
    },
    get imageLimits() { return ctx.attachments?.imageLimits },
    inboundChannel(session,id) {
      const receipt=taskChannels.get(id) ?? receipts.get(id);
      return receipt && receipt.session===session && receipt.current() ? receipt.epoch : undefined
    },
    async replyToInbound(session, id, text) {
      const receipt = receipts.get(id)
      if (!receipt || receipt.session !== session || typeof text !== 'string' || !text.trim()) return
      const reply = receipt.reply
      receipt.reply = undefined // text and task are independent one-shot admissions
      if (reply && receipt.current()) await reply(text, receipt.current)
    },
    async taskToInbound(session,id,card,callback) {
      const receipt = receipts.get(id)
      if (!receipt || receipt.session !== session || !receipt.current() || !receipt.task) throw Error('缺少有效的飞书任务收据。')
      const open = receipt.task
      receipt.task = undefined // reserve before I/O; unknown create effects are not retried
      taskChannels.set(id,receipt) // active cards outlive the bounded admission cache
      const release = () => taskChannels.delete(id)
      try { return await open(card,callback,receipt.current,release) } catch (e) { release(); throw e }
    },
    askInbound(id, input, current, reply, epoch, task) { return this.ask(id, input, current, reply, epoch, task) },
    async ask(id, input, isCurrent = () => true, replyReceipt, epoch, task) {
      // A live agent keeps the synchronous steer below; only an unloaded
      // session (every session but the restored one after a restart) awaits.
      let agent = ctx.agents.get(id)
      if (!agent) agent = await resume(id, isCurrent)
      const checkCurrent = () => {
        if (closed || disposed.has(agent) || !isMain(agent) || ctx.agents.get(id) !== agent || ctx.workspaceRegistry.archivedSessionIds.includes(id) || isCurrent() !== true) {
          throw rejected('SESSION_UNAVAILABLE','会话不可用或飞书绑定已失效。')
        }
      }
      checkCurrent()
      const parts = typeof input === 'string' ? [{type:'text',text:input}] : input
      if (!Array.isArray(parts) || !parts.length) throw new Error('不能发送空消息。')
      const hasImage = parts.some(p => p?.type === 'image')
      if (!hasImage && (!parts.every(p => p?.type === 'text' && typeof p.text === 'string') || !parts.some(p => p.text.trim()))) throw new Error('不能发送空消息。')
      const content = hasImage ? await imageContent(ctx, agent, parts, checkCurrent) : parts.map(p => ({type:'text',text:p.text}))
      checkCurrent()
      if (content[0].type === 'text') content[0].text = `${sourceLabel}\n\n${content[0].text}`
      else content.unshift({type:'text',text:sourceLabel})
      const message = { role: 'user', id: randomUUID(), source: { kind: 'user' }, content }
      let turn, admitted = false, reply = ''
      const cleanup = []
      try {
        return await new Promise((resolve, reject) => {
          const fail = reason => reject(new Error(reason))
          const stop = () => fail('会话桥已停止。')
          pending.add(stop)
          cleanup.push(() => pending.delete(stop))
          const timer = setTimeout(() => fail('等待 DSH 回复超时；原消息可能仍在处理。'), 15 * 60_000)
          timer.unref()
          cleanup.push(() => clearTimeout(timer))
          const on = (event, fn) => cleanup.push(ctx.on(event, fn))
          on('agent/disposed', e => { if (e.agent === agent) fail('目标会话已关闭。') })
          on('agent/inbox/discarded', e => { if (e.agent === agent && e.message.id === message.id) fail('消息已从队列移除。') })
          on('agent/inbox/claimed', e => { if (e.agent === agent && e.message.id === message.id) turn = e.turn })
          on('session/event', (session, { type, data }) => {
            if (session !== agent.session || turn === undefined) return
            // A claim can be rejected or rewritten before the model sees it.
            if (type === 'user/message') {
              if (data.id === message.id && !admitted) {
                admitted = true
                if (typeof replyReceipt === 'function' && data.source?.kind === 'user') {
                  const current = () => { try { checkCurrent(); return agent.session === session } catch { return false } }
                  if (current()) {
                    watchDisposals ??= ctx.on('agent/disposed', ({agent}) => { if (agent) disposed.add(agent) })
                    receipts.set(message.id, { session, current, epoch, reply: replyReceipt, task })
                    if (receipts.size > 1024) receipts.delete(receipts.keys().next().value)
                  }
                }
              } else if (data.id !== message.id && data.source.kind === 'user') fail('同一轮混入另一条用户消息，无法确定回复归属。')
              return
            }
            if (data.turn !== turn) return
            if (type === 'step/start') reply = ''
            if (type === 'assistant/message' && admitted) {
              const blocks = data.message.content
              reply = data.interrupted || blocks.some(b => b.type === 'tool-call') ? '' : blocks.filter(b => b.type === 'text').map(b => b.text).join('')
            }
            if (type === 'turn/end') {
              if (data.reason.kind !== 'completed') fail(`DSH 本轮未正常完成：${data.reason.kind}`)
              else if (!admitted || !reply.trim()) fail('本轮没有可确认的最终文本回复。')
              else resolve(reply)
            }
          })
          // Steering lands at the nearest step boundary: a running turn admits
          // the message mid-turn, an idle agent opens a turn for it. Plain
          // inject() never wakes the driver, so an idle or aborting agent would
          // strand the message. Never use whenIdle() as a reply receipt.
          outboundIds.set(message.id, agent.session)
          cleanup.push(() => outboundIds.delete(message.id))
          agent.steer(message)
        })
      } finally {
        for (const dispose of cleanup.reverse()) dispose()
      }
    },
  }
}
