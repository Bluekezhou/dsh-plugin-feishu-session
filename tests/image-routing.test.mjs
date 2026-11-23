import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {startBridge} from '../bridge.mjs';
import {inboundContent,withImages,imageErrorText} from '../inbound-content.mjs';

const parse=(kind,obj)=>inboundContent(kind,JSON.stringify(obj));
const pic=key=>({tag:'img',image_key:key}); const txt=text=>({tag:'text',text});
test('plain images, localized mixed posts, duplicate images and image files preserve content order',async()=>{
  assert.deepEqual(parse('image',{image_key:'img_a'}).parts,[{type:'image',key:'img_a',resourceType:'image'}]);
  assert.equal(parse('file',{file_key:'file_a',file_name:'拍照.JPEG'}).parts[0].resourceType,'file');
  const {parts}=parse('post',{zh_cn:{title:'标题',content:[[txt('前'),pic('img_a'),txt('中')],[pic('img_a'),txt('后')]]}});
  const keys=[], buf=Buffer.from('fixture');let result;
  await withImages({msg:{replyTo:'om_x',parts},id:'fixed',active:()=>true,transport:{async fetchImage(m,k){keys.push([m,k]);return {bytes:buf,mediaType:'image/png'}}},sessions:{ask(_,p){result=p}}});
  assert.deepEqual(keys,[['om_x','img_a']]);assert.deepEqual(result.map(x=>x.type==='image'?'[图]':x.text),['标题\n前','[图]','中\n','[图]','后']);
  for(const invalid of [null,'','../../file','https://example.org/a']) assert.ok(parse('image',{image_key:invalid}).notice);
  assert.ok(parse('post',{content:[[txt('图呢'),pic(null)]]}).notice);assert.ok(parse('file',{file_name:'data.svg'}).notice);
});

test('whole-message limits, partial failure, revocation and missing downloader cannot deliver text-only prompts',async()=>{
  const {parts}=parse('post',{content:[[pic('img_a'),txt('compare'),pic('img_b')]]});let calls=0,asked=0,ok=true;
  const args={msg:{parts,replyTo:'om_1'},id:'s',active:()=>ok,sessions:{ask(){asked++},imageLimits:{maxImagesPerMessage:1}},transport:{fetchImage(){calls++;return {bytes:Buffer.alloc(3),mediaType:'image/png'}}}};
  assert.match(await withImages(args),/最多 1/);assert.equal(calls,0);
  args.sessions.imageLimits={maxMessageImageBytes:5};assert.match(await withImages(args),/大小限制/);
  args.transport.fetchImage=()=>{throw Object.assign(Error('secret token'),{code:'IMAGE_PERMISSION'})};assert.match(await withImages(args).catch(imageErrorText),/权限/);
  args.transport.fetchImage=()=>{ok=false;return {bytes:Buffer.alloc(1),mediaType:'image/png'}};await withImages(args);assert.equal(asked,0);
});

test('no download before selection or from strangers; retries do not duplicate; switching cannot reroute an in-flight image',async t=>{
  let receive,unblock,seq=0; const replies=[],fetches=[],asks=[];
  const transport={start(fn){receive=fn},stop(){},reply(id,part){replies.push(part);return 'om_card'},patch(){},fetchImage(m,k){fetches.push([m,k]);return new Promise(r=>unblock=()=>r({bytes:Buffer.from('image'),mediaType:'image/jpeg'}))}};
  const bridge=startBridge({sessions:{list:()=>[{id:'a'},{id:'b'}],ask:(...a)=>{asks.push(a);return 'ok'}},allowedOpenId:'ou_me'},{transport});t.after(()=>bridge.stop());
  function dispatch(type,event){receive({header:{event_type:type,event_id:`e${++seq}`},event})}
  function image(id,who='ou_me'){dispatch('im.message.receive_v1',{sender:{sender_type:'user',sender_id:{open_id:who}},message:{message_type:'image',message_id:id,chat_type:'p2p',chat_id:'oc_c',content:'{"image_key":"img_x"}'}})}
  function click(n){dispatch('card.action.trigger',{operator:{open_id:'ou_me'},context:{open_chat_id:'oc_c',open_message_id:'om_card'},host:'im_message',action:replies[0].elements[n].actions[0]})}
  image('om_first');await tick();assert.equal(replies.length,1);assert.equal(fetches.length,0);click(0);await tick();image('om_foreign','ou_other');image('om_second');image('om_second');await tick();click(1);await tick();unblock();await tick();assert.deepEqual(fetches,[['om_second','img_x']]);assert.equal(asks.length,1);assert.equal(asks[0][0],'a');assert.equal(asks[0][1][0].type,'image');
});
