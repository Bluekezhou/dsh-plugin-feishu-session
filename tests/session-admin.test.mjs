import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,statSync,readFileSync,mkdirSync,chmodSync,rmSync,realpathSync} from 'node:fs';
import {join,dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {createSessionAdmin,adminPath} from '../session-admin.mjs';
import {resolveSessionBinding} from '../session-binding.mjs';
const bot={appId:'cli_test',appSecret:'not-for-browser',openId:'ou_owner'};
function setup(t){const base=realpathSync(tmpdir()),root=mkdtempSync(join(base,'session-admin-')),dir=join(root,'session'),remoteDir=join(root,'remote');let code;
  const peer={id:'owner',principal:{kind:'owner'}};const admin=createSessionAdmin({dir,remoteDir,upstreamOrigin:'http://localhost:123',connection:{browserPeer:peer,admit:r=>r.headers.cookie==='owner'?{peer}:r.headers.cookie==='api'?{peer:{...peer,id:'api'}}:{rejection:401}},registration:{cancel(){},async start(){return {url:'https://accounts.feishu.cn/test',expiresAt:Date.now()+180000};},async poll(){return {status:'ready',credentials:bot};}},deliver:async(_,c)=>{code=c;}});
  t.after(()=>{admin.close();if(dirname(realpathSync(root))===base&&basename(root).startsWith('session-admin-'))rmSync(root,{recursive:true});});
  async function call(action,more={},cookie='owner',origin='http://localhost:123'){const req=Readable.from(action?[Buffer.from(JSON.stringify({action,...more}))]:[]);Object.assign(req,{url:adminPath,method:action?'POST':'GET',headers:{cookie,origin,host:'localhost:123','content-type':'application/json'}});let status,obj;await admin.handler(req,{writeHead(n){status=n;},end(buf){assert.ok(!buf.includes(bot.appSecret)&&!buf.includes(bot.openId));obj=JSON.parse(buf);}});return {status,...obj};}
  return {dir,remoteDir,call,code:()=>code};}
test('standalone passwordless QR verifies direct-message recipient; replacing or disabling cancels pending binding',async t=>{
 const {dir,remoteDir,call,code}=setup(t);assert.equal((await call(null,{},'no')).status,401);assert.equal((await call(null,{},'api')).status,403);assert.equal((await call('session-feishu-qr-start',{},'owner','https://bad.test')).status,403);
 assert.deepEqual((await call()).sessionFeishu,{enabled:false,source:null,canReuse:false});
 const start=async()=>(await call('session-feishu-qr-start')).extra;const a=await start();assert.match(a.qr,/^data:image/);const b=await start();assert.equal((await call('session-feishu-qr-poll',a)).status,410);
 const key={bindingId:b.bindingId};assert.equal((await call('session-feishu-qr-poll',key)).extra.phase,'confirm');assert.equal(resolveSessionBinding(dir,remoteDir),null);
 assert.equal((await call('session-feishu-confirm',{...key,code:'bad'})).status,401);assert.equal((await call('session-feishu-confirm',{...key,code:code()})).sessionFeishu.source,'scan');assert.equal(resolveSessionBinding(dir,remoteDir).openId,bot.openId);assert.equal(statSync(join(dir,'grant.json')).mode&0o777,0o600);
 const c=await start();assert.equal((await call('session-feishu-disable')).sessionFeishu.enabled,false);assert.equal((await call('session-feishu-qr-poll',{bindingId:c.bindingId})).status,410);assert.equal(resolveSessionBinding(dir,remoteDir),null);
});
test('reuse pins only an explicit grant to a verified remote generation; rebinding and disable never change remote auth',async t=>{
 const {dir,remoteDir,call}=setup(t);mkdirSync(remoteDir,{mode:0o700});const path=join(remoteDir,'auth.sqlite'),db=new DatabaseSync(path);chmodSync(path,0o600);db.exec('CREATE TABLE cfg(k TEXT PRIMARY KEY,v TEXT)');const bind=r=>db.prepare('INSERT OR REPLACE INTO cfg VALUES(?,?)').run('feishu',JSON.stringify({...bot,revision:r}));
 try{assert.equal((await call('session-feishu-reuse')).status,409);bind('first');assert.deepEqual((await call()).sessionFeishu,{enabled:false,source:null,canReuse:true});await call('session-feishu-reuse');assert.equal(resolveSessionBinding(dir,remoteDir).source,'remote');assert.ok(!readFileSync(join(dir,'grant.json'),'utf8').includes(bot.appSecret));bind('second');assert.equal(resolveSessionBinding(dir,remoteDir),null);await call('session-feishu-reuse');await call('session-feishu-disable');assert.deepEqual(JSON.parse(db.prepare('SELECT v FROM cfg').get().v),{...bot,revision:'second'});}finally{db.close();}
});
