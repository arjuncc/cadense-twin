/**
 * The schedule, kept in DATA_DIR/schedule.csv. One row per Cadence post.
 * The whole file is held in memory and rewritten atomically (temp file + rename) after every change,
 * so a crash mid-write never leaves a half-written schedule.
 *
 * status:
 *   PENDING     waiting for its time (or for a retry, see nextAttemptAt)
 *   PUBLISHING  being published now; after a restart it is reconciled against Instagram before anything else
 *   PUBLISHED   live on Instagram (mediaId, permalink, publishedAt)
 *   FAILED      not published; Cadence re-slots it
 *   UNCONFIRMED publish was called but neither the answer nor a later check confirmed it went live.
 *               It may be on Instagram: Cadence does NOT re-slot it, the owner checks
 *   MISSED      its time passed by more than MISSED_GRACE_MIN (e.g. server was down); Cadence re-slots it
 *   CANCELLED   Cadence no longer has it scheduled
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { config } from './config.js';

export const COLUMNS = [
  'postId',
  'kind', // IMAGE | CAROUSEL | REEL
  'scheduledAt', // UTC ISO
  'caption',
  'altText',
  'mediaKeys', // storage keys separated by "|": the images (carousel: in order) or, for a Reel, the video
  'coverKey', // Reel cover image
  'status',
  'handedAt', // when Cadence handed it over at its time ("you post it"); empty = laptop didn't ask
  'attempts',
  'nextAttemptAt',
  'containerId',
  'containerAt',
  'mediaId',
  'permalink',
  'publishedAt',
  'lastError',
  'syncedAt',
  'updatedAt',
  'manualAt', // "Publish now" pressed in the web UI: posted at once, before its time
];

const FINISHED = new Set(['PUBLISHED', 'FAILED', 'MISSED', 'CANCELLED', 'UNCONFIRMED']);

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = join(dir, 'schedule.csv');
    /** @type {Map<string, Record<string,string>>} */
    this.rows = new Map();
  }

  load() {
    mkdirSync(this.dir, { recursive: true });
    if (!existsSync(this.file)) return this.save();
    const recs = parse(readFileSync(this.file, 'utf8'), { columns: true, skip_empty_lines: true, bom: true });
    for (const r of recs) this.rows.set(r.postId, Object.fromEntries(COLUMNS.map((c) => [c, r[c] ?? ''])));
  }

  save() {
    const tmp = `${this.file}.tmp`;
    const data = stringify([...this.rows.values()], { header: true, columns: COLUMNS, quoted_string: true });
    writeFileSync(tmp, data, 'utf8');
    renameSync(tmp, this.file);
  }

  get(postId) {
    return this.rows.get(postId);
  }

  all() {
    return [...this.rows.values()];
  }

  /** Change a row and write the file at once. */
  update(postId, patch) {
    const r = this.rows.get(postId);
    if (!r) throw new Error(`no row ${postId}`);
    Object.assign(r, stringify1(patch), { updatedAt: new Date().toISOString() });
    this.save();
    return r;
  }

  insert(row) {
    const r = Object.fromEntries(COLUMNS.map((c) => [c, '']));
    Object.assign(r, stringify1(row), { updatedAt: new Date().toISOString() });
    this.rows.set(r.postId, r);
    return r;
  }

  /** Drop finished rows older than KEEP_DAYS. */
  prune() {
    const cut = Date.now() - config.keepDays * 86_400_000;
    let n = 0;
    for (const [id, r] of this.rows) if (FINISHED.has(r.status) && Date.parse(r.updatedAt) < cut) (this.rows.delete(id), n++);
    if (n) this.save();
    return n;
  }
}

function stringify1(o) {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v == null ? '' : String(v)]));
}

export const store = new Store(config.dataDir);
export const keysOf = (row) => (row.mediaKeys ? row.mediaKeys.split('|').filter(Boolean) : []);
