// Host-only interoperability contract; identically packaged with both independent plugins.
// Only an explicit grant is usable. Reading never initializes or changes another plugin.
import { DatabaseSync } from 'node:sqlite';
import { constants as F, mkdirSync, lstatSync, openSync, closeSync, fstatSync, readFileSync, writeFileSync, fsyncSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join,resolve } from 'node:path';
export const sessionDir = () => resolve(process.env.DSH_FEISHU_SESSION_DIR || join(process.env.DSH_PROFILE_DIR || join(homedir(),'.dsh'),'feishu-session'));
const remoteDir = () => resolve(process.env.DSH_REMOTE_ACCESS_DIR || process.env.DSH_VPN_LOGIN_DIR || join(homedir(),'.dsh','remote-access'));
const validStat = st => !(st.mode & 0o077) && (!process.getuid || st.uid===process.getuid());
const safeDir = dir => {const s=lstatSync(dir); if(!s.isDirectory() || !validStat(s))throw Error('insecure_state_directory');};
const valid = c => c && typeof c.appId==='string' && /^cli_[\w-]{1,64}$/.test(c.appId) && typeof c.appSecret==='string' && /^[\x21-\x7e]{1,512}$/.test(c.appSecret) && typeof c.openId==='string' && /^ou_[\w-]{1,64}$/.test(c.openId);
const creds = c => ({appId:c.appId,appSecret:c.appSecret,openId:c.openId});
export function readRemoteBinding(dir=remoteDir()) {
  try {
    safeDir(dir);const file=join(dir,'auth.sqlite'),st=lstatSync(file);if(!validStat(st)||!st.isFile())return null;
    const db=new DatabaseSync(file,{readOnly:true});try {const c=JSON.parse(db.prepare("SELECT v FROM cfg WHERE k='feishu'").get()?.v || 'null');if(!valid(c))return null;
      return {...creds(c),revision:createHash('sha256').update(JSON.stringify([c.appId,c.openId,c.appSecret,c.revision||''])).digest('hex')};
    }finally{db.close();}
  }catch{return null;} // This is an optional integration (including old/uninitialized schemas).
}
function readGrant(dir){let fd;try{safeDir(dir);fd=openSync(join(dir,'grant.json'),F.O_RDONLY|F.O_NOFOLLOW|F.O_NONBLOCK);const st=fstatSync(fd);if(!validStat(st)||!st.isFile()||st.size>4096)return null;
  const value=JSON.parse(readFileSync(fd,'utf8'));return value?.version===1 && typeof value.revision==='string'?value:null;
}catch{return null;}finally{if(fd!==undefined)closeSync(fd);}}
export function resolveSessionBinding(dir=sessionDir(),remote=remoteDir()) {
  const g=readGrant(dir);if(!g)return null;
  const c=g.source==='scan'?g.config:g.source==='remote'?readRemoteBinding(remote):null;
  if(!valid(c) || (g.source==='remote' && c.revision!==g.remoteRevision))return null;
  return {...creds(c),revision:g.revision,source:g.source};
}
export function setSessionBinding(dir,source,c){
  mkdirSync(dir,{mode:0o700,recursive:true});safeDir(dir);const file=join(dir,'grant.json');
  if(!source){try{unlinkSync(file);}catch(e){if(e.code!=='ENOENT')throw e;}return;}
  if(!valid(c)||!['scan','remote'].includes(source)||source==='remote'&&!c.revision)throw Error('invalid_binding');
  const temp=join(dir,'.tmp-'+randomUUID()),fd=openSync(temp,'wx',0o600);
  try{try{writeFileSync(fd,JSON.stringify({version:1,source,revision:randomUUID(),...(source==='scan'?{config:creds(c)}:{remoteRevision:c.revision})}));fsyncSync(fd);}finally{closeSync(fd);}renameSync(temp,file);}finally{try{unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;}}
}
