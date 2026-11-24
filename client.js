(() => {
  'use strict';
  const path='/_vpn-admin/feishu-session', id='feishu-session';
  const actions={start:'session-feishu-qr-start',poll:'session-feishu-qr-poll',cancel:'session-feishu-qr-cancel',confirm:'session-feishu-confirm',reuse:'session-feishu-reuse',disable:'session-feishu-disable'};
  const words={
    zh:{menuLabel:'飞书会话',title:'DSH 飞书会话',intro:'直接私聊机器人。未选择会话时会自动显示列表；点选会话，再发送要处理的消息。绑定账号可以处理所选会话的提问和权限请求：在飞书卡片或网页提交，先提交的有效答复生效。绑定账号也可通过「会话权限」菜单更改所选会话的访问模式，启用完全权限需再次确认。普通聊天文字不会当作授权。无需远程登录或 VPN 密码。',off:'未授权',remote:'已授权 · 复用远程登录绑定',scan:'已授权 · 独立扫码绑定',reuse:'授权已绑定的飞书账号',start:'扫码绑定并授权',disable:'停用 DSH 飞书会话',disabling:'停用后不再接受来自飞书的会话消息，不会影响远程登录。继续吗？',refresh:'刷新状态',wait:'正在处理…',pending:'请用本人的飞书扫描私密二维码，在手机上确认，并保留本页面。',qr:'DSH 飞书会话授权二维码，请勿分享',expires:'本次绑定截止：',code:'输入机器人私聊发送的 6 位验证码',confirm:'确认并授权',cancel:'取消绑定',denied:'仅可在已登录的 DSH 原生入口管理 DSH 飞书会话。',verify:'验证码不正确或已过期。',expired:'本次绑定已过期，请重新扫码。',error:'操作未完成，请刷新状态后重试。',network:'无法连接管理服务，请确认插件已启用。',busy:'已有绑定操作进行中，请稍后重试。',unavailable:'暂时无法发送飞书验证码，请检查网络或重新绑定。'},
    en:{menuLabel:'Feishu sessions',title:'DSH Feishu sessions',intro:'Message the bot privately to see the session picker. Tap a session, then send the message you want processed. The linked account can answer questions and grant or deny requests for that session in Feishu cards or on the web. The first valid submission wins; a chat message is not approval. The linked account can also change the selected session’s access mode; full access requires a second confirmation. No remote sign-in or VPN password is required.',off:'Not authorized',remote:'Authorized · linked remote sign-in account',scan:'Authorized · independently linked account',reuse:'Authorize the linked Feishu account',start:'Scan to link and authorize',disable:'Disable DSH Feishu sessions',disabling:'Stop accepting session messages from Feishu? Remote sign-in will not change.',refresh:'Refresh status',wait:'Working…',pending:'Scan this private code with your Feishu account, confirm on your phone, and keep this page open.',qr:'Private Feishu authorization code; do not share',expires:'Expires: ',code:'Enter the 6-digit code from the bot chat',confirm:'Confirm and authorize',cancel:'Cancel linking',denied:'Manage DSH Feishu sessions from the signed-in native DSH page.',verify:'Incorrect or expired code.',expired:'This request expired. Scan a new code.',error:'Operation failed. Refresh the status and try again.',network:'Cannot reach the management service. Verify the plugin is enabled.',busy:'Another operation is in progress. Try again later.',unavailable:'Feishu could not deliver the code. Check connectivity and try again.'}
  };
  async function request(fetcher,action,fields={},signal){
    const opts={method:action?'POST':'GET',signal,mode:'same-origin',credentials:'same-origin',redirect:'error',cache:'no-store',headers:{Accept:'application/json'}};
    if(action){if(!actions[action])throw Error('error');opts.headers['Content-Type']='application/json';opts.body=JSON.stringify({action:actions[action],...fields});}
    const res=await fetcher(path,opts);const raw=await res.json().catch(()=>null);
    if(!res.ok){const key=raw?.error?.code??raw?.code??raw?.error;throw Error(res.status===410?'expired':res.status===403?'denied':key==='invalid_code'?'verify':key==='busy'?'busy':key==='feishu_unavailable'?'unavailable':'error');}
    const sf=raw?.sessionFeishu;
    if(!sf||typeof sf.enabled!=='boolean'||typeof sf.canReuse!=='boolean'||(sf.enabled?!['scan','remote'].includes(sf.source):sf.source!==null))throw Error('error');
    const state={enabled:sf.enabled,source:sf.source,canReuse:sf.canReuse};let extra;
    if(action==='start'){const {bindingId,expiresAt,qr}=raw.extra??{};if(typeof bindingId!=='string'||!bindingId||bindingId.length>512||!Number.isSafeInteger(expiresAt)||typeof qr!=='string'||!/^data:image\/(?:gif|png);base64,[\w+/=]+$/i.test(qr))throw Error('error');extra={bindingId,expiresAt,qr};}
    if(action==='poll'){const {phase,expiresAt}=raw.extra??{};if(!['pending','confirm'].includes(phase)||!Number.isSafeInteger(expiresAt))throw Error('error');extra={phase,expiresAt};}
    return {state,extra};
  }
  // Each mounted panel owns one flow; no credential or QR is placed in browser storage.
  function makeFlow({rpc,show,fail,now=Date.now,later=setTimeout,clear=clearTimeout,visible}){
    let entry,job,expiry,disposed=false,starting=false,tail=Promise.resolve();
    const call=fn=>{const p=tail.then(fn);tail=p.catch(()=>{});return p;};
    const reset=()=>{entry=null;clear(job);clear(expiry);if(!disposed)show(null);};
    async function cancel(){const e=entry;reset();if(e)await call(()=>rpc('cancel',{bindingId:e.bindingId})).catch(()=>{});}
    const paint=e=>show({qr:e.qr,phase:e.phase,expiresAt:e.expiresAt});
    function armExpiry(e){clear(expiry);const deadline=e.expiresAt;expiry=later(()=>{if(entry!==e||deadline!==e.expiresAt||e.polling||e.saving)return;fail(Error('expired'));void cancel();},Math.max(0,deadline-now()));}
    function schedule(){clear(job);const e=entry;if(disposed||!visible()||!e||e.phase!=='pending'||e.polling)return;
      job=later(async()=>{if(e!==entry||!visible())return;e.polling=true;try{const {extra}=await call(()=>rpc('poll',{bindingId:e.bindingId}));if(entry===e){e.expiresAt=extra.expiresAt;e.phase=extra.phase;if(e.phase==='confirm')e.qr='';armExpiry(e);paint(e);}}catch(err){if(entry===e){fail(err);await cancel();}}finally{e.polling=false;if(entry===e)schedule();}},2000);}
    return {schedule,cancel,async start(){if(entry||starting||disposed)return;starting=true;try{const {extra}=await call(()=>rpc('start'));entry={...extra,phase:'pending'};if(disposed){await cancel();return;}paint(entry);armExpiry(entry);schedule();}finally{starting=false;}},
      async confirm(code){const e=entry;if(!e||e.phase!=='confirm'||disposed||e.saving)return;if(e.expiresAt<=now()){await cancel();throw Error('expired');}e.saving=true;try{const result=await call(()=>rpc('confirm',{bindingId:e.bindingId,code}));if(e===entry){reset();return result;}}catch(err){if(entry===e&&err?.message==='expired')reset();throw err;}finally{e.saving=false;if(entry===e)armExpiry(e);}},
      dispose(){disposed=true;return cancel();}};
  }
  if(typeof module!=='undefined'&&module.exports&&typeof window==='undefined'){module.exports={request,makeFlow};return;}
  window.__ModuleLoader__.load({id:'@local/dsh-plugin-feishu-session',factory(require){const {createElement:h,useState,useRef,useEffect}=require('react');
    return {inject:['slots','locale'],apply(ctx){ctx.effect(()=>ctx.locale.register(id,words));const t=ctx.locale.bind(id);
      function Panel(){const [state,setState]=useState(null),[scan,setScan]=useState(null),[message,setMessage]=useState(''),[busy,setBusy]=useState(false);const flow=useRef(null),lock=useRef(false),owner=useRef(null);
        const rpc=(a,f)=>request(window.fetch.bind(window),a,f);
        const report=e=>setMessage(e instanceof TypeError?'network':Object.hasOwn(words.en,e?.message)?e.message:'error');
        async function run(fn){const mounted=owner.current;if(!mounted||lock.current)return;lock.current=true;setBusy(true);setMessage('');try{const r=await fn();if(owner.current===mounted&&r?.state)setState(r.state);}catch(e){if(owner.current===mounted)report(e);}finally{if(owner.current===mounted){lock.current=false;setBusy(false);}}}
        useEffect(()=>{const c=new AbortController();owner.current=c;lock.current=false;const f=makeFlow({rpc,show:setScan,fail:report,visible:()=>!document.hidden});flow.current=f;document.addEventListener('visibilitychange',f.schedule);run(()=>request(window.fetch.bind(window),null,{},c.signal));return ()=>{owner.current=null;flow.current=null;c.abort();document.removeEventListener('visibilitychange',f.schedule);void f.dispose();};},[]);
        const btn=(key,fn)=>h('button',{type:'button',disabled:busy,onClick:()=>run(fn)},t(key));
        return h('section',{className:'fsess-admin'},h('style',null,'.fsess-admin{max-width:44rem;overflow-wrap:anywhere;font:var(--dsw-font-s-14)}.fsess-admin h2{font:var(--dsw-font-base-strong-16)}.fsess-admin button{font:inherit;margin:.25rem .5rem .25rem 0;min-height:2.25rem}.fsess-admin label,.fsess-admin input,.fsess-admin img{display:block}.fsess-admin input{max-width:100%;font:inherit;padding:.4rem}.fsess-admin img{width:12rem;max-width:100%;height:auto;image-rendering:pixelated}'),h('h2',null,t('title')),h('p',null,t('intro')),
          state&&h('p',{role:'status'},t(state.enabled?state.source:'off')),message&&h('p',{role:'alert'},t(message)),busy&&h('p',{role:'status'},t('wait')),
          scan?h('div',null,scan.phase==='pending'?h('div',null,h('p',null,t('pending')),h('img',{src:scan.qr,alt:t('qr')})):h('form',{onSubmit:e=>{e.preventDefault();const code=new FormData(e.currentTarget).get('code');void run(()=>flow.current.confirm(code));}},h('label',null,t('code'),h('input',{name:'code',inputMode:'numeric',autoComplete:'one-time-code',pattern:'[0-9]{6}',required:true,maxLength:6})),h('button',{type:'submit',disabled:busy},t('confirm'))),h('p',null,t('expires')+new Date(scan.expiresAt).toLocaleString()),btn('cancel',()=>flow.current.cancel())):
          h('div',null,state&&(state.enabled?btn('disable',()=>window.confirm(t('disabling'))?rpc('disable'):null):h('div',null,state.canReuse&&btn('reuse',()=>rpc('reuse')),btn('start',()=>flow.current.start()))),btn('refresh',()=>rpc())));
      }
      ctx.effect(()=>ctx.slots.inject('settings.section',()=>ctx.slots.register({name:'settings.section',id,order:29,label:()=>t('menuLabel')},Panel)));
    }};
  }});
})();
