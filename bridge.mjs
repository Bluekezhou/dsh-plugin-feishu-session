import { spawn as nodeSpawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';

import { inboundContent, withImages, imageErrorText } from './inbound-content.mjs';
import { createLiveCards } from './live-cards.mjs';
import { createPermissionCards } from './permission-cards.mjs';
import { createProgressCards } from './progress-cards.mjs';
import { createDecisionSync } from './decision-sync.mjs';
import { createTaskCards } from './task-cards.mjs';

const messageType = 'im.message.receive_v1', actionType = 'card.action.trigger';
const hint = '请点击选择会话，然后重新发送消息；本条不会转发。';
const expired = '会话已移除或卡片已过期，请使用最新的选择卡。';
const promptWindow = 30000;
const pageSize = 8;

function decode(line, allowed) {
  try {
    const { header, event } = typeof line === 'string' ? JSON.parse(line) : line;
    if (header?.event_type === 'application.bot.menu_v6') {
      const user=event.operator?.operator_id?.open_id, eventId=header.event_id || event.uuid;
      if (!allowed.has(user) || !['dsh_switch_session','dsh_session_permissions'].includes(event.event_key) || typeof eventId!=='string' || !eventId) return;
      return {kind:event.event_key==='dsh_session_permissions'?'permission-menu':'menu',user,id:`menu:${eventId}`};
    }
    if (header?.event_type === actionType) {
      const user = event.operator?.open_id, chat = event.context?.open_chat_id, replyTo = event.context?.open_message_id;
      if (typeof event.action?.value?.dshTask === 'string') {
        if (!allowed.has(user) || event.host !== 'im_message' || event.action.tag !== 'button' || !chat || !replyTo || !header.event_id) return;
        return {kind:'task-action',id:`a:${header.event_id}`,chat,replyTo,user,token:event.action.value.dshTask,action:event.action};
      }
      if (typeof event.action?.value?.dshPermission === 'string') {
        if (!allowed.has(user) || event.host !== 'im_message' || event.action.tag !== 'button' || !chat || !replyTo || !header.event_id) return;
        return {kind:'permission-action',id:`a:${header.event_id}`,chat,replyTo,user,token:event.action.value.dshPermission};
      }
      if (typeof event.action?.value?.dshDecision === 'string') {
        if (!allowed.has(user) || event.host !== 'im_message' || !chat || !replyTo || !header.event_id) return;
        return {kind:'decision', id:`a:${header.event_id}`,chat,replyTo,user,token:event.action.value.dshDecision,action:event.action};
      }
      const token = event.action?.value?.dshSession;
      if (!allowed.has(user) || event.host !== 'im_message' || !chat || !replyTo || !header.event_id || typeof token !== 'string') return;
      return { kind: 'action', id: `a:${header.event_id}`, chat, replyTo, user, token };
    }
    if (header?.event_type !== messageType || event?.sender?.sender_type !== 'user') return;
    const user = event.sender.sender_id?.open_id, m = event.message;
    if (!allowed.has(user) || m?.chat_type !== 'p2p' || !['text','post','audio','image','file','sticker','merge_forward'].includes(m.message_type) ||
        typeof m.chat_id !== 'string' || !m.chat_id || typeof m.message_id !== 'string' || !m.message_id) return;
    const base = { chat: m.chat_id, id: `m:${m.message_id}`, replyTo: m.message_id, user };
    const content = inboundContent(m.message_type,m.content);
    if (content) return { ...base, kind:'message', ...content };
  } catch { /* Ignore status lines and malformed events. */ }
}

function* chunks(text) {
  let part = '', bytes = 0;
  for (const char of text.replaceAll('\0', '�')) {
    const n = Buffer.byteLength(JSON.stringify(char)) - 2;
    if (bytes + n > 12000) { yield part; part = ''; bytes = 0; }
    part += char; bytes += n;
  }
  if (part) yield part;
}

/** sessions.list(): Promise<{id:string,title?:string}[]>; sessions.ask(id,text): Promise<string>. */
export { startBoundBridge } from './sdk-transport.mjs';

export function startBridge({ sessions, allowedOpenId, larkCli = 'lark-cli', logger = console, isCurrent = () => true, selections }, { spawn = nodeSpawn, transport } = {}) {
  const allowed = new Set((Array.isArray(allowedOpenId) ? allowedOpenId : [allowedOpenId])
    .filter(id => typeof id === 'string' && /^ou_[\w-]+$/.test(id)));
  if (!allowed.size) throw new TypeError('allowedOpenId 需要有效的 ou_ 开头的 open_id');
  if (typeof sessions?.list !== 'function' || typeof sessions?.ask !== 'function') throw new TypeError('缺少会话适配器');
  // Identity changes even on A → B → A. Live cards and legacy menus both
  // mutate this map, including archive removal and failed-card rollback.
  const epochs = new Map();
  // Selections survive a DSH restart: every change to a chat's chosen session
  // or owner is written through to the binding's selection store.
  let restoring = false, saveFailed = false;
  function persist() {
    if (restoring || !selections || !active()) return;
    try {
      selections.save([...chosen].filter(([chat]) => privateChats.has(chat)).map(([chat, session]) => ({ chat, user: privateChats.get(chat), session })));
      saveFailed = false;
    } catch { if (!saveFailed) warn('飞书：保存会话选择失败，DSH 重启后需重新选择'); saveFailed = true; }
  }
  const chosen = new class extends Map {
    set(chat,id) { const changed = this.get(chat) !== id; if (changed) epochs.set(chat, Symbol()); super.set(chat,id); if (changed) persist(); return this; }
    delete(chat) { epochs.delete(chat); const had = super.delete(chat); if (had) persist(); return had; }
  }(), menus = new Map(), routes = new Map(), asks = new Map();
  const pending = new Map(), recent = new Set(), children = new Set();
  const groups = process.platform !== 'win32';
  let stopped = false, restart, lines, failures = 0;
  const active = () => {
    if (stopped) return false;
    try { return isCurrent() === true; } catch { return false; }
  };
  const warn = msg => logger.warn?.(msg);

  function serialize(chat, fn) {
    const next = (routes.get(chat) ?? Promise.resolve()).then(fn);
    const tail = next.catch(()=>{});
    routes.set(chat,tail);
    void tail.then(()=>{ if (routes.get(chat) === tail) routes.delete(chat); });
    return next;
  }
  const privateChats = new class extends Map {
    set(chat,user) { const changed = this.get(chat) !== user; super.set(chat,user); if (changed && chosen.has(chat)) persist(); return this; }
  }();
  const live = typeof transport?.patch === 'function' ? createLiveCards({sessions,transport,chosen,active,serialize:(chat,fn)=>serialize(privateChats.get(chat) || chat,fn),warn}) : null;

  const tasks = transport?.patchReceipt && transport.replyReceipt ? createTaskCards(transport,warn) : null;
  const permissions = sessions.permissions && live && transport.sendCard ? createPermissionCards({host:sessions.permissions,transport,chosen,privateChats,active,serialize,warn}) : null;
  const progress = sessions.progress && live && transport.sendCard ? createProgressCards({host:sessions.progress,transport,active,warn,isSelected:(chat,id)=>chosen.get(chat)===id}) : null;
  const decisions = sessions.decisions && live && transport.sendCard ? createDecisionSync({sessions,transport,chosen,privateChats,active,serialize,warn}) : null;

  if (selections) {
    restoring = true;
    try {
      for (const { chat, user, session } of selections.load()) {
        if (!allowed.has(user)) continue;
        privateChats.set(chat, user); chosen.set(chat, session);
      }
    } catch { warn('飞书：读取已保存的会话选择失败'); }
    finally { restoring = false; }
    for (const [chat, session] of chosen) {
      decisions?.selectionChanged(chat);
      progress?.select(chat, privateChats.get(chat), session);
    }
  }

  // npm's lark-cli may wrap the native binary in a Node process; stop both.
  function kill(p, signal) {
    try {
      if (groups && p.pid) process.kill(-p.pid, signal);
      else p.kill(signal);
    } catch (err) { if (err.code !== 'ESRCH') warn('飞书：终止 CLI 失败'); }
  }
  function launch(args, output, timeout) {
    const p = spawn(larkCli, args, { stdio: ['ignore', output, 'ignore'], windowsHide: true, detached: groups });
    children.add(p);
    const timer = timeout && setTimeout(() => kill(p, 'SIGKILL'), timeout);
    timer?.unref?.();
    p.once('close', () => { clearTimeout(timer); children.delete(p); });
    return p;
  }

  function menu(msg, rows, page = 0) {
    const tokens = new Map(), elements = [];
    function button(label, action, primary = false) {
      const token = randomUUID(); tokens.set(token, action);
      return { tag: 'button', type: primary ? 'primary' : 'default', text: { tag: 'plain_text', content: label }, value: { dshSession: token } };
    }
    for (const row of rows.slice(page * pageSize, (page + 1) * pageSize)) {
      const active = chosen.get(msg.chat) === row.id;
      elements.push({ tag: 'action', actions: [button(`${active ? '✓ ' : ''}${Array.from(row.title || row.id).slice(0, 60).join('')}`, { id: row.id }, active)] });
    }
    const nav = [];
    if (page > 0) nav.push(button('上一页', { page: page - 1 }));
    if ((page + 1) * pageSize < rows.length) nav.push(button('下一页', { page: page + 1 }));
    if (nav.length) elements.push({ tag: 'action', actions: nav });
    if (!rows.length) elements.push({tag:'div',text:{tag:'plain_text',content:'暂无可选会话。请先在 DSH 打开主会话。'}});
    if (!chosen.has(msg.chat)) elements.push({tag:'div',text:{tag:'plain_text',content:hint}});
    menus.set(msg.chat, { user: msg.user, rows, tokens, promptedAt:Date.now(), until: Date.now() + 1800000 });
    return { header: { title: { tag: 'plain_text', content: `选择 DSH 会话（${page + 1}/${Math.max(1,Math.ceil(rows.length / pageSize))}）` } }, elements };
  }

  async function route(msg) {
    if (!active()) return {};
    if (msg.kind==='permission-menu') {
      const known=[...privateChats].find(([,u])=>u===msg.user)?.[0];
      const chat=await permissions?.open({...msg,chat:known});
      if (chat && active()) privateChats.set(chat,msg.user);
      return {};
    }
    if (msg.kind==='task-action') { tasks?.act(msg); return {}; }
    if (msg.kind==='permission-action') { await permissions?.act(msg); return {}; }
    if (msg.kind==='decision') return {value:await decisions?.act(msg)};
    if (msg.kind==='menu') {
      if (!live || !transport.sendCard) return {};
      const known = [...privateChats].find(([,u])=>u===msg.user)?.[0];
      const chat = await live.open({...msg,chat:known},await sessions.list());
      if (chat && active()) privateChats.set(chat,msg.user);
      return {};
    }
    if (msg.kind==='message') privateChats.set(msg.chat,msg.user);
    if (msg.notice) return { value:msg.notice };
    if (msg.kind === 'action') {
      if (live) { await live.act(msg); permissions?.selectionChanged(msg.chat); decisions?.selectionChanged(msg.chat); progress?.select(msg.chat,privateChats.get(msg.chat),chosen.get(msg.chat)); return {}; }
      const state = menus.get(msg.chat);
      if (!state || state.user !== msg.user) return {};
      const entry = state.tokens.get(msg.token);
      if (!entry) return {value:expired};
      const rows = await sessions.list();
      if (!active()) return {};
      if (Date.now() >= state.until || 'page' in entry) {
        const page = Date.now() >= state.until ? 0 : Math.min(entry.page,Math.max(0,Math.ceil(rows.length/pageSize)-1));
        return {value:menu(msg,rows,page)};
      }
      const row = rows.find(row => row.id === entry.id);
      if (!row) return {value:menu(msg,rows)};
      chosen.set(msg.chat, row.id); state.promptedAt = -Infinity;
      return { value: `已选择会话：${row.title || row.id}` };
    }
    const rows = await sessions.list();
    if (!active()) return {};
    let id = chosen.get(msg.chat);
    if (id && !rows.some(row => row.id === id)) { chosen.delete(msg.chat); id = undefined; }
    try {
      if (live) {
        await live.ensure(msg,rows,!id);
      } else {
        const state = menus.get(msg.chat);
        if (!state || Date.now() >= state.until || (!id && (Date.now()-state.promptedAt >= promptWindow || JSON.stringify(state.rows)!==JSON.stringify(rows)))) {
          try { await reply(msg,menu(msg,rows)); }
          catch (error) { menus.delete(msg.chat); throw error; }
        }
      }
    } catch {
      if (active()) warn('飞书：发送或更新会话卡片失败');
      if (!id) return {value:'未能发送会话选择卡，请稍后重新发送消息。'};
    }
    if (!id || !active()) return {};
    // Capture destination at receipt; serialize prompts per session, not menu controls.
    const epoch = epochs.get(msg.chat);
    const selected = () => active() && privateChats.get(msg.chat) === msg.user && chosen.get(msg.chat) === id && epochs.get(msg.chat) === epoch;
    const replyTo = msg.replyTo, sourceId = msg.id;
    const ask = sessions.askInbound && transport?.replyReceipt ? (id, input) => sessions.askInbound(id, input, selected, async (text, current) => {
      let index = 0;
      for (const part of chunks(text)) {
        if (!current()) return;
        const uuid = createHash('sha256').update(`${sourceId}:memory:${index++}`).digest('hex').slice(0,48);
        await transport.replyReceipt(replyTo, part, uuid, current);
      }
    }, epoch, tasks && ((card,callback,current,release)=>tasks.open({chat:msg.chat,user:msg.user,replyTo},current,card,callback,release))) : sessions.ask.bind(sessions);
    const value = (asks.get(id) ?? Promise.resolve()).then(() => !active() ? undefined : msg.parts
      ? withImages({msg,id,sessions,transport,active,ask}).catch(imageErrorText)
      : ask(id, msg.text))
      .then(text => typeof text === 'string' && text.trim() ? text : '会话没有返回文本。')
      .catch(() => { warn('飞书：会话请求失败'); return '会话请求失败，请稍后重试。'; });
    asks.set(id, value);
    void value.then(() => { if (asks.get(id) === value) asks.delete(id); });
    return { value };
  }

  async function reply(msg, value) {
    if (!active() || !value) return;
    let index = 0;
    for (const part of typeof value === 'string' ? chunks(value) : [value]) {
      if (!active()) return;
      const key = createHash('sha256').update(`${msg.id}:${typeof part === 'string' ? 'text' : 'card'}:${index++}`).digest('hex').slice(0, 48);
      if (transport) {
        await transport.reply(msg.replyTo, part, key);
        continue;
      }
      const payload = typeof part === 'string' ? ['--text', part] : ['--msg-type', 'interactive', '--content', JSON.stringify(part)];
      const p = launch(['im', '+messages-reply', '--message-id', msg.replyTo, '--as', 'bot', '--idempotency-key', key, ...payload], 'ignore', 30000);
      await new Promise((resolve, reject) => {
        p.once('error', reject); p.once('close', code => code === 0 ? resolve() : reject(new Error('reply failed')));
      });
    }
  }
  function enqueue(msg) {
    if (!active() || pending.has(msg.id) || recent.has(msg.id)) return;
    if (pending.size >= 128) throw new Error('飞书：队列已满，请重试');
    const routed = serialize(msg.user, () => route(msg)).catch(error => {
      warn(`飞书：菜单或会话操作失败：${String(error?.message ?? error).slice(0, 200)}`); return msg.replyTo ? { value: '读取会话失败，请稍后重试。' } : {};
    });
    const work = routed.then(async ({ value }) => {
      await reply(msg, await value);
    }).catch(() => { if (!stopped) warn('飞书：回复发送失败'); }).finally(() => {
      if (stopped) return;
      pending.delete(msg.id); recent.add(msg.id);
      if (recent.size > 4096) recent.delete(recent.values().next().value);
    });
    pending.set(msg.id, work);
  }

  function retry() {
    if (stopped) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(5, failures++));
    warn(`飞书：订阅断开，${delay / 1000} 秒后重连，请检查 lark-cli 与应用配置`);
    restart = setTimeout(connect, delay); restart.unref();
  }
  function connect() {
    let p;
    try { p = launch(['event', '+subscribe', '--event-types', `${messageType},${actionType}`, '--as', 'bot', '--quiet'], 'pipe'); }
    catch { retry(); return; }
    p.once('error', () => {}); // Spawn failures also emit close, which owns reconnect.
    p.once('close', retry);
    const reader = lines = createInterface({ input: p.stdout, crlfDelay: Infinity });
    (async () => {
      for await (const line of reader) {
        if (stopped) break;
        const msg = decode(line, allowed);
        if (!msg) continue;
        failures = 0;
        while (!stopped && pending.size >= 128) await Promise.race(pending.values());
        if (!stopped) enqueue(msg);
      }
    })().catch(() => { if (!stopped) kill(p, 'SIGKILL'); });
  }
  if (transport) {
    transport.start(envelope => {
      if (!active()) return;
      const msg = decode(envelope, allowed);
      if (msg) enqueue(msg);
    });
  } else connect();
  return { stop() {
    if (stopped) return;
    stopped = true; tasks?.stop(); permissions?.stop(); progress?.stop(); decisions?.stop(); live?.stop(); clearTimeout(restart); lines?.close(); transport?.stop();
    for (const child of children) {
      kill(child, 'SIGTERM');
      const force = setTimeout(() => { if (children.has(child)) kill(child, 'SIGKILL'); }, 1500);
      force.unref(); child.once('close', () => clearTimeout(force));
    }
    chosen.clear(); menus.clear(); routes.clear(); asks.clear(); pending.clear(); recent.clear();
  } };
}
