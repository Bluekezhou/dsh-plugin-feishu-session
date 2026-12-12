import { AsyncLocalStorage } from 'node:async_hooks';
import * as Lark from '@larksuiteoapi/node-sdk';
import { startBridge } from './bridge.mjs';
import { createImageFetcher, imageRequestContext } from './image-download.mjs';

const receiptGate = new AsyncLocalStorage();
const types = ['im.message.receive_v1', 'card.action.trigger', 'application.bot.menu_v6'];
// SDK errors can include Axios request configs (Authorization headers and appSecret).
const noop = () => {};
const silent = { fatal: noop, error: noop, warn: noop, info: noop, debug: noop, trace: noop };

// Gate the actual HTTP dispatch as well as the caller: SDK.reply obtains its
// tenant token asynchronously, and revocation can happen during that await.
function guardedHttp(base, active, signal) {
  function request(config) {
    if (!active() || receiptGate.getStore()?.() === false) return Promise.reject(new Error('binding or session revoked'));
    const resourceSignal = config.responseType === 'stream' && imageRequestContext.getStore();
    if (resourceSignal?.aborted) return Promise.reject(new Error('resource download cancelled'));
    return base.request({ ...config, signal: resourceSignal || signal, timeout: config.timeout || 30000,
      ...(resourceSignal ? {maxRedirects:0} : {}) });
  }
  const http = { request };
  for (const method of ['get', 'delete', 'head', 'options']) http[method] = (url, config) => request({ ...config, url, method });
  for (const method of ['post', 'put', 'patch']) http[method] = (url, data, config) => request({ ...config, url, method, data });
  return http;
}

// Keep PATCH separate from reply: it targets the *bot's* message ID from the
// reply receipt, not the user's message that triggered the session picker.
export function createMessageWriter(currentClient) {
  const validId = id => typeof id === 'string' && /^om_[\w-]+$/.test(id);
  return {
    async reply(messageId, part, uuid) {
      const client = currentClient();
      if (!client) return;
      const text = typeof part === 'string';
      const result = await client.im.message.reply({ path: { message_id: messageId }, data: {
        msg_type: text ? 'text' : 'interactive', content: JSON.stringify(text ? { text: part } : part), uuid,
      } });
      if (result?.code !== 0) throw new Error('飞书回复失败');
      // Redeliveries or incomplete receipts are not permission to PATCH another ID.
      return validId(result.data?.message_id) ? result.data.message_id : undefined;
    },
    async sendCard(openId,card,uuid) {
      const client=currentClient(); if (!client) throw Error('飞书绑定已停用');
      const result=await client.im.message.create({params:{receive_id_type:'open_id'},data:{receive_id:openId,msg_type:'interactive',content:JSON.stringify(card),uuid}});
      if (result?.code!==0 || !validId(result.data?.message_id) || !/^oc_[\w-]+$/.test(result.data?.chat_id??'')) throw Error('飞书菜单卡片发送失败');
      return {id:result.data.message_id,chat:result.data.chat_id};
    },
    async patch(messageId, card) {
      const client = currentClient();
      if (!client) throw new Error('飞书绑定已停用');
      if (!validId(messageId) || card?.config?.update_multi !== true) throw new Error('缺少可更新的飞书卡片');
      const result = await client.im.message.patch({
        path: { message_id: messageId }, data: { content: JSON.stringify(card) },
      });
      if (result?.code !== 0) throw new Error('飞书卡片更新失败');
    },
  };
}

// The SDK retries a failed first handshake silently, after a random 0-30 s
// wait and then every 120 s, without calling onError. A bridge that is still
// not connected shortly after the handshake timeout is torn down so the
// supervisor starts a fresh client (whose first attempt is immediate).
const handshakeTimeoutMs = 15000, connectWatchdogMs = 20000;

/** A private SDK client, WebSocket, abort signal, and in-memory token cache per binding. */
export function startBoundBridge({ sessions, binding, isCurrent, logger = console, selections }, { sdk = Lark } = {}) {
  const { appId, appSecret, openId } = binding ?? {};
  if (typeof appId !== 'string' || !/^cli_[\w-]{1,64}$/.test(appId) ||
      typeof appSecret !== 'string' || !appSecret.trim() || typeof isCurrent !== 'function') throw new TypeError('飞书绑定参数无效');
  const abort = new AbortController();
  let ws, dispatcher, client, state = 'starting', watchdog;
  function active() {
    try { return !abort.signal.aborted && isCurrent() === true; } catch { return false; }
  }
  function armWatchdog() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => fail(`飞书长连接 ${connectWatchdogMs / 1000} 秒内未建立，正在重新连接`), connectWatchdogMs);
    watchdog.unref?.();
  }
  function stop() {
    if (abort.signal.aborted) return;
    abort.abort();
    clearTimeout(watchdog);
    dispatcher?.unregister(...types);
    ws?.close({ force: true });
    ws = dispatcher = client = undefined;
  }
  function fail(reason = '飞书连接失败，请检查应用凭据及长连接配置') {
    if (state === 'failed' || abort.signal.aborted) return;
    state = 'failed';
    if (active()) logger.warn?.(reason);
    stop();
  }
  const transport = {
    start(receive) {
      // The owner may publish the new binding immediately after this synchronous call.
      queueMicrotask(() => {
        if (!active()) { stop(); return; }
        // WSClient.start silently returns instead of reporting a noncanonical app ID.
        if (!/^cli_[0-9a-fA-F]{16}$/.test(appId)) { fail(); return; }
        try {
          const cache = new sdk.DefaultCache();
          const common = { appId, appSecret, logger: silent, httpInstance: guardedHttp(sdk.defaultHttpInstance, active, abort.signal) };
          client = new sdk.Client({ ...common, cache });
          dispatcher = new sdk.EventDispatcher({ cache, logger: silent }).register(Object.fromEntries(types.map(type => [type, data => {
            if (!active() || data?.app_id !== appId) return;
            receive({ header: { event_type: type, event_id: data.event_id }, event: data });
            // The SDK can acknowledge immediately; asks and replies run off this callback.
          }])));
          ws = new sdk.WSClient({ ...common, autoReconnect: true, handshakeTimeoutMs,
            onReady: () => { if (!active()) stop(); else { clearTimeout(watchdog); if (state !== 'connected') logger.info?.('飞书长连接已建立'); state = 'connected' } },
            onReconnecting: () => { if (!active()) stop(); else { state = 'reconnecting'; logger.warn?.('飞书长连接断开，正在重连'); armWatchdog() } },
            onReconnected: () => { if (!active()) stop(); else { clearTimeout(watchdog); logger.info?.('飞书长连接已恢复'); state = 'connected' } },
            onError: () => fail(),
          });
          armWatchdog()
          Promise.resolve(ws.start({ eventDispatcher: dispatcher })).catch(() => fail());
        } catch { fail(); }
      });
    },
    fetchImage: createImageFetcher(() => active() ? client : undefined, {signal:abort.signal}),
    ...createMessageWriter(() => active() ? client : undefined),
    replyReceipt(id, part, uuid, current) {
      return receiptGate.run(current, () => current() ? transport.reply(id, part, uuid) : undefined);
    },
    patchReceipt(id, card, current) {
      return receiptGate.run(current, () => current() ? transport.patch(id,card) : Promise.reject(Error('任务卡已失效')));
    },
    stop,
  };
  const bridge = startBridge({ sessions, allowedOpenId: openId, isCurrent: active, logger, selections }, { transport });
  // Consumers can send plain text only to the verified owner. No credentials,
  // arbitrary recipient, general SDK handle, or raw SDK error crosses the boundary.
  async function sendOwnerText(text, uuid) {
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 12000 ||
        typeof uuid !== 'string' || !/^[a-zA-Z0-9_-]{1,50}$/.test(uuid)) throw Error('飞书通知参数无效');
    if (!active() || !client) throw Error('飞书绑定不可用');
    try {
      const result = await client.im.message.create({params:{receive_id_type:'open_id'},data:{
        receive_id:openId, msg_type:'text', content:JSON.stringify({text}), uuid,
      }});
      if (result?.code !== 0 || !/^om_[\w-]+$/.test(result.data?.message_id ?? '')) throw Error();
    } catch { throw Error('飞书通知未确认送达'); }
  }
  return { sendOwnerText, stop: bridge.stop, status: () => state === 'failed' ? state : abort.signal.aborted ? 'stopped' : state };
}
