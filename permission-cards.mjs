import { randomUUID } from 'node:crypto';

const full = 'danger-full-access';
const labels = new Map([['read-only','仅可查看'],['workspace-write','工作区内修改'],[full,'完全权限']]);
const text = x => typeof x === 'string' && x.trim().length > 0;
const plain = content => ({tag:'plain_text',content});
const card = (content,buttons=[]) => ({config:{update_multi:true},header:{title:plain('DSH 会话权限')},elements:[
  {tag:'div',text:plain(content)},...(buttons.length ? [{tag:'action',actions:buttons}] : [])]});
const noSelection = '尚未选择会话。请先在「切换会话」菜单选择会话，再打开「会话权限」。';
const unavailable = '无法验证当前权限，请在 DSH 网页查看。';

// open/act already run on the bridge's per-user queue. Only background PATCHes
// enter serialize here. Callback payloads never carry the session or target mode.
export function createPermissionCards({host,transport,chosen,privateChats,active,serialize,warn}) {
  const records = new Map();
  let stopped = false;
  const live = () => !stopped && active() === true;
  const owns = r => live() && records.get(r.chat) === r && privateChats.get(r.chat) === r.user;
  const selected = r => owns(r) && !r.closed && chosen.get(r.chat) === r.session && Date.now() < r.until;
  function read(session) {
    try {
      const s = host.read(session);
      if (!s || !text(s.current) || !text(s.expected) || typeof s.idle !== 'boolean' || !Array.isArray(s.modes)) return;
      const modes = s.modes.map(m=>m.id);
      if (!modes.every(id=>labels.has(id)) || new Set(modes).size !== modes.length) return;
      return {title:text(s.title) ? s.title.replace(/[\r\n\p{Cf}]/gu,' ').slice(0,120) : session,
        current:s.current,expected:s.expected,idle:s.idle,modes};
    } catch { /* Archived, inaccessible, or not a supported native host. */ }
  }
  function view(r,s) {
    const tokens = new Map(), buttons = [];
    function button(label,mode,type='default') {
      const token = randomUUID();
      if (mode !== undefined) tokens.set(token,mode); // Checkmarked and unavailable options are inert.
      buttons.push({tag:'button',type,text:plain(label),value:{dshPermission:token}});
    }
    let body;
    if (r.closed) body = '已切换会话，此卡已失效。请重新打开「会话权限」。';
    else if (Date.now() >= r.until) body = '权限卡已过期。请重新打开「会话权限」。';
    else if (!s) body = unavailable;
    else {
      body = `会话：${s.title}\n当前权限：${labels.get(s.current) ?? '自定义或不受支持'}`;
      if (!s.modes.includes(s.current)) body += '\n请在 DSH 网页管理此模式。';
      else if (!s.idle) body += '\n会话正在运行，结束后可更改权限。';
      else if (r.confirm) {
        body += '\n完全权限将解除文件沙盒限制，工具可能读写工作区外的文件，且不会再逐次请求权限批准。请再次确认，仅更改上述会话。';
        button('确认开启完全权限',full,'danger'); button('取消',null);
      } else {
        for (const [mode,label] of labels) {
          if (mode === s.current) button(`✓ ${label}`,undefined,'primary');
          else if (s.modes.includes(mode)) button(`切换为${label}`,mode);
          else button(`${label}（不可用）`,undefined);
        }
      }
    }
    if (r.notice && !r.closed && Date.now() < r.until) body += `\n${r.notice}`;
    return {card:card(body,buttons),tokens};
  }
  function version(r,s) { return JSON.stringify([r.closed,Date.now() >= r.until,s,r.confirm?.event]); }
  async function refresh(r) {
    if (!owns(r)) return;
    if (chosen.get(r.chat) !== r.session) r.closed = true;
    const s = selected(r) ? read(r.session) : undefined;
    if (r.confirm && (!s?.idle || s.expected !== r.confirm.expected || s.current !== r.confirm.current ||
        !s.modes.includes(full) || Date.now() >= r.confirm.until)) r.confirm = undefined;
    const key = version(r,s);
    if (r.key === key) return;
    r.tokens.clear(); r.key = undefined;
    const next = view(r,s);
    try { await transport.patch(r.id,next.card); }
    catch (error) { r.confirm = undefined; throw error; } // Ambiguous delivery never arms a token or confirmation.
    if (!owns(r)) return;
    r.key = key; r.snapshot = s; r.tokens = next.tokens;
    if (r.closed || Date.now() >= r.until) records.delete(r.chat);
  }
  function queue(r) {
    if (!owns(r) || r.queued) return;
    r.queued = true;
    void serialize(r.user,()=>refresh(r)).catch(()=>{if (live()) warn('飞书：权限卡更新失败，将重试');})
      .finally(()=>{r.queued=false;});
  }
  const off = host.subscribe?.(id=>{for (const r of records.values()) if (id === undefined || r.session === id) queue(r);});
  const timer = setInterval(()=>{for (const r of records.values()) queue(r);},5000); timer.unref();
  return {
    async open({user,id,chat}) {
      if (!live() || !text(user) || !text(id) || (chat !== undefined && privateChats.get(chat) !== user)) return;
      // Reopening revokes any predecessor before its cosmetic patch or the new send.
      const old = records.get(chat);
      if (old) {
        records.delete(chat);
        if (old.user === user && Date.now() < old.until) {
          try { await transport.patch(old.id,card('此卡已失效，请使用新打开的权限卡。')); }
          catch { /* The old receipt no longer has writable tokens. */ }
        }
        if (!live() || privateChats.get(chat) !== user) return;
      }
      const session = chat && chosen.get(chat);
      const r = {user,session,chat,until:Date.now()+10*60000,closed:false};
      const s = session ? read(session) : undefined;
      const next = session ? view(r,s) : {card:card(noSelection)};
      const receipt = await transport.sendCard(user,next.card,randomUUID());
      if (!live() || !text(receipt?.id) || !/^om_[\w-]+$/.test(receipt.id) || !text(receipt.chat) || !/^oc_[\w-]+$/.test(receipt.chat) || (chat !== undefined && chat !== receipt.chat) ||
          (privateChats.has(receipt.chat) && privateChats.get(receipt.chat) !== user)) return;
      if (session && privateChats.get(chat) === user && chosen.get(chat) === session) {
        Object.assign(r,{id:receipt.id,snapshot:s,key:version(r,s),tokens:next.tokens}); records.set(chat,r);
      }
      return receipt.chat;
    },
    async act({user,chat,id,replyTo,token}) {
      const r = records.get(chat);
      if (!r || !selected(r) || r.user !== user || r.id !== replyTo || !text(id) || !r.tokens.has(token)) return;
      const mode = r.tokens.get(token), previous = r.snapshot, confirm = r.confirm;
      r.tokens.clear(); r.key = undefined; r.confirm = undefined; r.notice = undefined; // Consume all siblings before any host write.
      const s = read(r.session);
      if (s?.idle && previous?.current === s.current && previous.expected === s.expected && selected(r) && s.modes.includes(mode)) {
        if (mode === full && !confirm) {
          r.confirm = {event:id,current:s.current,expected:s.expected,until:Date.now()+60000};
        } else if (mode !== full || (confirm.event !== id && confirm.until > Date.now() && confirm.expected === s.expected && confirm.current === s.current)) {
          try { await host.set(r.session,mode,s.expected,mode === full); }
          catch {
            r.notice = '未能确认权限更改。请核对卡片上的当前权限，或在 DSH 网页处理。';
            if (live()) warn('飞书：未能确认权限更改，已重新读取当前权限');
          }
        } else r.notice = '确认已失效，未提交权限更改。';
      } else if (mode !== null) r.notice = '权限状态已变化，未提交更改。请重新选择。';
      await refresh(r);
    },
    selectionChanged(chat) {
      const r = records.get(chat);
      if (r && chosen.get(chat) !== r.session) { r.closed = true; r.tokens.clear(); queue(r); }
    },
    stop() { stopped = true; clearInterval(timer); records.clear(); off?.(); }
  };
}
