/**
 * The twin's small web UI, in Cadence's look (same colours, fonts and components as apps/web):
 *
 *   GET  /login             sign-in screen
 *   POST /login             checks the credentials, sets a signed session cookie (7 days)
 *   POST /logout            clears it
 *   GET  /view              the planned reels, played straight from R2 (?all=1: every post); read-only
 *   GET  /assets/<font>     Cadence's fonts
 *
 * The credentials come from VIEW_USER / VIEW_PASS in .env. Without them the UI answers 503 and nobody can sign in.
 */
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { config, viewConfigProblem } from './config.js';
import { publicUrl } from './r2.js';
import { keysOf, store } from './store.js';

const VIEW_USER = config.view.user;
const VIEW_PASS = config.view.pass;
const VIEW_OFF = viewConfigProblem();

const COOKIE = 'twin_session';
const SESSION_MS = 7 * 86_400_000;
/** Sessions are signed with a key derived from API_KEY (changing API_KEY signs everyone out). */
const signKey = () => createHash('sha256').update(`twin-view:${config.apiKey}:${VIEW_USER}:${VIEW_PASS}`).digest();

const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const sign = (exp) => createHmac('sha256', signKey()).update(String(exp)).digest('base64url');

function sessionOk(req) {
  const m = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return false;
  const [exp, mac] = decodeURIComponent(m[1]).split('.');
  return Number(exp) > Date.now() && same(mac ?? '', sign(exp));
}

const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted;
const cookie = (req, value, maxAgeSec) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isHttps(req) ? '; Secure' : ''}`;

// Failed sign-ins per address: after 8 in 15 minutes, wait.
const fails = new Map();
const tooMany = (ip) => {
  const f = fails.get(ip);
  return f && f.n >= 8 && Date.now() - f.at < 15 * 60_000;
};
const failed = (ip) => {
  const f = fails.get(ip);
  fails.set(ip, f && Date.now() - f.at < 15 * 60_000 ? { n: f.n + 1, at: f.at } : { n: 1, at: Date.now() });
};

// ── fonts ────────────────────────────────────────────────────────────────
const require = createRequire(import.meta.url);
const FONTS = {
  'inter.woff2': '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  'bricolage.woff2': '@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2',
  'mono.woff2': '@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2',
};
const fontCache = new Map();
const font = (name) => {
  if (!FONTS[name]) return null;
  if (!fontCache.has(name)) fontCache.set(name, readFileSync(require.resolve(FONTS[name])));
  return fontCache.get(name);
};

// ── page shell (Cadence tokens from apps/web/src/styles.css) ──────────────
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const CSS = `
@font-face { font-family: 'Inter Variable'; font-weight: 100 900; font-display: swap; src: url(/assets/inter.woff2) format('woff2'); }
@font-face { font-family: 'Bricolage Grotesque Variable'; font-weight: 200 800; font-display: swap; src: url(/assets/bricolage.woff2) format('woff2'); }
@font-face { font-family: 'JetBrains Mono Variable'; font-weight: 100 800; font-display: swap; src: url(/assets/mono.woff2) format('woff2'); }
:root {
  --bg:#f6f5f1; --surface:#fff; --surface-2:#faf9f6; --elevated:#fff; --line:rgb(23 23 26/.09); --line-2:rgb(23 23 26/.16);
  --fg:#17171a; --fg-muted:#4d4d55; --fg-faint:#6a6a72; --accent:#c27b12; --accent-ink:#8a5300; --accent-soft:rgb(244 184 96/.18); --accent-glow:rgb(244 184 96/.35);
  --data:#3f63d8; --data-soft:rgb(63 99 216/.12); --good:#1f8a5b; --warn:#b26a00; --bad:#c43d3d; --info:#2f6fd1;
  --shadow:0 1px 2px rgb(0 0 0/.04),0 8px 24px -12px rgb(0 0 0/.12); --grain:.025; color-scheme:light;
}
[data-theme='dark'] {
  --bg:#0b0b0d; --surface:#131316; --surface-2:#17171b; --elevated:#1c1c21; --line:rgb(255 255 255/.07); --line-2:rgb(255 255 255/.13);
  --fg:#ededef; --fg-muted:#a6a6ae; --fg-faint:#7a7a83; --accent:#f4b860; --accent-ink:#f6c47c; --accent-soft:rgb(244 184 96/.12); --accent-glow:rgb(244 184 96/.28);
  --data:#8aa8ff; --data-soft:rgb(138 168 255/.13); --good:#4fd18b; --warn:#f2a93b; --bad:#ff6b6b; --info:#6ea8ff;
  --shadow:0 1px 0 rgb(255 255 255/.03) inset,0 12px 32px -16px rgb(0 0 0/.6); --grain:.045; color-scheme:dark;
}
* { box-sizing:border-box; scrollbar-width:thin; scrollbar-color:var(--line-2) transparent; }
html,body { min-height:100%; margin:0; }
body { background:var(--bg); color:var(--fg); font:14px/1.5 'Inter Variable',ui-sans-serif,system-ui,sans-serif; font-feature-settings:'cv11','ss01','ss03'; -webkit-font-smoothing:antialiased; }
body::after { content:''; position:fixed; inset:0; pointer-events:none; z-index:100; opacity:var(--grain);
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E"); }
::selection { background:var(--accent-glow); }
:focus-visible { outline:2px solid var(--accent); outline-offset:2px; border-radius:8px; }
a { color:inherit; }
.display { font-family:'Bricolage Grotesque Variable','Inter Variable',ui-sans-serif,sans-serif; letter-spacing:-.02em; font-optical-sizing:auto; }
.eyebrow { font-size:11px; letter-spacing:.08em; text-transform:uppercase; color:var(--fg-faint); font-weight:600; }
.muted { color:var(--fg-muted); } .faint { color:var(--fg-faint); } .num { font-variant-numeric:tabular-nums; }
.card { background:var(--surface); border:1px solid var(--line); border-radius:20px; box-shadow:var(--shadow); }
.glass { background:color-mix(in oklab,var(--elevated) 78%,transparent); backdrop-filter:blur(18px) saturate(1.3); -webkit-backdrop-filter:blur(18px) saturate(1.3); border:1px solid var(--line-2); }
.btn { display:inline-flex; align-items:center; justify-content:center; gap:8px; font-family:inherit; font-weight:500; font-size:13px; line-height:1; height:32px; padding:0 12px; border-radius:10px; cursor:pointer;
  border:1px solid var(--line-2); background:transparent; color:var(--fg); transition:background .15s,transform .15s; text-decoration:none; }
.btn:hover { background:var(--surface-2); } .btn:active { transform:scale(.98); }
.btn.primary { border:0; background:var(--accent); color:#1a1206; box-shadow:0 0 0 1px rgb(0 0 0/.06),0 6px 24px -8px var(--accent-glow); }
.btn.primary:hover { filter:brightness(1.1); } .btn.lg { height:44px; padding:0 20px; font-size:15px; border-radius:14px; width:100%; }
.field { width:100%; height:40px; border-radius:12px; border:1px solid var(--line-2); background:var(--surface-2); padding:0 12px; font-family:inherit; font-size:14px; color:var(--fg); outline:none; transition:border-color .15s,box-shadow .15s; }
.field:focus { border-color:color-mix(in oklab,var(--accent) 60%,transparent); box-shadow:0 0 0 4px color-mix(in oklab,var(--accent) 10%,transparent); }
label { display:block; margin-bottom:6px; font-size:13px; font-weight:500; }
.badge { display:inline-flex; align-items:center; gap:6px; border-radius:999px; padding:0 8px; font-size:11.5px; font-weight:500; line-height:20px; white-space:nowrap; }
.badge::before { content:''; width:6px; height:6px; border-radius:50%; background:currentColor; }
.t-data { background:var(--data-soft); color:var(--data); } .t-info { background:color-mix(in oklab,var(--info) 12%,transparent); color:var(--info); }
.t-good { background:color-mix(in oklab,var(--good) 14%,transparent); color:var(--good); } .t-bad { background:color-mix(in oklab,var(--bad) 14%,transparent); color:var(--bad); }
.t-muted { background:var(--surface-2); color:var(--fg-muted); border:1px solid var(--line); } .t-accent { background:var(--accent-soft); color:var(--accent-ink); }
.alert { border-radius:12px; background:color-mix(in oklab,var(--bad) 10%,transparent); color:var(--bad); padding:8px 12px; font-size:13px; margin-bottom:16px; }
.glow { position:absolute; border-radius:50%; pointer-events:none; }
`;

const LOGO = `<svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="var(--elevated)" stroke="var(--line-2)"/><path d="M21.5 11.2a7 7 0 1 0 0 9.6" fill="none" stroke="var(--accent)" stroke-width="3" stroke-linecap="round"/><circle cx="22.4" cy="16" r="1.9" fill="var(--accent)"/></svg>`;

const page = (title, body, extraCss = '') => `<!doctype html>
<html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0b0b0d"><meta name="robots" content="noindex">
<title>${esc(title)}</title>
<link rel="preload" href="/assets/inter.woff2" as="font" type="font/woff2" crossorigin>
<script>try { const t = localStorage.getItem('cadence-theme'); if (t) document.documentElement.dataset.theme = t; } catch {}</script>
<style>${CSS}${extraCss}</style></head>
<body>${body}
<script>
  for (const t of document.querySelectorAll('time[datetime]'))
    t.textContent = new Date(t.dateTime).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  document.getElementById('theme')?.addEventListener('click', () => {
    const d = document.documentElement, next = d.dataset.theme === 'dark' ? 'light' : 'dark';
    d.dataset.theme = next; try { localStorage.setItem('cadence-theme', next); } catch {}
  });
</script>
</body></html>`;

// ── login screen ──────────────────────────────────────────────────────────
function loginPage(next, error) {
  return page(
    'Sign in · Cadence twin',
    `<div style="position:relative;display:grid;min-height:100vh;place-items:center;overflow:hidden;padding:0 16px">
  <div class="glow" style="left:50%;top:18%;width:520px;height:520px;transform:translateX(-50%);background:color-mix(in oklab,var(--accent) 20%,transparent);filter:blur(140px)"></div>
  <div class="glow" style="bottom:-10%;right:10%;width:380px;height:380px;background:color-mix(in oklab,var(--data) 15%,transparent);filter:blur(120px)"></div>
  <div class="rise" style="position:relative;width:100%;max-width:400px">
    <div style="margin-bottom:32px;text-align:center">
      <div style="display:flex;justify-content:center;margin-bottom:20px">${LOGO.replace(/28/g, '44')}</div>
      <h1 class="display" style="margin:0;font-size:34px;font-weight:600;line-height:1">Cadence twin</h1>
      <p class="muted" style="margin:12px 0 0;font-size:14px">The reels the online publisher will post.</p>
    </div>
    ${
      VIEW_OFF
        ? `<div class="glass" style="border-radius:24px;padding:24px;box-shadow:0 25px 50px -12px rgb(0 0 0/.25)">
      <p role="alert" class="alert" style="margin:0 0 10px">Sign-in isn't set up on this server.</p>
      <p class="muted" style="margin:0;font-size:13.5px">Set <code>VIEW_USER</code> and <code>VIEW_PASS</code> (12+ characters) in the twin's <code>.env</code>, then restart it.</p>
    </div>`
        : `<form method="post" action="/login" class="glass" style="border-radius:24px;padding:24px;box-shadow:0 25px 50px -12px rgb(0 0 0/.25)">
      <input type="hidden" name="next" value="${esc(next)}">
      <div style="margin-bottom:16px"><label for="u">Username</label><input class="field" id="u" name="username" autocomplete="username" required autofocus></div>
      <div style="margin-bottom:20px"><label for="p">Password</label><input class="field" id="p" name="password" type="password" autocomplete="current-password" required></div>
      ${error ? `<p role="alert" class="alert">${esc(error)}</p>` : ''}
      <button class="btn primary lg" type="submit">Sign in</button>
    </form>`
    }
    <p class="faint" style="margin-top:24px;text-align:center;font-size:12px">Read-only · sessions are httpOnly cookies</p>
  </div>
</div>`,
    `.rise { animation: rise .5s cubic-bezier(.16,1,.3,1) both; } @keyframes rise { from { opacity:0; transform:translateY(14px); } }`,
  );
}

// ── reels page ───────────────────────────────────────────────────────────
const PLANNED = new Set(['PENDING', 'PUBLISHING']);
const STATUS = {
  PENDING: ['Scheduled', 'data'],
  PUBLISHING: ['Publishing', 'info'],
  PUBLISHED: ['Published', 'good'],
  FAILED: ['Failed', 'bad'],
  UNCONFIRMED: ['Unconfirmed', 'bad'],
  MISSED: ['Missed', 'muted'],
  CANCELLED: ['Removed', 'muted'],
};

function card(r) {
  const keys = keysOf(r);
  const [label, tone] = STATUS[r.status] ?? [r.status, 'muted'];
  const media =
    r.kind === 'REEL'
      ? `<video controls playsinline preload="metadata" src="${esc(publicUrl(keys[0]))}"${r.coverKey ? ` poster="${esc(publicUrl(r.coverKey))}"` : ''}></video>`
      : `<img loading="lazy" alt="${esc(r.altText)}" src="${esc(publicUrl(keys[0]))}">${keys.length > 1 ? `<span class="count num">1 / ${keys.length}</span>` : ''}`;
  const caption = r.caption.length > 140 ? `<details><summary>${esc(r.caption.slice(0, 140))}…</summary>${esc(r.caption.slice(140))}</details>` : esc(r.caption);
  return `<article class="card post">
  <div class="media">${media}</div>
  <div class="meta">
    <div class="row"><time class="num" datetime="${esc(r.scheduledAt)}">${esc(r.scheduledAt)}</time><span class="badge t-${tone}">${label}</span></div>
    <div class="sub faint">${esc(r.kind.toLowerCase())}${r.handedAt ? ' · handed over by Cadence' : ''}${r.permalink ? ` · <a href="${esc(r.permalink)}" target="_blank" rel="noopener">open on Instagram</a>` : ''}</div>
    <div class="caption muted">${caption}</div>
    ${r.lastError ? `<div class="err">${esc(r.lastError)}</div>` : ''}
  </div>
</article>`;
}

const VIEW_CSS = `
header.top { position:sticky; top:0; z-index:10; border-bottom:1px solid var(--line); }
.bar { max-width:1200px; margin:auto; padding:12px 24px; display:flex; align-items:center; gap:12px; }
.brand { display:flex; align-items:center; gap:10px; font-size:17px; font-weight:600; text-decoration:none; }
.spacer { flex:1; } form.inline { margin:0; }
main { max-width:1200px; margin:auto; padding:28px 24px 48px; }
h1 { margin:6px 0 4px; font-size:30px; font-weight:600; line-height:1.1; }
.tabs { display:inline-flex; gap:4px; padding:4px; border-radius:12px; background:var(--surface-2); border:1px solid var(--line); margin-top:18px; }
.tabs a { padding:6px 12px; border-radius:9px; font-size:13px; font-weight:500; text-decoration:none; color:var(--fg-muted); }
.tabs a.on { background:var(--surface); color:var(--fg); box-shadow:var(--shadow); }
h2 { margin:32px 0 14px; }
.grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(240px,1fr)); gap:16px; }
.post { overflow:hidden; display:flex; flex-direction:column; }
.media { position:relative; background:#000; aspect-ratio:9/16; } .media video,.media img { width:100%; height:100%; object-fit:contain; display:block; }
.count { position:absolute; top:10px; right:10px; background:rgb(0 0 0/.6); color:#fff; font-size:11px; padding:2px 8px; border-radius:999px; }
.meta { padding:12px 14px 14px; } .row { display:flex; justify-content:space-between; align-items:center; gap:8px; }
time { font-weight:600; font-size:13.5px; } .sub { font-size:12px; margin-top:2px; }
.caption { margin-top:8px; font-size:13px; white-space:pre-wrap; word-break:break-word; } summary { cursor:pointer; }
.err { margin-top:8px; color:var(--bad); font:11.5px/1.4 'JetBrains Mono Variable',ui-monospace,monospace; word-break:break-word; }
.empty { padding:40px; text-align:center; }
`;

function viewPage(url) {
  const all = url.searchParams.get('all') === '1';
  const rows = store.all().filter((r) => all || r.kind === 'REEL');
  const byTime = (a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt);
  const planned = rows.filter((r) => PLANNED.has(r.status)).sort(byTime);
  const weekAgo = Date.now() - 7 * 86_400_000;
  const recent = rows.filter((r) => !PLANNED.has(r.status) && r.status !== 'CANCELLED' && Date.parse(r.scheduledAt) >= weekAgo).sort(byTime).reverse();
  const what = all ? 'posts' : 'reels';
  const lastSync = store.all().map((r) => r.syncedAt).filter(Boolean).sort().at(-1);

  return page(
    `Planned ${what} · Cadence twin`,
    `<header class="top glass" style="border-width:0 0 1px">
  <div class="bar">
    <a class="brand display" href="/view">${LOGO}Cadence twin</a>
    <span class="spacer"></span>
    <button class="btn" id="theme" type="button" aria-label="Switch light or dark">◐</button>
    <form class="inline" method="post" action="/logout"><button class="btn" type="submit">Sign out</button></form>
  </div>
</header>
<main>
  <div class="eyebrow">Online publisher</div>
  <h1 class="display">Planned ${what}</h1>
  <p class="muted" style="margin:0">${planned.length} waiting · last sync from Cadence ${lastSync ? `<time datetime="${esc(lastSync)}">${esc(lastSync)}</time>` : 'never'}</p>
  <nav class="tabs"><a href="/view"${all ? '' : ' class="on"'}>Reels</a><a href="/view?all=1"${all ? ' class="on"' : ''}>All posts</a></nav>
  <h2 class="eyebrow">Coming up</h2>
  ${planned.length ? `<div class="grid">${planned.map(card).join('')}</div>` : `<div class="card empty muted">No ${what} planned. They appear here once Cadence syncs.</div>`}
  ${recent.length ? `<h2 class="eyebrow">Last 7 days</h2><div class="grid">${recent.map(card).join('')}</div>` : ''}
</main>`,
    VIEW_CSS,
  );
}

// ── routing ───────────────────────────────────────────────────────────────
const html = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(body);
};
const redirect = (res, to, headers = {}) => (res.writeHead(303, { Location: to, ...headers }), res.end());
/** Only same-site paths after sign-in. */
const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)/.test(n) ? n : '/view');

function readForm(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => {
      s += c;
      if (s.length > 4096) reject(Object.assign(new Error('Body too large'), { status: 413 }));
    });
    req.on('end', () => resolve(new URLSearchParams(s)));
    req.on('error', reject);
  });
}

/** Handles the UI's routes; false when the request is for something else. */
export async function handleView(req, res, url) {
  const p = url.pathname;
  if (req.method === 'GET' && p.startsWith('/assets/')) {
    const f = font(p.slice(8));
    if (!f) return false;
    res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'public, max-age=31536000, immutable' });
    res.end(f);
    return true;
  }
  const uiRoute = p === '/login' || p === '/logout' || p === '/view' || p === '/';
  if (VIEW_OFF && uiRoute && (req.method === 'GET' || req.method === 'POST')) {
    if (req.method === 'POST') req.resume();
    return html(res, 503, loginPage('/view')), true;
  }
  if (req.method === 'GET' && p === '/login') {
    if (sessionOk(req)) return redirect(res, safeNext(url.searchParams.get('next'))), true;
    return html(res, 200, loginPage(safeNext(url.searchParams.get('next')))), true;
  }
  if (req.method === 'POST' && p === '/login') {
    const form = await readForm(req);
    const next = safeNext(form.get('next'));
    const ip = req.socket.remoteAddress ?? '?';
    if (tooMany(ip)) return html(res, 429, loginPage(next, 'Too many attempts. Try again in 15 minutes.')), true;
    const userOk = same(form.get('username') ?? '', VIEW_USER);
    const passOk = same(form.get('password') ?? '', VIEW_PASS); // both always compared
    if (!(userOk && passOk)) {
      failed(ip);
      await new Promise((r) => setTimeout(r, 400));
      return html(res, 401, loginPage(next, 'Wrong username or password.')), true;
    }
    fails.delete(ip);
    const exp = Date.now() + SESSION_MS;
    return redirect(res, next, { 'Set-Cookie': cookie(req, `${exp}.${sign(exp)}`, SESSION_MS / 1000) }), true;
  }
  if (req.method === 'POST' && p === '/logout') return redirect(res, '/login', { 'Set-Cookie': cookie(req, '', 0) }), true;
  if (req.method === 'GET' && (p === '/view' || p === '/')) {
    if (!sessionOk(req)) return redirect(res, `/login?next=${encodeURIComponent(p === '/' ? '/view' : p + url.search)}`), true;
    if (p === '/') return redirect(res, '/view'), true;
    return html(res, 200, viewPage(url)), true;
  }
  return false;
}
