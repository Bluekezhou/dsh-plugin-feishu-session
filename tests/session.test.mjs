import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createSessions } from '../session.mjs'

function fixture(extra = {}) {
  const bus = new EventEmitter(), sent = [], queued = [], teardown = []
  const agent = { id: 'main', session: {header: {}}, followup: m => queued.push(m), steer: m => sent.push(m) }
  const agents = [agent, {id:'sub',session:{header:{origin:'subagent'}}}, {id:'hidden',session:{header:{delegationDepth:1}}}, {id:'archived',session:{header:{}}}]
  const registry = {archivedSessionIds:['archived']}
  const sessions = createSessions({agents: {list: () => agents, get: id => agents.find(a => a.id === id)}, sessionTitle:{get: () => ({title:'演示'})}, workspaceRegistry:registry, effect: fn => teardown.push(fn()), on: (name, fn) => { bus.on(name,fn); return () => bus.off(name,fn) }, ...extra})
  const ev = (type, data, session = agent.session) => bus.emit('session/event', session, {type, data})
  const claim = (message, turn) => bus.emit('agent/inbox/claimed', {agent, message, turn})
  const answer = (turn,text,session) => ev('assistant/message',{turn,message:{content:[{type:'reasoning',text:'private'}, {type:'text',text}]}},session)
  const end = (turn,kind='completed',session) => ev('turn/end',{turn,reason:{kind}},session)
  return {bus, sent, queued, agent, agents, registry, sessions, ev, claim, answer, end, close: () => teardown.forEach(fn=>fn())}
}

test('Feishu input steers into the nearest step of a running turn instead of queuing a separate turn', async () => {
  const {sessions,sent,queued,ev,claim,answer,end} = fixture()
  const result = sessions.ask('main','运行中追加')
  assert.equal(sent.length,1); assert.equal(queued.length,0)
  // Same turn, before our claim: neither the web prompt nor earlier assistant text is ours.
  ev('user/message',{id:'web',source:{kind:'user'},content:[]}); answer(5,'earlier web text')
  ev('step/start',{turn:5,step:3}); ev('assistant/message',{turn:5,message:{content:[{type:'text',text:'tool output pending'},{type:'tool-call'}]}})
  claim(sent[0],5); ev('user/message',sent[0]); ev('step/start',{turn:5,step:4})
  answer(5,'继续处理'); ev('step/start',{turn:5,step:5}); answer(5,'最终回复'); end(5)
  assert.equal(await result,'最终回复'); assert.equal(queued.length,0)
})

test('lists only live non-archived main sessions and rechecks exact id on send', async () => {
  const {sessions, sent} = fixture()
  assert.deepEqual(await sessions.list(), [{id:'main',title:'演示'}])
  for (const id of ['演示','missing','archived','sub','hidden']) await assert.rejects(sessions.ask(id,'x'))
  await assert.rejects(sessions.ask('main','  ')); assert.equal(sent.length,0)
})

test('a fresh list reflects renames, new live sessions and archiving without reopening the bridge', async () => {
  const agents = [{ id: 'first', session: {header:{}, title:'旧标题'} }]
  const registry = {archivedSessionIds: []}
  const sessions = createSessions({effect() {}, agents: {list: () => agents}, sessionTitle: {get: s => ({title:s.title})}, workspaceRegistry:registry})
  const before = await sessions.list()
  agents[0].session.title = '新标题'; agents.push({id:'second',session:{header:{}, title:'新增'}})
  assert.deepEqual(await sessions.list(), [{id:'first',title:'新标题'}, {id:'second',title:'新增'}])
  registry.archivedSessionIds.push('first'); assert.deepEqual(await sessions.list(), [{id:'second',title:'新增'}]); assert.equal(before[0].title,'旧标题')
})

// After a restart only one session is live; the others exist in persistence
// and are listed the way the web sidebar lists them (SessionController.list).
function coldFixture(items, { resume } = {}) {
  let lists = 0, resumes = 0
  const controller = {
    async list() { lists++; return { items: items.slice() } },
    async resolveAgent(id) { resumes++; const agent = resume?.(id); return agent ? { agent } : { error: new Error('session/not-found') } },
  }
  const h = fixture({ get: name => name === 'sessionController' ? controller : undefined })
  return { ...h, controller, counts: () => ({ lists, resumes }) }
}
const coldItem = (sessionId, extra = {}) => ({ sessionId, agentAvailable: false, updatedAt: 0, running: false, blank: false, cwd: '/tmp', ...extra })
const cached = (asOfSeq, title) => ({ kind: 'cached', asOfSeq, values: { title } })

test('after a restart the picker lists persisted sessions that are not loaded, in sidebar order, and filters archived, subagent and cwd-less rows', async () => {
  const h = coldFixture([
    coldItem('recent', { projections: cached(3, '最近的会话') }),
    coldItem('sub', { origin: 'subagent', parentSessionId: 'main' }),
    coldItem('gone', { cwd: undefined }),
    { ...coldItem('archived'), projections: cached(1, '已归档') },
    coldItem('empty', { blank: true, projections: cached(0, null) }),
    coldItem('untitled'),
    { sessionId: 'main', agentAvailable: true, updatedAt: 0, running: false, blank: true, cwd: '/tmp', projections: { kind: 'sequenced', asOfSeq: 0, values: { title: '旧标题' } } },
  ])
  const expected = [
    { id: 'recent', title: '最近的会话' },
    { id: 'empty', title: '新会话' },
    { id: 'untitled', title: 'untitled' },
    // A live row keeps its position but carries its current title.
    { id: 'main', title: '演示' },
  ]
  assert.deepEqual(await h.sessions.list(), expected)
  // The persisted listing is shared across the cards that poll every 5 seconds;
  // live sessions still appear, rename and archive without a cold refresh.
  h.agents.push({ id: 'fresh', session: { header: {} } })
  assert.deepEqual((await h.sessions.list()).map(row => row.id), ['recent', 'empty', 'untitled', 'main', 'fresh'])
  assert.equal(h.counts().lists, 1)
  h.registry.archivedSessionIds.push('recent')
  assert.deepEqual((await h.sessions.list()).map(row => row.id), ['empty', 'untitled', 'main', 'fresh'])
  assert.equal(h.counts().lists, 1)
})

test('sending to a persisted but unloaded session opens it through the Session controller, then steers and replies', async () => {
  const coldSent = []
  const cold = { id: 'cold', session: { header: {} }, followup(){}, steer: m => coldSent.push(m) }
  const h = coldFixture([coldItem('cold')], { resume: () => { h.agents.push(cold); return cold } })
  const result = h.sessions.ask('cold', '你好')
  await new Promise(setImmediate)
  assert.equal(h.counts().resumes, 1); assert.equal(coldSent.length, 1); assert.equal(h.sent.length, 0)
  h.bus.emit('agent/inbox/claimed', { agent: cold, message: coldSent[0], turn: 1 })
  h.ev('user/message', coldSent[0], cold.session); h.answer(1, '冷会话回复', cold.session); h.end(1, 'completed', cold.session)
  assert.equal(await result, '冷会话回复')
  // The opened session now lists as live; a live session never touches the controller and steers synchronously.
  assert.ok((await h.sessions.list()).some(row => row.id === 'cold' && row.title === '演示'))
  const live = h.sessions.ask('main', '在线'); assert.equal(h.sent.length, 1)
  h.claim(h.sent[0], 1); h.ev('user/message', h.sent[0]); h.answer(1, '在线回复'); h.end(1)
  assert.equal(await live, '在线回复'); assert.equal(h.counts().resumes, 1)
})

test('a session the controller cannot open, or one that is archived or no longer selected, is rejected without steering', async () => {
  const h = coldFixture([coldItem('missing')])
  await assert.rejects(h.sessions.ask('missing', 'x'), { code: 'SESSION_UNAVAILABLE' })
  assert.equal(h.sent.length, 0); assert.equal(h.counts().resumes, 1)
  await assert.rejects(h.sessions.ask('missing', 'x', () => false), { code: 'SESSION_UNAVAILABLE' })
  h.registry.archivedSessionIds.push('missing')
  await assert.rejects(h.sessions.ask('missing', 'x'), { code: 'SESSION_UNAVAILABLE' })
  assert.equal(h.counts().resumes, 1, 'an archived or no longer selected session is never opened')
})

test('Feishu messages have a visible origin line and preserve the original multiline body', async () => {
  const {sessions,sent,ev,claim,answer,end} = fixture()
  const text = '```js\n  print(1)\n```\n'
  const result = sessions.ask('main',text); const [m] = sent
  assert.deepEqual(m.content,[{type:'text',text:'【来自飞书】\n\n'+text}]); assert.equal(m.source.kind,'user')
  claim(m,1); ev('user/message',m); answer(1,'原样回复'); end(1)
  assert.equal(await result,'原样回复')
})

const png = {type:'image',mediaType:'image/png',bytes:Buffer.from([137,80,78,71])}
function imageFixture({save,info} = {}) {
  const refs = [], batches = []
  const limits = {mediaTypes:['image/png','image/jpeg'],maxImagesPerMessage:2}
  const registry = {archivedSessionIds:[]}
  const h = fixture({ workspaceRegistry:registry, attachments:{imageLimits:limits,async saveImages(batch){
    batches.push(batch)
    if (save) return save(batch)
    return batch.map((p,i)=>{const r={attachmentId:`image${i}`,mediaType:p.mediaType,bytes:p.data.length,width:1,height:1};refs.push(r);return r})
  }}, llm:{resolveModelInfo:info || (async()=>({inputModalities:['image','text']}))} })
  h.agent.model = {current:()=>({provider:'example',model:'model'})}
  return {...h, batches, refs, registry, limits}
}

test('saves one ordered binary batch before enqueue and keeps only DSH refs in user history',async()=>{
  const h=imageFixture(); assert.equal(h.sessions.imageLimits,h.limits)
  const response=h.sessions.ask('main',[png,{type:'text',text:'图 A 和 B'},png]); await new Promise(setImmediate)
  assert.deepEqual(h.batches,[[{data:png.bytes,mediaType:'image/png'},{data:png.bytes,mediaType:'image/png'}]])
  const [m]=h.sent;assert.deepEqual(m.content,[{type:'text',text:'【来自飞书】'},{type:'image',attachment:h.refs[0]},{type:'text',text:'图 A 和 B'},{type:'image',attachment:h.refs[1]}]);h.claim(m,1);h.ev('user/message',m);h.answer(1,'看到了');h.end(1);assert.equal(await response,'看到了')
})

test('model refusal and invalid batches never enqueue partial text or images',async()=>{
  const h=imageFixture({info:async()=>({inputModalities:['text']})})
  await assert.rejects(h.sessions.ask('main',[png]),{code:'IMAGE_MODEL_UNSUPPORTED'});assert.equal(h.batches.length,0)
  await assert.rejects(h.sessions.ask('main',[png,{...png,mediaType:'text/html'}]),{code:'IMAGE_ADMISSION_FAILED'})
  const bad=imageFixture({save:async()=>{throw Error('private_path_or_secret')}})
  await assert.rejects(bad.sessions.ask('main',[{type:'text',text:'说明'},png]),e=>e.code==='IMAGE_ADMISSION_FAILED'&&!e.message.includes('private'))
  assert.equal(h.sent.length+bad.sent.length,0)
})

test('revocation during model lookup, and revoke/archive/close/model change during save block delivery',async()=>{
  for(const stage of ['lookup','revoked','archive','close','model']) {
    let ok=true, release; const gate=new Promise(r=>release=r)
    const h=imageFixture({info:async()=>{if(stage==='lookup')await gate;return {}},save:async()=>{await gate;return [{}]}})
    const p=h.sessions.ask('main',[png],()=>ok);await new Promise(setImmediate)
    if(stage==='archive') h.registry.archivedSessionIds.push('main');else if(stage==='close') h.close();else if(stage==='model') h.agent.model.current=()=>({provider:'example',model:'other'});else ok=false
    release();await assert.rejects(p,{code:stage==='model'?'IMAGE_ADMISSION_FAILED':'SESSION_UNAVAILABLE'});assert.equal(h.sent.length,0)
    if(stage==='lookup')assert.equal(h.batches.length,0)
  }
})

test('parallel identical prompts use exact claim, session object, committed user id and turn', async () => {
  const {bus,sessions,sent,ev,claim,answer,end} = fixture()
  const first = sessions.ask('main','一样'), second = sessions.ask('main','一样')
  assert.notEqual(sent[0].id,sent[1].id)
  answer(1,'old'); end(1)
  for (const [i, m] of sent.entries()) {
    const turn = i+2
    claim(m, turn); ev('step/start',{turn,step:1}); ev('user/message', m)
    ev('assistant/message',{turn,message:{content:[{type:'text',text:'working'}, {type:'tool-call'}]}})
    ev('step/start',{turn,step:2}); answer(turn,`reply${i}`)
    answer(turn,'other session',{}); answer(99,'other turn'); end(turn)
  }
  assert.deepEqual(await Promise.all([first,second]),['reply0','reply1']); assert.deepEqual(bus.eventNames(),[])
})

test('discard, rewritten prompt, competing user, failed turn and unload fail closed', async () => {
  for (const scenario of ['discard','dispose','unload','rewrite','mixed','error','empty']) {
    const {sessions,bus,agent,sent,claim,ev,answer,end,close} = fixture()
    const result = sessions.ask('main','hello'); const [m] = sent
    if (scenario === 'discard') bus.emit('agent/inbox/discarded',{agent,message:m})
    else if (scenario === 'dispose') bus.emit('agent/disposed',{agent})
    else if (scenario === 'unload') close()
    else {
      claim(m,1); if (scenario !== 'rewrite') ev('user/message',m)
      if (scenario === 'mixed') ev('user/message',{...m,id:'external'})
      answer(1,'not the final reply'); if (scenario === 'empty') ev('step/start',{turn:1,step:2})
      end(1,scenario === 'error' ? 'error':'completed')
    }
    await assert.rejects(result); assert.deepEqual(bus.eventNames(),[])
  }
})
