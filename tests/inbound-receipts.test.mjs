import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { startBridge } from '../bridge.mjs';
import { createSessions } from '../session.mjs';

function setup(t) {
  const bus = new EventEmitter(), asks = [], receipts = [], replies = [], cleanup = [];
  const agents = ['one','two'].map(id => ({ id, session: { id, header: {} }, followup(message) { asks.push({ agent: this, message }); } }));
  const sessions = createSessions({ agents:{get:id=>agents.find(a=>a.id===id),list:()=>agents}, workspaceRegistry:{archivedSessionIds:[]}, sessionTitle:{get:()=>null},
    effect:f=>cleanup.push(f()), on:(event,f)=>{bus.on(event,f);return ()=>bus.off(event,f);} });
  let receive, current=true, serial=0;
  const patches=[];
  const transport={start:f=>receive=f,stop(){},reply(id,part,uuid){replies.push({id,part,uuid});return 'om_card';},patch(){},replyReceipt(id,text,uuid,gate){if(gate()){receipts.push({id,text,uuid});return 'om_task';}},patchReceipt(id,card,gate){if(gate())patches.push({id,card});}};
  const bridge=startBridge({sessions,allowedOpenId:'ou_me',isCurrent:()=>current},{transport});
  t.after(()=>{bridge.stop();cleanup.forEach(fn=>fn());});
  const emit=(type,event)=>receive({header:{event_type:type,event_id:'event'+(++serial)},event});
  const say=async(id,open='ou_me',chat_type='p2p')=>{emit('im.message.receive_v1',{sender:{sender_type:'user',sender_id:{open_id:open}},message:{message_id:id,chat_id:'oc_me',chat_type,message_type:'text',content:JSON.stringify({text:'【来自飞书】 hello'})}});await tick();};
  const choose=async(i)=>{emit('card.action.trigger',{host:'im_message',context:{open_chat_id:'oc_me',open_message_id:'om_card'},operator:{open_id:'ou_me'},action:replies[0].part.elements[i].actions[0]});await tick();};
  const admitted=async()=>{const {agent,message}=asks.at(-1); const ev=(type,data)=>bus.emit('session/event',agent.session,{type,data});
    bus.emit('agent/inbox/claimed',{agent,message,turn:1}); ev('user/message',message);ev('assistant/message',{turn:1,message:{content:[{type:'text',text:'normal'}]}});ev('turn/end',{turn:1,reason:{kind:'completed'}});await tick();return message.id;};
  const action=async (action,open_id='ou_me',open_chat_id='oc_me',open_message_id='om_task')=>{emit('card.action.trigger',{host:'im_message',context:{open_chat_id,open_message_id},operator:{open_id},action});await tick();};
  return {sessions,agents,receipts,replies,say,choose,admitted,asks,bridge,action,patches,bus,revoke:()=>{current=false;}};
}

test('only the authorized private inbound and exact admitted session/message pair can redeem once',async t=>{
  const h=setup(t), [s1,s2]=h.agents.map(a=>a.session);
  await h.say('om_select');await h.choose(0);await h.say('om_other','ou_other');await h.say('om_group','ou_me','group');assert.equal(h.asks.length,0);
  await h.say('om_q');await h.sessions.replyToInbound(s1,h.asks[0].message.id,'before admission');
  const id=await h.admitted();const epoch=h.sessions.inboundChannel(s1,id);assert.equal(typeof epoch,'symbol');assert.equal(h.sessions.inboundChannel(s2,id),undefined);assert.equal(h.sessions.inboundChannel(s1,'web-spoof-id'),undefined);await h.sessions.replyToInbound(s1,'web-spoof-id','spoof');await h.sessions.replyToInbound(s2,id,'wrong session');await h.sessions.replyToInbound({...s1},id,'same id, stale instance');
  await Promise.all([h.sessions.replyToInbound(s1,id,'sidecar'),h.sessions.replyToInbound(s1,id,'duplicate')]);
  assert.deepEqual(h.receipts.map(r=>[r.id,r.text]),[['om_q','sidecar']]);assert.notEqual(h.receipts[0].uuid,h.replies.at(-1).uuid);
});
const card=(version,extra={})=>({id:'task-a',version,text:'请选择来源',options:[{label:'原消息',value:'original'}],...extra});
const btnAction = b => ({tag:'button',name:b.name,value:b.behaviors[0].value});

test('task redemption is independent of text reply, requires exact admission and PATCHes only the confirmed bot message',async t=>{
  const h=setup(t),[s,other]=h.agents.map(a=>a.session),values=[],cb=async v=>{values.push(v);return true;};
  await h.say('om_select');await h.choose(0);await h.say('om_source');const id=h.asks[0].message.id;
  await assert.rejects(h.sessions.taskToInbound(s,id,card(1),cb));
  await h.admitted();await h.sessions.replyToInbound(s,id,'text');const epoch=h.sessions.inboundChannel(s,id);assert.equal(typeof epoch,'symbol');
  for (const [session,mid] of [[other,id],[{...s},id],[s,'spoof']]) await assert.rejects(h.sessions.taskToInbound(session,mid,card(1),cb));
  const channel=await h.sessions.taskToInbound(s,id,card(1),cb);
  assert.equal(h.receipts[1].id,'om_source');assert.equal(h.sessions.inboundChannel(s,id),epoch);
  await assert.rejects(h.sessions.taskToInbound(s,id,card(1),cb));
  const old=btnAction(h.receipts[1].text.body.elements[1]);
  await h.action(old,'ou_other');await h.action(old,'ou_me','oc_other');await h.action(old,'ou_me','oc_me','om_other');
  await h.action({...old,value:{...old.value,version:2}});await h.action({...old,name:'unknown'}); assert.deepEqual(values,[]);
  await h.action(old);await h.action(old);assert.deepEqual(values,['original']);
  await assert.rejects(channel.update(card(1),cb));await assert.rejects(channel.update(card(2,{id:'different'}),cb));
  await channel.update(card(2,{input:true}),cb);assert.equal(h.patches[0].id,'om_task');
  const submit=btnAction(h.patches[0].card.body.elements.at(-1).elements.at(-1));
  const option=btnAction(h.patches[0].card.body.elements[1]);
  await h.action({...option,name:'submit',form_value:{answer:'substituted'}});
  await h.action(old);await h.action({...submit,tag:'input',form_value:{answer:'no'}});await h.action({...submit,form_value:{answer:'no',extra:1}});
  assert.deepEqual(values,['original']);
  await h.action({...submit,form_value:{answer:'  补充说明  '}});await h.action({...submit,form_value:{answer:'replay'}});
  await channel.update({id:'task-a',version:3,text:'已完成'});assert.deepEqual(h.patches.map(p=>p.id),['om_task','om_task']);
  await assert.rejects(channel.update(card(4),cb));assert.deepEqual(values,['original','补充说明']);assert.equal(h.asks.length,1);
});
for(const mode of ['switch-back','dispose','replace-agent','revoke','bridge-stop','explicit-close'])test('task callbacks and updates fail closed: '+mode,async t=>{
  const h=setup(t),s=h.agents[0].session,values=[];await h.say('om_select');await h.choose(0);await h.say('om_source');const id=await h.admitted();
  const channel=await h.sessions.taskToInbound(s,id,card(1),v=>values.push(v));const action=btnAction(h.receipts[0].text.body.elements[1]);
  if(mode==='switch-back'){await h.choose(1);await h.choose(0);} else if(mode==='dispose') h.bus.emit('agent/disposed',{agent:h.agents[0]});
  else if(mode==='replace-agent') h.agents[0]={...h.agents[0],session:{...s}}; else if(mode==='bridge-stop')h.bridge.stop();else if(mode==='revoke')h.revoke();else channel.close();
  await h.action(action);await assert.rejects(channel.update(card(2),()=>{}));assert.deepEqual(values,[]);assert.deepEqual(h.patches,[]);
});
for(const mode of ['switch-back','revoke','replace-agent','bridge-restart'])test('stale admission never replies: '+mode,async t=>{
  const h=setup(t), s=h.agents[0].session;await h.say('om_select');await h.choose(0);await h.say('om_q');const id=await h.admitted();
  if(mode==='switch-back'){await h.choose(1);await h.choose(0);} else if(mode==='revoke')h.revoke();else if(mode==='replace-agent') h.agents[0]={...h.agents[0],session:{...s}};else h.bridge.stop();
  await h.sessions.replyToInbound(s,id,'old result');assert.deepEqual(h.receipts,[]);
});
