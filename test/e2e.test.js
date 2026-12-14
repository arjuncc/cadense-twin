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
const rejected = new Set(); // captions Instagram refuses outright (400, not retried)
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
    if (rejected.has(form.get('caption'))) return json(400, { error: { code: 100, message: 'Invalid parameter' } });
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

test('the reels page: pages of 10, calendar, Publish now', async () => {
  const base = `http://127.0.0.1:${port}`;
  const signIn = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: VIEW_USER, password: VIEW_PASS }) });
  const session = signIn.headers.get('set-cookie').split(';')[0];
  const page = async (q) => (await fetch(`${base}/view${q}`, { headers: { Cookie: session } })).text();
  const cards = (html) => (html.match(/<article class="card post">/g) ?? []).length;
  const publish = (postId, csrf, next = '/view') =>
    fetch(base + '/view/publish', { method: 'POST', redirect: 'manual', headers: { Cookie: session, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ postId, csrf, next }) });

  objects.set('vid/n.mp4', 1);
  const reels = Array.from({ length: 23 }, (_, i) => row(`P${i}`, 120 + i * 10, { kind: 'REEL', mediaKeys: ['vid/n.mp4'], caption: `Paged reel number ${i} </script><b>x</b>` }));
  const now = row('NOW', 600, { kind: 'REEL', mediaKeys: ['vid/n.mp4'], caption: 'Publish me now please, thanks' });
  const bad = row('BAD', 610, { kind: 'REEL', mediaKeys: ['vid/n.mp4'], caption: 'Instagram refuses this one outright' });
  rejected.add(bad.caption);
  const snapshot = [...reels, now, bad];
  await sync(snapshot);

  // pages of 10, 10 / 20 / 50 and View all, like Cadence
  let html = await page('');
  assert.equal(cards(html), 10);
  assert.match(html, /1–10 of 25 reels/);
  assert.match(html, /Page 1 of 3/);
  assert.match(html, /<select name="upn"/);
  assert.equal(cards(await page('?upp=3')), 5);
  assert.equal(cards(await page('?upp=99')), 5); // past the end: the last page
  assert.equal(cards(await page('?upn=20&upp=2')), 5);
  const everything = await page('?upn=all');
  assert.equal(cards(everything), 25);
  assert.match(everything, /Show pages/);

  // calendar: the posts as data for the browser; nothing in a caption can end the script tag
  const cal = await page('?view=calendar');
  const json = cal.match(/<script type="application\/json" id="cal-data">([\s\S]*?)<\/script>/)[1];
  assert.doesNotMatch(json, /<\/script/i);
  const data = JSON.parse(json);
  for (const id of ['P0', 'P22', 'NOW']) assert.ok(data.posts.some((p) => p.id === id && p.canPublish));
  assert.equal(data.posts.find((p) => p.id === 'P0').thumb, '');
  assert.ok(data.csrf);

  // Publish now: needs the page's form token
  const csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
  assert.equal((await publish('NOW', 'forged')).status, 403);
  const res = await publish('NOW', csrf, '/view?view=calendar#2026-12');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/view?view=calendar&notice=pub-ok#2026-12');
  const done = await statusIs('NOW', 'PUBLISHED');
  assert.equal(done.scheduledAt, now.scheduledAt); // its time is unchanged; Cadence records it from the results
  assert.ok(done.manualAt);
  const after = await sync(snapshot); // Cadence still has it scheduled: not reopened, reported as published
  assert.equal(after.body.results.find((r) => r.postId === 'NOW').status, 'PUBLISHED');
  assert.equal((await rowOf('NOW')).status, 'PUBLISHED');
  assert.match((await publish('NOW', csrf)).headers.get('location'), /notice=pub-not-waiting/);
  assert.match((await publish('NOPE', csrf)).headers.get('location'), /notice=pub-missing/);
  assert.match(await page('?notice=pub-ok'), /Publishing now\. It goes out/);

  // Publish now refused by Instagram before its time: back on the schedule, not reported as failed
  await publish('BAD', csrf);
  const back = await until(async () => { const r = await rowOf('BAD'); return r.lastError.startsWith('Publish now failed') && r; });
  assert.equal(back.status, 'PENDING');
  assert.equal(back.handedAt, '');
  assert.equal(back.manualAt, '');
  assert.ok(!(await sync(snapshot)).body.results.some((r) => r.postId === 'BAD'));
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

test('trending songs: Cadence pushes the list, the Songs page shows it, bad links are dropped', async () => {
  const base = `http://127.0.0.1:${port}`;
  const put = (body, auth) => api('PUT', '/songs', JSON.stringify(body), auth);
  const songs = [
    { id: 's1', title: 'Pavizha Mazha', film: 'Athiran · P. S. Jayhari', kind: 'song', mood: 'soft romantic', sampleReel: 'https://www.instagram.com/reel/ABC123/?igsh=track', sourceUrl: 'https://example.com/charts', by: 'claude', addedAt: new Date().toISOString(), seenAt: new Date().toISOString() },
    { id: 's2', title: 'Theme <b>BGM</b>', film: null, kind: 'bgm', mood: null, sampleReel: 'javascript:alert(1)', sourceUrl: 'javascript:alert(2)', by: 'owner' },
  ];
  assert.equal((await put({ igUserId: IGU, songs }, 'wrong-secret-0123456789abcd')).status, 401);
  assert.equal((await put({ igUserId: 'other', songs })).status, 409);
  assert.equal((await put({ igUserId: IGU, songs: [{ title: '' }] })).status, 400);
  const ok = await put({ igUserId: IGU, songs, research: { at: new Date().toISOString(), summary: 'Rain melodies are back.' } });
  assert.deepEqual(ok.body, { ok: true, songs: 2 });
  assert.equal((await (await fetch(base + '/health')).json()).songs, 2);

  // signed out: to the login screen, back to the songs after
  const out = await fetch(base + '/view/songs', { redirect: 'manual' });
  assert.equal(out.headers.get('location'), '/login?next=%2Fview%2Fsongs');
  const signIn = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: VIEW_USER, password: VIEW_PASS, next: '/view/songs' }) });
  assert.equal(signIn.headers.get('location'), '/view/songs');
  const cookie = signIn.headers.get('set-cookie').split(';')[0];
  const html = await (await fetch(base + '/view/songs', { headers: { Cookie: cookie } })).text();
  assert.match(html, /Pavizha Mazha/);
  assert.match(html, /href="https:\/\/www\.instagram\.com\/reel\/ABC123\/"/); // tracking dropped
  assert.match(html, /Rain melodies are back\./);
  assert.match(html, /Theme &lt;b&gt;BGM&lt;\/b&gt;/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /aria-current="page">Songs</);

  // kept across a restart; a new push replaces the list
  await stopTwin();
  await startTwin();
  assert.match(await (await fetch(base + '/view/songs', { headers: { Cookie: cookie } })).text(), /Pavizha Mazha/);
  await put({ igUserId: IGU, songs: [] });
  assert.match(await (await fetch(base + '/view/songs', { headers: { Cookie: cookie } })).text(), /No songs yet/);
});
