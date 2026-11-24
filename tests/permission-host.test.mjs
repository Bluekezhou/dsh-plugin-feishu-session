import test from 'node:test'
import assert from 'node:assert/strict'
import { createPermissionHost } from '../permission-host.mjs'

const ids = ['read-only', 'workspace-write', 'danger-full-access']
function fixture() {
  const listeners = new Map(), archived = [], calls = [], specs = new Map(ids.map((id,i) => [id,{sandbox:id,approval:i === 2?'never':'ask'}]))
  let dispose, current = ids[1]
  const agent = { id:'a', status:'idle', session:{id:'a', header:{}} }
  const agents = new Map([['a',agent]])
  const command = {definitionId:'@deepseek-ai/dsh-permission-presets'}
  const ctx = {
    on:(event,fn) => listeners.set(event,fn), effect:fn => {dispose = fn()},
    agents, workspaceRegistry:{archivedSessionIds:archived}, sessionTitle:{get:() => ({title:'项目'})},
    permissionPresets:{ catalog:() => ({options:[...specs.keys(),'auto','custom','other'].map(value=>({value}))}), current:() => current, resolve:id=>specs.get(id) },
    commands:{ find:() => command, async execute(target,line,attachments,signal) {
      calls.push({target,line,attachments,signal}); setNative(line.slice('/permission '.length)); return {result:{kind:'success'}}
    } },
  }
  function setNative(mode) {current = mode; listeners.get('session/event')(agent.session,{type:'permission/preset'})}
  return { host:createPermissionHost(ctx), agent, agents, specs, calls, ctx, archived, setNative, emit:(e,...args)=>listeners.get(e)(...args), close:()=>dispose() }
}

test('offers only catalogued native knob pairs; read is synchronous and side-effect free', () => {
  const {host,specs,calls,ctx} = fixture()
  const first = host.read('a')
  assert.deepEqual(first.modes, ids.map((id,i)=>({id,label:['仅可查看','工作区内修改','完全权限'][i]})))
  assert.equal(first.current, ids[1]); assert.equal(first.title, '项目'); assert.equal(first.idle,true)
  assert.equal(host.read('a').expected,first.expected)
  specs.delete(ids[0]); specs.get(ids[1]).sandbox = ids[2]
  assert.deepEqual(host.read('a').modes.map(m=>m.id), [ids[2]])
  assert.notEqual(host.read('a').expected,first.expected); assert.equal(calls.length,0)
  ctx.commands.find = () => ({definitionId:'shadow'})
  assert.throws(()=>host.read('a'), {code:'PERMISSION_UNAVAILABLE'})
})

test('exact native command with empty attachments, strict full-access confirmation, stale replay and no-op', async () => {
  const {host,agent,calls} = fixture(), before = host.read('a')
  await host.set('a',before.current,before.expected,false)
  for (const bad of [undefined,false,1,'true']) await assert.rejects(host.set('a',ids[2],before.expected,bad),{code:'CONFIRMATION_REQUIRED'})
  assert.equal(calls.length,0)
  const writing = host.set('a',ids[2],before.expected,true)
  assert.equal(calls.length,1); assert.equal(calls[0].target,agent); assert.equal(calls[0].line,'/permission danger-full-access')
  assert.deepEqual(calls[0].attachments,[]); assert.ok(calls[0].signal instanceof AbortSignal)
  await assert.rejects(host.set('a',ids[0],before.expected,false),{code:'PERMISSION_STALE'})
  const after = await writing; assert.equal(after.current,ids[2]); assert.notEqual(after.expected,before.expected)
  assert.equal((await host.set('a',ids[0],after.expected,false)).current,ids[0])
})

test('invalidates on ABA, catalog changes, replacement and busy transitions, never on chat text', async () => {
  const {host,agent,agents,emit,setNative,calls} = fixture(), before = host.read('a'), notified=[]
  const off = host.subscribe(id=>notified.push(id))
  emit('session/event',agent.session,{type:'assistant/message'})
  setNative(ids[0]); setNative(ids[1]); await assert.rejects(host.set('a',ids[2],before.expected,true),{code:'PERMISSION_STALE'})
  const next = host.read('a'); emit('permission-presets/catalog-changed')
  await assert.rejects(host.set('a',ids[0],next.expected,false),{code:'PERMISSION_STALE'})
  const third = host.read('a'); agent.status='running'; emit('agent/status',{agent}); assert.equal(host.read('a').idle,false)
  await assert.rejects(host.set('a',ids[0],host.read('a').expected,false),{code:'SESSION_BUSY'})
  agent.status='idle'; emit('agent/status',{agent}); await assert.rejects(host.set('a',ids[0],third.expected,false),{code:'PERMISSION_STALE'})
  const last = host.read('a'); agents.set('a',{...agent}); await assert.rejects(host.set('a',ids[2],last.expected,true),{code:'PERMISSION_STALE'})
  off(); emit('permission-presets/catalog-changed'); assert.deepEqual(notified,['a','a',undefined,'a','a']); assert.equal(calls.length,0)
})

test('rejects archived, delegated, unavailable sessions, unknown modes and unloading', async () => {
  const {host,agent,archived,calls,close,setNative} = fixture(), initial=host.read('a')
  for (const bad of ['auto','custom','__proto__','read-only\n/other',null]) await assert.rejects(host.set('a',bad,initial.expected,true),{code:'PERMISSION_UNAVAILABLE'})
  for (const header of [{origin:'subagent'},{delegationDepth:1},null]) {
    agent.session.header=header; await assert.rejects(host.set('a',ids[0],initial.expected,true),{code:'SESSION_UNAVAILABLE'})
  }
  agent.session.header={}; archived.push('a'); assert.throws(()=>host.read('a'),{code:'SESSION_UNAVAILABLE'}); archived.pop()
  assert.throws(()=>host.read('missing'),{code:'SESSION_UNAVAILABLE'})
  setNative('custom'); await assert.rejects(host.set('a',ids[0],host.read('a').expected,false),{code:'PERMISSION_UNAVAILABLE'})
  close(); assert.throws(()=>host.read('a'),{code:'SESSION_UNAVAILABLE'}); assert.equal(calls.length,0)
})

test('failed or ineffective command settlement is never reported as success', async () => {
  const {host,ctx} = fixture()
  for (const result of [undefined,{result:{kind:'error'}},{result:{kind:'success'}}]) {
    ctx.commands.execute = async()=>result
    await assert.rejects(host.set('a',ids[0],host.read('a').expected,false),{code:result?.result.kind==='success'?'PERMISSION_STALE':'PERMISSION_FAILED'})
  }
})
