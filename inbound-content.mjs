// Parse only resources attached to this message. Never follow URLs, quoted
// messages, or file paths taken from chat content.
const formats = /\.(?:png|jpe?g|gif|webp)$/i;
const supported = '支持 PNG、JPEG、GIF 和 WebP。请作为图片重新发送。';
const invalid = () => ({notice:'图片资源标识缺失或无效，整条消息未转发。请重新发送原图。'});
export function inboundContent(kind, raw) {
  if (kind === 'audio') return {notice:'收到的是语音消息，不是文字。请用飞书把语音转为文字后，发送转换出的文字。'};
  if (kind === 'sticker' || kind === 'merge_forward') return {notice:'贴纸和合并转发中的图片不会被展开，请直接发送原图。'};
  let body; try { body = JSON.parse(raw); } catch { return kind === 'text' ? null : invalid(); }
  if (!body || typeof body !== 'object') return kind === 'text' ? null : invalid();
  if (kind === 'text') return typeof body.text === 'string' && body.text.trim() ? {text:body.text} : null;
  const parts=[]; let images=0;
  const text = t => { if (!t) return; const last=parts.at(-1); if (last?.type==='text') last.text+=t; else parts.push({type:'text',text:t}); };
  const image = (key,resourceType) => {
    if (typeof key!=='string' || key.length>256 || !(resourceType==='file'?/^file_[\w-]+$/:/^img_[\w-]+$/).test(key)) return false;
    parts.push({type:'image',key,resourceType}); images++; return true;
  };
  if (kind==='image') { if (!image(body.image_key,'image')) return invalid(); }
  else if (kind==='file') {
    if (typeof body.file_name!=='string' || !formats.test(body.file_name)) return {notice:'目前不接收这种文件。'+supported};
    if (!image(body.file_key,'file')) return invalid();
  } else if (kind==='post') {
    const post=[body,body.zh_cn,body.en_us,...Object.values(body)].find(p=>Array.isArray(p?.content));
    if (!post) return null;
    if (typeof post.title==='string' && post.title.trim()) text(post.title+'\n');
    for (const [i,row] of post.content.entries()) {
      if (!Array.isArray(row)) continue;
      if (i) text('\n');
      for (const n of row) {
        if (n?.tag==='img') { if (!image(n.image_key,'image')) return invalid(); }
        else if (['a','text','md'].includes(n?.tag) && typeof n.text==='string') text(n.text);
      }
    }
  } else return null;
  if (images) return {parts};
  return parts.length && parts[0].text.trim() ? {text:parts[0].text} : null;
}

const reasons = {
  IMAGE_INVALID_RESOURCE:'图片标识无效，请重新发送原图。', IMAGE_TOO_LARGE:'图片超过当前大小限制，请压缩或分开发送。',
  IMAGE_UNSUPPORTED:supported, IMAGE_PERMISSION:'机器人无权读取图片资源，请检查飞书应用的消息资源读取权限并发布配置。',
  IMAGE_UNAVAILABLE:'无法读取飞书图片，资源可能已失效，请重新发送。', IMAGE_TIMEOUT:'图片下载超时，请稍后重发。',
  IMAGE_REVOKED:'飞书授权已失效。', IMAGE_MODEL_UNSUPPORTED:'当前模型不支持图片，请在 DSH 切换到支持图片的模型。',
  IMAGE_ADMISSION_FAILED:'图片未通过 DSH 附件校验或保存失败，请检查格式、大小或重新导出图片。', SESSION_UNAVAILABLE:'会话或绑定已失效，请重新选择会话。',
};
export function imageErrorText(e) { return Object.hasOwn(reasons,e?.code) ? reasons[e.code] : '图片处理失败，请检查会话状态后重试。'; }
const MiB=1024*1024;
export async function withImages({msg,id,sessions,transport,active,ask = sessions.ask.bind(sessions)}) {
  if (!transport?.fetchImage) return '当前连接不支持图片下载，请使用扫码绑定的飞书机器人。';
  const limits=sessions.imageLimits || {}, maxCount=Math.min(4,limits.maxImagesPerMessage??4), maxEach=Math.min(8*MiB,limits.maxImageBytes??8*MiB);
  let remaining=Math.min(20*MiB,limits.maxMessageImageBytes??20*MiB);
  if (msg.parts.filter(p=>p.type==='image').length>maxCount) return `整条消息未转发：每条最多 ${maxCount} 张图片，请分开发送。`;
  const resolved=[],cache=new Map();
  for (const part of msg.parts) {
    if (!active()) return;
    if (part.type==='text') {resolved.push(part); continue;}
    const k=part.resourceType+':'+part.key;
    if (!remaining) return reasons.IMAGE_TOO_LARGE;
    const data=cache.get(k) || await transport.fetchImage(msg.replyTo,part.key,{type:part.resourceType,maxBytes:Math.min(remaining,maxEach)});
    if (!active()) return;
    if (!(data?.bytes instanceof Uint8Array) || !data.bytes.length) return reasons.IMAGE_UNAVAILABLE;
    if (data.bytes.length>remaining || data.bytes.length>maxEach) return reasons.IMAGE_TOO_LARGE;
    remaining-=data.bytes.length; cache.set(k,data); resolved.push({type:'image',bytes:data.bytes,mediaType:data.mediaType});
  }
  if (active()) return ask(id,resolved,active);
}
