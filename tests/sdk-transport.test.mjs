import test from 'node:test';
import assert from 'node:assert/strict';
import * as Lark from '@larksuiteoapi/node-sdk';
import { setImmediate as tick } from 'node:timers/promises';
import { createMessageWriter, startBoundBridge } from '../sdk-transport.mjs';

const appId = 'cli_1234567890abcdef', user = 'ou_owner';
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return { resolve, promise }; };

// Use the real 1.77.0 dispatcher, REST client and token manager. Replace only WS and HTTP I/O.
function setup(t, { ask = () => '已处理', askInbound, requestToken, handshake } = {}) {
  let dispatcher, closes = 0, current = true, starts = 0;
  const asks = [], replies = [], patches = [], tokenCalls = [], warnings = [];
  const sdk = { ...Lark, WSClient: class {
    start(opts) { starts++; dispatcher = opts.eventDispatcher; return handshake?.promise; }
    close(opts) { assert.equal(opts.force, true); closes++; }
  }, defaultHttpInstance: { async request(req) {
    if (req.url.endsWith('/tenant_access_token/internal')) {
      tokenCalls.push(req);
      assert.deepEqual(req.data, { app_id: appId, app_secret: 'fixture-secret' });
      await requestToken?.promise;
      return { tenant_access_token: 'fixture-token', expire: 7200 };
    }
    assert.equal(req.headers.Authorization, 'Bearer fixture-token');
    if (req.method.toLowerCase() === 'patch') {
      assert.match(req.url, /messages\/om_card$/);
      patches.push(req); return {code:0,data:{}};
    }
    assert.match(req.url, /messages\/om_[\w]+\/reply$/);
    replies.push(req); return {code:0,data:{message_id:req.data.msg_type === 'interactive' ? 'om_card' : 'om_answer'}};
  } } };
  const bridge = startBoundBridge({ binding: { appId, appSecret: 'fixture-secret', openId: user },
    isCurrent: () => current, sessions: { askInbound, list: () => [{ id: 's1', title: '项目' }], ask: (...args) => { asks.push(args); return ask(...args); } }, logger: { warn: msg => warnings.push(msg) },
  }, { sdk });
  t.after(() => bridge.stop());
  function invoke(type, id, event, app = appId) {
    return dispatcher.invoke({ schema: '2.0', header: { event_id: id, event_type: type, app_id: app }, event }, { needCheck: false });
  }
  async function send(id, text, sender = user, app = appId) {
    await invoke('im.message.receive_v1', id, { sender: { sender_type: 'user', sender_id: { open_id: sender } },
      message: { message_type: 'text', message_id: 'om_' + id, chat_type: 'p2p', chat_id: 'oc_chat', content: JSON.stringify({ text }) } }, app);
    await tick();
  }
  async function select() {
    await send('intro', '你好');
    await send('intro', '你好'); // A retry must not replay this first prompt or open another card.
    assert.deepEqual(asks, []); assert.equal(replies.length, 1);
    const button = JSON.parse(replies[0].data.content).elements[0].actions[0];
    await invoke('card.action.trigger', 'cb', { host: 'im_message', operator: { open_id: user }, context: { open_chat_id: 'oc_chat', open_message_id: 'om_card' }, action: button });
    await tick();
  }
  return { bridge, select, send, asks, tokenCalls, replies, patches, warnings, revoke: () => { current = false; }, get closes() { return closes; }, get starts() { return starts; } };
}

test('real SDK patches the bot reply ID with only serialized shared card content', async () => {
  const calls = []; let code = 0, replyId = 'om_bot_reply', enabled = true;
  const client = new Lark.Client({ appId, appSecret: 'fixture-secret', cache: new Lark.DefaultCache(),
    loggerLevel: Lark.LoggerLevel.fatal, httpInstance: {
      async post() { return { tenant_access_token: 'fake-token', expire: 7200 }; },
      async request(req) {
        if (req.url.endsWith('/tenant_access_token/internal')) return { tenant_access_token: 'fake-token', expire: 7200 };
        calls.push(req);
        return { code, data: { message_id: replyId } };
      },
    },
  });
  const writer = createMessageWriter(() => enabled ? client : undefined);
  const render = content => ({ config: { update_multi: true }, elements: [{ tag: 'markdown', content }] });
  const card = render('开始');
  const id = await writer.reply('om_source', card, 'initial-uuid');
  assert.equal(id, 'om_bot_reply');
  assert.equal(new URL(calls[0].url).pathname, '/open-apis/im/v1/messages/om_source/reply');
  assert.deepEqual(calls[0].data, { msg_type: 'interactive', content: JSON.stringify(card), uuid:'initial-uuid' });
  const updated = render('结束：\"你好\"');
  await writer.patch(id, updated);
  assert.equal(calls[1].method.toLowerCase(), 'patch');
  assert.equal(new URL(calls[1].url).pathname, '/open-apis/im/v1/messages/om_bot_reply');
  assert.deepEqual(calls[1].data, { content: JSON.stringify(updated) });
  assert.equal(calls[1].headers.Authorization, 'Bearer fake-token');
  await assert.rejects(writer.patch(id, {elements:[]}), /缺少/);
  await assert.rejects(writer.patch(undefined, updated), /缺少/); assert.equal(calls.length, 2);
  code = 230020; await assert.rejects(writer.patch(id, updated));
  code = 0; replyId = undefined; assert.equal(await writer.reply('om_source', card, 'another-uuid'), undefined);
  enabled = false; await assert.rejects(writer.patch(id, updated), /停用/); assert.equal(calls.length, 4);
});

test('actual WSClient uses the bound handshake and exposes terminal failures without leaking server errors', async t => {
  const gate = deferred(), requests = [], warnings = [];
  const sdk = { ...Lark, defaultHttpInstance: { request(req) { requests.push(req); return gate.promise; } } };
  const h = startBoundBridge({ binding: { appId, appSecret: 'fixture-secret', openId: user }, isCurrent: () => true,
    sessions: { list() {}, ask() {} }, logger: { warn: s => warnings.push(s) } }, { sdk });
  t.after(() => h.stop()); await tick();
  assert.equal(h.status(), 'starting');
  assert.deepEqual(requests[0].data, { AppID: appId, AppSecret: 'fixture-secret' });
  assert.match(requests[0].url, /\/callback\/ws\/endpoint$/);
  gate.resolve({ code: 999999, data: {}, msg: 'sensitive-upstream-error' }); await tick();
  assert.equal(h.status(), 'failed'); assert.equal(requests[0].signal.aborted, true);
  assert.equal(warnings.length, 1); assert.doesNotMatch(warnings[0], /sensitive|secret/);
});

test('real SDK flattens both event types and sends using binding-specific token and interactive payload', async t => {
  const h = setup(t); await tick();
  await h.send('foreign', '你好', 'ou_other'); await h.send('otherapp', '你好', user, 'cli_0000000000000000');
  assert.equal(h.tokenCalls.length, 0);
  await h.select(); await h.send('q', '/list'); await h.send('q', '/list');
  assert.deepEqual(h.asks, [['s1','/list']]); assert.equal(h.tokenCalls.length, 1);
  assert.deepEqual(h.replies.map(r => r.data.msg_type), ['interactive', 'text']);
  assert.equal(h.patches.length, 1);
  for (const r of [h.replies[0], h.patches[0]]) assert.equal(JSON.parse(r.data.content).config.update_multi, true);
  assert.match(h.replies[1].url, /om_q\/reply$/); assert.equal(JSON.parse(h.replies[1].data.content).text, '已处理');
  assert.deepEqual(h.warnings, []);
});

test('revocation blocks new events, queued asks and completed-but-unsent answers', async t => {
  const turn = deferred(); const h = setup(t, { ask: () => turn.promise }); await tick();
  await h.select(); await h.send('first', 'one'); await h.send('queued', 'two');
  h.revoke(); turn.resolve('late'); await tick(); await h.send('late', '你好');
  assert.deepEqual(h.asks, [['s1', 'one']]); assert.equal(h.replies.length, 1); assert.equal(h.patches.length, 1);
});

test('memory receipt rechecks selection at actual HTTP dispatch, not just before the SDK call', async t => {
  let send;
  const h = setup(t, { askInbound(_, input, selected, reply) { send = reply; return '普通回复'; } });
  await tick(); await h.select(); await h.send('request','记住');
  let authorized = true;
  const delayed = send('private receipt', () => authorized);
  authorized = false; // SDK has not dispatched its HTTP request yet
  await assert.rejects(delayed);
  assert.equal(h.replies.length, 2);
  await send('allowed receipt', () => true);
  assert.match(h.replies.at(-1).url, /om_request\/reply$/);
  assert.notEqual(h.replies.at(-1).data.uuid, h.replies[1].data.uuid);
});

test('real SDK task transport replies to origin and blocks a queued PATCH when its capability closes', async t => {
  let open;
  const h=setup(t,{askInbound(_,input,selected,reply,epoch,create){open=(c,cb)=>create(c,cb,selected,()=>{});return '普通回复';}});
  await tick();await h.select();await h.send('request','开始');
  const card={id:'task',version:1,text:'请选择',options:[{label:'继续',value:'yes'}]};
  const channel=await open(card,async()=>true);
  assert.equal(h.replies.at(-1).data.msg_type,'interactive');assert.match(h.replies.at(-1).url,/om_request\/reply$/);
  await channel.update({...card,version:2},async()=>true);const patches=h.patches.length;
  assert.equal(JSON.parse(h.patches.at(-1).data.content).schema,'2.0');
  const late=channel.update({...card,version:3},async()=>true);await Promise.resolve();channel.close();
  await assert.rejects(late);assert.equal(h.patches.length,patches);
});

test('revoking during SDK token exchange blocks reply at the HTTP boundary', async t => {
  const gate = deferred(), h = setup(t, { requestToken: gate }); await tick(); await h.send('intro', '你好');
  assert.equal(h.tokenCalls.length, 1); h.revoke(); gate.resolve(); await tick();
  assert.deepEqual(h.replies, []);
});

test('stop aborts outstanding HTTP and closes in-flight handshakes; immediate stop never starts', async t => {
  const first = setup(t); first.bridge.stop(); await tick(); assert.equal(first.starts, 0);
  const handshake = deferred(), token = deferred(), h = setup(t, { handshake, requestToken: token }); await tick();
  await h.send('intro', '你好'); h.bridge.stop(); h.bridge.stop();
  assert.equal(h.tokenCalls[0].signal.aborted, true); assert.equal(h.closes, 1);
  handshake.resolve(); token.resolve(); await tick(); assert.deepEqual(h.replies, []);
});

// The SDK retries a failed first handshake silently every 120 s. The bridge
// must not sit in "starting" that long: Feishu reports "app not online".
function silentSetup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const infos = [], warnings = [];
  const sdk = { ...Lark, WSClient: class { constructor(o) { this.opts = o } start() { return new Promise(() => {}) } close() { this.closes = (this.closes ?? 0) + 1 } },
    defaultHttpInstance: { async request() { return { tenant_access_token: 't', expire: 7200 } } } };
  const spawn = () => {
    let client;
    const bridge = startBoundBridge({ binding: { appId, appSecret: 'fixture-secret', openId: user }, isCurrent: () => true,
      sessions: { list: async () => [], ask() {} }, logger: { warn: m => warnings.push(m), info: m => infos.push(m) } },
      { sdk: { ...sdk, WSClient: class extends sdk.WSClient { constructor(o) { super(o); client = this } } } });
    t.after(() => bridge.stop());
    return { bridge, infos, warnings, get callbacks() { return client.opts }, get closes() { return client.closes ?? 0 } };
  }
  return { spawn, infos, warnings };
}

test('a handshake that never completes fails after the 20 s watchdog with a visible reason', async t => {
  const h = silentSetup(t).spawn(); await tick();
  assert.equal(h.bridge.status(), 'starting');
  t.mock.timers.tick(19999); assert.equal(h.bridge.status(), 'starting'); assert.deepEqual(h.warnings, []);
  t.mock.timers.tick(1);
  assert.equal(h.bridge.status(), 'failed'); assert.equal(h.closes, 1); assert.deepEqual(h.warnings, ['飞书长连接 20 秒内未建立，正在重新连接']);
})

test('connection state is logged and a reconnect that stalls is cut short; stop cancels the watchdog', async t => {
  const { spawn, infos, warnings } = silentSetup(t);
  const h = spawn(); await tick();
  h.callbacks.onReady(); assert.equal(h.bridge.status(), 'connected'); assert.deepEqual(infos, ['飞书长连接已建立'])
  h.callbacks.onReady(); assert.deepEqual(infos, ['飞书长连接已建立']) // no duplicate line on a repeated ready
  t.mock.timers.tick(60000); assert.equal(h.bridge.status(), 'connected'); assert.deepEqual(warnings, [])
  h.callbacks.onReconnecting(); assert.equal(h.bridge.status(), 'reconnecting'); assert.deepEqual(warnings, ['飞书长连接断开，正在重连'])
  h.callbacks.onReconnected(); assert.equal(h.bridge.status(), 'connected'); assert.equal(infos.at(-1), '飞书长连接已恢复')
  t.mock.timers.tick(60000); assert.equal(h.bridge.status(), 'connected')
  h.callbacks.onReconnecting(); t.mock.timers.tick(20000)
  assert.equal(h.bridge.status(), 'failed'); assert.match(warnings.at(-1), /20 秒内未建立/)
  const before = warnings.length;
  const stopped = spawn(); await tick(); stopped.bridge.stop()
  t.mock.timers.tick(60000); assert.equal(warnings.length, before); assert.equal(stopped.bridge.status(), 'stopped')
})
