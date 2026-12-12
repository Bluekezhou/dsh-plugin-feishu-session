import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate as next } from 'node:timers/promises';
import { startBridge } from '../bridge.mjs';

function harness(t, { selections, ...overrides } = {}) {
  const children = [], replies = [], warnings = [], asks = [];
  const sessions = {
    list: () => [{ id: 's-a', title: '工作' }, { id: 's-b' }],
    ask: (id, text) => { asks.push([id, text]); return 'ok'; }, ...overrides,
  };
  function spawn(bin, args) {
    assert.equal(bin, 'lark-cli');
    const p = new EventEmitter();
    p.stdout = new PassThrough();
    p.kill = () => { p.killed = true; p.stdout.end(); queueMicrotask(() => p.emit('close', null)); };
    children.push(p);
    if (args[0] === 'im') {
      replies.push({ id: args[args.indexOf('--message-id') + 1], text: args.includes('--text') ? args.at(-1) : undefined, card: args.includes('--content') ? JSON.parse(args.at(-1)) : undefined, key: args[args.indexOf('--idempotency-key') + 1] });
      assert.equal(args[1], '+messages-reply');
      assert.equal(args[args.indexOf('--as') + 1], 'bot');
      queueMicrotask(() => p.emit('close', 0));
    } else assert.deepEqual(args, ['event', '+subscribe', '--event-types', 'im.message.receive_v1,card.action.trigger', '--as', 'bot', '--quiet']);
    return p;
  }
  const bridge = startBridge({ sessions, allowedOpenId: 'ou_me', logger: { warn: msg => warnings.push(msg) }, selections }, { spawn });
  t.after(() => bridge.stop());
  function send(id, text, options = {}) {
    const { chat = 'oc_a', openId = 'ou_me', type = 'text', chatType = 'p2p', senderType = 'user' } = options;
    children[0].stdout.write(JSON.stringify({ header: { event_type: 'im.message.receive_v1' }, event: {
      sender: { sender_type: senderType, sender_id: { open_id: openId } },
      message: { chat_id: chat, message_id: id, message_type: type, chat_type: chatType, content: JSON.stringify(options.body ?? { text }) },
    } }) + '\n');
  }
  function click(id, button, chat = 'oc_a', user = 'ou_me') {
    children[0].stdout.write(JSON.stringify({ header: { event_id: id, event_type: 'card.action.trigger' }, event: { host: 'im_message', operator: { open_id: user }, context: { open_chat_id: chat, open_message_id: 'card_' + id }, action: { value: button.value } } }) + '\n');
  }
  const buttons = () => replies.filter(r => r.card).at(-1).card.elements.flatMap(e => e.actions || []);
  async function select(i = 0) { send('intro', '你好'); await next(); click('select', buttons()[i]); await next(); }
  return { bridge, send, click, select, buttons, replies, asks, children, warnings };
}

test('fails closed on missing or invalid whitelist; filters raw events before session access', async t => {
  assert.throws(() => startBridge({ allowedOpenId: '' }), /open_id/);
  const h = harness(t, { list: () => assert.fail('should not access session list') });
  h.children[0].stdout.write('bad json\n');
  for (const options of [{ openId: 'ou_other' }, { senderType: 'app' }, { chatType: 'group' }, { type: 'image', openId:'ou_other' }]) h.send('om_n', '你好', options);
  await next();
  assert.deepEqual([h.asks, h.replies, h.warnings], [[], [], []]);
});

test('dictated rich text reaches the session; audio prompts for conversion without starting a turn', async t => {
  const h = harness(t); await h.select();
  const post = { content: [[{tag:'text',text:'语音输入'}],[{tag:'text',text:'第二段'}]] };
  h.send('dictated','',{type:'post',body:post}); h.send('localized','',{type:'post',body:{zh_cn:post}});
  h.send('voice','',{type:'audio',body:{file_key:'fixture'}}); await next();
  assert.deepEqual(h.asks,[['s-a','语音输入\n第二段'],['s-a','语音输入\n第二段']]);
  assert.match(h.replies.find(r=>r.id==='voice').text,/语音转为文字/);
});

test('card controls are chat/user-bound, stale choices are rejected and pagination reaches every session', async t => {
  let rows = Array.from({ length: 10 }, (_, i) => ({ id: `s-${i}`, title: `会话 ${i}` }));
  const h = harness(t, { list: () => rows });
  h.send('intro', '你好'); await next();
  const first = h.buttons();
  h.click('cross', first[0], 'oc_x'); h.click('bad-user', first[0], 'oc_a', 'ou_other');
  h.click('next', first.at(-1)); await next();
  assert.equal(h.replies.length, 2); assert.match(h.buttons()[0].text.content, /会话 8/);
  const second = h.buttons();
  h.click('old', first[0]); rows = rows.filter(r => r.id !== 's-9'); h.click('gone', second[1]);
  await next();
  assert.match(h.replies.find(r => r.id === 'card_old').text, /过期/);
  const updated=h.replies.find(r=>r.id==='card_gone').card;assert.ok(updated);
  h.click('fresh-next',h.buttons().at(-1));await next();
  assert.equal(h.buttons()[0].text.content,'会话 8');
  assert.ok(!h.buttons().some(b=>b.text.content==='会话 9'));
  h.click('choose', h.buttons()[0]); h.send('ask', 'hello'); await next();
  assert.match(h.replies.find(r => r.id === 'card_choose').text, /会话 8/);
  assert.deepEqual(h.asks, [['s-8', 'hello']]);
});

test('slow asks do not block switching, captures destinations and deduplicates', async t => {
  const calls = []; let release;
  const h = harness(t, { ask: (id, text) => { calls.push([id, text]); return text === 'one' ? new Promise(r => release = r) : 'ok'; } });
  await h.select(); h.send('B', 'one'); h.send('B', 'one'); h.send('C', 'two');
  h.click('other', h.buttons()[1]); h.click('other', h.buttons()[1]); h.send('D', 'three'); await next();
  assert.deepEqual(calls, [['s-a','one'], ['s-b','three']]); release('late'); await next();
  h.send('C', 'two'); await next();
  assert.deepEqual(calls, [['s-a','one'], ['s-b','three'], ['s-a','two']]);
  assert.equal(h.replies.filter(r => r.id === 'card_other').length, 1);
  assert.equal(h.replies.find(r => r.id === 'B').text, 'late');
});

test('splits UTF-8 output safely and does not return internal exception messages', async t => {
  const long = '😀'.repeat(6000);
  const h = harness(t, { ask(_, text) { if (text === 'err') throw Error('internal-secret'); return long; } });
  await h.select(); h.send('B', 'err'); h.send('C', 'long'); await next();
  assert.match(h.replies.find(r => r.id === 'B').text, /请求失败/); assert.doesNotMatch(h.replies.find(r => r.id === 'B').text, /internal-secret/);
  const parts = h.replies.filter(r => r.id === 'C');
  assert.equal(parts.map(r => r.text).join(''), long); assert.equal(new Set(parts.map(r => r.key)).size, 2);
});

test('stop kills subscriber, skips queued asks and suppresses late replies', async t => {
  let finish; const calls = [];
  const h = harness(t, { ask(_, text) { calls.push(text); return new Promise(r => finish = r); } });
  await h.select(); h.send('B', 'one'); h.send('C', 'two'); await next();
  h.bridge.stop(); h.bridge.stop(); finish('late'); await next();
  assert.deepEqual(calls, ['one']); assert.deepEqual(h.replies.map(r => r.id), ['intro', 'card_select']);
  assert.equal(h.children[0].killed, true);
});

test('a chat keeps its selected session across a bridge restart (DSH restart)', async t => {
  let saved = [];
  const selections = { load: () => saved, save: list => { saved = list; } };
  const first = harness(t, { selections });
  await first.select(1);
  assert.deepEqual(saved, [{ chat: 'oc_a', user: 'ou_me', session: 's-b' }]);
  first.bridge.stop();
  assert.deepEqual(saved, [{ chat: 'oc_a', user: 'ou_me', session: 's-b' }], 'stopping does not erase the selection');
  const second = harness(t, { selections });
  second.send('after', 'hello'); await next(); await next();
  assert.deepEqual(second.asks, [['s-b', 'hello']]);
});
