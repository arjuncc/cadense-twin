/**
 * The Instagram access token, kept in DATA_DIR/token.json (mode 600).
 *
 * Cadence is the only one that refreshes it (it already does, 15 days before expiry). Every sync carries
 * Cadence's current token and this app stores it when it changed, so the two never refresh the same token
 * independently and a reconnect in Cadence reaches the twin on the next sync. IG_ACCESS_TOKEN is optional:
 * it only seeds the file before the first sync.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { log } from './log.js';

const file = () => join(config.dataDir, 'token.json');
const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);
let state = null; // { accessToken, updatedAt, source }

function write() {
  const tmp = `${file()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, file());
  try {
    chmodSync(file(), 0o600);
  } catch {
    /* not supported on every file system */
  }
}

export function loadToken() {
  if (existsSync(file())) state = JSON.parse(readFileSync(file(), 'utf8'));
  else if (config.ig.accessToken) {
    state = { accessToken: config.ig.accessToken, updatedAt: new Date().toISOString(), source: 'env' };
    write();
  }
  if (!state) log.warn('no Instagram token yet: it arrives with the first sync from Cadence');
}

/** From a sync: store Cadence's current token if it changed. */
export function setToken(token) {
  if (typeof token !== 'string' || token.length < 20) return false;
  if (state?.accessToken === token) return false;
  state = { accessToken: token, updatedAt: new Date().toISOString(), source: 'cadence' };
  write();
  log.info({ token: hash(token) }, 'instagram token updated from Cadence');
  return true;
}

export const hasToken = () => !!state?.accessToken;
export const accessToken = () => {
  if (!state?.accessToken) throw new Error('No Instagram token yet');
  return state.accessToken;
};
export const tokenInfo = () => (state ? { kind: state.accessToken.startsWith('EAA') ? 'EAA' : 'IGAA', updatedAt: state.updatedAt, source: state.source } : null);
