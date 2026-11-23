import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const pageSize = 8;
const clip = text => [...text].slice(0, 60).join('');

// The caller serializes open/act/tick (including network writes) per chat.
// There is exactly one writable message per chat. Tokens belong to that
// message, not to a particular snapshot of the changing session list.
export function createLiveCards({ sessions, transport, chosen, active, serialize, warn }) {
  const cards = new Map();
  function render(state, rows) {
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    state.page = Math.min(state.page, pages - 1);
    const selected = rows.find(r => r.id === chosen.get(state.chat));
    if (!selected) chosen.delete(state.chat);
    const visible = new Map(), elements = [];
    const button = (key, label, action, primary = false) => {
      let token = state.tokens.get(key);
      if (!token) state.tokens.set(key, token = randomUUID());
      visible.set(token, action);
      return { tag:'button', type:primary ? 'primary':'default', text:{tag:'plain_text',content:label}, value:{dshSession:token} };
    };
    // Forget tokens for removed rows (including a later unarchive).
    const present = new Set(rows.map(row => `s:${row.id}`));
    for (const key of state.tokens.keys()) if (key.startsWith('s:') && !present.has(key)) state.tokens.delete(key);
    for (const row of rows.slice(state.page * pageSize, (state.page + 1) * pageSize)) {
      const current = row === selected;
      elements.push({ tag:'action', actions:[button(`s:${row.id}`, (current ? '✓ ' : '') + clip(row.title || row.id), {id:row.id}, current)] });
    }
    if (!rows.length) elements.push({tag:'div',text:{tag:'plain_text',content:'暂无可选会话。在 DSH 中打开主会话后，此卡片会自动更新。'}});
    const nav = [];
    if (state.page > 0) nav.push(button(`p:${state.page}:prev`, '上一页', {page:state.page-1}));
    if (state.page + 1 < pages) nav.push(button(`p:${state.page}:next`, '下一页', {page:state.page+1}));
    if (nav.length) elements.push({tag:'action',actions:nav});
    if (!selected) elements.push({tag:'div',text:{tag:'plain_text',content:'请点击选择会话，然后重新发送消息；本条不会转发。'}});
    const title = `选择 DSH 会话（${state.page+1}/${pages}，共 ${rows.length} 个）` + (selected ? ` · 当前：${clip(selected.title || selected.id)}` : '');
    return {visible,card:{config:{update_multi:true},header:{title:{tag:'plain_text',content:title}},elements}};
  }
  const valid = s => active() && cards.get(s.chat) === s && Date.now() < s.until;
  const cooldown = new AbortController();
  async function update(s, rows) {
    if (!valid(s)) return;
    const {visible,card} = render(s,rows), version = JSON.stringify(card);
    if (s.version !== version) {
      // Feishu allows at most five updates to a single message per second.
      s.writes = s.writes.filter(t => Date.now() - t < 1000);
      if (s.writes.length >= 5) {
        await wait(Math.max(1, s.writes[0] + 1001 - Date.now()), undefined, { signal:cooldown.signal });
        if (!valid(s)) return;
        s.writes = s.writes.filter(t => Date.now() - t < 1000);
      }
      s.writes.push(Date.now());
      try { await transport.patch(s.id,card); }
      catch (error) { s.version = null; throw error; } // Repair an ambiguous remote result on next tick.
      if (!valid(s)) return;
      s.version = version;
    }
    s.visible = visible;
  }
  const timer = setInterval(() => {
    if (!active()) return;
    for (const s of cards.values()) {
      if (Date.now() >= s.until) continue;
      if (s.refreshing) continue;
      s.refreshing = true;
      void serialize(s.chat, async () => {
        if (valid(s)) await update(s,await sessions.list());
      }).catch(()=>{if (valid(s)) warn('飞书：会话卡片刷新失败');}).finally(()=>{s.refreshing=false;});
    }
  }, 5000);
  timer.unref();
  async function open(msg,rows) {
      if (!active()) return;
      const s = {chat:msg.chat,user:msg.user,page:0,tokens:new Map(),writes:[],promptedAt:Date.now(),until:Date.now() + 14*86400000};
      const {visible,card} = render(s,rows);
      const key = createHash('sha256').update(`${msg.id}:card:0`).digest('hex').slice(0,48);
      let id;
      if (msg.kind==='menu') {
        const receipt=await transport.sendCard(msg.user,card,key);
        if (msg.chat && msg.chat!==receipt.chat) throw Error('Unexpected direct chat receipt');
        s.chat=receipt.chat; id=receipt.id;
      } else id=await transport.reply(msg.replyTo,card,key);
      if (!active()) return;
      if (typeof id !== 'string' || !id) throw Error('Missing live card message ID');
      cards.set(s.chat,Object.assign(s,{id,visible,version:JSON.stringify(card)}));
      return s.chat;
  }
  return {
    open,
    async ensure(msg,rows,prompt) {
      const s = cards.get(msg.chat);
      if (!s || !valid(s) || (prompt && Date.now()-s.promptedAt >= 30000)) await open(msg,rows);
      else if (prompt) await update(s,rows);
    },
    async act(msg) {
      const s = cards.get(msg.chat);
      if (!s || s.user !== msg.user || s.id !== msg.replyTo) return;
      const action = s.visible.get(msg.token);
      if (!action) return;
      const rows = await sessions.list();
      if (!active()) return;
      if (!valid(s)) { await open(msg,rows); return; }
      const oldPage = s.page, oldChoice = chosen.get(s.chat);
      if ('page' in action) s.page = action.page;
      else if (rows.some(row=>row.id===action.id)) chosen.set(s.chat,action.id);
      try { await update(s,rows); if (chosen.has(s.chat)) s.promptedAt = -Infinity; }
      catch (error) {
        s.page = oldPage;
        if (rows.some(row=>row.id===oldChoice)) chosen.set(s.chat,oldChoice);
        else chosen.delete(s.chat);
        throw error;
      }
    },
    stop() { clearInterval(timer); cooldown.abort(); cards.clear(); },
  };
}
