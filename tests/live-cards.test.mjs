import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {startBridge} from '../bridge.mjs';

function setup(t) {
  t.mock.timers.enable({apis:['setInterval','Date'],now:1000});
  let recv, seq=0, active=true, reads=0;
  const rows=[], sent=[], writes=[], asks=[];
  const transport={start(fn){recv=fn}, stop(){}, async reply(id,card){ sent.push({id,card}); return `om_${sent.length}`; }, async patch(id,card){writes.push({id,card});}};
  const sessions={list(){reads++;return rows.slice()}, ask(id,text){asks.push({id,text});return 'ok'}};
  const bridge=startBridge({sessions,allowedOpenId:'ou_me',isCurrent:()=>active,logger:{warn(){}}},{transport});
  t.after(bridge.stop);
  const dispatch=(type,event)=>recv({header:{event_type:type,event_id:`ev${++seq}`},event});
  function say(text){dispatch('im.message.receive_v1',{sender:{sender_type:'user',sender_id:{open_id:'ou_me'}},message:{chat_type:'p2p',message_type:'text',chat_id:'oc_a',message_id:`in_${seq}`,content:JSON.stringify({text})}});}
  function tap(card,token){dispatch('card.action.trigger',{operator:{open_id:'ou_me'},host:'im_message',context:{open_chat_id:'oc_a',open_message_id:card},action:{value:{dshSession:token}}});}
  return {say,tap,rows,sent,writes,asks,transport,bridge,sessions,revoke:()=>active=false,reads:()=>reads,poll:async(n=5000)=>{t.mock.timers.tick(n);await tick()}};
}
const buttons = card => card.elements.flatMap(e=>e.actions||[]);
const token = (card,i) => buttons(card)[i].value.dshSession;

test('empty live card becomes populated; no duplicate writes, selection and pagination patch original',async t=>{
  const h=setup(t);h.say('你好');await tick();assert.match(h.sent[0].card.elements[0].text.content,/暂无/);
  await h.poll();assert.equal(h.writes.length,0);
  for(let i=0;i<9;i++)h.rows.push({id:`s${i}`,title:`名称${i}`});await h.poll();
  const first=h.writes.at(-1).card;assert.equal(first.config.update_multi,true);
  h.tap('om_1',token(first,1));await tick();const selected=h.writes.at(-1).card;assert.match(selected.header.title.content,/当前：名称1/);
  assert.equal(token(selected,1),token(first,1));await h.poll();assert.equal(h.writes.length,2);
  h.tap('om_1',token(selected,8));await tick();const page2=h.writes.at(-1).card;assert.match(page2.header.title.content,/2\/2/);
  h.tap('om_1',token(page2,1));await tick();assert.equal(token(h.writes.at(-1).card,1),token(first,1));
  h.rows.splice(1,1);await h.poll();assert.doesNotMatch(h.writes.at(-1).card.header.title.content,/当前/);
  h.tap('om_1',token(first,1));await tick();h.say('hi');await tick();assert.equal(h.asks.length,0);assert.equal(h.sent.filter(r=>r.card?.config?.update_multi).length>=1,true);
  assert.ok(h.writes.every(w=>w.id==='om_1'));assert.ok(h.sent.every(r=>typeof r.card==='object'));
});

test('patch failure keeps old choice; poll repairs ambiguous result', async t=>{
  const h=setup(t);h.rows.push({id:'a'},{id:'b'});h.say('你好');await tick();const card=h.sent[0].card;
  h.tap('om_1',token(card,0));await tick();const fn=h.transport.patch;h.transport.patch=()=>Promise.reject(Error());
  h.tap('om_1',token(card,1));h.say('target?');await tick();assert.equal(h.asks[0].id,'a');
  h.transport.patch=fn;await h.poll();assert.match(h.writes.at(-1).card.header.title.content,/当前：a/);
});

test('normal first message opens selector once, switching gates later text, and an archived destination does not receive the prompt',async t=>{
  const h=setup(t);h.rows.push({id:'s1',title:'一'},{id:'s2',title:'二'});
  h.say('第一条不转发'); h.say('同一时间的第二条也不转发'); await tick();
  assert.deepEqual(h.asks,[]); assert.equal(h.sent.length,1);const card=h.sent[0].card;
  h.tap('om_1',token(card,0));await tick();assert.deepEqual(h.asks,[]);
  h.say('重新发送');await tick(); h.tap('om_1',token(card,1));h.say(' /list ');await tick();
  const expected=[{id:'s1',text:'重新发送'},{id:'s2',text:' /list '}];assert.deepEqual(h.asks,expected);
  h.rows.pop();h.say('已归档，不应投递');await tick();assert.deepEqual(h.asks,expected);
  const current=h.sent.filter(r=>r.card?.config?.update_multi).at(-1);
  const selector=h.writes.at(-1)?.card;
  assert.ok([current?.card,selector].some(c=>c && buttons(c).some(b=>b.text.content==='一') && !buttons(c).some(b=>b.text.content.includes('二'))));
});

test('slow refresh serializes selection and incoming text; replaced cards cannot change the destination',async t=>{
  const h=setup(t);h.rows.push({id:'s',title:'old'});h.say('你好');await tick();const old=token(h.sent[0].card,0);
  let done;const patch=h.transport.patch;h.transport.patch=async(...args)=>{await new Promise(r=>done=r);await patch(...args)};
  h.rows[0]={id:'s',title:'renamed'};await h.poll();h.tap('om_1',old);h.say('重命名后的消息');await h.poll();assert.deepEqual(h.asks,[]);
  h.transport.patch=patch;done();await tick();assert.deepEqual(h.asks,[{id:'s',text:'重命名后的消息'}]);assert.match(h.writes.at(-1).card.header.title.content,/当前：renamed/);
  h.rows[0]={id:'new',title:'新'};await h.poll(31000);h.say('归档后');await tick();const cardMsg=h.sent.at(-1);assert.ok(cardMsg.card.config.update_multi);
  const newId=`om_${h.sent.length}`,newTok=token(cardMsg.card,0);
  h.tap('om_1',newTok);h.tap(newId,old);await tick();h.say('旧按钮没有选中');await tick();assert.equal(h.asks.length,1);
  h.tap(newId,newTok);h.say('新目的地');await tick();assert.deepEqual(h.asks.at(-1),{id:'new',text:'新目的地'});
});

test('expired active card is replaced on ordinary input while a valid selection still receives it',async t=>{
  const h=setup(t);h.rows.push({id:'a'},{id:'b'});h.say('第一条');await tick();const first=h.sent[0].card;
  h.tap('om_1',token(first,0));await tick();t.mock.timers.setTime(1001+14*86400000);await h.poll();
  h.say('过期后第一次发送');await tick();assert.deepEqual(h.asks,[{id:'a',text:'过期后第一次发送'}]);
  const replacement=h.sent.findIndex((r,i)=>i>0&&r.card?.config?.update_multi);assert.ok(replacement>0);
  h.tap('om_1',token(first,1));h.say('仍是 A');await tick();assert.equal(h.asks.at(-1).id,'a');
  h.tap(`om_${replacement+1}`,token(h.sent[replacement].card,1));h.say('改发 B');await tick();assert.equal(h.asks.at(-1).id,'b');
});

test('revocation, expiry and stop do not emit later refresh writes',async t=>{
  const h=setup(t);h.say('你好');await tick();t.mock.timers.setTime(1001+14*86400000);await h.poll();assert.equal(h.reads(),1);
  h.say('你好');await tick();let release;h.sessions.list=()=>new Promise(r=>release=r);await h.poll();h.revoke();release([{id:'late'}]);await tick();assert.equal(h.writes.length,0);
  h.bridge.stop();await h.poll();assert.equal(h.writes.length,0);
});
