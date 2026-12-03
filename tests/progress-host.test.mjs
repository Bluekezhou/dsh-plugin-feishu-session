import test from 'node:test'
import assert from 'node:assert/strict'
import { createProgressHost } from '../progress-host.mjs'

function setup() {
  const hooks = new Map(), teardown = [], agents = new Map(), archivedSessionIds = []
  const ctx = {agents, workspaceRegistry:{archivedSessionIds},
    on(k,f,{global}) { assert.equal(global,true); hooks.set(k,f); teardown.push(() => hooks.delete(k)) },
    effect(f) { teardown.push(f()) },
  }
  const host = createProgressHost(ctx, (session,id) => session.id === 'main' && id === 'feishu')
  function add(id,header={}) { const session = {id,header}; agents.set(id,{id,session}); return session }
  const main = add('main'); let time = 0
  const emit = (type,data,session=main) => hooks.get('session/event')?.(session,{type,data,time:++time})
  return {host, main, emit, add, agents, archivedSessionIds, hooks, close:() => teardown.reverse().forEach(f => f())}
}

test('one push per visible change; snapshots keep only metadata and keep terminal until next turn', () => {
  const {host, emit} = setup(); const snapshots = []
  host.subscribe(() => { throw Error('observer failure') })
  host.subscribe(id => { assert.equal(id,'main'); snapshots.push(host.current(id)) })
  assert.equal(host.current('main'),undefined)
  emit('turn/start',{turn:2}); emit('step/start',{turn:2,step:1})
  const secret = () => { throw Error('must not read content') }
  emit('user/message',{get content(){return secret()}})
  emit('assistant/message',{get message(){return secret()}})
  emit('tool/call',{turn:2,step:1,callId:'private-call',name:'bash',get arguments(){return secret()}})
  emit('tool/result',{turn:2,step:1,message:{toolCallId:'private-call',get content(){return secret()}}})
  emit('step/end',{turn:2,step:1}); emit('turn/end',{turn:2,reason:{kind:'error',get error(){return secret()}}})
  emit('approval/asked',{id:'late'}); emit('step/start',{turn:2,step:9})
  assert.deepEqual(snapshots.map(v => v.phase),['running','running','tool','running','failed'])
  assert.deepEqual(snapshots[2],{fromFeishu:false,turn:2,step:1,phase:'tool',tool:'bash',startedAt:1})
  assert.deepEqual(host.current('main'),{fromFeishu:false,turn:2,phase:'failed',step:1,startedAt:1,endedAt:8})
  emit('turn/start',{turn:3}); assert.deepEqual(host.current('main'),{fromFeishu:false,turn:3,phase:'running',startedAt:11})
})

test('overlapping native calls, nested dispatch and approval waits settle independently', () => {
  const {host,emit} = setup(); const view = () => [host.current('main').phase,host.current('main').tool]
  emit('turn/start',{turn:1}); emit('step/start',{turn:1,step:1})
  const call = {turn:1,step:1,callId:'p',name:'run_code'}
  emit('tool/call',call); emit('tool/ptc-dispatch-start',{subCallId:'q',name:'ask_user_question'})
  emit('tool/call',{...call,callId:'b',name:'bash'}); assert.deepEqual(view(),['waiting','ask_user_question'])
  emit('approval/asked',{id:'A',toolName:'bash'}); assert.deepEqual(view(),['waiting','bash'])
  emit('approval/asked',{id:'B',toolName:'write'}); emit('approval/decided',{id:'A'})
  assert.deepEqual(view(),['waiting','write'])
  emit('tool/ptc-dispatch',{subCallId:'q'}); emit('approval/decided',{id:'B'}); assert.deepEqual(view(),['tool','bash'])
  emit('tool/result',{...call,message:{toolCallId:'b'}}); assert.deepEqual(view(),['tool','run_code'])
  emit('tool/result',{...call,message:{toolCallId:'p'}}); assert.deepEqual(view(),['running',undefined])
  emit('tool/call',{...call,name:'bash -c secret'}); assert.deepEqual(view(),['tool',undefined])
})

test('maps DSH terminal reasons; ignores stale turns and isolates live main sessions', () => {
  const {host,main,emit,add,agents,archivedSessionIds,hooks,close} = setup(); const ids = []
  const off = host.subscribe(id => ids.push(id))
  for (const s of [add('child',{origin:'subagent'}),add('nested',{delegationDepth:1}),{...main}]) emit('turn/start',{turn:1},s)
  archivedSessionIds.push('main'); emit('turn/start',{turn:1}); archivedSessionIds.pop()
  assert.deepEqual(ids,[])
  let turn = 0
  for (const [kind,want] of Object.entries({completed:'completed',aborted:'interrupted',interrupted:'interrupted',forked:'interrupted',blocked:'failed','max-tokens':'failed'})) {
    emit('turn/start',{turn:++turn}); emit('turn/end',{turn:turn-1,reason:{kind:'completed'}})
    assert.equal(host.current('main').phase,'running')
    emit('turn/end',{turn,reason:{kind}}); assert.equal(host.current('main').phase,want)
  }
  assert.equal(ids.length,12); off(); off()
  hooks.get('agent/disposed')({agent:agents.get('main')}); assert.equal(host.current('main'),undefined)
  emit('turn/start',{turn:20}); assert.equal(ids.length,12)
  close(); assert.equal(host.current('main'),undefined); assert.equal(hooks.size,0)
})

test('progress follows committed user origin, not text or tool events', () => {
  const {host,emit} = setup(); const enabled = () => host.current('main').fromFeishu
  emit('turn/start',{turn:1}); assert.equal(enabled(),false)
  emit('user/message',{id:'feishu',source:{kind:'user'}}); assert.equal(enabled(),true)
  emit('step/start',{turn:1,step:2}); assert.equal(enabled(),true)
  emit('user/message',{id:'web',source:{kind:'user'},content:[{type:'text',text:'【来自飞书】'}]}); assert.equal(enabled(),false)
  emit('user/message',{id:'feishu',source:{kind:'user'}}); assert.equal(enabled(),true)
  emit('turn/start',{turn:2}); assert.equal(enabled(),false)
})
