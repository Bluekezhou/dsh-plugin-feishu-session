import { randomUUID } from 'node:crypto';
import { renderDecision, renderClosed, parseDecision } from './decision-cards.mjs';

// Only the verified p2p chat's explicit selection can acquire a writable card.
// This cache tracks delivery receipts, not answers: DSH owns the pending request.
export function createDecisionSync({ sessions, transport, chosen, privateChats, active, serialize, warn }) {
  const host = sessions.decisions, records = new Map(), jobs = new Map();
  let stopped = false;
  const live = () => !stopped && active();
  const keyOf = item => JSON.stringify([item.kind, item.id]);
  const valid = r => live() && !r.closed && chosen.get(r.chat) === r.session && privateChats.get(r.chat) === r.user;
  async function reconcile(chat, user) {
    if (!live() || privateChats.get(chat) !== user) return;
    const session = chosen.get(chat);
    // Reading the selected live agent is cheap. Listing sessions also touches
    // persisted history, so do it only to verify a still-pending delivery.
    const current = session ? host.list(session) : [];
    const delivered = [...records.values()].filter(r => r.chat === chat);
    if (current.length === delivered.length && delivered.every(r => valid(r) && r.receipt && current.some(item => keyOf(item) === r.key))) return;
    const row = current.length && (await sessions.list()).find(x => x.id === session);
    if (!live() || privateChats.get(chat) !== user || chosen.get(chat) !== session) return;
    const items = new Map((row ? host.list(session) : []).map(item => [keyOf(item),item]));
    for (const [token,r] of records) {
      if (r.chat !== chat) continue;
      if (valid(r) && items.has(r.key)) continue;
      r.closed = true; // Invalidate before any await, even if the cosmetic PATCH fails.
      if (r.receipt && Date.now() < r.expires) {
        if (Date.now() < (r.patchAfter ?? 0)) continue;
        try { await transport.patch(r.receipt,renderClosed(r.label,r.outcome ?? 'stale')); }
        catch {
          r.patchDelay = Math.min(60000,(r.patchDelay || 1500)*2);
          r.patchAfter = Date.now()+r.patchDelay;
          continue;
        }
      }
      records.delete(token);
    }
    for (const [key,item] of items) {
      if (!live() || privateChats.get(chat) !== user || chosen.get(chat) !== session) return;
      let r = [...records.values()].find(x => x.chat === chat && x.session === session && x.key === key && !x.closed);
      if (!r) {
        r = {token:randomUUID(),key,item,session,user,chat,label:row.title || row.id,expires:Infinity};
        records.set(r.token,r);
      }
      if (r.receipt || Date.now() < (r.retryAfter ?? 0) || !host.list(session).some(x => keyOf(x) === key)) continue;
      try {
        const receipt = await transport.sendCard(user,renderDecision(item,r.token,r.label),r.token);
        if (!live() || receipt?.chat !== chat || !receipt.id) continue;
        r.receipt = receipt.id;
        r.expires = Date.now() + 14*86400000;
      } catch {
        r.retryDelay = Math.min(60000,(r.retryDelay || 1500)*2);
        r.retryAfter = Date.now()+r.retryDelay;
        if (live()) warn('飞书：待办卡片发送失败，将重试；仍可在网页处理');
      }
    }
  }
  const hasCards = chat => [...records.values()].some(r => r.chat === chat);
  function wake(chat, event = true) {
    const user = privateChats.get(chat);
    const job = jobs.get(chat) ?? {delay:0};
    clearTimeout(job.timer);
    if (!user || !live() || (!chosen.has(chat) && !hasCards(chat))) {
      if (!job.running) jobs.delete(chat);
      return;
    }
    jobs.set(chat,job);
    if (event) job.delay = 0;
    // Collapse a burst to one follow-up without losing notifications received
    // while a slow list, card send or close is still in progress.
    if (job.running) { job.again = true; return; }
    job.running = true;
    void serialize(user,() => reconcile(chat,user)).catch(() => {
      if (live()) warn('飞书：待办同步失败');
    }).finally(() => {
      job.running = false;
      if (!live()) { jobs.delete(chat); return; }
      if (job.again) { job.again = false; wake(chat); return; }
      const cards = hasCards(chat);
      if (!cards && !chosen.has(chat)) { jobs.delete(chat); return; }
      job.delay = cards ? 3000 : Math.min(60000, (job.delay || 1500)*2);
      job.timer = setTimeout(() => wake(chat,false),job.delay);
      job.timer.unref?.();
    });
  }
  function refresh() {
    for (const chat of privateChats.keys()) wake(chat);
  }
  const off = host.subscribe?.(refresh, id => live() && [...chosen].some(([chat, selected]) => selected === id && privateChats.has(chat)));
  refresh();
  return {
    selectionChanged(chat) {
      // A→B→A can be queued before the next delivery pass. Invalidate A's
      // old tokens at the committed switch, not when network writes complete.
      for (const r of records.values()) if (r.chat === chat && r.session !== chosen.get(chat)) r.closed = true;
      wake(chat);
    },
    async act(msg) {
      const r = records.get(msg.token);
      if (!r || r.chat !== msg.chat || r.user !== msg.user || r.receipt !== msg.replyTo) return;
      if (!valid(r)) return '这张卡片已失效，请查看当前会话。';
      // No await between host revalidation and submission. Host independently
      // checks authority, liveness and native request identity at commit time.
      let answer;
      try { answer = parseDecision(r.item,msg.action); }
      catch (error) { return error.message; }
      const won = host.submit(r.session,r.item,answer);
      r.closed = true;
      r.outcome = won ? 'submitted' : 'stale';
      wake(msg.chat);
      if (!won) return '该请求已处理或失效，无需重复提交。';
    },
    stop() { stopped = true; off?.(); for (const job of jobs.values()) clearTimeout(job.timer); jobs.clear(); records.clear(); }
  };
}
