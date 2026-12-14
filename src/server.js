/**
 * Cadence twin: an always-on publisher. Cadence (running locally) pushes its schedule here; this app publishes
 * each post to Instagram at its time from media in Cloudflare R2, and reports back what happened.
 *
 *   GET  /health          no auth: is it up, how many posts are waiting
 *   POST /sync            schedule snapshot in, results out            (Authorization: Bearer API_KEY)
 *   POST /handoff         "post this one now" at its time              (Authorization: Bearer API_KEY)
 *   PUT  /media?key=…     upload one file Cadence has but R2 doesn't    (Authorization: Bearer API_KEY)
 *   GET  /schedule        the schedule as stored                        (Authorization: Bearer API_KEY)
 *   PUT  /songs           Cadence's trending-songs list, replaced whole (Authorization: Bearer API_KEY, see songs.js)
 *   GET  /login, /view    web UI: sign in, the planned reels from R2 as a list or calendar, Publish now, and the
 *                         trending songs (/view/songs) (see view.js)
 */
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { printBanner } from './banner.js';
import { checkConfig, config, viewConfigProblem } from './config.js';
import { log } from './log.js';
import { tick } from './publisher.js';
import { put } from './r2.js';
import { store } from './store.js';
import { loadSongs, setSongs, songs } from './songs.js';
import { BadRequest, checkAccount, handoff, isWantedKey, sync } from './sync.js';
import { hasToken, loadToken, tokenInfo } from './token.js';
import { handleView } from './view.js';

printBanner();
const missing = checkConfig();
if (missing.length) {
  log.error({ missing }, 'configuration incomplete, see .env.example');
  process.exit(1);
}
const viewOff = viewConfigProblem();
if (viewOff) log.warn({ reason: viewOff }, 'web UI is off (sign-in not set up); publishing is unaffected');
store.load();
loadSongs();
loadToken();

const MAX_JSON = 5 * 1024 * 1024;
const MAX_MEDIA = 300 * 1024 * 1024;
const MEDIA_TYPES = /^(image\/(jpeg|png|webp)|video\/mp4)$/;

function authorized(req) {
  const h = req.headers.authorization ?? '';
  const got = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
  const want = Buffer.from(config.apiKey);
  return got.length === want.length && timingSafeEqual(got, want);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      const rows = store.all();
      const pending = rows.filter((r) => r.status === 'PENDING').sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
      return send(res, 200, { ok: true, hasToken: hasToken(), pending: pending.length, nextAt: pending[0]?.scheduledAt ?? null, lastSyncAt: rows.map((r) => r.syncedAt).sort().at(-1) ?? null, songs: songs().songs.length });
    }
    if (await handleView(req, res, url)) return; // the web UI: /login, /logout, /view, /assets
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });

    if (req.method === 'POST' && url.pathname === '/sync') {
      const body = JSON.parse((await readBody(req, MAX_JSON)).toString('utf8') || '{}');
      const out = await sync(body);
      log.info({ added: out.added, updated: out.updated, cancelled: out.cancelled, missingMedia: out.missingMedia.length }, 'synced');
      return send(res, 200, out);
    }
    if (req.method === 'POST' && url.pathname === '/handoff') {
      const body = JSON.parse((await readBody(req, MAX_JSON)).toString('utf8') || '{}');
      const out = handoff(body);
      log.info({ postId: body.post?.postId, status: out.status }, 'handoff');
      if (out.status === 'PENDING') setImmediate(tick); // goes out now, not at the next tick
      return send(res, 200, out);
    }
    if (req.method === 'PUT' && url.pathname === '/media') {
      const key = url.searchParams.get('key') ?? '';
      const type = (req.headers['content-type'] ?? '').split(';')[0].trim();
      if (!isWantedKey(key)) return send(res, 404, { error: 'No waiting post uses this key' });
      if (!MEDIA_TYPES.test(type)) return send(res, 415, { error: 'Only JPEG, PNG, WebP or MP4' });
      const body = await readBody(req, MAX_MEDIA);
      await put(key, body, type);
      log.info({ key, bytes: body.length }, 'media stored in R2');
      return send(res, 200, { ok: true });
    }
    if (req.method === 'PUT' && url.pathname === '/songs') {
      // Not counted as contact for "laptop off": only the schedule sync and the handoff are.
      const body = JSON.parse((await readBody(req, MAX_JSON)).toString('utf8') || '{}');
      checkAccount(body);
      const out = setSongs(body);
      log.info({ songs: out.songs }, 'songs received');
      return send(res, 200, out);
    }
    if (req.method === 'GET' && url.pathname === '/schedule') return send(res, 200, { token: tokenInfo(), rows: store.all() });
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    const status = e.status ?? (e instanceof BadRequest || e instanceof SyntaxError ? 400 : 500);
    if (status >= 500) log.error({ err: e.message, path: url.pathname }, 'request failed');
    return send(res, status, { error: e.message });
  }
});

server.listen(config.port, () => log.info({ port: config.port, dataDir: config.dataDir, igUserId: config.ig.userId }, 'cadence twin listening'));

setInterval(tick, config.tickMs);
void tick();

for (const sig of ['SIGINT', 'SIGTERM'])
  process.on(sig, () => {
    log.info(`${sig}: stopping`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
