import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const mediaType = /^image\/(?:png|jpeg|webp|gif|avif)$/;

export function openAlbumStore(profile) {
  const db = new DatabaseSync(join(profile, 'library.sqlite'));
  db.exec(`PRAGMA busy_timeout=2500;
    CREATE TABLE IF NOT EXISTS preview_album (batch TEXT NOT NULL, item INTEGER NOT NULL,
      name TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (batch,item));
    CREATE TABLE IF NOT EXISTS preview_album_active (slot INTEGER PRIMARY KEY, batch TEXT NOT NULL);`);
  const staged = new Map();
  const active = () => db.prepare('SELECT batch FROM preview_album_active WHERE slot=1').get()?.batch || '';
  const list = () => db.prepare('SELECT batch,item,name FROM preview_album WHERE batch=? ORDER BY item').all(active());

  return {
    list,
    begin() {
      if (staged.size >= 2) throw new Error('相册导入正在进行。');
      const id = randomUUID();
      staged.set(id, { total: 0, count: 0 });
      return id;
    },
    add({ batch, name, mime, bytes }) {
      const pending = staged.get(batch);
      if (!pending || pending.count >= 40 || typeof name !== 'string' || !name.trim() || name.length > 255
        || !mediaType.test(mime) || typeof bytes !== 'string' || bytes.length > 26_666_672) throw new Error('相片格式或大小无效。');
      const buffer = Buffer.from(bytes, 'base64');
      if (!buffer.length || buffer.length > 20_000_000 || pending.total + buffer.length > 120_000_000) {
        throw new Error('相片总大小超过限制。');
      }
      db.prepare('INSERT INTO preview_album VALUES (?,?,?,?,?)').run(batch, pending.count, name, mime, buffer);
      pending.count++;
      pending.total += buffer.length;
      return true;
    },
    finish(batch) {
      if (!staged.has(batch)) throw new Error('相册导入已结束。');
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous = active();
        db.prepare('INSERT INTO preview_album_active VALUES (1,?) ON CONFLICT(slot) DO UPDATE SET batch=excluded.batch').run(batch);
        db.prepare('DELETE FROM preview_album WHERE batch=?').run(previous);
        db.exec('COMMIT');
        staged.delete(batch);
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return list();
    },
    discard(batch) {
      if (staged.delete(batch)) db.prepare('DELETE FROM preview_album WHERE batch=?').run(batch);
    },
    image({ batch, item }) {
      if (!Number.isInteger(item)) throw new Error('无效的相片编号。');
      const image = typeof batch === 'string' && db.prepare(`SELECT a.mime,a.bytes FROM preview_album a
        JOIN preview_album_active current ON a.batch=current.batch WHERE a.batch=? AND a.item=?`).get(batch, item);
      if (!image) throw new Error('相片已被替换。');
      return { mime: image.mime, bytes: Buffer.from(image.bytes).toString('base64') };
    },
    close() {
      const remove = db.prepare('DELETE FROM preview_album WHERE batch=?');
      try { for (const batch of staged.keys()) remove.run(batch); }
      finally { db.close(); }
    },
  };
}
