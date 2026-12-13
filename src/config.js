/** Settings from the environment. Only Instagram and Cloudflare R2 credentials live here, plus the sync secret. */
import { resolve } from 'node:path';

const e = process.env;
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  port: num(e.PORT, 8080),
  dataDir: resolve(e.DATA_DIR || './data'),
  /** API key Cadence uses to call this app (TWIN_API_KEY in Cadence's .env). Every endpoint except /health needs it. */
  apiKey: e.API_KEY || e.SYNC_SECRET || '',

  ig: {
    userId: e.IG_USER_ID || '',
    /** Optional: seeds DATA_DIR/token.json before the first sync. After that Cadence sends the current token. */
    accessToken: e.IG_ACCESS_TOKEN || '',
    graphVersion: e.IG_GRAPH_VERSION || 'v27.0',
  },

  r2: {
    endpoint: e.R2_ENDPOINT || '',
    bucket: e.R2_BUCKET || '',
    accessKeyId: e.R2_ACCESS_KEY_ID || '',
    secretAccessKey: e.R2_SECRET_ACCESS_KEY || '',
    /** Public https prefix Instagram fetches media from (same as Cadence's S3_PUBLIC_BASE_URL). */
    publicBaseUrl: (e.R2_PUBLIC_BASE_URL || '').replace(/\/$/, ''),
  },

  /** Sign-in for the web UI (/login, /view). Both unset: the UI is off; publishing doesn't need it. */
  view: {
    user: e.VIEW_USER || '',
    pass: e.VIEW_PASS || '',
  },

  /** How often the scheduler looks for due posts. */
  tickMs: num(e.TICK_MS, 20_000),
  /**
   * At a post's time Cadence hands it over (sync `handoff`) and the twin posts it at once. A post nobody handed
   * over means the laptop is off: the twin posts it this many minutes after its time (if it isn't on Instagram yet).
   */
  offlineWaitMin: num(e.OFFLINE_WAIT_MIN, 3),
  /** …and only when Cadence hasn't synced for this long (it syncs every 2 min while the laptop is on). */
  offlineSilenceMin: num(e.OFFLINE_SILENCE_MIN, 5),
  /** A post more than this late (from its time) is not published by the twin (Cadence uses 30). */
  missedGraceMin: num(e.MISSED_GRACE_MIN, 30),
  /** Least time between two publishes. */
  spacingSec: num(e.PUBLISH_SPACING_SEC, 60),
  maxAttempts: num(e.MAX_ATTEMPTS, 5),
  /** First retry delay; it doubles each time (30 s, 1, 2, 4 min). */
  retryBaseMs: num(e.RETRY_BASE_MS, 30_000),
  /** Finished rows older than this are dropped from the CSV. */
  keepDays: num(e.KEEP_DAYS, 30),
};

export function checkConfig() {
  const missing = [];
  if (!config.apiKey || config.apiKey.length < 24) missing.push('API_KEY (24+ characters)');
  if (!config.ig.userId) missing.push('IG_USER_ID');
  for (const k of ['endpoint', 'bucket', 'accessKeyId', 'secretAccessKey', 'publicBaseUrl']) if (!config.r2[k]) missing.push(`R2_${k.replace(/[A-Z]/g, (c) => '_' + c).toUpperCase()}`);
  if (config.r2.publicBaseUrl && !/^https:\/\//.test(config.r2.publicBaseUrl)) missing.push('R2_PUBLIC_BASE_URL must start with https://');
  return missing;
}

/** Why the web UI is off, or '' when it's on. It's optional, so this never stops the app. */
export function viewConfigProblem() {
  const { user, pass } = config.view;
  if (!user && !pass) return 'VIEW_USER and VIEW_PASS are not set';
  if (!user) return 'VIEW_USER is not set';
  if (pass.length < 12) return 'VIEW_PASS must be 12+ characters';
  return '';
}
