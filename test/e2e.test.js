/**
 * End to end against a fake Instagram Graph API and a fake R2 (S3) on one local server.
 * Runs the real twin as a child process.  npm test
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'test-secret-0123456789abcdef';
const IGU = '1789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── fake R2 + Graph ───────────────────────────────────────────────────
const objects = new Map([['img/a.jpg', 1]]);
const containers = new Map(); // id → { caption, published }
const media = []; // { id, caption, timestamp }
let ambiguousOnce = new Set(); // captions whose publish succeeds but answers 500
const neverAnswers = new Set(); // captions whose publish always answers 500 without posting
const tokensSeen = new Set();
let n = 0;

const fake = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const body = await new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString())); });
  const json = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname.startsWith('/bucket/')) {
    const key = decodeURIComponent(u.pathname.slice('/bucket/'.length));
    if (req.method === 'HEAD') { res.writeHead(objects.has(key) ? 200 : 404); return res.end(); }
    if (req.method === 'PUT') { objects.set(key, 1); res.writeHead(200, { ETag: '"x"' }); return res.end(); }
  }
  const p = u.pathname.replace('/v27.0/', '');
  const form = new URLSearchParams(body);
  tokensSeen.add(req.headers.authorization);
  if (req.method === 'POST' && p === `${IGU}/media`) {
    const id = `c${++n}`;
    containers.set(id, { caption: form.get('caption') ?? '', url: form.get('image_url') ?? form.get('video_url'), published: false });
    return json(200, { id });
  }
  if (req.method === 'POST' && p === `${IGU}/media_publish`) {
    const c = containers.get(form.get('creation_id'));
    if (neverAnswers.has(c.caption)) return json(503, { error: { code: 2, message: 'Service unavailable' } });
    if (c.published) return json(400, { error: { code: 9007, message: 'already published' } });
    c.published = true;
    const id = `m${++n}`;
    media.unshift({ id, caption: c.caption, timestamp: new Date().toISOString() });
    if (ambiguousOnce.has(c.caption)) { ambiguousOnce.delete(c.caption); return json(500, { error: { code: 2, message: 'Service temporarily unavailable' } }); }
    return json(200, { id });
  }
  if (req.method === 'GET' && p === `${IGU}/media`) return json(200, { data: media });
  if (req.method === 'GET' && containers.has(p)) return json(200, { status_code: containers.get(p).published ? 'PUBLISHED' : 'FINISHED' });
  const m = media.find((x) => x.id === p);
  if (req.method === 'GET' && m) return json(200, { id: m.id, permalink: `https://instagram.com/p/${m.id}`, timestamp: m.timestamp });
  json(404, { error: { code: 100, message: `fake: no route ${req.method} ${p}` } });
});

// ── twin process ──────────────────────────────────────────────────────
let twin, port, dataDir, fakeUrl;
const VIEW_USER = 'viewer', VIEW_PASS = 'test-view-pass-123';
function startTwin(extraEnv = {}) {
  twin = spawn(process.execPath, ['src/server.js'], {
    cwd: root,
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dataDir, API_KEY: SECRET, IG_USER_ID: IGU, IG_ACCESS_TOKEN: 'IGAAtesttoken',
      IG_GRAPH_HOST: fakeUrl, R2_ENDPOINT: fakeUrl, R2_BUCKET: 'bucket', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's',
      R2_PUBLIC_BASE_URL: 'https://cdn.test', TICK_MS: '300', PUBLISH_SPACING_SEC: '0', RETRY_BASE_MS: '200', MAX_ATTEMPTS: '3', OFFLINE_WAIT_MIN: '0.03', OFFLINE_SILENCE_MIN: '0.03',
      VIEW_USER, VIEW_PASS, ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise((r) => twin.stdout.on('data', (d) => String(d).includes('listening') && r()));
}
const stopTwin = () => new Promise((r) => { twin.once('exit', r); twin.kill(); });
const api = async (method, path, body, auth = SECRET, type = 'application/json') => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${auth}`, 'Content-Type': type }, body });
  return { status: res.status, body: await res.json() };
};
const sync = (posts, igUserId = IGU) => api('POST', '/sync', JSON.stringify({ igUserId, posts }));
const handoff = (post, igUserId = IGU) => api('POST', '/handoff', JSON.stringify({ igUserId, post }));
/** GET /schedule doesn't count as Cadence contact, so polling with it lets "laptop off" happen. */
const rowOf = async (id) => (await api('GET', '/schedule')).body.rows.find((x) => x.postId === id);
const statusIs = (id, ...st) => until(async () => { const r = await rowOf(id); return r && st.includes(r.status) && r; });
const row = (postId, minutesFromNow, extra = {}) => ({ postId, kind: 'IMAGE', scheduledAt: new Date(Date.now() + minutesFromNow * 60_000).toISOString(), caption: `Caption ${postId}, with a comma\nand a "quote" ✨`, altText: '', mediaKeys: ['img/a.jpg'], ...extra });
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await sleep(150); }
}

before(async () => {
  await new Promise((r) => fake.listen(0, r));
  fakeUrl = `http://127.0.0.1:${fake.address().port}`;
  port = 20000 + Math.floor(Math.random() * 20000);
  dataDir = mkdtempSync(join(tmpdir(), 'twin-'));
  await startTwin();
});
after(async () => { await stopTwin(); fake.close(); rmSync(dataDir, { recursive: true, force: true }); });

test('auth and account checks', async () => {
  assert.equal((await api('POST', '/sync', '{}', 'wrong-secret-0123456789abcd')).status, 401);
  assert.equal((await sync([], '999')).status, 409);
  assert.equal((await handoff(row('x', 0), '999')).status, 409);
  assert.equal((await sync([{ postId: 'x', kind: 'GIF' }])).status, 400);
});

test('laptop off: posts on its own after the wait, misses stale ones, asks for missing media', async () => {
  const snap = [row('A', -0.1), row('B', 60, { mediaKeys: ['img/b.jpg'] }), row('C', -120)];
  const r = await sync(snap);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.missingMedia, ['img/b.jpg']);
  assert.equal((await api('PUT', '/media?key=img%2Fnope.jpg', 'x', SECRET, 'image/jpeg')).status, 404);
  assert.equal((await api('PUT', '/media?key=img%2Fb.jpg', 'jpegbytes', SECRET, 'image/jpeg')).status, 200);
  assert.ok(objects.has('img/b.jpg'));
  // no syncs now (the laptop is "off"): A goes out by itself, C is too late
  const a = await statusIs('A', 'PUBLISHED');
  assert.match(a.permalink, /instagram\.com\/p\/m/);
  assert.equal((await statusIs('C', 'MISSED')).status, 'MISSED');
  const res = (await sync(snap.slice(1, 2))).body.results;
  assert.equal(res.find((x) => x.postId === 'A').status, 'PUBLISHED');
  assert.equal(containers.get([...containers.keys()][0]).url, 'https://cdn.test/img/a.jpg');
});

test('laptop on: a due post nobody handed over is left to Cadence', async () => {
  const k = row('K', -0.1);
  for (let i = 0; i < 8; i++) { await sync([k]); await sleep(300); } // Cadence syncing (it may have deferred K)
  assert.equal((await rowOf('K')).status, 'PENDING');
  await sync([]); // Cadence unscheduled it
  assert.equal((await rowOf('K')).status, 'CANCELLED');
});

test('handoff: posted at once; the answer says what the twin has', async () => {
  const h = row('H', 0.5); // even before its time: Cadence decided it's time
  const r = await handoff(h);
  assert.equal(r.body.status, 'PENDING');
  await statusIs('H', 'PUBLISHED');
  assert.equal((await handoff(h)).body.status, 'PUBLISHED'); // asked again: never posted twice
  // a handed-over post is "publishing" in Cadence, so absent from the snapshot: not cancelled
  const h2 = row('H2', 0);
  neverAnswers.add(h2.caption); // keep it from finishing during the check
  await handoff(h2);
  await sync([]);
  assert.notEqual((await rowOf('H2')).status, 'CANCELLED');
  await statusIs('H2', 'UNCONFIRMED');
  neverAnswers.delete(h2.caption);
});

test('a post Cadence unschedules is cancelled; a published one is never re-published', async () => {
  const before = media.length;
  await sync([row('B', 60, { mediaKeys: ['img/b.jpg'] })]);
  const r = await sync([row('A', 30)]); // A already PUBLISHED: a new time must not reopen it
  assert.equal(r.body.cancelled, 1); // B
  assert.equal((await rowOf('B')).status, 'CANCELLED');
  assert.equal((await rowOf('A')).status, 'PUBLISHED');
  await sleep(800);
  assert.equal(media.length, before);
});

test('an unclear publish (500 after it went live) is reconciled, not posted twice', async () => {
  const d = row('D', 0);
  ambiguousOnce.add(d.caption);
  await handoff(d);
  assert.equal((await statusIs('D', 'PUBLISHED')).status, 'PUBLISHED');
  assert.equal(media.filter((m) => m.caption === d.caption).length, 1);
});

test('a token sent with a sync is stored and used from then on', async () => {
  const r = await api('POST', '/sync', JSON.stringify({ igUserId: IGU, accessToken: 'IGAAnew-token-from-cadence-123', posts: [] }));
  assert.equal(r.body.tokenUpdated, true);
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'token.json'), 'utf8')).accessToken, 'IGAAnew-token-from-cadence-123');
  tokensSeen.clear();
  await handoff(row('F', 0));
  await statusIs('F', 'PUBLISHED');
  assert.deepEqual([...tokensSeen], ['Bearer IGAAnew-token-from-cadence-123']);
});

test('a publish that never answers ends UNCONFIRMED; Retry (new time) checks its container first', async () => {
  const g = row('G', 0);
  neverAnswers.add(g.caption);
  await handoff(g);
  await statusIs('G', 'PUBLISHING');
  assert.equal((await sync([])).body.cancelled, 0); // waiting to retry: no sync touches it
  await statusIs('G', 'UNCONFIRMED');
  assert.equal((await handoff(g)).body.status, 'UNCONFIRMED'); // Cadence asking again doesn't reopen it
  // the owner's Retry gives it a new time: reopened with its container, checked first, posted once
  neverAnswers.delete(g.caption);
  const g2 = { ...g, scheduledAt: new Date().toISOString() };
  await sync([g2]);
  assert.ok((await rowOf('G')).containerId);
  await handoff(g2);
  const done = await statusIs('G', 'PUBLISHED');
  assert.ok(done.mediaId);
  assert.equal(media.filter((m) => m.caption === g.caption).length, 1);
});

test('laptop off and Cadence already posted it itself: found on Instagram, not posted again', async () => {
  const j = row('J', 0);
  media.unshift({ id: 'mCadence', caption: j.caption, timestamp: new Date().toISOString() });
  const before = media.length;
  await sync([j]);
  const res = await statusIs('J', 'PUBLISHED');
  assert.equal(res.mediaId, 'mCadence');
  assert.equal(media.length, before);
});

test('the CSV survives a restart with multi-line captions intact', async () => {
  await sync([row('E', 90)]);
  await stopTwin();
  const csv = readFileSync(join(dataDir, 'schedule.csv'), 'utf8');
  assert.match(csv, /^"postId","kind"/);
  await startTwin();
  const rows = (await api('GET', '/schedule')).body.rows;
  const e = rows.find((x) => x.postId === 'E');
  assert.equal(e.status, 'PENDING');
  assert.equal(e.caption, row('E', 0).caption);
  assert.equal(rows.find((x) => x.postId === 'A').status, 'PUBLISHED');
});

test('the reels page: login screen, session cookie, planned reels from R2', async () => {
  const base = `http://127.0.0.1:${port}`;
  const get = (path, cookie) => fetch(base + path, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' });
  const login = (username, password, next = '/view?all=1') =>
    fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username, password, next }) });
  await sync([row('R', 60, { kind: 'REEL', mediaKeys: ['vid/r.mp4'], coverKey: 'img/a.jpg', caption: 'A reel <with> "markup"' }), row('E', 90)]);

  // not signed in: sent to the login screen, which keeps where you were going
  const out = await get('/view');
  assert.equal(out.status, 303);
  assert.equal(out.headers.get('location'), '/login?next=%2Fview');
  const screen = await (await get('/login?next=%2Fview')).text();
  assert.match(screen, /<form method="post" action="\/login"/);
  assert.match(screen, /Inter Variable/);
  assert.equal((await get('/assets/inter.woff2')).headers.get('content-type'), 'font/woff2');
  for (const p of ['/assets/../package.json', '/assets/nope.woff2', '/assets/%2e%2e%2fpackage.json']) assert.notEqual((await get(p)).status, 200);

  const bad = await login(VIEW_USER, 'wrong');
  assert.equal(bad.status, 401);
  assert.match(await bad.text(), /Wrong username or password/);
  assert.equal((await get('/view', 'twin_session=9999999999999.forged')).status, 303);
  assert.equal((await login(VIEW_USER, VIEW_PASS, '//evil.test')).headers.get('location'), '/view'); // no open redirect

  const ok = await login(VIEW_USER, VIEW_PASS);
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/view?all=1');
  const setCookie = ok.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  const session = setCookie.split(';')[0];

  const html = await (await get('/view', session)).text();
  assert.match(html, /<video [^>]*src="https:\/\/cdn\.test\/vid\/r\.mp4"[^>]*poster="https:\/\/cdn\.test\/img\/a\.jpg"/);
  assert.match(html, /A reel &lt;with&gt; &quot;markup&quot;/);
  assert.doesNotMatch(html, /Caption E/); // reels only by default
  assert.match(await (await get('/view?all=1', session)).text(), /Caption E/);

  const bye = await fetch(base + '/logout', { method: 'POST', redirect: 'manual', headers: { Cookie: session } });
  assert.match(bye.headers.get('set-cookie'), /Max-Age=0/);
});

test('without VIEW_USER / VIEW_PASS the UI is off and publishing still runs', async () => {
  const base = `http://127.0.0.1:${port}`;
  const form = (username, password) =>
    fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username, password }) });
  for (const env of [{ VIEW_USER: '', VIEW_PASS: '' }, { VIEW_PASS: 'short' }]) {
    await stopTwin();
    await startTwin(env);
    const page = await fetch(base + '/view', { redirect: 'manual' });
    assert.equal(page.status, 503);
    assert.match(await page.text(), /Sign-in isn't set up/);
    assert.equal((await form('', '')).status, 503); // empty credentials can't sign in
    assert.equal((await form(VIEW_USER, 'short')).status, 503);
    assert.equal((await fetch(base + '/health')).status, 200);
    assert.equal((await api('GET', '/schedule')).status, 200);
  }
  await stopTwin();
  await startTwin();
});
