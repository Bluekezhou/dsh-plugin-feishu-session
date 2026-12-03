import {randomUUID} from 'node:crypto';

const phases = {running:'处理中',tool:'正在调用工具',waiting:'等待你的答复',completed:'已完成',failed:'运行失败',interrupted:'已中断',detached:'已停止跟踪'};
const terminal = s => ['completed','failed','interrupted','detached'].includes(s.phase);
const plain = content => ({tag:'plain_text',content});
function render(id,s,now) {
  const sec=Math.max(0,Math.floor(((s.endedAt ?? now)-s.startedAt)/1000));
  const lines=[`会话：${id}`,`第 ${s.turn} 轮${s.step == null ? '' : ` · 步骤 ${s.step}`}`,`已用时：${Math.floor(sec/60)} 分 ${sec%60} 秒`];
  if (s.phase==='tool' && s.tool) lines.push(`工具：${s.tool}`);
  if (!terminal(s)) lines.push('本卡自动刷新，无需回复。');
  if (s.phase==='waiting') lines.push('请在待办卡片或网页中处理。');
  return {config:{update_multi:true},header:{title:plain(`DSH 运行进度 · ${phases[s.phase] ?? '处理中'}`)},elements:[{tag:'div',text:plain(lines.join('\n'))}]};
}

// A progress write never blocks incoming chat, question or approval callbacks.
export function createProgressCards({host,transport,active,warn,isSelected=()=>true, firstDelay=1500, minInterval=2000, heartbeat=15000}) {
  const routes=new Map(), cards=new Set(); let stopped=false;
  function discard(r) { clearTimeout(r.timer); cards.delete(r); if(r.route.card===r)r.route.card=null; }
  function schedule(r,delay) {
    if(stopped || r.busy || !cards.has(r))return;
    clearTimeout(r.timer); r.timer=setTimeout(()=>void write(r),Math.max(0,delay,(r.retryAt ?? 0)-Date.now()));r.timer.unref?.();
  }
  async function write(r) {
    if(stopped || !active() || !cards.has(r))return discard(r);
    if(r.state.phase!=='detached' && (!isSelected(r.chat,r.route.id) || !host.current(r.route.id))) {
      if(!r.message)return discard(r);
      r.state={...r.state,phase:'detached',endedAt:Date.now()};
    }
    const s=r.state;
    if(!r.message && terminal(s) && !r.attempted)return discard(r); // Don't send a retrospective notification for a quick turn.
    if(!r.message && routes.get(r.chat)!==r.route)return discard(r);
    const card=render(r.route.id,s,Date.now()); r.busy=true;r.attempted=true;
    try {
      if(!r.message){
        const receipt=await transport.sendCard(r.route.user,card,r.uuid);
        if(receipt?.chat!==r.chat || !receipt.id)return discard(r);
        r.message=receipt.id;
      }else await transport.patch(r.message,card);
      r.lastWrite=Date.now(); r.failures=0;
      if(terminal(s))return discard(r);
    }catch{
      r.failures++;r.retryAt=Date.now()+Math.min(60000,2000*2**(r.failures-1));if(r.failures===1 && active())warn('飞书：进度卡更新失败；不影响会话执行');
      if(r.failures>=5){r.route.failedTurn=s.turn;return discard(r);}
    }finally{r.busy=false;}
    schedule(r,r.failures ? Math.min(60000,2000*2**(r.failures-1)) : s!==r.state ? minInterval : heartbeat);
  }
  function update(route,state) {
    const r=route.card;
    if(!state){if(r && !terminal(r.state))detach(r);return;}
    if(!state.fromFeishu){if(r && r.state.turn===state.turn)discard(r);return;}
    if(r && r.state.turn===state.turn){
      r.state=state;
      if(terminal(state) && !r.attempted)return discard(r);
      if(r.attempted)schedule(r,Math.max(0,minInterval-(Date.now()-r.lastWrite)));
      return;
    }
    if(r && !terminal(r.state))detach(r);
    if(terminal(state) || route.failedTurn===state.turn)return;
    const fresh={route,chat:route.chat,state,uuid:randomUUID(),lastWrite:0,failures:0};route.card=fresh;cards.add(fresh);schedule(fresh,firstDelay);
  }
  function detach(r){
    if(!r.attempted)return discard(r);
    r.state={...r.state,phase:'detached',endedAt:Date.now()};schedule(r,Math.max(0,minInterval-(Date.now()-r.lastWrite)));
  }
  const off=host.subscribe(id=>{
    if(stopped || !active())return;
    for(const route of routes.values())if(route.id===id)update(route,host.current(id));
  });
  return {select(chat,user,id){
    const old=routes.get(chat);if(old?.id===id && old?.user===user)return;
    routes.delete(chat);if(old?.card && !terminal(old.card.state))detach(old.card);
    if(!id || !user || stopped || !active())return;
    const route={chat,user,id};routes.set(chat,route);update(route,host.current(id));
  },stop(){stopped=true;off();for(const r of cards)discard(r);routes.clear();}};
}
