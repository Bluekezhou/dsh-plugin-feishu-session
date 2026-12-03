import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {createProgressCards} from '../progress-cards.mjs';

function setup(t){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  let listener,enabled=true;const states=new Map(),sent=[],edits=[];
  const host={current:id=>states.get(id),subscribe:fn=>{listener=fn;return ()=>{listener=null}}};
  const transport={async sendCard(user,card,uuid){sent.push({user,card,uuid});return {id:`om_${sent.length}`,chat:'oc_1'}},async patch(id,card){edits.push({id,card})}};
  const p=createProgressCards({host,transport,active:()=>enabled,warn(){}});t.after(p.stop);
  return {sent,edits,transport,select:id=>p.select('oc_1','ou_owner',id),revoke(){enabled=false},event(id,phase,turn=1,fromFeishu=true){states.set(id,{fromFeishu,phase,turn,step:1,startedAt:10000,tool:'read',secret:'neverShowThis'});listener(id)},async tick(ms){t.mock.timers.tick(ms);await flush()}};
}

test('one message per running turn; coalesces busy updates, heartbeats, then stops',async t=>{
  const h=setup(t);h.select('s');h.event('other','running');h.event('s','running');await h.tick(1500);assert.equal(h.sent.length,1);
  h.event('s','tool');h.event('s','waiting');await h.tick(1999);assert.equal(h.edits.length,0);await h.tick(1);assert.match(h.edits[0].card.header.title.content,/等待/);
  await h.tick(15000);assert.equal(h.edits.length,2);h.event('s','completed');await h.tick(2000);await h.tick(60000);
  assert.equal(h.edits.length,3);assert.ok(h.edits.every(x=>x.id==='om_1'));assert.match(h.edits[2].card.header.title.content,/已完成/);assert.doesNotMatch(JSON.stringify([...h.sent,...h.edits]),/neverShowThis/);
  h.event('s','running',2);await h.tick(1500);assert.equal(h.sent.length,2);
});
test('quick turns, old history, switched and revoked sessions do not push new messages',async t=>{
  const h=setup(t);h.event('s','completed');h.select('s');await h.tick(2000);h.event('s','running',2);h.event('s','completed',2);await h.tick(4000);assert.equal(h.sent.length,0);
  h.event('s','running',3);await h.tick(1500);h.select('b');h.event('s','tool',3);await h.tick(2000);assert.match(h.edits.at(-1).card.header.title.content,/停止跟踪/);
  h.event('b','running');h.revoke();await h.tick(2000);assert.equal(h.sent.length,1);
});
test('ambiguous send retries reuse the idempotency key',async t=>{
  const h=setup(t),orig=h.transport.sendCard;let key;h.transport.sendCard=async(...args)=>{if(!key){key=args[2];throw Error('timeout')}return orig(...args)};
  h.select('s');h.event('s','running');await h.tick(1500);await h.tick(2000);assert.equal(h.sent[0].uuid,key);
});

test('non-Feishu input suppresses selected sessions, pending sends and active heartbeats',async t=>{
  const h=setup(t);h.event('s','running',1,false);h.select('s');await h.tick(3000);
  h.event('s','running');h.event('s','tool',1,false);await h.tick(15000);assert.equal(h.sent.length,0);
  h.event('s','running',2);await h.tick(1500);assert.equal(h.sent.length,1);
  h.event('s','tool',2,false);h.event('s','completed',2,false);await h.tick(60000);assert.equal(h.edits.length,0);
});
