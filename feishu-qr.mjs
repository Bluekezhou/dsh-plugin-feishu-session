// Feishu PersonalAgent registration, modeled on pi-toolkit's verified registration.ts.
// One instance per owner setup service. Only start()'s result may go to the UI;
// poll() returns credentials ONCE, for server-side binding only.
const endpoint='https://accounts.feishu.cn/oauth/v1/app/registration';
const errors={unavailable:503,protocol:502,expired:410,denied:403,inactive:409,replaced:409,rate_limited:429,lark_unsupported:400};
function failure(reason){const code='feishu_qr_'+reason;return Object.assign(new Error(code),{code,status:errors[reason]});}
const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const clamp=(v,min,max,fallback)=>Math.min(max,Math.max(min,typeof v==='number'&&Number.isFinite(v)?v:fallback));
function display(raw,code){
  if(typeof raw!=='string'||raw.length>2048)throw failure('protocol');
  let url;try{url=new URL(raw);}catch{throw failure('protocol');}
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.hash||!url.hostname.endsWith('.feishu.cn'))throw failure('protocol');
  let decoded;try{decoded=decodeURIComponent(url.href);}catch{throw failure('protocol');}
  if(url.href.includes(code)||decoded.includes(code)||[...url.searchParams.keys()].some(k=>/device.?code|token|secret/i.test(k)))throw failure('protocol');
  for(const [k,v] of Object.entries({from:'sdk',tp:'sdk',source:'dsh-feishu-session',name:'DSH 飞书会话'}))url.searchParams.set(k,v);
  if(url.href.length>2048)throw failure('protocol');return url.href;
}
async function limitedJSON(res){
  if(Number(res.headers.get('content-length'))>65536||!res.body)throw failure('protocol');
  const reader=res.body.getReader(),chunks=[];let n=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;if((n+=value.byteLength)>65536)throw failure('protocol');chunks.push(Buffer.from(value));}}
  finally{reader.releaseLock();}
  try{const data=JSON.parse(Buffer.concat(chunks).toString());if(record(data))return data;}catch{}throw failure('protocol');
}
export function createFeishuQR({fetchImpl=globalThis.fetch,now=Date.now,timeoutMs=8000}={}){
  let current=null,nextStart=0;
  function cancel(){const old=current;current=null;if(old){old.code='';old.stop.abort();}}
  const check=r=>{if(current!==r)throw failure('replaced');if(now()>=r.expiresAt){cancel();throw failure('expired');}};
  async function post(r,fields){
    const timeout=AbortSignal.timeout(Math.max(1,Math.ceil(Math.min(8000,timeoutMs,r.expiresAt-now()))));
    const ac=new AbortController(),signal=AbortSignal.any([timeout,ac.signal,r.stop.signal]);
    let abort;const aborted=new Promise((_,reject)=>{abort=()=>reject(failure('unavailable'));signal.addEventListener('abort',abort,{once:true});});
    try{return await Promise.race([aborted,(async()=>{
      const res=await fetchImpl(endpoint,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields),signal,redirect:'error',credentials:'omit',cache:'no-store'});
      if(res.status===429||res.status>=500)throw failure('unavailable');
      if(res.status!==200&&res.status!==400)throw failure('protocol');return {status:res.status,data:await limitedJSON(res)};
    })()]);}catch(e){if(current!==r)throw failure('replaced');if(e?.code==='feishu_qr_protocol')throw failure('protocol');throw failure('unavailable');}
    finally{signal.removeEventListener('abort',abort);ac.abort();}
  }
  const pending=r=>({status:'pending',expiresAt:r.expiresAt,retryAfterMs:Math.max(0,r.next-now())});
  return {cancel,
    async start(){
      if(now()<nextStart)throw failure('rate_limited');nextStart=now()+3000;
      cancel();const r=current={stop:new AbortController(),code:'',expiresAt:now()+600000,busy:false,transient:0};
      try{const {data,status}=await post(r,{action:'begin',archetype:'PersonalAgent',auth_method:'client_secret',request_user_info:'open_id'});check(r);
        if(status!==200||data.error||typeof data.device_code!=='string'||!data.device_code.length||data.device_code.length>4096)throw failure('protocol');
        const url=display(data.verification_uri_complete,data.device_code);r.code=data.device_code;
        r.interval=clamp(data.interval,1,60,5)*1000;r.next=now()+r.interval;r.expiresAt=now()+1000*clamp(data.expires_in??data.expire_in,1,600,600);
        return {url,expiresAt:r.expiresAt,retryAfterMs:r.interval};
      }catch(e){if(current===r)cancel();throw e;}
    },
    async poll(){
      const r=current;if(!r||!r.code)throw failure('inactive');check(r);if(r.busy||now()<r.next)return pending(r);
      r.busy=true;r.next=now()+r.interval;
      try{const {status,data}=await post(r,{action:'poll',device_code:r.code});check(r);r.transient=0;
        if(data.user_info?.tenant_brand==='lark')throw failure('lark_unsupported'); // The OTP sender is CN-only.
        if(data.client_id!==undefined||data.client_secret!==undefined){
          const {client_id:appId,client_secret:appSecret}=data,openId=data.user_info?.open_id;
          if(status!==200||data.error||typeof appId!=='string'||!/^cli_[A-Za-z0-9_-]{1,64}$/.test(appId)||typeof appSecret!=='string'||!/^[\x21-\x7e]{1,512}$/.test(appSecret)||typeof openId!=='string'||!/^ou_[A-Za-z0-9_-]{1,64}$/.test(openId))throw failure('protocol');
          cancel();return {status:'ready',credentials:{appId,appSecret,openId}};
        }
        if(data.error==='expired_token')throw failure('expired');if(data.error==='access_denied')throw failure('denied');
        if(data.error==='slow_down')r.interval=Math.min(600000,r.interval+5000);
        else if(data.error&&data.error!=='authorization_pending')throw failure('protocol');
        r.next=now()+r.interval;return pending(r);
      }catch(e){if(e.code==='feishu_qr_expired'&&current!==r)throw e;check(r);if(e.code==='feishu_qr_unavailable'&&++r.transient<=4){r.next=now()+r.interval;return pending(r);}cancel();throw e;}
      finally{r.busy=false;}
    }
  };
}
