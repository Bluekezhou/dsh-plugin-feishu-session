import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {startBridge} from '../bridge.mjs';

const owner='ou_owner',chat='oc_chat';
function findButton(card,pattern){
  const visit=node=>{if(!node || typeof node!=='object')return;
    if(node.tag==='button' && pattern.test(node.text.content))return node;
    for(const v of Object.values(node)){const b=visit(v);if(b)return b;}
  };return visit(card);
}
test('bound menu dispatch, picker selection and permission callback share only the chosen session',async t=>{
  let recv,n=0,count=0,current='read-only';const cards=new Map(),writes=[];
  const modes=[{id:'read-only',label:'仅可查看'},{id:'workspace-write',label:'工作区内修改'},{id:'danger-full-access',label:'完全权限'}];
  const snapshot=()=>({title:'Greeting',current,modes,expected:`token:${current}`,idle:true});
  const sessions={list:()=>[{id:'s',title:'Greeting'}],ask(){assert.fail('not an agent prompt')},permissions:{read:id=>id==='s'?snapshot():null,async set(id,mode,expected){assert.equal(id,'s');writes.push(mode);current=mode;return snapshot()}}};
  const transport={start(f){recv=f},stop(){},reply(){},sendCard(u,c){assert.equal(u,owner);const id='om_'+ ++count;cards.set(id,c);return {id,chat}},patch(id,c){cards.set(id,c)}};
  const bridge=startBridge({sessions,allowedOpenId:owner},{transport});t.after(()=>bridge.stop());
  const send=async(type,event)=>{recv({header:{event_type:type,event_id:'ev'+ ++n},event});await tick()};
  const menu=(key,u=owner)=>send('application.bot.menu_v6',{operator:{operator_id:{open_id:u}},event_key:key});
  const tap=(id,button,u=owner)=>send('card.action.trigger',{host:'im_message',operator:{open_id:u},context:{open_chat_id:chat,open_message_id:id},action:{tag:'button',value:button.value}});
  await menu('dsh_session_permissions','ou_other');assert.equal(count,0);
  await menu('dsh_session_permissions');assert.equal(count,1);assert.doesNotMatch(JSON.stringify(cards.get('om_1')),/dshPermission/);
  await menu('dsh_switch_session');await tap('om_2',findButton(cards.get('om_2'),/Greeting/));
  await menu('dsh_session_permissions');assert.equal(count,3);const write=findButton(cards.get('om_3'),/工作区内修改/);assert.ok(write);
  await tap('om_3',write,'ou_other');await tap('om_2',write);assert.deepEqual(writes,[]);
  await tap('om_3',write);assert.deepEqual(writes,['workspace-write']);await tap('om_3',write);assert.equal(writes.length,1);
});
