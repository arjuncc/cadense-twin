/**
 * Trending songs: Cadence's R&D list of Malayalam songs and BGMs popular on Instagram Reels (its
 * core/trendingSongs.ts), pushed here with PUT /songs whenever the list changes. Shown on /view/songs, so the
 * owner can pick a song for a post sent to the phone even while the laptop is off.
 *
 * Kept in DATA_DIR/songs.json, replaced whole on every push (Cadence's list is the truth) and written atomically.
 * Links are checked again here: a sample is an instagram.com Reel/post/audio link, a source any https/http page,
 * so nothing else ever ends up in an href.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { BadRequest } from './sync.js';

const MAX_SONGS = 100;
const file = () => join(config.dataDir, 'songs.json');

/** { songs, research: { at, summary } | null, receivedAt } */
let current = { songs: [], research: null, receivedAt: null };

export function loadSongs() {
  mkdirSync(config.dataDir, { recursive: true });
  if (!existsSync(file())) return;
  try {
    current = JSON.parse(readFileSync(file(), 'utf8'));
  } catch {
    current = { songs: [], research: null, receivedAt: null }; // a broken file is replaced at the next push
  }
}

export const songs = () => current;

const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const date = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);

/** An Instagram Reel, post or audio page, cleaned of tracking; null for anything else. Same rule as Cadence's. */
export function instagramLink(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' || !/^(www\.)?instagram\.com$/i.test(u.hostname)) return null;
    if (!/^\/(reel|reels|p)\/[\w-]+|^\/reels\/audio\/\d+/i.test(u.pathname)) return null;
    return `https://www.instagram.com${u.pathname}`;
  } catch {
    return null;
  }
}
const webLink = (raw) => {
  try {
    const u = new URL(String(raw));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
};

function clean(s, i) {
  const title = str(s?.title, 200);
  if (!title) throw new BadRequest(`songs[${i}]: title missing`);
  return {
    id: str(s.id, 80) ?? `song-${i}`,
    title,
    film: str(s.film, 300),
    kind: s.kind === 'bgm' ? 'bgm' : 'song',
    mood: str(s.mood, 80),
    sampleReel: instagramLink(s.sampleReel),
    sourceUrl: s.sourceUrl ? webLink(s.sourceUrl) : null,
    by: s.by === 'owner' ? 'owner' : 'claude',
    addedAt: date(s.addedAt),
    seenAt: date(s.seenAt),
  };
}

/** PUT /songs body: { igUserId, songs: [...], research: { at, summary } | null }. Replaces the list. */
export function setSongs(body) {
  if (!Array.isArray(body?.songs)) throw new BadRequest('songs must be a list');
  const list = body.songs.slice(0, MAX_SONGS).map(clean);
  const r = body.research;
  current = {
    songs: list,
    research: r && date(r.at) ? { at: date(r.at), summary: str(r.summary, 600) } : null,
    receivedAt: new Date().toISOString(),
  };
  const tmp = `${file()}.tmp`;
  writeFileSync(tmp, JSON.stringify(current, null, 2), 'utf8');
  renameSync(tmp, file());
  return { ok: true, songs: list.length };
}
