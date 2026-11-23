import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {startBridge} from '../bridge.mjs';
test('bottom menu opens a fresh private picker on cold or warm chat, but only a valid card tap switches',async t=>{
 let recv,seq=0;const cards=[],asks=[];const transport={start(f){recv=f},stop(){},async reply(){return 'om_reply'},patch(){},sendCard(user,card){assert.equal(user,'ou_owner');cards.push(card);return {chat:'oc_chat',id:'om_'+cards.length}}};
 const bridge=startBridge({allowedOpenId:'ou_owner',sessions:{list:()=>[{id:'a'},{id:'b'}],ask:(id,text)=>{asks.push([id,text]);return 'ok'}}},{transport});t.after(()=>bridge.stop());
 function emit(type,event,id='e'+ ++seq){recv({header:{event_type:type,event_id:id},event})}
 function menu(user='ou_owner',key='dsh_switch_session',id){emit('application.bot.menu_v6',{operator:{operator_id:{open_id:user}},event_key:key},id)}
 function click(n,i){emit('card.action.trigger',{host:'im_message',operator:{open_id:'ou_owner'},context:{open_chat_id:'oc_chat',open_message_id:'om_'+n},action:cards[n-1].elements[i].actions[0]})}
 function text(){emit('im.message.receive_v1',{sender:{sender_type:'user',sender_id:{open_id:'ou_owner'}},message:{chat_type:'p2p',message_type:'text',chat_id:'oc_chat',message_id:'om_msg'+seq,content:'{"text":"hi"}'}})}
 menu('ou_stranger');menu('ou_owner','other');menu(undefined,undefined,'dup');menu(undefined,undefined,'dup');await tick();assert.equal(cards.length,1);click(1,0);menu();await tick();assert.equal(cards.length,2);assert.match(cards[1].header.title.content,/当前：a/);click(1,1);text();await tick();click(2,1);text();await tick();assert.deepEqual(asks,[['a','hi'],['b','hi']]);
});
