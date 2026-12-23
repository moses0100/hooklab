import { gzipSync } from 'node:zlib';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.mjs';
import { request } from 'node:http';
import { redact, MASK } from '../src/payload.mjs';

async function app(t, options = {}) {
  const server = createApp(options); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
  t.after(close);
  const base = `http://127.0.0.1:${server.address().port}`;
  const info = await fetch(`${base}/api/info`).then(r => r.json());
  return { server, base, close, ...info };
}

test('nested JSON, header and query secrets are masked before persistence', async t => {
  const { base, captureUrl } = await app(t);
  const response = await fetch(`${captureUrl}?token=not-for-disk&tag=a&tag=b`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer not-for-disk', 'X-Api-Key': 'not-for-disk' },
    body: JSON.stringify({ order: 42, customer: { password: 'not-for-disk' }, items: [{ secret: 'not-for-disk', name: 'book' }] }) });
  assert.equal(response.status, 200);
  const { id } = await response.json();
  const stored = await fetch(`${base}/api/requests/${id}`).then(r => r.json());
  assert.equal(stored.body.order, 42); assert.equal(stored.body.customer.password, MASK);
  assert.equal(stored.body.items[0].secret, MASK); assert.equal(stored.headers.authorization, MASK);
  assert.equal(stored.headers['x-api-key'], MASK); assert.deepEqual(stored.query.tag, ['a', 'b']);
  assert.equal(JSON.stringify(stored).includes('not-for-disk'), false);
});

test('form submissions retain repeated fields and redact secrets', async t => {
  const { base, captureUrl } = await app(t);
  const response = await fetch(captureUrl, { method: 'POST', body: new URLSearchParams('tag=a&tag=b&password=private') });
  const { id } = await response.json();
  const stored = await fetch(`${base}/api/requests/${id}`).then(r => r.json());
  assert.deepEqual(stored.body, { tag: ['a', 'b'], password: MASK }); assert.equal(stored.kind, 'form');
});

test('invalid JSON, unsupported bodies and oversized requests do not enter history', async t => {
  const { base, captureUrl } = await app(t);
  for (const [body, type, expected] of [['{','application/json',400],['hello','text/plain',415],['x'.repeat(262145),'application/json',413]]) {
    const response = await fetch(captureUrl, { method: 'POST', headers: { 'Content-Type': type }, body });
    assert.equal(response.status, expected); await response.text();
  }
  assert.deepEqual(await fetch(`${base}/api/requests`).then(r=>r.json()), { requests: [] });
});

test('retention removes oldest records and endpoints reject invalid identities', async t => {
  const { base, captureUrl } = await app(t, { retention: 2 });
  for (let i=0;i<3;i++) await fetch(captureUrl).then(r=>r.text());
  const { requests } = await fetch(`${base}/api/requests`).then(r=>r.json());
  assert.deepEqual(requests.map(r=>r.id), [3,2]);
  assert.equal((await fetch(`${base}/api/requests/1`)).status, 404);
  assert.equal((await fetch(`${base}/api/requests/99999999999999999999`)).status, 404);
  assert.equal((await fetch(`${base}/hooks/not-the-inbox`)).status, 404);
});

test('selected request exports as a redacted JSON download and missing records return 404', async t => {
  const { base, captureUrl } = await app(t);
  const received = await fetch(`${captureUrl}?token=private-query`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer private-header' },
    body: JSON.stringify({ event: 'created', access_token: 'private-body' }) });
  const { id } = await received.json();
  const response = await fetch(`${base}/api/requests/${id}/export`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.match(response.headers.get('content-disposition'), new RegExp(`attachment; filename="hooklab-request-${id}-`));
  const exported = await response.json();
  assert.equal(exported.id, id);
  assert.deepEqual(exported.body, { event: 'created', access_token: MASK });
  assert.equal(exported.headers.authorization, MASK);
  assert.equal(exported.query.token, MASK);
  assert.equal(JSON.stringify(exported).includes('private-'), false);
  assert.equal((await fetch(`${base}/api/requests/999/export`)).status, 404);
});

test('cross-origin browser requests are rejected; secret-bearing input is not mutated', async t => {
  const { base, captureUrl } = await app(t);
  assert.equal((await fetch(captureUrl, { headers: { Origin: 'https://example.org' } })).status, 403);
  const status = await new Promise((resolve,reject)=>{
    const req=request(`${base}/api/info`,{headers:{Host:'untrusted.example'}},res=>{res.resume();resolve(res.statusCode);});
    req.on('error',reject);req.end();
  });
  assert.equal(status, 403);
  const input = { nested: { access_token: 'private', safe: 12 } };
  assert.deepEqual(redact(input), { nested: { access_token: MASK, safe: 12 } });
  assert.equal(input.nested.access_token, 'private');
});

test('SQLite preserves inbox identity and redacted requests across restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'hooklab-test-'));
  t.after(()=>rm(folder, { recursive:true, force:true }));
  const database=join(folder,'inbox.sqlite');
  const first=await app(t,{database});
  await fetch(first.captureUrl,{method:'POST',headers:{'Content-Type':'application/json'},body:'{"api_key":"secret-sentinel","event":"test"}'});
  await first.close();
  const second=await app(t,{database});
  assert.equal(new URL(first.captureUrl).pathname,new URL(second.captureUrl).pathname);
  const {requests}=await fetch(`${second.base}/api/requests`).then(r=>r.json());
  assert.equal(requests.length,1);
  for (const filename of await readdir(folder)) {
    const disk=await readFile(join(folder,filename));
    assert.equal(disk.includes(Buffer.from('secret-sentinel')),false,filename);
  }
  await second.close();
});

test('UI assets load locally and private database files are not served', async t => {
  const {base}=await app(t);
  const page=await fetch(base);
  assert.match(page.headers.get('content-security-policy'),/script-src 'self'/);
  assert.match(await page.text(),/HookLab/);
  for(const path of ['/app.js','/styles.css','/favicon.svg'])assert.equal((await fetch(base+path)).status,200,path);
  for(const path of ['/.data/hooklab.sqlite','/src/store.mjs','/package.json'])assert.equal((await fetch(base+path)).status,404,path);
});

test('overly nested JSON is rejected without retaining a partial request', async t => {
  const {base,captureUrl}=await app(t);
  let nested={ok:true};for(let i=0;i<45;i++)nested={nested};
  const response=await fetch(captureUrl,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(nested)});
  assert.equal(response.status,400);
  assert.deepEqual((await fetch(`${base}/api/requests`).then(r=>r.json())).requests,[]);
});

test('selected request can be deleted and repeat or cross-origin deletes are rejected', async t => {
  const { base, captureUrl } = await app(t);
  const first = await fetch(captureUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"seq":1}' }).then(r => r.json());
  const second = await fetch(captureUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"seq":2}' }).then(r => r.json());
  assert.equal((await fetch(`${base}/api/requests/${first.id}`, { method: 'DELETE', headers: { Origin: 'https://example.org' } })).status, 403);
  const removed = await fetch(`${base}/api/requests/${first.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { deleted: true, id: first.id });
  assert.equal((await fetch(`${base}/api/requests/${first.id}`)).status, 404);
  const repeat = await fetch(`${base}/api/requests/${first.id}`, { method: 'DELETE' });
  assert.equal(repeat.status, 404);
  assert.equal((await fetch(`${base}/api/requests/99999999999999999999`, { method: 'DELETE' })).status, 404);
  const { requests } = await fetch(`${base}/api/requests`).then(r => r.json());
  assert.deepEqual(requests.map(r => r.id), [second.id]);
});

test('configurable response status simulates webhook failures and persists across restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'hooklab-status-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const database = join(folder, 'inbox.sqlite');
  const first = await app(t, { database });
  assert.equal(first.responseStatus, 200);
  assert.equal((await fetch(`${first.base}/api/settings/response-status`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: 'https://example.org' }, body: JSON.stringify({ status: 500 })
  })).status, 403);
  assert.equal((await fetch(`${first.base}/api/settings/response-status`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 999 })
  })).status, 400);
  const updated = await fetch(`${first.base}/api/settings/response-status`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 503 })
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(await updated.json(), { responseStatus: 503 });
  const failedHook = await fetch(first.captureUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'retry.test' })
  });
  assert.equal(failedHook.status, 503);
  const payload = await failedHook.json();
  assert.equal(payload.received, true);
  assert.equal(payload.simulatedStatus, 503);
  await first.close();

  const second = await app(t, { database });
  assert.equal(second.responseStatus, 503);
  await fetch(`${second.base}/api/settings/response-status`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 204 })
  });
  const noContent = await fetch(second.captureUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"ok":true}' });
  assert.equal(noContent.status, 204);
  assert.equal(await noContent.text(), '');
  const { requests } = await fetch(`${second.base}/api/requests`).then(r => r.json());
  assert.equal(requests.length, 2);
  await second.close();
});

test('multiple inboxes isolate requests, retention, and simulated status across restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'hooklab-multi-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const database = join(folder, 'inbox.sqlite');
  const first = await app(t, { database, retention: 2 });

  assert.equal((await fetch(`${first.base}/api/inboxes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://example.org' }, body: JSON.stringify({ name: 'x' })
  })).status, 403);
  assert.equal((await fetch(`${first.base}/api/inboxes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '   ' })
  })).status, 400);

  const created = await fetch(`${first.base}/api/inboxes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'n8n-orders' })
  });
  assert.equal(created.status, 201);
  const { inbox: secondInbox } = await created.json();
  assert.equal(secondInbox.name, 'n8n-orders');

  await fetch(`${first.base}/api/settings/response-status`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 202, inboxId: secondInbox.id })
  });
  for (let i = 0; i < 3; i++) {
    const res = await fetch(secondInbox.captureUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: i + 1 })
    });
    assert.equal(res.status, 202);
  }
  const defaultRes = await fetch(first.captureUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'default' })
  });
  assert.equal(defaultRes.status, 200);

  const defaultRequests = await fetch(`${first.base}/api/requests?inbox=${first.inbox.id}`).then(r => r.json());
  const secondRequests = await fetch(`${first.base}/api/requests?inbox=${secondInbox.id}`).then(r => r.json());
  assert.equal(defaultRequests.requests.length, 1);
  assert.equal(secondRequests.requests.length, 2);

  const switched = await fetch(`${first.base}/api/settings/active-inbox`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inboxId: secondInbox.id })
  });
  assert.equal(switched.status, 200);
  await first.close();

  const restarted = await app(t, { database, retention: 2 });
  assert.equal(restarted.activeInboxId, secondInbox.id);
  assert.equal(restarted.responseStatus, 202);
  assert.equal(restarted.inboxes.length, 2);

  const removed = await fetch(`${restarted.base}/api/inboxes/${secondInbox.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  const removedJson = await removed.json();
  assert.equal(removedJson.activeInboxId, first.inbox.id);
  assert.equal((await fetch(`${restarted.base}/api/inboxes/${first.inbox.id}`, { method: 'DELETE' })).status, 400);
  assert.equal((await fetch(`${restarted.base}/api/inboxes/missing-id`, { method: 'DELETE' })).status, 404);
  await restarted.close();
});

test('legacy single-inbox SQLite database migrates cleanly without losing inbox URL or requests', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const folder = await mkdtemp(join(tmpdir(), 'hooklab-legacy-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const database = join(folder, 'legacy.sqlite');

  const legacyDb = new DatabaseSync(database);
  legacyDb.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      method TEXT NOT NULL, received_at TEXT NOT NULL, bytes INTEGER NOT NULL,
      kind TEXT NOT NULL, headers TEXT NOT NULL, query TEXT NOT NULL, body TEXT NOT NULL
    );
  `);
  legacyDb.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('inbox', 'legacy-uuid-123');
  legacyDb.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('response_status', '429');
  legacyDb.prepare('INSERT INTO requests(method,received_at,bytes,kind,headers,query,body) VALUES (?,?,?,?,?,?,?)')
    .run('POST', '2026-11-27T00:00:00.000Z', 12, 'json', '{}', '{}', '{"ok":true}');
  legacyDb.close();

  const migrated = await app(t, { database });
  assert.equal(new URL(migrated.captureUrl).pathname, '/hooks/legacy-uuid-123');
  assert.equal(migrated.responseStatus, 429);
  const { requests } = await fetch(`${migrated.base}/api/requests`).then(r => r.json());
  assert.equal(requests.length, 1);
  assert.equal(requests[0].inboxId, 'legacy-uuid-123');
  assert.equal(requests[0].responseStatus, 200);
  const detail = await fetch(`${migrated.base}/api/requests/${requests[0].id}`).then(r => r.json());
  assert.equal(detail.responseStatus, 200);
  await migrated.close();
});

test('captured requests preserve their simulated responseStatus across later setting changes and restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'hooklab-req-status-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const database = join(folder, 'inbox.sqlite');
  const first = await app(t, { database });

  const okHook = await fetch(first.captureUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ step: 1 })
  });
  assert.equal(okHook.status, 200);
  const { id: okId } = await okHook.json();

  await fetch(`${first.base}/api/settings/response-status`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 503 })
  });
  const failHook = await fetch(first.captureUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ step: 2 })
  });
  assert.equal(failHook.status, 503);
  const { id: failId } = await failHook.json();

  await fetch(`${first.base}/api/settings/response-status`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 204 })
  });
  const emptyHook = await fetch(first.captureUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ step: 3 })
  });
  assert.equal(emptyHook.status, 204);

  await fetch(`${first.base}/api/settings/response-status`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 201 })
  });
  await first.close();

  const restarted = await app(t, { database });
  const { requests } = await fetch(`${restarted.base}/api/requests`).then(r => r.json());
  assert.deepEqual(requests.map(r => r.responseStatus), [204, 503, 200]);

  const failDetail = await fetch(`${restarted.base}/api/requests/${failId}`).then(r => r.json());
  assert.equal(failDetail.responseStatus, 503);
  const exportedOk = await fetch(`${restarted.base}/api/requests/${okId}/export`).then(r => r.json());
  assert.equal(exportedOk.responseStatus, 200);
  await restarted.close();
});

test('clearing inbox requests removes only target inbox history and preserves URL, settings, and persistence', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'hooklab-clear-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const database = join(folder, 'inbox.sqlite');
  const first = await app(t, { database });

  const created = await fetch(`${first.base}/api/inboxes`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'n8n-staging' })
  });
  assert.equal(created.status, 201);
  const { inbox: staging } = await created.json();

  await fetch(`${first.base}/api/settings/response-status`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 202, inboxId: staging.id })
  });

  const firstId = (await fetch(first.captureUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inbox: 'default' })
  }).then(r => r.json())).id;
  for (let i = 0; i < 2; i++) {
    const res = await fetch(staging.captureUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seq: i + 1 })
    });
    assert.equal(res.status, 202);
  }

  assert.equal((await fetch(`${first.base}/api/requests?inbox=${staging.id}`, {
    method: 'DELETE', headers: { Origin: 'https://example.org' }
  })).status, 403);
  assert.equal((await fetch(`${first.base}/api/requests?inbox=missing-inbox`, { method: 'DELETE' })).status, 404);

  const cleared = await fetch(`${first.base}/api/requests?inbox=${staging.id}`, { method: 'DELETE' });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { deleted: 2, inboxId: staging.id });

  const stagingAfterClear = await fetch(`${first.base}/api/requests?inbox=${staging.id}`).then(r => r.json());
  assert.deepEqual(stagingAfterClear.requests, []);

  const clearedAgain = await fetch(`${first.base}/api/requests?inbox=${staging.id}`, { method: 'DELETE' });
  assert.equal(clearedAgain.status, 200);
  assert.deepEqual(await clearedAgain.json(), { deleted: 0, inboxId: staging.id });

  const defaultAfterClear = await fetch(`${first.base}/api/requests?inbox=${first.inbox.id}`).then(r => r.json());
  assert.deepEqual(defaultAfterClear.requests.map(r => r.id), [firstId]);

  const defaultCleared = await fetch(`${first.base}/api/requests`, { method: 'DELETE' });
  assert.equal(defaultCleared.status, 200);
  assert.deepEqual(await defaultCleared.json(), { deleted: 1, inboxId: first.inbox.id });
  await first.close();

  const restarted = await app(t, { database });
  const stagingInbox = restarted.inboxes.find(item => item.id === staging.id);
  assert.equal(new URL(stagingInbox.captureUrl).pathname, new URL(staging.captureUrl).pathname);
  assert.equal(stagingInbox.responseStatus, 202);
  assert.deepEqual((await fetch(`${restarted.base}/api/requests?inbox=${staging.id}`).then(r => r.json())).requests, []);
  assert.deepEqual((await fetch(`${restarted.base}/api/requests?inbox=${first.inbox.id}`).then(r => r.json())).requests, []);

  const afterClearCapture = await fetch(stagingInbox.captureUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ after: true })
  });
  assert.equal(afterClearCapture.status, 202);
  assert.equal((await fetch(`${restarted.base}/api/requests?inbox=${staging.id}`).then(r => r.json())).requests.length, 1);
  await restarted.close();
});


test('a webhook cannot be saved after its inbox is deleted while receiving the body', async t => {
  const { server, base } = await app(t);
  const created = await fetch(base + '/api/inboxes', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'temporary' })
  }).then(r => r.json());
  const inbox = created.inbox;
  const started = once(server, 'request');
  const req = request(inbox.captureUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const response = once(req, 'response');
  req.write('{"event":');
  await started;
  const deleted = await fetch(base + '/api/inboxes/' + inbox.id, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  req.end('"hello"}');
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode, 404);
  assert.equal((await fetch(base + '/api/requests?inbox=' + inbox.id)).status, 404);
});
test('form fields with many repeated values retain their order', async t => {
  const { base, captureUrl } = await app(t);
  const form = new URLSearchParams();
  for (let i = 0; i < 2000; i++) form.append('item', String(i));
  const response = await fetch(captureUrl, { method: 'POST', body: form });
  assert.equal(response.status, 200);
  const { id } = await response.json();
  const stored = await fetch(base + '/api/requests/' + id).then(r => r.json());
  assert.deepEqual(stored.body.item, Array.from({ length: 2000 }, (_, i) => String(i)));
});
test('invalid UTF-8 in structured bodies is rejected without saving', async t => {
  const { base, captureUrl } = await app(t);
  for (const type of ['application/json', 'application/x-www-form-urlencoded']) {
    const response = await fetch(captureUrl, {
      method: 'POST', headers: { 'Content-Type': type },
      body: Buffer.from([0x22, 0xc3, 0x28, 0x22])
    });
    assert.equal(response.status, 400);
  }
  assert.deepEqual((await fetch(base + '/api/requests').then(r => r.json())).requests, []);
});
test('invalid percent encoding in forms is rejected without saving', async t => {
  const { base, captureUrl } = await app(t);
  for (const body of ['name=%C3%28', 'name=%FF', 'name=100%']) {
    const response = await fetch(captureUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body
    });
    assert.equal(response.status, 400);
  }
  assert.deepEqual((await fetch(base + '/api/requests').then(r => r.json())).requests, []);
  const valid = await fetch(captureUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'name=%E0%B8%81&note=100%25+done'
  });
  assert.equal(valid.status, 200);
  const { id } = await valid.json();
  const stored = await fetch(base + '/api/requests/' + id).then(r => r.json());
  assert.deepEqual(stored.body, { name: 'ก', note: '100% done' });
});
test('unsupported content encodings are rejected without saving', async t => {
  const { base, captureUrl } = await app(t);
  const compressed = gzipSync(Buffer.from('{"event":"created"}'));
  const response = await fetch(captureUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, body: compressed
  });
  assert.equal(response.status, 415);
  assert.deepEqual((await fetch(base + '/api/requests').then(r => r.json())).requests, []);
  const identity = await fetch(captureUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'identity' }, body: '{"event":"created"}'
  });
  assert.equal(identity.status, 200);
});