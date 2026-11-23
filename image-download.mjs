import { AsyncLocalStorage } from 'node:async_hooks';

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const messages = Object.freeze({
  IMAGE_INVALID_RESOURCE: '图片资源标识无效，请重新发送图片。',
  IMAGE_TOO_LARGE: '图片超过本次可用的大小限制，请压缩后重发。',
  IMAGE_UNSUPPORTED: '该文件不是受支持的图片（PNG、JPEG、GIF 或 WebP）。',
  IMAGE_PERMISSION: '机器人没有权限读取这条消息的图片资源。',
  IMAGE_UNAVAILABLE: '飞书图片资源暂不可用或已被撤回，请重新发送。',
  IMAGE_TIMEOUT: '飞书图片下载超时，请重新发送。',
  IMAGE_REVOKED: 'DSH 飞书会话绑定已停用或变更。',
});
export class ImageDownloadError extends Error {
  constructor(code) { super(messages[code]); this.name = 'ImageDownloadError'; this.code = code; }
}
const problem = code => new ImageDownloadError(code);
// The generated SDK method has no request-signal option; scope the signal to
// this resource dispatch (never a shared token refresh or another download).
export const imageRequestContext = new AsyncLocalStorage();

function detect(b) {
  if (b.length >= 24 && b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')) && b.readUInt32BE(8) === 13 && b.toString('latin1',12,16) === 'IHDR') return 'image/png';
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && b[3] !== 0x00) return 'image/jpeg';
  if (b.length >= 13 && ['GIF87a','GIF89a'].includes(b.toString('latin1',0,6))) return 'image/gif';
  if (b.length >= 20 && b.toString('latin1',0,4) === 'RIFF' && b.toString('latin1',8,12) === 'WEBP' && ['VP8 ','VP8L','VP8X'].includes(b.toString('latin1',12,16))) return 'image/webp';
  throw problem('IMAGE_UNSUPPORTED');
}

export function createImageFetcher(currentClient, {signal: stopSignal, timeoutMs = 30000} = {}) {
  return async function fetchImage(messageId, key, {maxBytes = MAX_IMAGE_BYTES, type = 'image'} = {}) {
    if (typeof messageId !== 'string' || !/^om_[A-Za-z0-9_-]{1,180}$/.test(messageId) || typeof key !== 'string' ||
        !(type === 'image' ? /^img_[A-Za-z0-9_-]{1,200}$/.test(key) : type === 'file' && /^file_[A-Za-z0-9_-]{1,200}$/.test(key))) throw problem('IMAGE_INVALID_RESOURCE');
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw problem('IMAGE_TOO_LARGE');
    const limit = Math.min(maxBytes,MAX_IMAGE_BYTES);
    const client = currentClient();
    if (!client || stopSignal?.aborted) throw problem('IMAGE_REVOKED');
    const timer = AbortSignal.timeout(timeoutMs), signal = stopSignal ? AbortSignal.any([stopSignal,timer]) : timer;
    let stream, rejectCancelled;
    const cancelled = new Promise((_, reject) => { rejectCancelled = reject; });
    function check() {
      if (stopSignal?.aborted || currentClient() !== client) throw problem('IMAGE_REVOKED');
      if (timer.aborted) throw problem('IMAGE_TIMEOUT');
    }
    function cancel() { stream?.destroy(); rejectCancelled(problem(stopSignal?.aborted ? 'IMAGE_REVOKED' : 'IMAGE_TIMEOUT')); }
    signal.addEventListener('abort',cancel,{once:true});
    try {
      const work = imageRequestContext.run(signal, async () => {
        const resource = await client.im.messageResource.get({path:{message_id:messageId,file_key:key},params:{type}});
        stream = resource.getReadableStream();
        // Some HTTP adapters resolve after cancellation. Destroy late streams too.
        try {
          check();
          if (Number(resource.headers?.['content-length']) > limit) throw problem('IMAGE_TOO_LARGE');
          const chunks = []; let length = 0;
          for await (const chunk of stream) {
            check();
            if (!(chunk instanceof Uint8Array)) throw problem('IMAGE_UNAVAILABLE');
            length += chunk.byteLength;
            if (length > limit) throw problem('IMAGE_TOO_LARGE');
            chunks.push(chunk);
          }
          check(); const bytes = Buffer.concat(chunks,length);
          return {bytes,mediaType:detect(bytes)};
        } finally { stream.destroy(); }
      });
      return await Promise.race([work,cancelled]);
    } catch (error) {
      error?.response?.data?.destroy?.(); // axios returns a stream even for a non-2xx response
      check();
      if (error instanceof ImageDownloadError) throw error;
      if ([401,403].includes(error?.response?.status) || [99991672,99991679,234002,14005].includes(error?.response?.data?.code)) throw problem('IMAGE_PERMISSION');
      if (['ETIMEDOUT','ECONNABORTED'].includes(error?.code)) throw problem('IMAGE_TIMEOUT');
      throw problem('IMAGE_UNAVAILABLE');
    } finally { signal.removeEventListener('abort',cancel); }
  };
}
