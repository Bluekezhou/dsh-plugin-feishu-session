import { randomUUID } from 'node:crypto';

const plain = content => ({tag:'plain_text', content});
const text = (s,max) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
const stale = () => new Error('任务卡未验证、已关闭或版本已失效。');

function render(card, callback) {
  if (card?.options === undefined) card = {...card,options:[]};
  if (!text(card?.id,256) || !Number.isSafeInteger(card.version) || card.version < 0 || !text(card.text,12000) ||
      !Array.isArray(card.options) || card.options.length > 40 || card.options.some(o => !text(o?.label,256) || !text(o.value,2000)) ||
      (card.input !== undefined && typeof card.input !== 'boolean') || ((card.options.length || card.input) && typeof callback !== 'function')) throw Error('任务卡参数无效。');
  const token = randomUUID(), actions = new Map();
  function button(name,label,value,form) {
    const buttonToken = randomUUID();
    actions.set(name,{form,value,buttonToken});
    return {tag:'button',name,text:plain(label),...(form && {form_action_type:'submit'}),
      behaviors:[{type:'callback',value:{dshTask:token,version:card.version,button:buttonToken}}]};
  }
  const elements = [{tag:'div',text:plain(card.text)},...card.options.map((o,i)=>button(`choice_${i}`,o.label,o.value,false))];
  if (card.input) elements.push({tag:'form',name:'task_form',elements:[{tag:'input',name:'answer',required:true,placeholder:plain('请输入内容')},button('submit','提交',undefined,true)]});
  const body = {schema:'2.0',config:{update_multi:true},header:{title:plain('DSH 任务')},body:{elements}};
  if (Buffer.byteLength(JSON.stringify(body)) > 28000) throw Error('任务卡内容过长。');
  return {id:card.id,version:card.version,token,actions,body,callback};
}

// All state belongs to one verified SDK binding. No task or callback is recovered
// from untrusted card data, DSH chat history or a caller-supplied Feishu address.
export function createTaskCards(transport,warn) {
  const tokens = new Map(), states = new Set();
  function disarm(s) { if (s.frame) tokens.delete(s.frame.token); s.frame = undefined; }
  function close(s) { disarm(s); if (states.delete(s)) s.release(); }
  async function open({chat,user,replyTo},current,card,callback,release) {
    for (const s of states) if (!s.current()) close(s);
    if (!current() || states.size >= 1024) throw stale();
    const s = {chat,user,current,release,id:card?.id,version:-1,tail:Promise.resolve()};
    states.add(s);
    const alive = () => states.has(s) && current();
    function write(card,callback,first=false) {
      if (!alive() || card?.id !== s.id || card.version <= s.version) throw stale();
      const frame = render(card,callback);
      disarm(s); // invalidate the old version before any async PATCH or retry
      s.version = frame.version;
      const gate = () => alive() && frame.version === s.version;
      const work = s.tail.then(async () => {
        if (!gate()) throw stale();
        if (first) {
          s.mid = await transport.replyReceipt(replyTo,frame.body,randomUUID(),gate);
          if (typeof s.mid !== 'string' || !/^om_[\w-]+$/.test(s.mid) || s.mid === replyTo) throw stale();
        } else await transport.patchReceipt(s.mid,frame.body,gate);
        if (!gate()) throw stale();
        if (frame.actions.size) { s.frame = frame; tokens.set(frame.token,s); }
        else close(s);
      });
      s.tail = work.catch(()=>{});
      // SDK failures can contain Authorization headers; never expose raw errors.
      return work.catch(()=>{ throw Error('飞书任务卡未确认更新。'); });
    }
    try { await write(card,callback,true); } catch (e) { close(s); throw e; }
    return {update:async (card,callback)=>write(card,callback), close:()=>close(s)};
  }
  function act({token,user,chat,replyTo,action}) {
    const s = tokens.get(token);
    if (!s) return;
    if (!s.current()) { close(s); return; }
    const f = s.frame;
    if (s.user !== user || s.chat !== chat || s.mid !== replyTo || action.tag !== 'button' || action.value.version !== f.version) return;
    const choice = f.actions.get(action.name);
    if (!choice || choice.buttonToken !== action.value.button) return;
    let value = choice.value;
    if (choice.form) {
      const fields = action.form_value;
      if (!fields || Object.keys(fields).length !== 1 || !Object.hasOwn(fields,'answer') || !text(fields.answer,2000)) return;
      value = fields.answer.trim();
    } else if (action.form_value && Object.keys(action.form_value).length) return;
    disarm(s); // consume the whole version, not just the event ID or this option
    try { Promise.resolve(f.callback(value)).catch(()=>warn('飞书：任务卡回调失败')); }
    catch { warn('飞书：任务卡回调失败'); }
  }
  return {open,act,stop(){ for (const s of states) close(s); }};
}
