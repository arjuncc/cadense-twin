/**
 * What Cadence sends.
 *
 * POST /sync: every post Cadence has SCHEDULED for this account (a full snapshot), every 2 minutes and after
 * changes; the reply carries what happened to the posts this app has handled, so Cadence can record them.
 * Merge rules (rows being published or already published are never touched):
 *  - new post                          → PENDING
 *  - PENDING post                      → its time, caption and media are updated
 *  - FAILED / MISSED / CANCELLED / UNCONFIRMED post → PENDING again, but only if Cadence gave it a new time
 *                                        (the same time means Cadence hasn't seen the result yet)
 *  - PENDING post missing from the snapshot → CANCELLED (Cadence unscheduled it), unless it was handed over
 *
 * POST /handoff: it's this post's time; Cadence has done all its checks and asks this app to post it now.
 * Lean on purpose (no R2 or Instagram calls) so the answer is immediate. See handoff().
 *
 * Both may carry Cadence's current Instagram token (accessToken), stored when it changed.
 */
import { config } from './config.js';
import { exists } from './r2.js';
import { keysOf, store } from './store.js';
import { setToken } from './token.js';

const KINDS = new Set(['IMAGE', 'CAROUSEL', 'REEL']);
const REOPEN = new Set(['FAILED', 'MISSED', 'CANCELLED', 'UNCONFIRMED']);
const REPORTED = new Set(['PUBLISHED', 'FAILED', 'MISSED', 'UNCONFIRMED']);

/** When Cadence last talked to this app. Long silence = the laptop is off (see publisher.js). */
let lastContactAt = Date.now(); // a fresh start counts as contact: wait a full silence before posting on our own
export const sinceLastContactMs = () => Date.now() - lastContactAt;

export class BadRequest extends Error {}

/** Every call from Cadence names its Instagram account; this app serves one (409 for any other). */
export function checkAccount(body) {
  if (body?.igUserId !== config.ig.userId) {
    const e = new BadRequest(`This twin publishes for Instagram user ${config.ig.userId}, not ${body?.igUserId}`);
    e.status = 409;
    throw e;
  }
}

function validate(p) {
  if (!p || typeof p.postId !== 'string' || !p.postId) throw new BadRequest('postId missing');
  if (!KINDS.has(p.kind)) throw new BadRequest(`${p.postId}: kind must be IMAGE, CAROUSEL or REEL`);
  if (Number.isNaN(Date.parse(p.scheduledAt))) throw new BadRequest(`${p.postId}: scheduledAt is not a date`);
  if (!Array.isArray(p.mediaKeys) || !p.mediaKeys.length || p.mediaKeys.some((k) => typeof k !== 'string' || !k || k.includes('..') || k.includes('|')))
    throw new BadRequest(`${p.postId}: mediaKeys must be a non-empty list of storage keys`);
  if (typeof p.caption !== 'string') throw new BadRequest(`${p.postId}: caption missing`);
}

const fieldsOf = (p, now) => ({
  kind: p.kind,
  scheduledAt: new Date(p.scheduledAt).toISOString(),
  caption: p.caption.slice(0, 2200),
  altText: (p.altText ?? '').slice(0, 1000),
  mediaKeys: p.mediaKeys.join('|'),
  coverKey: p.coverKey ?? '',
  syncedAt: now,
});

export async function sync(body) {
  checkAccount(body);
  const posts = Array.isArray(body.posts) ? body.posts : [];
  posts.forEach(validate);
  lastContactAt = Date.now();
  const tokenUpdated = setToken(body.accessToken);
  const now = new Date().toISOString();
  const seen = new Set();
  let added = 0, updated = 0, cancelled = 0;

  for (const p of posts) {
    seen.add(p.postId);
    const fields = fieldsOf(p, now);
    const row = store.get(p.postId);
    if (!row) {
      store.insert({ postId: p.postId, ...fields, status: 'PENDING', attempts: 0 });
      added++;
    } else if (row.status === 'PENDING') {
      // A container already made from the old media or caption must not be reused.
      const mediaChanged = row.mediaKeys !== fields.mediaKeys || row.coverKey !== fields.coverKey || row.caption !== fields.caption || row.kind !== fields.kind;
      // A new time means a new handoff (Cadence hands it over again at that time).
      // (A "Publish now" not started yet is dropped too: the owner moved it in Cadence since.)
      const moved = row.scheduledAt !== fields.scheduledAt ? { handedAt: '', manualAt: '' } : {};
      Object.assign(row, fields, moved, mediaChanged ? { containerId: '', containerAt: '' } : {});
      updated++;
    } else if (REOPEN.has(row.status) && row.scheduledAt !== fields.scheduledAt) {
      // UNCONFIRMED keeps its container, so the next attempt first checks whether it went live after all.
      const keep = row.status === 'UNCONFIRMED' ? {} : { containerId: '', containerAt: '' };
      Object.assign(row, fields, { status: 'PENDING', handedAt: '', attempts: '0', nextAttemptAt: '', lastError: '', ...keep });
      updated++;
    }
  }
  // Not in Cadence's schedule any more. A handed-over post is "publishing" in Cadence (so not in the snapshot): kept.
  for (const row of store.all())
    if (row.status === 'PENDING' && !row.handedAt && !seen.has(row.postId)) {
      Object.assign(row, { status: 'CANCELLED', updatedAt: now });
      cancelled++;
    }
  store.save();
  store.prune();

  // Media this app can't find in R2: Cadence uploads them next (PUT /media).
  const missingMedia = [];
  for (const row of store.all().filter((r) => r.status === 'PENDING'))
    for (const k of [...keysOf(row), ...(row.coverKey ? [row.coverKey] : [])]) if (!missingMedia.includes(k) && !(await exists(k))) missingMedia.push(k);

  return { ok: true, added, updated, cancelled, tokenUpdated, missingMedia, results: results() };
}

/**
 * Cadence hands one post over at its time. Answer what this app has for it:
 *  - PENDING      taken: posted right away (Cadence leaves it to this app)
 *  - PUBLISHING / PUBLISHED / UNCONFIRMED   already this app's: Cadence records it or waits, never posts it
 *  - FAILED       this app failed it at this same time: Cadence posts it itself
 * Any other state (no row, MISSED, CANCELLED, FAILED at another time) is (re)opened with Cadence's latest version.
 * Synchronous from the check to save(), so it can't interleave with the publisher starting a row.
 */
export function handoff(body) {
  checkAccount(body);
  validate(body.post);
  lastContactAt = Date.now();
  setToken(body.accessToken);
  const now = new Date().toISOString();
  const p = body.post;
  const fields = fieldsOf(p, now);
  const row = store.get(p.postId);
  const answer = (r) => ({ status: r.status, mediaId: r.mediaId || null, publishedAt: r.publishedAt || null, error: r.lastError || null });

  if (row && ['PUBLISHING', 'PUBLISHED', 'UNCONFIRMED'].includes(row.status)) return answer(row);
  if (row?.status === 'FAILED' && row.scheduledAt === fields.scheduledAt) return answer(row);
  if (row?.status === 'PENDING') {
    const mediaChanged = row.mediaKeys !== fields.mediaKeys || row.coverKey !== fields.coverKey || row.caption !== fields.caption || row.kind !== fields.kind;
    Object.assign(row, fields, { handedAt: now, updatedAt: now }, mediaChanged ? { containerId: '', containerAt: '' } : {});
  } else if (row) {
    Object.assign(row, fields, { status: 'PENDING', handedAt: now, attempts: '0', nextAttemptAt: '', lastError: '', containerId: '', containerAt: '', updatedAt: now });
  } else {
    store.insert({ postId: p.postId, ...fields, status: 'PENDING', handedAt: now, attempts: 0 });
  }
  store.save();
  return answer(store.get(p.postId));
}

/** What happened to each post this app finished (published, failed, missed, unconfirmed), for Cadence to record. */
export function results() {
  return store
    .all()
    .filter((r) => REPORTED.has(r.status))
    .map((r) => ({
      postId: r.postId,
      status: r.status,
      scheduledAt: r.scheduledAt,
      mediaId: r.mediaId || null,
      permalink: r.permalink || null,
      publishedAt: r.publishedAt || null,
      error: r.lastError || null,
    }));
}

/** May this key be uploaded? Only media of a post waiting to be published. */
export function isWantedKey(key) {
  return store.all().some((r) => r.status === 'PENDING' && (keysOf(r).includes(key) || r.coverKey === key));
}
