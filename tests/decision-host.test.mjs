import test from 'node:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { createDecisionHost } from '../decision-host.mjs'

const questions = [{id:'env', question:'Which?', options:[{label:'test'}]}]
const answer = {answers:[{id:'env',selected:['test']}]}
function fixture(t, opts) {
  const agent = {id:'root',session:{header:{}}, inbox:{nextTurn:[],nextStep:[]}}
  const hooks = new Map(), effects = [], active = []
  const ctx = {
    agents:{get:id => id === agent.id ? agent : undefined}, workspaceRegistry:{archivedSessionIds:[]},
    on(name, callback) { hooks.set(name, callback) }, effect(fn) { effects.push(fn()) },
    sessionProjections:{onChanged(){},snapshot:() => ({values:{userQuestions:{active}}})},
    userQuestions:{answer(a, callId) { a.inbox.nextTurn.push({source:{kind:'user-question-reply',callId}}); return true }},
  }
  const host = createDecisionHost(ctx, opts)
  const off = host.subscribe(()=>{}, id=>id === 'root')
  t.after(() => effects.forEach(f=>f()))
  const ask = (event, req, next) => {
    const args = [Object.freeze({ agent, ...req }), next]
    hooks.get('internal/dispatch')('waterfall', event, args)
    return hooks.get(event)(args[0], () => next(args[0]))
  }
  return {host, ask, agent, hooks, active, ctx, off, dispose:() => effects.forEach(f=>f())}
}

test('installed Cordis dispatches a single scoped waterfall with a cancellable request copy', {skip:!process.env.DSH_INSTALL_DIR}, async t => {
  const install = createRequire(`${process.env.DSH_INSTALL_DIR}/package.json`)
  const { Context } = await import(pathToFileURL(install.resolve('@deepseek-ai/cordis')))
  const { scopeTarget } = await import(pathToFileURL(install.resolve('@deepseek-ai/dsh-scope')))
  const ctx = new Context(), agent = {id:'s',session:{header:{}},inbox:{nextStep:[],nextTurn:[]}}
  t.after(() => ctx.fiber.dispose())
  ctx.provide('agents',{get:id=>id===agent.id && agent}); ctx.provide('workspaceRegistry',{archivedSessionIds:[]})
  ctx.provide('sessionProjections',{onChanged(){},snapshot:()=>({values:{}})})
  let count=0, received
  ctx.on('approval/request', req=>{count++; received=req; return new Promise((_,reject)=>req.signal.addEventListener('abort',()=>reject(req.signal.reason)))})
  const host = createDecisionHost(ctx); host.subscribe(()=>{},id=>id==='s')
  const parent=new AbortController(), req=Object.freeze({agent,toolName:'test',signal:parent.signal})
  const wait=ctx.waterfall(scopeTarget(agent,agent),'approval/request',req,()=>Promise.resolve('unavailable'))
  assert.equal(count,1); assert.notEqual(received, req); assert.equal(received.agent, req.agent)
  const [item]=host.list('s'); assert.equal(host.submit('s',item,'allowed-once'),true)
  assert.equal(await wait,'allowed-once'); assert.equal(received.signal.aborted,true); assert.equal(parent.signal.aborted,false)
})

test('native question: Feishu first cancels the browser delivery, not the calling turn', async t => {
  const {host, ask} = fixture(t), turn = new AbortController()
  let signal
  const waiting = ask('user-questions/request',{questions,signal:turn.signal},req=>{ signal=req.signal; return new Promise((_, reject) => signal.addEventListener('abort',()=>reject(signal.reason))) })
  const [item] = host.list('root')
  assert.equal(host.submit('other',item,answer),false)
  assert.equal(host.submit('root',item,{answers:[]}),false)
  assert.equal(host.submit('root',item,answer),true)
  assert.deepEqual(await waiting,answer); assert.equal(signal.aborted,true); assert.equal(turn.signal.aborted,false)
  assert.equal(host.submit('root',item,answer),false)
})

test('web approval first, and native signal cancellation, both invalidate pending cards', async t => {
  const {host, ask, hooks, agent} = fixture(t), web=Promise.withResolvers()
  hooks.get('session/event')(agent.session,{type:'tool/call',data:{callId:'c',name:'bash',arguments:'{"command":"pwd"}'}})
  const wait=ask('approval/request',{toolName:'bash',callId:'c'},()=>web.promise)
  const [item]=host.list('root'); assert.equal(item.argumentsText,'{"command":"pwd"}')
  web.resolve('rejected'); assert.equal(await wait,'rejected'); assert.equal(host.submit('root',item,'allowed-once'),false)
  const turn=new AbortController(); const w=ask('approval/request',{toolName:'bash',signal:turn.signal},()=>new Promise(()=>{}))
  turn.abort(); assert.equal(await w,'cancelled'); assert.deepEqual(host.list('root'),[])
})

test('no fallback provider: unsubscribing releases native unavailable; disposal preserves live web', async t=>{
  const {off, ask, dispose} = fixture(t)
  const w=ask('approval/request',{toolName:'test'},()=> 'unavailable'); await Promise.resolve(); off()
  assert.equal(await w,'unavailable')
  const web=Promise.withResolvers(), q=ask('user-questions/request',{questions},()=>web.promise)
  dispose(); web.resolve(answer); assert.equal(await q,answer)
})

test('unrepresentable approval fails closed without waiting for a Feishu answer', async t => {
  const {host, ask} = fixture(t)
  const wait = ask('approval/request',{toolName:'bash',callId:'unknown'},()=> 'unavailable')
  const [item] = host.list('root'); assert.equal(host.submit('root',item,'allowed-once'),false)
  assert.equal(await wait,'unavailable'); assert.deepEqual(host.list('root'),[])
})

test('continued calls use native RPC, are session-scoped, re-offer after discard, and reject web races', t => {
  const {host, active, agent, ctx}=fixture(t)
  active.push({state:'continued',callId:'c',questions}); const [item]=host.list('root')
  assert.equal(host.list('root')[0].id,item.id); assert.equal(host.submit('root',item,answer),true)
  assert.deepEqual(host.list('root'),[]); assert.equal(host.submit('root',item,answer),false)
  agent.inbox.nextTurn.length=0; const [retry]=host.list('root'); assert.notEqual(retry.id,item.id)
  ctx.userQuestions.answer=()=>{throw Object.assign(Error(),{code:'REPLY_QUEUED'})}; assert.equal(host.submit('root',retry,answer),false)
  active.length=0; assert.equal(host.submit('root',retry,answer),false)
})

test('fallback watchdog exists only while waiting without a web provider',async t=>{
  const start=t.mock.method(globalThis,'setInterval'), stop=t.mock.method(globalThis,'clearInterval')
  const {host,ask}=fixture(t)
  assert.equal(start.mock.callCount(),0)
  const wait=ask('approval/request',{toolName:'test'},()=> 'unavailable'); await Promise.resolve()
  assert.equal(start.mock.callCount(),1)
  assert.equal(host.submit('root',host.list('root')[0],'rejected'),true)
  assert.equal(await wait,'rejected');assert.equal(stop.mock.callCount(),1)
})
