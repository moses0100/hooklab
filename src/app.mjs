import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { openStore } from './store.mjs';
import { RequestError, paramsObject, parseBody, readBody, redact } from './payload.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']]
]);

const ALLOWED_RESPONSE_STATUSES = [200, 201, 202, 204, 400, 401, 403, 404, 429, 500, 502, 503];
const ALLOWED_RESPONSE_STATUS_SET = new Set(ALLOWED_RESPONSE_STATUSES);

function withCaptureUrl(host, inbox) {
  return { ...inbox, captureUrl: `http://${host}/hooks/${inbox.id}` };
}

export function createApp({ database = ':memory:', retention = 200 } = {}) {
  const store = openStore(database, retention);
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    function json(status, value) {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(value));
    }
    try {
      const port = server.address().port;
      const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
      if (!allowedHosts.has(request.headers.host)) throw new RequestError(403, 'เปิดผ่าน localhost ของเครื่องนี้เท่านั้น');
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
        throw new RequestError(403, 'ไม่รับคำขอจากหน้าเว็บอื่น');
      }
      const url = new URL(request.url, `http://${request.headers.host}`);
      if (url.pathname === '/api/info' && request.method === 'GET') {
        const requestedInboxId = url.searchParams.get('inbox');
        const activeInbox = store.getActiveInbox();
        const current = requestedInboxId ? store.getInbox(requestedInboxId) : activeInbox;
        if (!current) return json(404, { error: 'ไม่พบ inbox นี้' });
        return json(200, {
          inbox: withCaptureUrl(request.headers.host, current),
          inboxes: store.listInboxes().map(item => withCaptureUrl(request.headers.host, item)),
          activeInboxId: activeInbox.id,
          captureUrl: `http://${request.headers.host}/hooks/${current.id}`,
          retention,
          maxBodyBytes: 262144,
          responseStatus: current.responseStatus,
          allowedResponseStatuses: ALLOWED_RESPONSE_STATUSES
        });
      }
      if (url.pathname === '/api/inboxes' && request.method === 'GET') {
        return json(200, {
          activeInboxId: store.getActiveInbox().id,
          inboxes: store.listInboxes().map(item => withCaptureUrl(request.headers.host, item))
        });
      }
      if (url.pathname === '/api/inboxes' && request.method === 'POST') {
        const buffer = await readBody(request);
        const parsed = parseBody(buffer, request.headers['content-type']);
        const rawName = parsed.kind === 'json' && parsed.value && typeof parsed.value === 'object' ? parsed.value.name : null;
        const name = typeof rawName === 'string' ? rawName.trim() : '';
        if (name.length < 1 || name.length > 50) {
          return json(400, { error: 'กรุณาระบุชื่อ inbox ความยาว 1–50 ตัวอักษร' });
        }
        const created = store.createInbox(name);
        return json(201, { inbox: withCaptureUrl(request.headers.host, created) });
      }
      const inboxDetail = url.pathname.match(/^\/api\/inboxes\/([^/]+)$/);
      if (inboxDetail && request.method === 'DELETE') {
        const result = store.deleteInbox(inboxDetail[1]);
        if (!result.deleted) {
          return json(result.reason === 'last_inbox' ? 400 : 404, {
            error: result.reason === 'last_inbox' ? 'ต้องมี inbox อย่างน้อย 1 รายการ' : 'ไม่พบ inbox นี้'
          });
        }
        return json(200, { deleted: true, id: inboxDetail[1], activeInboxId: result.activeInboxId });
      }
      if (url.pathname === '/api/settings/active-inbox' && request.method === 'PUT') {
        const buffer = await readBody(request);
        const parsed = parseBody(buffer, request.headers['content-type']);
        const rawInboxId = parsed.kind === 'json' && parsed.value && typeof parsed.value === 'object' ? parsed.value.inboxId : null;
        const inboxId = typeof rawInboxId === 'string' ? rawInboxId.trim() : '';
        if (!inboxId) return json(400, { error: 'กรุณาระบุ inbox ที่ต้องการเลือก' });
        const updated = store.setActiveInbox(inboxId);
        if (!updated) return json(404, { error: 'ไม่พบ inbox นี้' });
        return json(200, { activeInboxId: updated.id, inbox: withCaptureUrl(request.headers.host, updated) });
      }
      if (url.pathname === '/api/settings/response-status' && request.method === 'PUT') {
        const buffer = await readBody(request);
        const parsed = parseBody(buffer, request.headers['content-type']);
        const bodyObject = parsed.kind === 'json' && parsed.value && typeof parsed.value === 'object' ? parsed.value : null;
        const status = bodyObject ? bodyObject.status : null;
        if (!Number.isInteger(status) || !ALLOWED_RESPONSE_STATUS_SET.has(status)) {
          return json(400, { error: 'สถานะตอบกลับไม่อยู่ในรายการที่รองรับ' });
        }
        const targetId = typeof bodyObject.inboxId === 'string' && bodyObject.inboxId.trim()
          ? bodyObject.inboxId.trim()
          : store.getActiveInbox().id;
        const updatedStatus = store.setResponseStatus(status, targetId);
        if (updatedStatus === null) return json(404, { error: 'ไม่พบ inbox นี้' });
        return json(200, { responseStatus: updatedStatus });
      }
      if (url.pathname === '/api/requests' && (request.method === 'GET' || request.method === 'DELETE')) {
        const requestedInboxId = url.searchParams.get('inbox');
        const target = requestedInboxId ? store.getInbox(requestedInboxId) : store.getActiveInbox();
        if (!target) return json(404, { error: 'ไม่พบ inbox นี้' });
        if (request.method === 'DELETE') {
          const deleted = store.clearRequests(target.id);
          return json(200, { deleted, inboxId: target.id });
        }
        return json(200, { requests: store.list(target.id) });
      }
      const detail = url.pathname.match(/^\/api\/requests\/([1-9]\d*)$/);
      if (detail && request.method === 'GET') {
        const id = Number(detail[1]);
        const row = Number.isSafeInteger(id) ? store.get(id) : null;
        return row ? json(200, row) : json(404, { error: 'ไม่พบรายการนี้ อาจถูกลบจากประวัติเก่าสุดแล้ว' });
      }
      if (detail && request.method === 'DELETE') {
        const id = Number(detail[1]);
        const deleted = Number.isSafeInteger(id) ? store.remove(id) : false;
        return deleted ? json(200, { deleted: true, id }) : json(404, { error: 'ไม่พบรายการนี้ อาจถูกลบไปแล้วหรือหลุดจากประวัติเก่าสุด' });
      }
      const exportRequest = url.pathname.match(/^\/api\/requests\/([1-9]\d*)\/export$/);
      if (exportRequest && request.method === 'GET') {
        const id = Number(exportRequest[1]);
        const row = Number.isSafeInteger(id) ? store.get(id) : null;
        if (!row) return json(404, { error: 'ไม่พบรายการนี้ อาจถูกลบจากประวัติเก่าสุดแล้ว' });
        const timestamp = new Date(row.receivedAt).toISOString().replace(/[:.]/g, '-');
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="hooklab-request-${id}-${timestamp}.json"`
        });
        response.end(JSON.stringify(row, null, 2));
        return;
      }
      const hookMatch = url.pathname.match(/^\/hooks\/([^/]+)$/);
      const targetInbox = hookMatch ? store.getInbox(hookMatch[1]) : null;
      if (targetInbox) {
        const buffer = await readBody(request);
        const parsed = parseBody(buffer, request.headers['content-type']);
        const currentInbox = store.getInbox(targetInbox.id);
        if (!currentInbox) return json(404, { error: 'ไม่พบ inbox นี้' });
        const status = currentInbox.responseStatus;
        const id = store.save({ inboxId: targetInbox.id, method: request.method, receivedAt: new Date().toISOString(), bytes: buffer.length,
          kind: parsed.kind, responseStatus: status, headers: redact(request.headers), query: redact(paramsObject(url.searchParams)), body: parsed.value });
        if (status === 204) { response.writeHead(204); response.end(); return; }
        return json(status, { received: true, id, inboxId: targetInbox.id, simulatedStatus: status });
      }
      if (request.method === 'GET' && assets.has(url.pathname)) {
        const [filename, type] = assets.get(url.pathname);
        const content = await readFile(new URL(`../public/${filename}`, import.meta.url));
        response.writeHead(200, { 'Content-Type': type }); response.end(content); return;
      }
      json(404, { error: 'ไม่พบ endpoint นี้' });
    } catch (error) {
      json(error instanceof RequestError ? error.status : 500,
        { error: error instanceof RequestError ? error.message : 'เกิดข้อผิดพลาด กรุณาลองใหม่' });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.on('close', () => store.close());
  return server;
}

