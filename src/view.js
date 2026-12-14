/**
 * The twin's small web UI, in Cadence's look (same colours, fonts and components as apps/web):
 *
 *   GET  /login             sign-in screen
 *   POST /login             checks the credentials, sets a signed session cookie (7 days)
 *   POST /logout            clears it
 *   GET  /view              the planned reels, played straight from R2: a list in pages of 10 (?all=1: every post)
 *                           or a month calendar (?view=calendar)
 *   POST /view/publish      "Publish now": the twin posts a waiting post at once (form token from the page)
 *   GET  /view/songs        the trending songs Cadence pushed (songs.js), each with its sample Reel
 *   GET  /assets/<font>     Cadence's fonts
 *
 * The credentials come from VIEW_USER / VIEW_PASS in .env. Without them the UI answers 503 and nobody can sign in.
 */
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { config, viewConfigProblem } from './config.js';
import { publishNow } from './publisher.js';
import { publicUrl } from './r2.js';
import { songs as songList } from './songs.js';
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

/** The signed-in session's expiry, or null when there is no valid session. */
function sessionExp(req) {
  const m = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return null;
  const [exp, mac] = decodeURIComponent(m[1]).split('.');
  return Number(exp) > Date.now() && same(mac ?? '', sign(exp)) ? exp : null;
}
const sessionOk = (req) => sessionExp(req) !== null;
/** Form token for actions: tied to the session, so another site can't post a form for you. */
const csrfFor = (exp) => sign(`csrf.${exp}`);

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
    <p class="faint" style="margin-top:24px;text-align:center;font-size:12px">Sessions are httpOnly cookies</p>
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

const handedNote = (r) =>
  r.manualAt ? (r.status === 'PENDING' ? ' · publishing now…' : ' · published with Publish now') : r.handedAt ? ' · handed over by Cadence' : '';

/** The "Publish now" form for a waiting post. `next` is filled in by the page script with the current address. */
const publishForm = (r, csrf) =>
  r.status !== 'PENDING' || r.manualAt
    ? ''
    : `<form method="post" action="/view/publish" class="pub" data-confirm="Publish this ${esc(r.kind.toLowerCase())} to Instagram now, before its time?">
  <input type="hidden" name="postId" value="${esc(r.postId)}"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="next" value="/view">
  <button class="btn primary sm" type="submit">Publish now</button>
</form>`;

function card(r, csrf) {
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
    <div class="sub faint">${esc(r.kind.toLowerCase())}${handedNote(r)}${r.permalink ? ` · <a href="${esc(r.permalink)}" target="_blank" rel="noopener">open on Instagram</a>` : ''}</div>
    <div class="caption muted">${caption}</div>
    ${r.lastError ? `<div class="err">${esc(r.lastError)}</div>` : ''}
    ${publishForm(r, csrf)}
  </div>
</article>`;
}

const VIEW_CSS = `
header.top { position:sticky; top:0; z-index:10; border-bottom:1px solid var(--line); }
.bar { max-width:1200px; margin:auto; padding:12px 24px; display:flex; align-items:center; gap:12px; }
.brand { display:flex; align-items:center; gap:10px; font-size:17px; font-weight:600; text-decoration:none; }
.spacer { flex:1; } form.inline { margin:0; }
.tabs.nav { margin:0 0 0 8px; }
@media (max-width:560px) { .brand-t { display:none; } .tabs.nav { margin-left:0; } }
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
.btn.sm { height:30px; padding:0 12px; font-size:12.5px; border-radius:9px; }
form.pub { margin:12px 0 0; } form.pub .btn { width:100%; } .btn:disabled { opacity:.6; pointer-events:none; }
.notice { margin:16px 0 0; padding:10px 14px; border-radius:12px; font-size:13px; }
.notice.good { background:color-mix(in oklab,var(--good) 12%,transparent); color:var(--good); }
.notice.bad { background:color-mix(in oklab,var(--bad) 10%,transparent); color:var(--bad); }
.switches { display:flex; flex-wrap:wrap; gap:10px; margin-top:18px; } .switches .tabs { margin-top:0; }
section { scroll-margin-top:72px; }

/* pager, as in Cadence */
.pager { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px 16px; padding-top:14px; font-size:12px; color:var(--fg-faint); }
.pager-ctl { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.pbtn { display:inline-flex; align-items:center; height:28px; min-width:28px; justify-content:center; padding:0 8px; border-radius:8px; border:1px solid var(--line-2);
  font-family:inherit; font-size:12px; color:var(--fg-muted); text-decoration:none; background:transparent; cursor:pointer; transition:background .15s,color .15s; }
.pbtn:hover { background:var(--surface-2); color:var(--fg); } .pbtn[aria-disabled] { opacity:.4; pointer-events:none; }
.pnum { min-width:72px; text-align:center; }
.rows { display:inline-flex; align-items:center; gap:6px; margin:0; font-size:12px; font-weight:400; color:var(--fg-faint); }
.rows select { height:28px; border-radius:8px; border:1px solid var(--line-2); background:var(--surface-2); color:var(--fg); font-family:inherit; font-size:12px; padding:0 6px; }

/* calendar */
.cal-top { display:flex; flex-wrap:wrap; align-items:flex-end; justify-content:space-between; gap:12px; margin:28px 0 14px; }
.cal-title { margin:0 0 2px; font-size:22px; font-weight:600; text-transform:none; letter-spacing:-.01em; color:var(--fg); }
.cal-nav { display:flex; gap:6px; }
.cal-grid { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); overflow:hidden; border-radius:16px; }
.cal-wd { padding:10px 10px 8px; border-bottom:1px solid var(--line); background:var(--surface-2); }
.cal-day { min-height:112px; padding:8px; border-right:1px solid var(--line); border-bottom:1px solid var(--line); display:flex; flex-direction:column; gap:4px; min-width:0; }
.cal-day:nth-child(7n) { border-right:0; }
.cal-day.out { background:color-mix(in oklab,var(--surface-2) 60%,transparent); } .cal-day.out .cal-date, .cal-day.out .chip { opacity:.55; }
.cal-date { display:flex; align-items:center; gap:6px; font-size:12px; font-weight:600; color:var(--fg-muted); margin-bottom:2px; }
.cal-wd-m { display:none; }
.cal-day.today .cal-num { background:var(--accent); color:#1a1206; border-radius:999px; padding:0 7px; line-height:20px; }
.cal-n { margin-left:auto; font-weight:500; color:var(--fg-faint); }
.chip { display:flex; align-items:center; gap:6px; width:100%; padding:3px; border-radius:8px; border:1px solid var(--line); background:var(--surface-2); color:var(--fg);
  font-family:inherit; font-size:11.5px; cursor:pointer; text-align:left; transition:border-color .15s,background .15s; }
.chip:hover { border-color:var(--line-2); background:var(--elevated); }
.chip img, .chip .ph { width:22px; height:22px; border-radius:5px; object-fit:cover; flex:none; background:#000; }
.chip .ph { display:grid; place-items:center; font-size:9px; color:var(--fg-faint); background:var(--surface); border:1px solid var(--line); }
.chip-t { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.dot { width:7px; height:7px; border-radius:50%; flex:none; background:currentColor; padding:0; }
.dot.t-muted { color:var(--fg-faint); border:0; }
.dlg { padding:0; width:min(420px,calc(100vw - 32px)); max-height:calc(100vh - 32px); color:var(--fg); overflow:auto; }
.dlg::backdrop { background:rgb(0 0 0/.55); backdrop-filter:blur(2px); }
.dlg-x { position:absolute; top:10px; right:10px; z-index:2; background:rgb(0 0 0/.55); color:#fff; border-color:rgb(255 255 255/.2); }
.dlg .media { max-height:70vh; }
@media (max-width:760px) {
  .cal-grid { grid-template-columns:1fr; }
  .cal-wd, .cal-day.empty, .cal-day.out { display:none; }
  .cal-day { min-height:0; border-right:0; }
  .cal-wd-m { display:inline; }
}
`;

// ── pagination (Cadence's rule, apps/web/src/components/ui/pager.tsx) ──────
// A list over 10 entries is paged: 10 / 20 / 50 per page (10 by default) and "View all".
// Server-side here: ?<key>p=<page, from 1> and ?<key>n=10|20|50|all, one pair per list.
const PAGE_SIZES = [10, 20, 50];
const PAGE_THRESHOLD = 10;

/** This page (/view or /view/songs) with the current query, some keys changed (null removes one). */
function viewHref(url, set, hash = '') {
  const q = new URLSearchParams(url.searchParams);
  q.delete('notice');
  for (const [k, v] of Object.entries(set)) (v == null ? q.delete(k) : q.set(k, String(v)));
  const s = q.toString();
  return `${url.pathname}${s ? `?${s}` : ''}${hash}`;
}

function paged(items, url, key, noun) {
  const n = url.searchParams.get(`${key}n`);
  const all = n === 'all';
  const size = PAGE_SIZES.includes(Number(n)) ? Number(n) : PAGE_SIZES[0];
  const total = items.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(Math.max(1, Number.parseInt(url.searchParams.get(`${key}p`) ?? '', 10) || 1), pages);
  const on = !all && total > PAGE_THRESHOLD;
  const shown = on ? items.slice((page - 1) * size, page * size) : items;
  if (total <= PAGE_THRESHOLD) return { items: shown, pager: '' };

  const hash = `#sec-${key}`;
  const from = on ? (page - 1) * size + 1 : 1;
  const to = on ? Math.min(total, page * size) : total;
  const step = (p, label, aria) =>
    p < 1 || p > pages
      ? `<span class="pbtn" aria-disabled="true" aria-label="${aria}">${label}</span>`
      : `<a class="pbtn" href="${esc(viewHref(url, { [`${key}p`]: p }, hash))}" aria-label="${aria}">${label}</a>`;
  const keep = [...url.searchParams].filter(([k]) => k !== `${key}n` && k !== `${key}p` && k !== 'notice');
  const options = [...PAGE_SIZES.map((s) => `<option value="${s}"${!all && s === size ? ' selected' : ''}>${s}</option>`), all ? '<option value="all" selected>All</option>' : ''].join('');
  const pager = `<nav class="pager" aria-label="Pages">
  <span class="num">${from}–${to} of ${total} ${noun}</span>
  <div class="pager-ctl">
    ${on ? `${step(page - 1, '‹', 'Previous page')}<span class="num pnum">Page ${page} of ${pages}</span>${step(page + 1, '›', 'Next page')}` : ''}
    <form method="get" action="${esc(url.pathname)}${hash}" class="inline">
      ${keep.map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('')}
      <label class="rows">Rows <select name="${key}n" onchange="this.form.submit()" aria-label="Rows per page">${options}</select></label>
      <noscript><button class="pbtn" type="submit">Go</button></noscript>
    </form>
    <a class="pbtn" href="${esc(viewHref(url, { [`${key}n`]: all ? null : 'all', [`${key}p`]: null }, hash))}">${all ? 'Show pages' : 'View all'}</a>
  </div>
</nav>`;
  return { items: shown, pager };
}

// ── calendar (drawn in the browser, so days follow the viewer's time zone) ─
function calendarData(rows) {
  return rows
    .filter((r) => r.status !== 'CANCELLED')
    .map((r) => {
      const keys = keysOf(r);
      const [label, tone] = STATUS[r.status] ?? [r.status, 'muted'];
      const thumb = r.kind === 'REEL' ? (r.coverKey ? publicUrl(r.coverKey) : '') : keys[0] ? publicUrl(keys[0]) : '';
      return {
        id: r.postId,
        canPublish: r.status === 'PENDING' && !r.manualAt,
        note: handedNote(r),
        kind: r.kind,
        at: r.scheduledAt,
        label,
        tone,
        thumb,
        media: keys[0] ? publicUrl(keys[0]) : '',
        count: keys.length,
        caption: r.caption.slice(0, 600),
        permalink: r.permalink || '',
        handed: !!r.handedAt,
        error: r.lastError || '',
      };
    });
}

/** JSON inside <script>: nothing in it can close the tag. */
const scriptJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

const CALENDAR_JS = `
(() => {
  const data = JSON.parse(document.getElementById('cal-data').textContent);
  const posts = data.posts.map((p) => ({ ...p, t: new Date(p.at) }));
  const root = document.getElementById('cal');
  const dayKey = (d) => d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  const byDay = new Map();
  for (const p of posts.sort((a, b) => a.t - b.t)) {
    const k = dayKey(p.t);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(p);
  }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const time = (d) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

  // Month to open: ?month=YYYY-MM in the hash, else the month of the next planned post, else this month.
  const m = /^#(\\d{4})-(\\d{2})$/.exec(location.hash);
  const next = posts.find((p) => p.t >= Date.now() && (p.label === 'Scheduled' || p.label === 'Publishing'));
  let cur = m ? new Date(+m[1], +m[2] - 1, 1) : new Date((next ? next.t : new Date()).getFullYear(), (next ? next.t : new Date()).getMonth(), 1);

  const dlg = document.getElementById('post-dlg');
  function open(p) {
    const body = dlg.querySelector('.dlg-body');
    body.replaceChildren();
    const media = el('div', 'media');
    if (p.media) {
      if (p.kind === 'REEL') {
        const v = el('video'); v.controls = true; v.playsInline = true; v.preload = 'metadata'; v.src = p.media; if (p.thumb) v.poster = p.thumb;
        media.append(v);
      } else {
        const i = el('img'); i.src = p.media; i.alt = ''; media.append(i);
        if (p.count > 1) media.append(el('span', 'count num', '1 / ' + p.count));
      }
    }
    const meta = el('div', 'meta');
    const row = el('div', 'row');
    row.append(el('time', 'num', p.t.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })), el('span', 'badge t-' + p.tone, p.label));
    meta.append(row, el('div', 'sub faint', p.kind.toLowerCase() + p.note));
    if (p.permalink) { const a = el('a', '', 'open on Instagram'); a.href = p.permalink; a.target = '_blank'; a.rel = 'noopener'; meta.querySelector('.sub').append(' · ', a); }
    meta.append(el('div', 'caption muted', p.caption));
    if (p.error) meta.append(el('div', 'err', p.error));
    if (p.canPublish) {
      const f = el('form', 'pub'); f.method = 'post'; f.action = '/view/publish';
      f.dataset.confirm = 'Publish this ' + p.kind.toLowerCase() + ' to Instagram now, before its time?';
      for (const [n, v] of [['postId', p.id], ['csrf', data.csrf], ['next', '/view']]) { const i = el('input'); i.type = 'hidden'; i.name = n; i.value = v; f.append(i); }
      const b = el('button', 'btn primary sm', 'Publish now'); b.type = 'submit'; f.append(b);
      meta.append(f);
    }
    body.append(media, meta);
    dlg.showModal();
  }
  dlg.addEventListener('click', (e) => { if (e.target === dlg || e.target.closest('[data-close]')) { dlg.querySelector('video')?.pause(); dlg.close(); } });
  dlg.addEventListener('close', () => dlg.querySelector('video')?.pause());

  function render() {
    root.replaceChildren();
    const y = cur.getFullYear(), mo = cur.getMonth();
    history.replaceState(null, '', location.pathname + location.search + '#' + y + '-' + String(mo + 1).padStart(2, '0'));

    const head = el('div', 'cal-top');
    const title = el('h2', 'display cal-title', cur.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }));
    const inMonth = posts.filter((p) => p.t.getFullYear() === y && p.t.getMonth() === mo);
    const planned = inMonth.filter((p) => p.label === 'Scheduled' || p.label === 'Publishing').length;
    const sum = el('span', 'muted num', inMonth.length + ' this month · ' + planned + ' planned');
    const nav = el('div', 'cal-nav');
    const mk = (label, aria, fn) => { const b = el('button', 'btn', label); b.type = 'button'; b.setAttribute('aria-label', aria); b.onclick = fn; return b; };
    nav.append(
      mk('‹', 'Previous month', () => { cur = new Date(y, mo - 1, 1); render(); }),
      mk('Today', 'This month', () => { const n = new Date(); cur = new Date(n.getFullYear(), n.getMonth(), 1); render(); }),
      mk('›', 'Next month', () => { cur = new Date(y, mo + 1, 1); render(); }),
    );
    const left = el('div'); left.append(title, sum);
    head.append(left, nav);
    root.append(head);

    const grid = el('div', 'cal-grid card');
    const monday = new Date(2024, 0, 1); // a Monday
    for (let i = 0; i < 7; i++) grid.append(el('div', 'cal-wd eyebrow', new Date(monday.getFullYear(), 0, 1 + i).toLocaleDateString(undefined, { weekday: 'short' })));
    const first = new Date(y, mo, 1);
    const start = new Date(y, mo, 1 - ((first.getDay() + 6) % 7));
    const today = dayKey(new Date());
    const weeks = Math.ceil(((first.getDay() + 6) % 7 + new Date(y, mo + 1, 0).getDate()) / 7);
    for (let i = 0; i < weeks * 7; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      const items = byDay.get(dayKey(d)) || [];
      const cell = el('div', 'cal-day' + (d.getMonth() !== mo ? ' out' : '') + (dayKey(d) === today ? ' today' : '') + (items.length ? '' : ' empty'));
      const label = el('div', 'cal-date');
      label.append(el('span', 'cal-wd-m', d.toLocaleDateString(undefined, { weekday: 'short' }) + ' '), el('span', 'num cal-num', String(d.getDate())));
      if (items.length) label.append(el('span', 'cal-n num', String(items.length)));
      cell.append(label);
      for (const p of items) {
        const b = el('button', 'chip');
        b.type = 'button';
        b.title = p.label + ' · ' + p.caption.slice(0, 120);
        if (p.thumb) { const i = el('img'); i.src = p.thumb; i.alt = ''; i.loading = 'lazy'; b.append(i); } else b.append(el('span', 'ph', p.kind === 'REEL' ? '▶' : '▢'));
        b.append(el('span', 'num chip-t', time(p.t)), el('span', 'dot t-' + p.tone));
        b.onclick = () => open(p);
        cell.append(b);
      }
      grid.append(cell);
    }
    root.append(grid);
  }
  render();
})();
`;

/** Messages after Publish now (?notice=…): [tone, text]. Codes only, so nothing from the address is shown. */
const NOTICES = {
  'pub-ok': ['good', 'Publishing now. It goes out within a few seconds; Cadence records it on its next sync.'],
  'pub-not-waiting': ['bad', 'Not published: that post isn’t waiting any more (already publishing, published or removed).'],
  'pub-no-token': ['bad', 'Not published: no Instagram token yet. Cadence sends it with its next sync.'],
  'pub-missing': ['bad', 'Not published: that post isn’t in the schedule.'],
};

/** The bar on every signed-in page: brand, Posts / Songs, theme, sign out. */
const header = (on) => `<header class="top glass" style="border-width:0 0 1px">
  <div class="bar">
    <a class="brand display" href="/view">${LOGO}<span class="brand-t">Cadence twin</span></a>
    <nav class="tabs nav" aria-label="Pages">
      <a href="/view"${on === 'posts' ? ' class="on" aria-current="page"' : ''}>Posts</a><a href="/view/songs"${on === 'songs' ? ' class="on" aria-current="page"' : ''}>Songs</a>
    </nav>
    <span class="spacer"></span>
    <button class="btn" id="theme" type="button" aria-label="Switch light or dark">◐</button>
    <form class="inline" method="post" action="/logout"><button class="btn" type="submit">Sign out</button></form>
  </div>
</header>`;

function viewPage(url, csrf) {
  const all = url.searchParams.get('all') === '1';
  const calendar = url.searchParams.get('view') === 'calendar';
  const rows = store.all().filter((r) => all || r.kind === 'REEL');
  const byTime = (a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt);
  const plannedAll = rows.filter((r) => PLANNED.has(r.status)).sort(byTime);
  const weekAgo = Date.now() - 7 * 86_400_000;
  const recentAll = rows.filter((r) => !PLANNED.has(r.status) && r.status !== 'CANCELLED' && Date.parse(r.scheduledAt) >= weekAgo).sort(byTime).reverse();
  const what = all ? 'posts' : 'reels';
  const lastSync = store.all().map((r) => r.syncedAt).filter(Boolean).sort().at(-1);
  const { items: planned, pager: plannedPager } = paged(plannedAll, url, 'up', what);
  const { items: recent, pager: recentPager } = paged(recentAll, url, 'past', what);
  // Tabs start again on page 1 and keep the other switch.
  const tab = (set) => esc(`/view?${new URLSearchParams(Object.entries({ all: all ? '1' : null, view: calendar ? 'calendar' : null, ...set }).filter(([, v]) => v != null))}`.replace(/\?$/, ''));
  const listBody = `<section id="sec-up"><h2 class="eyebrow">Coming up</h2>
  ${planned.length ? `<div class="grid">${planned.map((r) => card(r, csrf)).join('')}</div>${plannedPager}` : `<div class="card empty muted">No ${what} planned. They appear here once Cadence syncs.</div>`}</section>
  ${recent.length ? `<section id="sec-past"><h2 class="eyebrow">Last 7 days</h2><div class="grid">${recent.map((r) => card(r, csrf)).join('')}</div>${recentPager}</section>` : ''}`;
  const calendarBody = `<div id="cal" class="cal"><noscript><p class="muted">The calendar needs JavaScript. <a href="${tab({ view: null })}">Show the list</a>.</p></noscript></div>
  <script type="application/json" id="cal-data">${scriptJson({ csrf, posts: calendarData(rows) })}</script>
  <dialog id="post-dlg" class="card dlg" aria-label="Post"><button class="btn dlg-x" type="button" data-close aria-label="Close">✕</button><div class="dlg-body post"></div></dialog>
  <script>${CALENDAR_JS}</script>`;

  return page(
    `Planned ${what} · Cadence twin`,
    `${header('posts')}
<main>
  <div class="eyebrow">Online publisher</div>
  <h1 class="display">Planned ${what}</h1>
  <p class="muted" style="margin:0">${plannedAll.length} waiting · last sync from Cadence ${lastSync ? `<time datetime="${esc(lastSync)}">${esc(lastSync)}</time>` : 'never'}</p>
  <div class="switches">
    <nav class="tabs" aria-label="What"><a href="${tab({ all: null })}"${all ? '' : ' class="on" aria-current="page"'}>Reels</a><a href="${tab({ all: '1' })}"${all ? ' class="on" aria-current="page"' : ''}>All posts</a></nav>
    <nav class="tabs" aria-label="View"><a href="${tab({ view: null })}"${calendar ? '' : ' class="on" aria-current="page"'}>List</a><a href="${tab({ view: 'calendar' })}"${calendar ? ' class="on" aria-current="page"' : ''}>Calendar</a></nav>
  </div>
  ${NOTICES[url.searchParams.get('notice')] ? `<p role="status" class="notice ${NOTICES[url.searchParams.get('notice')][0]}">${NOTICES[url.searchParams.get('notice')][1]}</p>` : ''}
  ${calendar ? calendarBody : listBody}
</main>
<script>
  // Publish now: ask first, then come back to this same page (list page, calendar month).
  document.addEventListener('submit', (e) => {
    const f = e.target;
    if (!f.matches('form.pub')) return;
    if (!confirm(f.dataset.confirm)) return e.preventDefault();
    f.elements.next.value = location.pathname + location.search.replace(/([?&])notice=[^&]*&?/, '$1').replace(/[?&]$/, '') + location.hash;
    f.querySelector('button').textContent = 'Publishing…';
    setTimeout(() => (f.querySelector('button').disabled = true));
  });
  if (location.search.includes('notice=')) {
    const q = new URLSearchParams(location.search); q.delete('notice');
    history.replaceState(null, '', location.pathname + (q.size ? '?' + q : '') + location.hash);
  }
</script>`,
    VIEW_CSS,
  );
}

// ── trending songs (pushed by Cadence, songs.js) ───────────────────────────
const NOTE_ICON = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
const igSearch = (title) => `https://www.instagram.com/explore/search/keyword/?q=${encodeURIComponent(title)}`;

function songRow(s) {
  const badges = [
    s.kind === 'bgm' ? '<span class="badge t-data">BGM</span>' : '',
    s.mood ? `<span class="badge t-muted">${esc(s.mood)}</span>` : '',
    s.by === 'owner' ? '<span class="badge t-accent">you marked</span>' : '',
  ].join('');
  const seen = s.seenAt ? ` · seen trending <time datetime="${esc(s.seenAt)}">${esc(s.seenAt)}</time>` : '';
  return `<li class="song">
  <div class="song-ic">${NOTE_ICON}</div>
  <div class="song-body">
    <div class="song-head"><span class="song-t">${esc(s.title)}</span>${badges}</div>
    <div class="sub faint">${s.film ? esc(s.film) : 'Film not known'}${seen}</div>
    <div class="song-acts">
      ${s.sampleReel ? `<a class="btn primary sm" href="${esc(s.sampleReel)}" target="_blank" rel="noopener">Sample Reel ↗</a>` : ''}
      <a class="btn sm" href="${esc(igSearch(s.title))}" target="_blank" rel="noopener">Find on Instagram ↗</a>
      ${s.sourceUrl ? `<a class="btn sm" href="${esc(s.sourceUrl)}" target="_blank" rel="noopener noreferrer">Source ↗</a>` : ''}
    </div>
  </div>
</li>`;
}

const SONGS_CSS = `
.songs { list-style:none; margin:0; padding:4px 20px; }
.song { display:flex; gap:12px; padding:14px 0; border-bottom:1px solid var(--line); } .song:last-child { border-bottom:0; }
.song-ic { flex:none; width:32px; height:32px; margin-top:2px; display:grid; place-items:center; border-radius:9px; background:var(--accent-soft); color:var(--accent); }
.song-body { min-width:0; flex:1; }
.song-head { display:flex; flex-wrap:wrap; align-items:center; gap:6px 8px; } .song-t { font-weight:600; font-size:14.5px; word-break:break-word; }
.song .sub time { font-weight:400; font-size:12px; }
.song-acts { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
.research { margin:16px 0 0; padding:10px 14px; border-radius:12px; font-size:13px; background:var(--surface-2); border:1px solid var(--line); }
.list-card .pager { padding:12px 20px 14px; border-top:1px solid var(--line); }
`;

function songsPage(url) {
  const { songs: all, research, receivedAt } = songList();
  const withSample = all.filter((s) => s.sampleReel).length;
  const { items, pager } = paged(all, url, 'song', 'songs');
  return page(
    'Trending songs · Cadence twin',
    `${header('songs')}
<main>
  <div class="eyebrow">From Cadence · R&amp;D</div>
  <h1 class="display">Trending songs</h1>
  <p class="muted" style="margin:0;max-width:720px">Malayalam songs and BGMs popular on Instagram Reels now, each with a sample Reel. For a post sent to the phone: add the song from Instagram’s music library.</p>
  <p class="faint" style="margin:8px 0 0;font-size:13px">${all.length} song${all.length === 1 ? '' : 's'} · ${withSample} with a sample Reel · received from Cadence ${receivedAt ? `<time datetime="${esc(receivedAt)}">${esc(receivedAt)}</time>` : 'never'}</p>
  ${research ? `<p class="research muted">Claude’s last search, <time datetime="${esc(research.at)}">${esc(research.at)}</time>${research.summary ? `: ${esc(research.summary)}` : ''}</p>` : ''}
  <section id="sec-song" style="margin-top:24px">
    ${
      all.length
        ? `<div class="card list-card"><ul class="songs">${items.map(songRow).join('')}</ul>${pager}</div>`
        : `<div class="card empty muted">No songs yet. They appear here once Cadence sends its Trending songs list (R&amp;D → Trending songs).</div>`
    }
  </section>
</main>`,
    VIEW_CSS + SONGS_CSS,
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
  const uiRoute = p === '/login' || p === '/logout' || p === '/view' || p === '/' || p === '/view/publish' || p === '/view/songs';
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
    return html(res, 200, viewPage(url, csrfFor(sessionExp(req)))), true;
  }
  if (req.method === 'GET' && p === '/view/songs') {
    if (!sessionOk(req)) return redirect(res, `/login?next=${encodeURIComponent(p + url.search)}`), true;
    return html(res, 200, songsPage(url)), true;
  }
  if (req.method === 'POST' && p === '/view/publish') {
    const exp = sessionExp(req);
    if (!exp) return req.resume(), redirect(res, '/login?next=%2Fview'), true;
    const form = await readForm(req);
    if (!same(form.get('csrf') ?? '', csrfFor(exp))) return html(res, 403, 'Forbidden: reload the page and try again.'), true;
    const back = new URL(safeNext(form.get('next')), 'http://twin.local');
    back.searchParams.set('notice', `pub-${publishNow(String(form.get('postId') ?? ''))}`);
    return redirect(res, back.pathname + back.search + back.hash), true;
  }
  return false;
}
