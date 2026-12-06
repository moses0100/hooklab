import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openStore(filename, retention = 200) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inboxes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      response_status INTEGER NOT NULL DEFAULT 200,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inbox_id TEXT NOT NULL DEFAULT '',
      method TEXT NOT NULL, received_at TEXT NOT NULL, bytes INTEGER NOT NULL,
      kind TEXT NOT NULL, response_status INTEGER NOT NULL DEFAULT 200,
      headers TEXT NOT NULL, query TEXT NOT NULL, body TEXT NOT NULL
    );
  `);

  const columns = db.prepare('PRAGMA table_info(requests)').all();
  if (!columns.some(column => column.name === 'inbox_id')) {
    db.exec("ALTER TABLE requests ADD COLUMN inbox_id TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.some(column => column.name === 'response_status')) {
    db.exec('ALTER TABLE requests ADD COLUMN response_status INTEGER NOT NULL DEFAULT 200');
  }

  const getSetting = db.prepare('SELECT value FROM settings WHERE key=?');
  const setSetting = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
  const inboxCount = db.prepare('SELECT COUNT(*) AS count FROM inboxes').get().count;
  if (inboxCount === 0) {
    const legacyInbox = getSetting.get('inbox')?.value || randomUUID();
    const parsedStatus = Number(getSetting.get('response_status')?.value ?? 200);
    const initialStatus = Number.isInteger(parsedStatus) ? parsedStatus : 200;
    db.prepare('INSERT INTO inboxes(id,name,response_status,created_at) VALUES (?,?,?,?)')
      .run(legacyInbox, 'Inbox หลัก', initialStatus, new Date().toISOString());
    setSetting.run('active_inbox', legacyInbox);
  }

  const firstInbox = db.prepare('SELECT id FROM inboxes ORDER BY rowid ASC LIMIT 1').get();
  db.prepare("UPDATE requests SET inbox_id=? WHERE inbox_id IS NULL OR inbox_id=''").run(firstInbox.id);
  const currentActive = getSetting.get('active_inbox')?.value;
  const activeExists = currentActive && db.prepare('SELECT 1 FROM inboxes WHERE id=?').get(currentActive);
  if (!activeExists) setSetting.run('active_inbox', firstInbox.id);

  db.exec('CREATE INDEX IF NOT EXISTS idx_requests_inbox_id ON requests(inbox_id, id DESC)');

  const selectInboxes = db.prepare('SELECT id,name,response_status AS responseStatus,created_at AS createdAt FROM inboxes ORDER BY rowid ASC');
  const selectInbox = db.prepare('SELECT id,name,response_status AS responseStatus,created_at AS createdAt FROM inboxes WHERE id=?');
  const insertInbox = db.prepare('INSERT INTO inboxes(id,name,response_status,created_at) VALUES (?,?,?,?)');
  const updateInboxStatus = db.prepare('UPDATE inboxes SET response_status=? WHERE id=?');
  const deleteInboxRow = db.prepare('DELETE FROM inboxes WHERE id=?');
  const deleteInboxRequests = db.prepare('DELETE FROM requests WHERE inbox_id=?');
  const insert = db.prepare('INSERT INTO requests(inbox_id,method,received_at,bytes,kind,response_status,headers,query,body) VALUES (?,?,?,?,?,?,?,?,?)');
  const prune = db.prepare('DELETE FROM requests WHERE inbox_id=? AND id NOT IN (SELECT id FROM requests WHERE inbox_id=? ORDER BY id DESC LIMIT ?)');
  const listByInbox = db.prepare('SELECT id,inbox_id AS inboxId,method,received_at AS receivedAt,bytes,kind,response_status AS responseStatus FROM requests WHERE inbox_id=? ORDER BY id DESC');
  const removeRow = db.prepare('DELETE FROM requests WHERE id=?');

  function getActiveInbox() {
    const activeId = getSetting.get('active_inbox')?.value;
    return (activeId && selectInbox.get(activeId)) || selectInboxes.all()[0];
  }

  return {
    get inbox() { return getActiveInbox().id; },
    listInboxes() { return selectInboxes.all(); },
    getInbox(id) { return selectInbox.get(id) ?? null; },
    getActiveInbox,
    setActiveInbox(id) {
      const target = selectInbox.get(id);
      if (!target) return null;
      setSetting.run('active_inbox', target.id);
      return target;
    },
    createInbox(name) {
      const created = { id: randomUUID(), name, responseStatus: 200, createdAt: new Date().toISOString() };
      insertInbox.run(created.id, created.name, created.responseStatus, created.createdAt);
      return created;
    },
    deleteInbox(id) {
      const existing = selectInbox.get(id);
      if (!existing) return { deleted: false, reason: 'not_found' };
      const all = selectInboxes.all();
      if (all.length <= 1) return { deleted: false, reason: 'last_inbox' };
      db.exec('BEGIN');
      try {
        deleteInboxRequests.run(id);
        deleteInboxRow.run(id);
        const remaining = selectInboxes.all();
        const activeId = getSetting.get('active_inbox')?.value;
        const nextActiveId = remaining.some(item => item.id === activeId) ? activeId : remaining[0].id;
        setSetting.run('active_inbox', nextActiveId);
        db.exec('COMMIT');
        return { deleted: true, activeInboxId: nextActiveId };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    getResponseStatus(inboxId = getActiveInbox().id) {
      return selectInbox.get(inboxId)?.responseStatus ?? 200;
    },
    setResponseStatus(status, inboxId = getActiveInbox().id) {
      const result = updateInboxStatus.run(status, inboxId);
      return result.changes > 0 ? status : null;
    },
    save(record) {
      const inboxId = record.inboxId ?? getActiveInbox().id;
      const responseStatus = Number.isInteger(record.responseStatus) ? record.responseStatus : 200;
      db.exec('BEGIN');
      try {
        const result = insert.run(inboxId, record.method, record.receivedAt, record.bytes, record.kind, responseStatus,
          JSON.stringify(record.headers), JSON.stringify(record.query), JSON.stringify(record.body));
        prune.run(inboxId, inboxId, retention);
        db.exec('COMMIT');
        return Number(result.lastInsertRowid);
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    list(inboxId = getActiveInbox().id) { return listByInbox.all(inboxId); },
    get(id) {
      const row = db.prepare('SELECT * FROM requests WHERE id=?').get(id);
      return row ? { id: row.id, inboxId: row.inbox_id, method: row.method, receivedAt: row.received_at, bytes: row.bytes,
        kind: row.kind, responseStatus: row.response_status, headers: JSON.parse(row.headers), query: JSON.parse(row.query), body: JSON.parse(row.body) } : null;
    },
    remove(id) { return removeRow.run(id).changes > 0; },
    clearRequests(inboxId = getActiveInbox().id) { return Number(deleteInboxRequests.run(inboxId).changes); },
    close() { db.close(); }
  };
}
