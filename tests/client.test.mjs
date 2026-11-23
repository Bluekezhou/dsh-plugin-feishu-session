import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const mod={exports:{}};runInNewContext(readFileSync(new URL('../client.js',import.meta.url),'utf8'),{module:mod,URL});
test('settings panel uses host body and title fonts and controls inherit them',()=>{
  const css=readFileSync(new URL('../client.js',import.meta.url),'utf8');
  assert.match(css,/\.fsess-admin\{[^}]*font:var\(--dsw-font-s-14\)/);
  assert.match(css,/\.fsess-admin h2\{[^}]*font:var\(--dsw-font-base-strong-16\)/);
  for(const tag of ['button','input']) assert.match(css,new RegExp(`\\.fsess-admin ${tag}\\{[^}]*font:inherit`));
});
const {request,makeFlow}=mod.exports;
const state={sessionFeishu:{enabled:false,source:null,canReuse:false}};
const seed={bindingId:'session-specific',qr:'data:image/png;base64,AAAA',expiresAt:10000};
const reply=data=>async()=>new Response(JSON.stringify(data));
test('independent owner-only route uses explicit grants and never requires password state',async()=>{
 const {state:s}=await request(async(path,opts)=>{assert.equal(path,'/_vpn-admin/feishu-session');assert.equal(opts.redirect,'error');assert.equal(opts.credentials,'same-origin');assert.deepEqual(JSON.parse(opts.body),{action:'session-feishu-reuse'});return new Response(JSON.stringify({sessionFeishu:{enabled:true,source:'remote',canReuse:true,appSecret:'discard'}}));},'reuse');assert.deepEqual(JSON.parse(JSON.stringify(s)),{enabled:true,source:'remote',canReuse:true});assert.equal((await request(reply({...state,extra:seed}))).extra,undefined);
 await assert.rejects(request(reply({...state,extra:{...seed,qr:'https://other/image'}}),'start'),/error/);
 await assert.rejects(request(async()=>new Response('{}',{status:403})),/denied/);
});
test('independent scan enters OTP confirmation before committing; stale or unmounted flow cannot show QR',async()=>{
 const calls=[],screens=[],timers=new Map();let n=0;
 const f=makeFlow({rpc:async(action,fields)=>{calls.push([action,fields]);return {extra:action==='start'?seed:{phase:'confirm',expiresAt:20000},state};},show:s=>screens.push(s),fail:assert.fail,visible:()=>true,now:()=>0,later:(fn,ms)=>{timers.set(++n,{fn,ms});return n;},clear:id=>timers.delete(id)});
 await f.start();await f.confirm('000000');assert.equal(calls.length,1);assert.equal(screens[0].bindingId,undefined);await [...timers.values()].find(t=>t.ms===2000).fn();assert.equal(screens.at(-1).qr,'');await f.confirm('123456');assert.equal(calls.at(-1)[0],'confirm');assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1)[1])),{bindingId:seed.bindingId,code:'123456'});assert.equal(screens.at(-1),null);await f.dispose();assert.equal(timers.size,0);
});

test('OTP gets its own deadline even when polling straddles QR expiration',async()=>{
 const result=await request(reply({...state,extra:{phase:'confirm',expiresAt:22000}}),'poll');assert.equal(result.extra.expiresAt,22000);
 await assert.rejects(request(reply({...state,extra:{phase:'confirm'}}),'poll'),/error/);await assert.rejects(request(async()=>new Response('{}',{status:410}),'confirm'),/expired/);
 let time=0,n=0,respond;const timers=new Map(),screens=[],errors=[];
 const flow=makeFlow({rpc:async a=>a==='start'?{extra:seed}:a==='poll'?new Promise(r=>respond=r):{},show:s=>screens.push(s),fail:e=>errors.push(e.message),visible:()=>true,now:()=>time,later:(fn,ms)=>{timers.set(++n,{fn,ms});return n;},clear:k=>timers.delete(k)});
 await flow.start();const old=[...timers.values()].find(t=>t.ms===10000);const poll=[...timers.values()].find(t=>t.ms===2000).fn();await Promise.resolve();time=10001;old.fn();assert.deepEqual(errors,[]);respond(result);await poll;assert.equal(screens.at(-1).expiresAt,22000);old.fn();assert.deepEqual(errors,[]);assert.ok(![...timers.values()].includes(old));const otp=[...timers.values()].find(t=>t.ms===11999);time=22000;otp.fn();assert.deepEqual(errors,['expired']);assert.equal(screens.at(-1),null);await flow.dispose();
});
test('reuse and disable display only authorization from the host, not a connectivity claim',async()=>{
 for(const [action,enabled,source] of [['reuse',true,'remote'],['disable',false,null]]){
   const {state}=await request(async(_,opts)=>{assert.equal(JSON.parse(opts.body).action,'session-feishu-'+action);return new Response(JSON.stringify({sessionFeishu:{enabled,source,canReuse:true},extra:{appSecret:'discard'}}));},action);assert.deepEqual(JSON.parse(JSON.stringify(state)),{enabled,source,canReuse:true});
 }
});
