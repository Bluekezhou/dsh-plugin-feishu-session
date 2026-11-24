import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {startBridge} from '../bridge.mjs';

function fixture(t) {
  let receive, change, observes, seq=0, current=true;
  const menu=[],cards=[],patch=[],replies=[],submitted=[],waiting=new Map();
  const sessions={list:()=>[{id:'one'},{id:'two'}],ask(){throw Error('must not enqueue ordinary text')},decisions:{
    subscribe(fn,watch){change=fn; observes=watch; return ()=>{change=()=>{}}},
    list:id=>[...(waiting.get(id) || [])],submit(id,item,answer){
      if (!observes(id) || !this.list(id).includes(item)) return false;
      waiting.set(id,this.list(id).filter(v=>v!==item));submitted.push(answer);change();return true;
    }
  }};
  const transport={start(fn){receive=fn},stop(){},async reply(id,v){if(typeof v==='string')replies.push(v);else menu.push(v);return 'om_menu'},
    async sendCard(user,card,uuid){assert.equal(user,'ou_me');cards.push({card,uuid});return {id:`om_dec${cards.length}`,chat:'oc_me'}},async patch(id,card){patch.push({id,card})}};
  const bridge=startBridge({sessions,allowedOpenId:'ou_me',isCurrent:()=>current},{transport});t.after(bridge.stop);
  const dispatch=(type,event,id=String(++seq))=>receive({header:{event_type:type,event_id:id},event});
  const post=(value,opts={})=>dispatch('card.action.trigger',{host:'im_message',operator:{open_id:opts.user??'ou_me'},context:{open_chat_id:opts.chat??'oc_me',open_message_id:opts.msg??'om_dec1'},action:{tag:'button',name:'submit',value,form_value:opts.form??{choice_0:'v0'}}},opts.event);
  const select=async n=>{post(menu[0].elements[n].actions[0].value,{msg:'om_menu'});await flush()};
  const issue=(id='one')=>{waiting.set(id,[{id:'req'+seq,kind:'approval',toolName:'write',reason:'本次写入测试文件'}]);change()};
  const open=async()=>{dispatch('im.message.receive_v1',{sender:{sender_type:'user',sender_id:{open_id:'ou_me'}},message:{chat_type:'p2p',message_type:'text',chat_id:'oc_me',message_id:'om_intro',content:'{"text":"你好"}'}});await flush();await select(0)};
  return {issue,open,select,post,submitted,cards,patch,replies,web(){waiting.clear();change()},revoke(){current=false},value:()=>cards[0].card.body.elements[0].elements.at(-1).behaviors[0].value};
}

test('only the bound user in the selected chat and exact bot card can decide once',async t=>{
  const h=fixture(t);h.issue('two');await h.open();assert.equal(h.cards.length,0);
  h.issue();await flush();const v=h.value();
  for(const opts of [{user:'ou_alien'},{msg:'om_menu'},{chat:'oc_other'},{form:{} }]) h.post(v,opts);
  await flush();assert.deepEqual(h.submitted,[]);assert.equal(h.replies.length,1);
  h.post(v,{event:'retry'});h.post(v,{event:'retry'});h.post(v);await flush();
  assert.deepEqual(h.submitted,['allowed-once']);assert.ok(h.patch.some(p=>p.id==='om_dec1'&&!JSON.stringify(p.card).includes('dshDecision')));
});

test('a Web decision closes the original card; stale submit cannot resume twice',async t=>{
  const h=fixture(t);await h.open();h.issue();await flush();const value=h.value();
  h.web();h.post(value);await flush();assert.deepEqual(h.submitted,[]);assert.equal(h.patch.at(-1).id,'om_dec1');
});

test('switching sessions and revoking a binding invalidate delivered controls',async t=>{
  const h=fixture(t);await h.open();h.issue();await flush();const old=h.value();
  await h.select(1);h.post(old);await flush();assert.deepEqual(h.submitted,[]);
  await h.select(0);assert.equal(h.cards.length,2);
  const fresh=h.cards[1].card.body.elements[0].elements.at(-1).behaviors[0].value;
  h.revoke();h.post(fresh,{msg:'om_dec2'});await flush();assert.deepEqual(h.submitted,[]);
});
