import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import * as Lark from '@larksuiteoapi/node-sdk';
import { createImageFetcher, ImageDownloadError, imageRequestContext } from '../image-download.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const isCode = code => e => e instanceof ImageDownloadError && e.code === code;
function fixture(result, timeoutMs=5000) {
  const calls=[], ctl=new AbortController();let current=true;
  const client=new Lark.Client({appId:'cli_1234567890abcdef',appSecret:'fixture',cache:new Lark.DefaultCache(),
    logger:{fatal(){},error(){},warn(){},info(){},debug(){},trace(){}},
    httpInstance:{async post(){return {tenant_access_token:'fixture-token',expire:7200};},async request(r){
      if(r.url.endsWith('/tenant_access_token/internal'))return {tenant_access_token:'fixture-token',expire:7200};
      assert.equal(r.headers.Authorization,'Bearer fixture-token');assert.equal(r.responseType,'stream');assert.equal(r.$return_headers,true);
      calls.push(r);return result(r);
    }}});
  return {calls,ctl,revoke:()=>current=false,fetch:createImageFetcher(()=>current?client:undefined,{signal:ctl.signal,timeoutMs})};
}
const payload=(arr,headers={})=>({data:Readable.from(arr),headers});

test('bound SDK reads image and file by message-scoped key, streams actual bytes and sniffs format',async()=>{
  const h=fixture(()=>payload([png.subarray(0,11),png.subarray(11)],{'content-type':'application/octet-stream'}));
  for (const [key,type] of [['img_test','image'],['file_v3_ab-12','file']]) {
    const img=await h.fetch('om_in',key,{type});assert.deepEqual(img,{bytes:png,mediaType:'image/png'});
    const r=h.calls.at(-1);assert.equal(r.method,'GET');assert.equal(new URL(r.url).pathname,`/open-apis/im/v1/messages/om_in/resources/${key}`);assert.equal(r.params.type,type);
  }
});

test('JPEG, GIF and WebP signatures are accepted instead of trusting extension or MIME headers',async()=>{
  for (const [media,hex] of [['image/jpeg','ffd8ffe000104a4649460001'],['image/gif','47494638396101000100800000'],['image/webp','5249464612000000574542505650384c060000002f0000000000']]) {
    const bytes=Buffer.from(hex,'hex');const h=fixture(()=>payload([bytes],{'content-type':'application/octet-stream'}));
    assert.deepEqual(await h.fetch('om_i','file_k',{type:'file'}),{bytes,mediaType:media});
  }
});

test('resource identifiers are opaque keys, never paths, types cannot be injected',async()=>{
  const h=fixture(()=>{throw Error('should not call')});
  for(const [id,key,opt] of [['../om_x','img_a'],['om_i','https://localhost/file'],['om_i','img_a%2Fx'],['om_i','img_a/../img_b'],['om_i','img_a',{type:'file'}],['om_i','file_a',{type:'audio'}]])await assert.rejects(h.fetch(id,key,opt),isCode('IMAGE_INVALID_RESOURCE'));
  assert.equal(h.calls.length,0);
});

test('bounds both advertised length and real bytes; unsupported formats never reach DSH',async()=>{
  for (const headers of [{'content-length':'70000'},{'content-length':'1'},{}]) {
    const response=payload([png,png],headers);const h=fixture(()=>response);
    await assert.rejects(h.fetch('om_in','img_test',{maxBytes:png.length}),isCode('IMAGE_TOO_LARGE'));
    assert.equal(response.data.destroyed,true);
  }
  for(const bytes of [Buffer.alloc(0),Buffer.from('<svg/>'),Buffer.from('GIF89a'),Buffer.from('<html>login</html>')]){
    const h=fixture(()=>payload([bytes],{'content-type':'image/png'})); await assert.rejects(h.fetch('om_i','img_k'),isCode('IMAGE_UNSUPPORTED'));
  }
});

test('errors are fixed public categories; no raw upstream header, secret or error is returned',async()=>{
  for(const [status,code] of [[403,'IMAGE_PERMISSION'],[404,'IMAGE_UNAVAILABLE'],[500,'IMAGE_UNAVAILABLE']]) {
    const h=fixture(()=>{throw Object.assign(new Error('sensitive-upstream-response'),{response:{status}})});
    await assert.rejects(h.fetch('om_i','img_k'),e=>isCode(code)(e)&&!String(e).includes('sensitive'));
  }
});

test('stop destroys an active stream; revocation between chunks prevents byte delivery',async()=>{
  for (const stop of [true,false]) {
    const stream=new PassThrough();const h=fixture(()=>({data:stream,headers:{}}));
    const read=h.fetch('om_i','img_k');await tick();stream.write(png.subarray(0,10));await tick();
    if(stop) h.ctl.abort();else {h.revoke();stream.end(png.subarray(10));}
    await assert.rejects(read,isCode('IMAGE_REVOKED'));assert.equal(stream.destroyed,true);
  }
});

test('deadline bounds pending response; late response stream destroyed even if adapter ignored abort',async()=>{
  let resolve,signal;const h=fixture(()=>{signal=imageRequestContext.getStore();return new Promise(r=>resolve=r)},20);
  const keepAlive=setTimeout(()=>{},1000);try{
    const task=h.fetch('om_i','img_k');await assert.rejects(task,isCode('IMAGE_TIMEOUT'));assert.equal(signal.aborted,true);
    const late=payload([png]);resolve(late);await tick();assert.equal(late.data.destroyed,true);
  }finally{clearTimeout(keepAlive)}
});
