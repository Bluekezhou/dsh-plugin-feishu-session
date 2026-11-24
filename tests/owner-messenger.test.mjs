import test from 'node:test'
import assert from 'node:assert/strict'
import * as Lark from '@larksuiteoapi/node-sdk'
import {setImmediate as tick} from 'node:timers/promises'
import {startBoundBridge} from '../sdk-transport.mjs'
import {supervise} from '../supervisor.mjs'

const binding={revision:'one',appId:'cli_1234567890abcdef',openId:'ou_owner',appSecret:'fake'}
test('shared sender restricts recipient and payload, hides SDK errors and honors revocation',async t=>{
  let active=true,fail=false; const reqs=[]
  const sdk={...Lark,WSClient:class{start(){} close(){}},defaultHttpInstance:{async request(req){
    if(req.url.endsWith('tenant_access_token/internal'))return {tenant_access_token:'fake',expire:7200}
    reqs.push(req); if(fail)throw Error('secret token upstream'); return {code:0,data:{message_id:'om_ok'}}
  }}}
  const bridge=startBoundBridge({binding,isCurrent:()=>active,sessions:{ask(){},list(){return []}}},{sdk});t.after(()=>bridge.stop());await tick()
  assert.equal(await bridge.sendOwnerText('日报','day-key'),undefined)
  assert.equal(reqs.length,1); assert.equal(reqs[0].params.receive_id_type,'open_id')
  assert.deepEqual(reqs[0].data,{receive_id:'ou_owner',msg_type:'text',content:'{"text":"日报"}',uuid:'day-key'})
  await assert.rejects(bridge.sendOwnerText({chat_id:'oc_other'},'key'),/参数无效/)
  fail=true; await assert.rejects(bridge.sendOwnerText('text','key'),{message:'飞书通知未确认送达'})
  active=false; await assert.rejects(bridge.sendOwnerText('text','key'),/不可用/);assert.equal(reqs.length,2)
})
test('supervisor checks effective grant before handing any notification to bridge',async t=>{
  let current=binding;const sent=[]; const sup=supervise({load:()=>current,start:()=>({sendOwnerText:(...args)=>sent.push(args),stop(){}})})
  t.after(()=>sup.stop());await sup.sendOwnerText('foo','key');current=null;await assert.rejects(sup.sendOwnerText('bar','key2'))
  current={...binding,revision:'new'};await assert.rejects(sup.sendOwnerText('bar','key2')); assert.deepEqual(sent,[['foo','key']])
})
