import qr from 'qrcode-generator';
import { randomBytes,randomInt,timingSafeEqual } from 'node:crypto';
import { createFeishuQR } from './feishu-qr.mjs';
import { sessionDir,readRemoteBinding,resolveSessionBinding,setSessionBinding } from './session-binding.mjs';

// Old Remote Access proxies also refuse this prefix before acquiring a native cookie.
export const adminPath='/_vpn-admin/feishu-session';
const fail=(status,code)=>{throw Object.assign(new Error(code),{status,code});};
const makeQR=url=>{const m=qr(0,'M');m.addData(url);m.make();return m.createDataURL(5,20);};
async function sendCode({appId,appSecret,openId},code){
  const post=async(path,body,token)=>{try{const res=await fetch('https://open.feishu.cn/open-apis/'+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});const data=await res.json();if(res.ok&&data.code===0)return data;}catch{}fail(503,'feishu_unavailable');};
  const {tenant_access_token:t}=await post('auth/v3/tenant_access_token/internal',{app_id:appId,app_secret:appSecret});if(!t)fail(503,'feishu_unavailable');
  await post('im/v1/messages?receive_id_type=open_id',{receive_id:openId,msg_type:'text',content:JSON.stringify({text:`DSH 会话绑定验证码：${code}（3 分钟有效）。仅在原 DSH 设置页输入。`})},t);
}
async function body(req){if(req.headers['content-type']?.split(';')[0].trim()!=='application/json')fail(415,'expected_json');const chunks=[];let size=0;
  for await(const chunk of req){if((size+=chunk.length)>8192)fail(413,'too_large');chunks.push(chunk);}try{const o=JSON.parse(Buffer.concat(chunks));if(o&&typeof o==='object'&&!Array.isArray(o))return o;}catch{}fail(400,'invalid_json');}
export function createSessionAdmin({connection,upstreamOrigin,dir=sessionDir(),remoteDir,registration=createFeishuQR(),deliver=sendCode}){
  let current=null,busy=false,closed=false;
  const cancel=()=>{registration.cancel();clearTimeout(current?.timer);current=null;};
  const expire=expiresAt=>{clearTimeout(current.timer);current.expiresAt=expiresAt;current.timer=setTimeout(cancel,Math.max(1,expiresAt-Date.now()));current.timer.unref();};
  const check=id=>{if(!current||current.id!==id||current.expiresAt<=Date.now())fail(410,'feishu_qr_expired');};
  const status=()=>{const c=resolveSessionBinding(dir,remoteDir);return {enabled:!!c,source:c?.source||null,canReuse:!!readRemoteBinding(remoteDir)};};
  const reply=(res,status,obj)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',"Content-Security-Policy":"default-src 'none'; frame-ancestors 'none'"});res.end(JSON.stringify(obj));};
  const handler=async(req,res)=>{let lock=false;try{
    if(req.url!==adminPath||closed)fail(404,'not_found');const a=connection.admit(req);if(a.rejection)fail(a.rejection,'native_login_required');
    if(!a.peer||a.peer.id!==connection.browserPeer.id||a.peer.principal.kind!=='owner')fail(403,'native_browser_required');
    if(req.method==='GET')return reply(res,200,{sessionFeishu:status()});
    if(req.method!=='POST')fail(405,'method_not_allowed');if(req.headers.origin!==new URL(upstreamOrigin).protocol+'//'+req.headers.host||req.headers['sec-fetch-site']==='cross-site')fail(403,'same_origin_required');
    const d=await body(req);if(closed)fail(410,'feishu_qr_expired');if(busy)fail(409,'busy');busy=lock=true;let extra;
    switch(d.action){
      case 'session-feishu-disable':cancel();setSessionBinding(dir,null);break;
      case 'session-feishu-reuse':{const c=readRemoteBinding(remoteDir);if(!c)fail(409,'remote_binding_unavailable');setSessionBinding(dir,'remote',c);cancel();break;}
      case 'session-feishu-qr-start':{cancel();const r=await registration.start();if(closed)fail(410,'feishu_qr_expired');current={id:randomBytes(32).toString('base64url')};expire(r.expiresAt);extra={bindingId:current.id,qr:makeQR(r.url),expiresAt:r.expiresAt};break;}
      case 'session-feishu-qr-cancel':check(d.bindingId);cancel();break;
      case 'session-feishu-qr-poll':{check(d.bindingId);if(!current.config){const r=await registration.poll();check(d.bindingId);
        if(r.status==='ready'){const code=String(randomInt(1000000)).padStart(6,'0');try{await deliver(r.credentials,code);check(d.bindingId);}catch(e){cancel();throw e;}
          Object.assign(current,{config:r.credentials,code,tries:0});expire(Date.now()+180000);}}
        extra={phase:current.config?'confirm':'pending',expiresAt:current.expiresAt};break;}
      case 'session-feishu-confirm':{check(d.bindingId);if(!current.config)fail(409,'scan_required');
        if(typeof d.code!=='string'||!/^\d{6}$/.test(d.code)||!timingSafeEqual(Buffer.from(d.code),Buffer.from(current.code))){if(++current.tries>=5)cancel();fail(401,'invalid_code');}
        setSessionBinding(dir,'scan',current.config);cancel();break;}
      default:fail(400,'invalid_action');
    }return reply(res,200,{sessionFeishu:status(),...(extra?{extra}:{})});
  }catch(e){return reply(res,e.status>=400&&e.status<=599?e.status:500,{error:e.status&&typeof e.code==='string'?e.code:'operation_failed'});}finally{if(lock)busy=false;}};
  return {handler,close(){closed=true;cancel();}};
}
export function mountSessionAdmin(ctx){ctx.effect(()=>{const admin=createSessionAdmin({connection:ctx.connection,upstreamOrigin:ctx.webServer.getOrigin()});const unregister=ctx.webServer.register({kind:'exact',path:adminPath,handler:admin.handler});return ()=>{admin.close();unregister();};});}
