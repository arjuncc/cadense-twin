/**
 * The scheduler. A row is due when Cadence has handed it over at its time (sync `handoff`), or, when nobody did
 * (the laptop is off), OFFLINE_WAIT_MIN after its time; then only if it isn't already on Instagram (checked by
 * caption right before posting, in case Cadence posted it itself while this app was unreachable).
 * Every TICK_MS: finish anything left PUBLISHING by a restart, mark long-overdue rows MISSED, then publish due
 * rows one at a time, at least PUBLISH_SPACING_SEC apart.
 *
 * Never double-posts:
 *  - a row is set to PUBLISHING (and written to disk) before the first Instagram call;
 *  - the container id is written as soon as it exists;
 *  - before any retry, and after a restart, the row is reconciled: if its container already went live,
 *    or a post with the same caption appeared on the account since, it is marked PUBLISHED instead.
 */
import { config } from './config.js';
import { GraphError, ig } from './instagram.js';
import { log } from './log.js';
import { exists, publicUrl } from './r2.js';
import { keysOf, store } from './store.js';
import { hasToken } from './token.js';
import { sinceLastContactMs } from './sync.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let running = false;
let lastPublishAt = 0;

export async function tick() {
  if (running || !hasToken()) return;
  running = true;
  try {
    // Left PUBLISHING by a restart, or waiting to retry after an unclear publish: reconciled first in publishRow.
    const isDue = (r) => !r.nextAttemptAt || Date.parse(r.nextAttemptAt) <= Date.now();
    for (const r of store.all().filter((r) => r.status === 'PUBLISHING' && isDue(r))) await publishRow(r.postId);
    const now = Date.now();
    // Handed over by Cadence: now. Not handed over: only when Cadence seems off (no sync for OFFLINE_SILENCE_MIN),
    // OFFLINE_WAIT_MIN after its time. While Cadence is on, it decides (it may have deferred or held the post).
    const laptopOff = sinceLastContactMs() > config.offlineSilenceMin * 60_000;
    const isDueNow = (r) => (r.handedAt ? true : laptopOff && Date.parse(r.scheduledAt) + config.offlineWaitMin * 60_000 <= Date.now());
    const due = store
      .all()
      .filter((r) => r.status === 'PENDING' && isDueNow(r) && (!r.nextAttemptAt || Date.parse(r.nextAttemptAt) <= now))
      .sort((a, b) => (b.manualAt ? 1 : 0) - (a.manualAt ? 1 : 0) || Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
    for (const r of due) {
      // Not handed over, late by more than the grace and never tried: don't post at a weak time.
      if (!r.handedAt && Number(r.attempts || 0) === 0 && now - Date.parse(r.scheduledAt) > config.missedGraceMin * 60_000) {
        store.update(r.postId, { status: 'MISSED', lastError: `Not published: ${Math.round((now - Date.parse(r.scheduledAt)) / 60_000)} min late` });
        log.warn({ postId: r.postId, scheduledAt: r.scheduledAt }, 'missed');
        continue;
      }
      // "Publish now" goes at once: no spacing after the previous post.
      const wait = r.manualAt ? 0 : lastPublishAt + config.spacingSec * 1000 - Date.now();
      if (wait > 0) await sleep(wait);
      // A sync during the wait may have cancelled it or moved it later.
      const cur = store.get(r.postId);
      if (cur?.status !== 'PENDING' || !isDueNow(cur)) continue;
      store.update(r.postId, { status: 'PUBLISHING' });
      await publishRow(r.postId);
      lastPublishAt = Date.now();
    }
  } catch (e) {
    log.error({ err: e.message }, 'tick failed');
  } finally {
    running = false;
  }
}

/**
 * "Publish now" from the web UI: the twin posts a waiting post at once, before its time and without the spacing
 * between posts. Cadence learns it from the next sync's results and records the post as published by the twin.
 */
export function publishNow(postId) {
  const r = store.get(postId);
  if (!r) return 'missing';
  if (r.status !== 'PENDING') return 'not-waiting';
  if (!hasToken()) return 'no-token';
  const now = new Date().toISOString();
  store.update(postId, { handedAt: r.handedAt || now, manualAt: now, nextAttemptAt: '' });
  log.info({ postId, scheduledAt: r.scheduledAt }, 'publish now (web UI)');
  setImmediate(tick); // tick() handles its own errors; if it's busy, the next one picks this up
  return 'ok';
}

async function publishRow(postId) {
  let row = store.get(postId);
  const attempt = Number(row.attempts || 0) + 1;
  row = store.update(postId, { attempts: attempt });
  let publishCalled = false;
  try {
    // 0. Left from an earlier attempt: did it already go live?
    if (row.containerId) {
      const m = await reconcile(row);
      if (m) return await done(postId, m.id, 'reconciled');
    } else {
      // 0b. Cadence may have posted it itself (it couldn't reach this app). Same caption since its time → done.
      const m = await alreadyOnInstagram(row);
      if (m) return await done(postId, m.id, 'already on Instagram (posted by Cadence)');
    }

    // 1. Media must be in R2 (Cadence uploads missing files after each sync).
    const keys = [...keysOf(row), ...(row.coverKey ? [row.coverKey] : [])];
    for (const k of keys) if (!(await exists(k))) throw new GraphError({ status: 503, message: `Media not in R2 yet: ${k}` }); // retried: Cadence may still be uploading it

    // 2. Container (reused when it is under 23 h old).
    let containerId = row.containerId;
    const fresh = containerId && row.containerAt && Date.now() - Date.parse(row.containerAt) < 23 * 3_600_000;
    if (!fresh) {
      containerId = await createContainer(row);
      row = store.update(postId, { containerId, containerAt: new Date().toISOString() });
    }

    // 3. Wait for Instagram to process it.
    await pollContainer(containerId, row.kind === 'REEL');

    // 4. Publish.
    publishCalled = true;
    try {
      const { id } = await ig.publish(containerId);
      return await done(postId, id, 'ok');
    } catch (e) {
      if (e instanceof GraphError && e.kind === 'transient') {
        const m = await reconcile(store.get(postId)).catch(() => null);
        if (m) return await done(postId, m.id, 'reconciled after unclear publish');
      }
      throw e;
    }
  } catch (e) {
    const err = e instanceof GraphError ? e : new GraphError({ status: 0, message: e.message });
    const msg = `${err.message}${err.code ? ` (code ${err.code}${err.subcode ? `/${err.subcode}` : ''})` : ''}`.slice(0, 500);
    const containerBad = /expired|processing error/i.test(err.message);
    const patch = { lastError: msg, ...(containerBad ? { containerId: '', containerAt: '' } : {}) };
    const retryAt = new Date(Date.now() + config.retryBaseMs * 2 ** (attempt - 1)).toISOString(); // 30 s, 1, 2, 4 min
    if (err.kind === 'transient' && attempt < config.maxAttempts) {
      // Before publish was called it's definitely not live: back to PENDING (a sync may still move or cancel it).
      // After an unclear publish it may be live: it stays PUBLISHING (no sync touches it) and is reconciled first.
      store.update(postId, { ...patch, status: publishCalled ? 'PUBLISHING' : 'PENDING', nextAttemptAt: retryAt });
      log.warn({ postId, attempt, err: msg, publishCalled }, 'publish failed, will retry');
    } else if (store.get(postId).manualAt && Date.parse(store.get(postId).scheduledAt) > Date.now() && !(publishCalled && err.kind === 'transient')) {
      // "Publish now" failed before its time: back on the schedule as it was (Cadence hands it over at its time).
      // Reported as FAILED instead, Cadence would post it itself right away.
      store.update(postId, { ...patch, lastError: `Publish now failed: ${msg}`, status: 'PENDING', handedAt: '', manualAt: '', attempts: '0', nextAttemptAt: '' });
      log.error({ postId, err: msg }, 'publish now failed, back on the schedule');
    } else if (publishCalled && err.kind === 'transient') {
      // Still unclear after every attempt: it may be on Instagram. Cadence tells the owner and doesn't re-slot it.
      store.update(postId, { ...patch, status: 'UNCONFIRMED', nextAttemptAt: '' });
      log.error({ postId, attempt, err: msg }, 'publish unconfirmed');
    } else {
      store.update(postId, { ...patch, status: 'FAILED', nextAttemptAt: '' });
      log.error({ postId, attempt, err: msg, publishCalled }, 'publish failed');
    }
  }
}

async function createContainer(row) {
  const keys = keysOf(row);
  if (!keys.length) throw new GraphError({ status: 400, message: 'Post has no media' });
  if (row.kind === 'REEL') return (await ig.reelContainer({ videoUrl: publicUrl(keys[0]), coverUrl: row.coverKey ? publicUrl(row.coverKey) : undefined, caption: row.caption })).id;
  if (row.kind === 'CAROUSEL' && keys.length > 1) {
    const children = [];
    for (const k of keys.slice(0, 10)) children.push((await ig.imageContainer({ imageUrl: publicUrl(k), altText: row.altText, carouselItem: true })).id);
    for (const c of children) await pollContainer(c, false);
    return (await ig.carouselContainer({ children, caption: row.caption })).id;
  }
  return (await ig.imageContainer({ imageUrl: publicUrl(keys[0]), caption: row.caption, altText: row.altText })).id;
}

async function pollContainer(id, video) {
  const interval = video ? 15_000 : 10_000;
  const deadline = Date.now() + 5 * 60_000;
  for (;;) {
    const st = await ig.containerStatus(id);
    if (st.status === 'FINISHED' || st.status === 'PUBLISHED') return;
    if (st.status === 'ERROR') throw new GraphError({ status: 400, message: `Container processing error ${st.message ?? ''}`.trim() });
    if (st.status === 'EXPIRED') throw new GraphError({ status: 400, message: 'Container expired' });
    if (Date.now() > deadline) throw new GraphError({ status: 503, message: 'Container not ready after 5 minutes' });
    await sleep(interval);
  }
}

/** If the container already went live, find the post: same caption start, posted since the container was made. */
async function reconcile(row) {
  try {
    const st = await ig.containerStatus(row.containerId);
    if (st.status !== 'PUBLISHED') return null;
  } catch {
    /* fall through to recent media */
  }
  return findByCaption(row, Date.parse(row.containerAt || row.scheduledAt) - 10 * 60_000);
}

/** Posted by Cadence (or anyone) since shortly before its time, with the same caption start. */
const alreadyOnInstagram = (row) => findByCaption(row, Date.parse(row.scheduledAt) - 60 * 60_000);

async function findByCaption(row, since) {
  const fp = row.caption.trim().slice(0, 60);
  if (fp.length < 10) return null; // too short to tell posts apart
  const recent = await ig.recentMedia(15);
  return recent.find((m) => Date.parse(m.timestamp) >= since && (m.caption ?? '').trim().startsWith(fp)) ?? null;
}

async function done(postId, mediaId, how) {
  const m = await ig.media(mediaId).catch(() => ({}));
  store.update(postId, { status: 'PUBLISHED', mediaId, permalink: m.permalink ?? '', publishedAt: m.timestamp ? new Date(m.timestamp).toISOString() : new Date().toISOString(), lastError: '', nextAttemptAt: '' });
  log.info({ postId, mediaId, how }, 'published');
}
