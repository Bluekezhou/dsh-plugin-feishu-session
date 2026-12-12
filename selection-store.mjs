// Persists which DSH session each private Feishu chat has selected, so a DSH
// restart keeps the chat bound to the same session. Entries belong to one
// binding (app + owner): a different app or owner never inherits them.
import { constants as F, mkdirSync, lstatSync, openSync, closeSync, fstatSync, readFileSync, writeFileSync, fsyncSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const maxEntries = 64;
const chatId = v => typeof v === 'string' && /^oc_[\w-]{1,128}$/.test(v);
const openId = v => typeof v === 'string' && /^ou_[\w-]{1,64}$/.test(v);
const sessionId = v => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\0-\x1f]/.test(v);
const owned = st => !(st.mode & 0o077) && (!process.getuid || st.uid === process.getuid());

export function createSelectionStore(dir, { appId, openId: owner } = {}) {
  const file = join(dir, 'selections.json');
  return {
    load() {
      let fd;
      try {
        const d = lstatSync(dir); if (!d.isDirectory() || !owned(d)) return [];
        fd = openSync(file, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK);
        const st = fstatSync(fd); if (!st.isFile() || !owned(st) || st.size > 65536) return [];
        const v = JSON.parse(readFileSync(fd, 'utf8'));
        if (v?.version !== 1 || v.appId !== appId || v.openId !== owner || !Array.isArray(v.chats)) return [];
        return v.chats.filter(c => chatId(c?.chat) && c.user === owner && sessionId(c.session)).slice(0, maxEntries)
          .map(({ chat, user, session }) => ({ chat, user, session }));
      } catch { return []; } finally { if (fd !== undefined) closeSync(fd); }
    },
    save(chats) {
      const list = chats.filter(c => chatId(c.chat) && openId(c.user) && c.user === owner && sessionId(c.session)).slice(-maxEntries)
        .map(({ chat, user, session }) => ({ chat, user, session }));
      mkdirSync(dir, { mode: 0o700, recursive: true });
      const d = lstatSync(dir); if (!d.isDirectory() || !owned(d)) throw Error('insecure_state_directory');
      const temp = join(dir, '.tmp-' + randomUUID()), fd = openSync(temp, 'wx', 0o600);
      try {
        try { writeFileSync(fd, JSON.stringify({ version: 1, appId, openId: owner, chats: list })); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(temp, file);
      } finally { try { unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
    },
  };
}
