/**
 * GET /view: a small read-only page of the planned reels (and, with ?all=1, every planned post), played straight
 * from the R2 bucket Cadence uploads to, so you can check what will go out without opening Cadence.
 *
 * Login: browser Basic auth. The credentials are hardcoded below for now; VIEW_USER / VIEW_PASS in .env override them.
 */
import { timingSafeEqual } from 'node:crypto';
import { publicUrl } from './r2.js';
import { keysOf, store } from './store.js';

// TODO: move to .env only once the view is final.
const VIEW_USER = process.env.VIEW_USER || 'cadence';
const VIEW_PASS = process.env.VIEW_PASS || 'mozhi-reels-2026';

const same = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function viewAuthorized(req) {
  const h = req.headers.authorization ?? '';
  if (!h.startsWith('Basic ')) return false;
  const [user, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  const userOk = same(user, VIEW_USER);
  const passOk = same(rest.join(':'), VIEW_PASS); // both always compared
  return userOk && passOk;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const PLANNED = new Set(['PENDING', 'PUBLISHING']);
const STATUS = {
  PENDING: ['Planned', '#2563eb'],
  PUBLISHING: ['Posting', '#d97706'],
  PUBLISHED: ['Posted', '#16a34a'],
  FAILED: ['Failed', '#dc2626'],
  UNCONFIRMED: ['Unconfirmed', '#dc2626'],
  MISSED: ['Missed', '#6b7280'],
  CANCELLED: ['Removed', '#6b7280'],
};

function card(r) {
  const keys = keysOf(r);
  const [label, color] = STATUS[r.status] ?? [r.status, '#6b7280'];
  const media =
    r.kind === 'REEL'
      ? `<video controls playsinline preload="metadata" src="${esc(publicUrl(keys[0]))}"${r.coverKey ? ` poster="${esc(publicUrl(r.coverKey))}"` : ''}></video>`
      : `<img loading="lazy" alt="${esc(r.altText)}" src="${esc(publicUrl(keys[0]))}">${keys.length > 1 ? `<span class="count">1 / ${keys.length}</span>` : ''}`;
  const caption = r.caption.length > 140 ? `<details><summary>${esc(r.caption.slice(0, 140))}…</summary><p>${esc(r.caption.slice(140))}</p></details>` : `<p>${esc(r.caption)}</p>`;
  return `<article>
  <div class="media">${media}</div>
  <div class="meta">
    <div class="row"><time datetime="${esc(r.scheduledAt)}">${esc(r.scheduledAt)}</time><span class="badge" style="background:${color}">${label}</span></div>
    <div class="sub">${r.kind.toLowerCase()}${r.handedAt ? ' · handed over by Cadence' : ''}${r.permalink ? ` · <a href="${esc(r.permalink)}" target="_blank" rel="noopener">open on Instagram</a>` : ''}</div>
    <div class="caption">${caption}</div>
    ${r.lastError ? `<div class="err">${esc(r.lastError)}</div>` : ''}
  </div>
</article>`;
}

export function viewPage(url) {
  const all = url.searchParams.get('all') === '1';
  const rows = store.all().filter((r) => all || r.kind === 'REEL');
  const byTime = (a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt);
  const planned = rows.filter((r) => PLANNED.has(r.status)).sort(byTime);
  const weekAgo = Date.now() - 7 * 86_400_000;
  const recent = rows.filter((r) => !PLANNED.has(r.status) && r.status !== 'CANCELLED' && Date.parse(r.scheduledAt) >= weekAgo).sort(byTime).reverse();
  const what = all ? 'posts' : 'reels';
  const lastSync = store.all().map((r) => r.syncedAt).filter(Boolean).sort().at(-1);

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Planned ${what} · Cadence twin</title>
<style>
  :root { color-scheme: light dark; --bg:#fafaf9; --card:#fff; --line:#e7e5e4; --muted:#78716c; --text:#1c1917; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0c0a09; --card:#1c1917; --line:#292524; --muted:#a8a29e; --text:#f5f5f4; } }
  * { box-sizing: border-box; } body { margin:0; font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; background:var(--bg); color:var(--text); }
  header { padding:20px 24px 8px; max-width:1200px; margin:auto; } h1 { font-size:20px; margin:0; } h2 { font-size:15px; margin:28px 0 12px; }
  .hint { color:var(--muted); font-size:13px; } nav a { margin-right:14px; color:inherit; } nav a.on { font-weight:600; text-decoration:none; }
  main { padding:0 24px 40px; max-width:1200px; margin:auto; }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(240px,1fr)); gap:16px; }
  article { background:var(--card); border:1px solid var(--line); border-radius:12px; overflow:hidden; display:flex; flex-direction:column; }
  .media { position:relative; background:#000; aspect-ratio:9/16; } .media video, .media img { width:100%; height:100%; object-fit:contain; display:block; }
  .count { position:absolute; top:8px; right:8px; background:#0009; color:#fff; font-size:11px; padding:2px 6px; border-radius:6px; }
  .meta { padding:10px 12px 12px; } .row { display:flex; justify-content:space-between; align-items:center; gap:8px; }
  time { font-weight:600; } .badge { color:#fff; font-size:11px; font-weight:600; padding:2px 8px; border-radius:999px; }
  .sub { color:var(--muted); font-size:12px; margin-top:2px; } .sub a { color:inherit; }
  .caption { margin-top:6px; font-size:13px; white-space:pre-wrap; word-break:break-word; } .caption p { margin:0; } summary { cursor:pointer; }
  .err { margin-top:6px; color:#dc2626; font:11.5px ui-monospace,monospace; word-break:break-word; } .empty { color:var(--muted); }
</style></head>
<body>
<header>
  <h1>Planned ${what}</h1>
  <p class="hint">${planned.length} waiting · last sync from Cadence ${lastSync ? `<time datetime="${esc(lastSync)}">${esc(lastSync)}</time>` : 'never'}</p>
  <nav><a href="/view"${all ? '' : ' class="on"'}>Reels</a><a href="/view?all=1"${all ? ' class="on"' : ''}>All posts</a></nav>
</header>
<main>
  <h2>Coming up</h2>
  ${planned.length ? `<div class="grid">${planned.map(card).join('')}</div>` : `<p class="empty">No ${what} planned.</p>`}
  ${recent.length ? `<h2>Last 7 days</h2><div class="grid">${recent.map(card).join('')}</div>` : ''}
</main>
<script>
  for (const t of document.querySelectorAll('time[datetime]'))
    t.textContent = new Date(t.dateTime).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
</script>
</body></html>`;
}
