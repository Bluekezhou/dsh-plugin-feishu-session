import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {createDecisionSync} from '../decision-sync.mjs';

function fixture(t) {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  const chosen = new Map(), privateChats = new Map([['chat','owner']]);
  const counts = {checks:0,lists:0,sends:0,patches:0};
  const items = new Map();
  let notify,block,subscribed=true;
  const sessions = {
    decisions:{subscribe(fn) {notify=fn;return ()=>{subscribed=false}},list(id){counts.checks++;return items.get(id) ?? []}},
    async list(){counts.lists++;return [{id:'selected'}]}
  };
  const transport = {
    async sendCard(){counts.sends++;await block;return {id:'receipt',chat:'chat'}},
    async patch(){counts.patches++}
  };
  const sync=createDecisionSync({sessions,transport,chosen,privateChats,active:()=>true,serialize:(_,fn)=>Promise.resolve().then(fn),warn:assert.fail});
  t.after(()=>sync.stop());
  return {counts,chosen,items,sync,notify,subscribed:()=>subscribed,block(p){block=p},
    async select(){chosen.set('chat','selected');sync.selectionChanged('chat');await flush()},
    async tick(ms){t.mock.timers.tick(ms);await flush()},
    issue(){items.set('selected',[{id:'req',kind:'approval',toolName:'write',reason:'测试'}])}};
}

test('idle checks back off to one minute without listing history; events wake immediately and stop cancels work',async t=>{
  const h=fixture(t);
  await h.tick(60000);assert.equal(h.counts.checks,0);
  await h.select();assert.equal(h.counts.checks,1);
  for (const ms of [3000,6000,12000,24000,48000,60000,60000]) {
    const before=h.counts.checks;
    await h.tick(ms-1);assert.equal(h.counts.checks,before);
    await h.tick(1);assert.equal(h.counts.checks,before+1);
  }
  assert.equal(h.counts.lists,0);
  h.issue();h.notify();await flush();assert.equal(h.counts.sends,1);
  await h.tick(3000);assert.equal(h.counts.lists,1);assert.equal(h.counts.sends,1);
  h.items.clear();await h.tick(2999);assert.equal(h.counts.patches,0);
  await h.tick(1);assert.equal(h.counts.patches,1);
  h.sync.stop();assert.equal(h.subscribed(),false);
  const before=h.counts.checks;await h.tick(60000);assert.equal(h.counts.checks,before);
});

test('a missed event is repaired, and a burst while sending schedules one immediate closing check',async t=>{
  const h=fixture(t),gate=Promise.withResolvers();
  await h.select();h.block(gate.promise);h.issue();await h.tick(3000);
  assert.equal(h.counts.sends,1);
  h.items.clear();const before=h.counts.checks;
  for (let i=0;i<20;i++) h.notify();
  await h.tick(60000);assert.equal(h.counts.checks,before);
  gate.resolve();await flush();assert.equal(h.counts.checks,before+1);
  assert.equal(h.counts.patches,1);assert.equal(h.counts.sends,1);
  h.chosen.delete('chat');h.sync.selectionChanged('chat');await h.tick(60000);
  assert.equal(h.counts.checks,before+1);
});
