import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {createPermissionCards} from '../permission-cards.mjs';

const chat='oc_private', user='ou_owner', session='session-a', full='danger-full-access';
const buttons = card => card.elements.flatMap(e=>e.actions || []);
const token = (card,pattern) => buttons(card).find(b=>pattern.test(b.text.content))?.value.dshPermission;
const body = card => card.elements[0].text.content;
function setup(t) {
  t.mock.timers.enable({apis:['Date','setInterval'],now:1000});
  const chosen=new Map([[chat,session]]), privateChats=new Map([[chat,user]]), sent=[],patched=[],sets=[];
  let seq=0, onchange, off=false, active=true;
  const state={title:'工程会话',current:'read-only',expected:'revision:1',idle:true,
    modes:['read-only','workspace-write',full].map(id=>({id,label:id}))};
  const host={read(id){assert.equal(id,session);return {...state};},async set(...args){sets.push(args); state.current=args[1]; state.expected+='+';},
    subscribe(fn){onchange=fn;return ()=>off=true;}};
  const transport={async sendCard(to,c){assert.equal(to,user);sent.push(c);return {id:`om_${sent.length}`,chat};},
    async patch(id,c){patched.push({id,card:c});}};
  const ctrl=createPermissionCards({host,transport,chosen,privateChats,serialize:(id,fn)=>{assert.equal(id,user);return Promise.resolve().then(fn);},
    active:()=>active,warn(){}});
  t.after(ctrl.stop);
  return {ctrl,state,chosen,privateChats,sent,patched,sets,host,transport,off:()=>off,revoke:()=>active=false,
    async change(){onchange(session); await tick();}, latest:()=>patched.at(-1)?.card ?? sent.at(-1),
    open:(p={})=>ctrl.open({user,chat,id:`m:${++seq}`,...p}),act:(tok,p={})=>ctrl.act({user,chat,replyTo:'om_1',id:`a:${++seq}`,token:tok,...p})};
}

test('menu binds its receipt and shows no writable buttons without explicit private selection',async t=>{
  const h=setup(t); h.chosen.clear();
  assert.equal(await h.open({chat:undefined}),chat); assert.match(body(h.latest()),/尚未选择会话/);assert.deepEqual(buttons(h.latest()),[]);
  h.privateChats.set(chat,'other'); await h.open(); assert.equal(h.sent.length,1);
  h.privateChats.set(chat,user);h.chosen.set(chat,session);
  h.transport.sendCard=async (_,c)=>{h.sent.push(c);return {id:'om_1',chat:'other'};};assert.equal(await h.open(),undefined);
  await h.act(token(h.latest(),/工作区/));assert.deepEqual(h.sets,[]);
});

test('opaque single-use tokens require the original user, chat, receipt, and snapshot',async t=>{
  const h=setup(t);await h.open(); const card=h.latest(), work=token(card,/工作区/), danger=token(card,/完全权限/);
  assert.match(body(card),/工程会话/);for(const b of buttons(card)){assert.deepEqual(Object.keys(b.value),['dshPermission']);assert.match(b.value.dshPermission,/^[\da-f-]{36}$/);}
  for(const p of [{user:'other'},{chat:'other'},{replyTo:'om_other'},{id:''}])await h.act(work,p);
  h.privateChats.delete(chat);await h.act(work);h.privateChats.set(chat,user);assert.deepEqual(h.sets,[]);
  assert.deepEqual(buttons(card).map(b=>b.text.content),['✓ 仅可查看','切换为工作区内修改','切换为完全权限']);
  await h.act(token(card,/✓/));assert.deepEqual(h.sets,[]);
  await h.act(work);await h.act(work);await h.act(danger);
  assert.deepEqual(h.sets,[[session,'workspace-write','revision:1',false]]);assert.match(body(h.latest()),/当前权限：工作区内修改/);
});

test('full access requires a second event and fresh confirmation token; cancel and replay never grant',async t=>{
  const h=setup(t);await h.open();
  async function stage(){const old=token(h.latest(),/切换为完全权限/);await h.act(old,{id:'a:first'});await h.act(old);
    assert.match(body(h.latest()),/工作区外/);assert.ok(token(h.latest(),/确认开启/));return token(h.latest(),/确认开启/);}
  const a=await stage();await h.act(a,{id:'a:first'});assert.deepEqual(h.sets,[]);
  const b=await stage(); await h.act(token(h.latest(),/取消/));await h.act(b);assert.deepEqual(h.sets,[]);
  const c=await stage(); t.mock.timers.setTime(62000);await h.act(c);assert.deepEqual(h.sets,[]);
  const d=await stage();await h.act(d);await h.act(d);assert.deepEqual(h.sets,[[session,full,'revision:1',true]]);
});

test('web revisions refresh the original card, including busy and unsupported modes, and invalidate stale confirmations',async t=>{
  const h=setup(t);await h.open();await h.act(token(h.latest(),/完全权限/));const confirm=token(h.latest(),/确认开启/);
  h.state.expected='revision:2';await h.act(confirm);assert.deepEqual(h.sets,[]);
  h.state.current='workspace-write';await h.change();assert.match(body(h.latest()),/当前权限：工作区内修改/);
  h.state.idle=false;await h.change();assert.deepEqual(buttons(h.latest()),[]);assert.match(body(h.latest()),/运行/);
  h.state.idle=true;h.state.current='auto';await h.change();assert.deepEqual(buttons(h.latest()),[]);
  assert.ok(h.patched.every(w=>w.id==='om_1'));assert.equal(h.sent.length,1);
});

test('selection A→B→A, replacement, expiry, stop and revocation invalidate old buttons',async t=>{
  const h=setup(t); await h.open();let old=token(h.latest(),/工作区/);
  h.chosen.set(chat,'b');h.ctrl.selectionChanged(chat);h.chosen.set(chat,session);h.ctrl.selectionChanged(chat);await tick();
  await h.act(old);assert.match(body(h.latest()),/已失效/);
  await h.open();old=token(h.sent.at(-1),/工作区/);await h.open();await h.act(old,{replyTo:'om_2'});
  const current=token(h.sent.at(-1),/工作区/);t.mock.timers.setTime(601001);await h.act(current,{replyTo:'om_3'});await h.change();assert.match(body(h.latest()),/过期/);
  await h.open();const last=token(h.sent.at(-1),/工作区/);h.revoke();await h.act(last,{replyTo:'om_4'});h.ctrl.stop();assert.ok(h.off());assert.deepEqual(h.sets,[]);
});

test('native write failure reports the re-read mode on the card; closing an old card is best effort',async t=>{
  const h=setup(t);await h.open();h.host.set=async()=>{throw Error('host');};
  await h.act(token(h.latest(),/工作区/));assert.match(body(h.latest()),/未能确认权限更改/);assert.match(body(h.latest()),/当前权限：仅可查看/);
  const stale=token(h.latest(),/工作区/);h.transport.patch=async()=>{throw Error('patch');};
  assert.equal(await h.open(),chat);assert.equal(h.sent.length,2);await h.act(stale);assert.deepEqual(h.sets,[]);
});

test('invalid host state and ambiguous patch cannot arm tokens',async t=>{
  const h=setup(t);h.state.modes.push({id:'unknown'});await h.open();assert.deepEqual(buttons(h.latest()),[]);
  h.state.modes.pop();await h.change();let ambiguous;
  h.transport.patch=async (_,c)=>{ambiguous=c;throw Error('network');};
  await assert.rejects(h.act(token(h.latest(),/完全权限/)),/network/);
  await h.act(token(ambiguous,/确认开启/));assert.deepEqual(h.sets,[]);
});
