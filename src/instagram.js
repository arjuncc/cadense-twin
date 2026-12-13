/** The few Instagram Graph calls publishing needs (same calls as Cadence's GraphInstagramClient). */
import { config } from './config.js';
import { accessToken } from './token.js';

export class GraphError extends Error {
  constructor({ status, code, subcode, message }) {
    super(message);
    this.status = status;
    this.code = code;
    this.subcode = subcode;
  }
  /**
   * How to treat it:
   *  'transient'  network, timeout, 5xx: try again (after reconciling if publish was called)
   *  'final'      anything else: give the post back to Cadence (rate limit, quota, token, media rejected…)
   */
  get kind() {
    if (this.status === 0 || this.status >= 500) return 'transient';
    if (this.code === 1 || this.code === 2) return 'transient'; // Meta's "unknown"/"service" errors
    return 'final';
  }
}

// IG_GRAPH_HOST is only for tests (a fake Graph server).
const host = () => process.env.IG_GRAPH_HOST || (accessToken().startsWith('EAA') ? 'https://graph.facebook.com' : 'https://graph.instagram.com');

async function call(method, path, params = {}) {
  const url = new URL(`${host()}/${config.ig.graphVersion}/${path}`);
  const body = new URLSearchParams();
  const target = method === 'GET' ? url.searchParams : body;
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') target.set(k, String(v));
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${accessToken()}`, ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body: method === 'POST' ? body : undefined,
    signal: AbortSignal.timeout(30_000),
  }).catch((e) => {
    throw new GraphError({ status: 0, message: `network: ${e.message}` });
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    const e = json.error ?? {};
    throw new GraphError({ status: res.status, code: e.code, subcode: e.error_subcode, message: e.error_user_msg ?? e.message ?? res.statusText });
  }
  return json;
}

const me = () => config.ig.userId;

export const ig = {
  imageContainer: ({ imageUrl, caption, altText, carouselItem }) =>
    call('POST', `${me()}/media`, { image_url: imageUrl, caption: carouselItem ? undefined : caption, alt_text: altText?.slice(0, 1000), is_carousel_item: carouselItem ? true : undefined }),
  carouselContainer: ({ children, caption }) => call('POST', `${me()}/media`, { media_type: 'CAROUSEL', children: children.join(','), caption }),
  reelContainer: ({ videoUrl, coverUrl, caption }) => call('POST', `${me()}/media`, { media_type: 'REELS', video_url: videoUrl, cover_url: coverUrl, caption, share_to_feed: true }),
  containerStatus: async (id) => {
    const r = await call('GET', id, { fields: 'status_code,status' });
    return { status: r.status_code, message: r.status };
  },
  publish: (containerId) => call('POST', `${me()}/media_publish`, { creation_id: containerId }),
  media: (id) => call('GET', id, { fields: 'id,permalink,timestamp' }),
  recentMedia: async (limit = 15) => (await call('GET', `${me()}/media`, { fields: 'id,permalink,timestamp,caption', limit })).data ?? [],
  profile: () => call('GET', me(), { fields: 'id,username' }),
};
