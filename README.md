# Cadence twin

An always-on publisher for Cadence. Cadence runs on the laptop and keeps doing all of its own scheduling. This small Node app runs on a server and does the posting, so posts also go out while the laptop is asleep or off. When the twin isn't reachable, Cadence posts by itself, as it always has.

It holds only:
- the Instagram token, in `DATA_DIR/token.json`. Cadence sends its current token with every sync, and Cadence is the only one that refreshes it. `IG_ACCESS_TOKEN` is optional and only matters before the first sync.
- the Cloudflare R2 keys (the same bucket Instagram already fetches Cadence's media from),
- the schedule, in `DATA_DIR/schedule.csv`,
- Cadence's trending-songs list, in `DATA_DIR/songs.json` (see [Trending songs](#trending-songs)).

There's no database, Redis or AI.

## Who posts

| Situation | What happens |
|---|---|
| Laptop on, twin up | At a post's time, Cadence runs its usual checks: burst guard, dialogue cap, phone handoff and so on. It then hands the post to the twin, which posts it straight away. The post shows as Publishing in Cadence, so the burst guard counts it, until the result arrives with the next sync. |
| Laptop on, twin down | Cadence checks Instagram for the post, then posts it itself, exactly as without the twin. |
| The twin doesn't answer within 10 s | Cadence doesn't post. It asks again on the job's next attempt (30 s later). If there's still no answer, it checks Instagram and posts it itself. |
| The twin tried and failed | Cadence posts it itself. |
| Laptop off | Nobody hands the post over. The twin waits until Cadence has been silent for `OFFLINE_SILENCE_MIN` (5) minutes and the post is `OFFLINE_WAIT_MIN` (3) minutes past its time. It then checks Instagram for a post with the same caption and posts it only if there isn't one. While Cadence is syncing, the twin never posts on its own, because Cadence may have deferred or held the post. |
| The twin was down at the time, more than 30 min ago | The twin doesn't post it (`MISSED`). Cadence handles it as it always does. |
| A handed-over post has no result after 20 min | Cadence asks the twin again. If the twin is gone and the post isn't on Instagram, Cadence posts it itself. |

```
Cadence (laptop)                                   Twin (server)
  every 2 min + when a post enters/leaves Scheduled
  POST /sync  { posts: [...], accessToken }    ──▶  merges into schedule.csv
                                               ◀──  { missingMedia, results }
  at a post's time, after its own checks:
  POST /handoff  { post }       (10 s limit)   ──▶  takes it → posts it now
                                               ◀──  { status }
  down / failed → checks Instagram, posts itself
```

## Never posting twice

- **Status replaces the time.** Once a row is publishing or published, a sync never changes it.
- **Before every retry and after every restart**, a row is checked against Instagram: by container status, then by a recent post with the same caption.
- **Laptop-off posts check Instagram first.** Cadence may have posted the post itself while it couldn't reach the twin.
- **Unclear publishes aren't guessed.** If Instagram gives no clear answer to `media_publish`, the row stays `PUBLISHING` and is checked again. If it still can't be confirmed, it becomes `UNCONFIRMED`. Cadence then puts the post in Dead letter with a "may or may not have gone out" notice, and you press Retry if it isn't on Instagram.
- **The handoff is small and makes no outside calls** (no R2 or Instagram), so its answer is immediate. If it doesn't come in time, Cadence asks again rather than posting. The asking-again answers "already posting" or "posted".
- **One narrow window remains.** The twin takes a post, its answer never arrives twice in a row, and Cadence's Instagram check runs before the twin's post is live. Cadence would then post it as well.

## Run it

```powershell
npm install
copy .env.example .env   # then fill it in
npm start
```

Requires Node 22.9+. `npm test` runs the end-to-end tests against a fake Instagram and a fake R2.

### Docker

```powershell
copy .env.example .env   # fill it in
docker compose up -d --build
```

`docker-compose.yml` keeps `/data` on a named volume (`twin-data`) and restarts the container automatically. It publishes port 8080 on 127.0.0.1 only, for a reverse proxy with HTTPS on the same server. The image has a health check on `/health`. Without compose:

```powershell
docker build -t cadence-twin .
docker run -d --name twin --restart unless-stopped --env-file .env -p 127.0.0.1:8080:8080 -v twin-data:/data cadence-twin
```

`IG_USER_ID` is the Instagram user id Cadence stores for the account (`Account.igUserId`).

### Deploying

Any host that runs Docker or Node works: a small VPS, Fly.io, Railway, Render and so on. Three requirements:

1. **A persistent disk for `DATA_DIR`** (`/data` in Docker). If `schedule.csv` is lost after a post went out, the twin forgets it posted it.
2. **HTTPS.** Cadence sends the shared secret and the Instagram token with every sync, and refuses a non-https `TWIN_URL` (except localhost). Put Caddy, nginx or the host's TLS in front of port 8080.
3. **One instance only.** The schedule file isn't shared between processes.

#### Railway

1. Deploy from this repo; Railway builds the `Dockerfile`.
2. Right-click the service → **Attach volume**, mount path `/data`.
3. Under **Variables**, add everything from `.env.example` (`API_KEY`, `IG_USER_ID`, the `R2_*` settings, `VIEW_USER`, `VIEW_PASS`), plus `RAILWAY_RUN_UID=0`. Railway mounts volumes as root and the image runs as the `node` user, so without it the twin can't write `schedule.csv`. Leave `PORT` and `DATA_DIR` alone: Railway sets `PORT`, and the image sets `DATA_DIR=/data`.
4. **Settings → Networking → Generate domain** gives the HTTPS address to put in Cadence's `TWIN_URL`. Optionally set the health check path to `/health` (Railway ignores the Dockerfile's `HEALTHCHECK`).
5. Keep the service at one replica.

### Turning it on in Cadence

In Cadence's `.env`:

```
TWIN_URL=https://your-twin.example.com
TWIN_API_KEY=<the twin's API_KEY>
```

Then restart the worker. Turning it off is the reverse: remove the lines and restart. Then also stop the twin, otherwise it treats every post as "laptop off" (no more syncs) and posts it a few minutes after its time.

### Endpoints

| | | |
|---|---|---|
| `GET /health` | no auth | `{ ok, hasToken, pending, nextAt, lastSyncAt, songs }` |
| `POST /sync` | Bearer `API_KEY` | snapshot in (with `accessToken`); results out |
| `GET /view` | login screen (`VIEW_USER` / `VIEW_PASS`) | page of the planned reels, played from R2 (`?all=1`: every post) |
| `POST /handoff` | Bearer `API_KEY` | one post, "post it now"; answers `PENDING` (taken), `PUBLISHING`, `PUBLISHED`, `UNCONFIRMED` or `FAILED` |
| `PUT /media?key=…` | Bearer `API_KEY` | raw JPEG/PNG/WebP/MP4, only for keys of a pending post |
| `PUT /songs` | Bearer `API_KEY` | `{ igUserId, songs, research }`: Cadence's trending-songs list, replaces the one held |
| `GET /view/songs` | login screen | the trending songs, each with its sample Reel |
| `GET /schedule` | Bearer `API_KEY` | every row, plus the token's kind and when it last changed (never the token) |

### The CSV

`postId, kind, scheduledAt, caption, altText, mediaKeys, coverKey, status, handedAt, attempts, nextAttemptAt, containerId, containerAt, mediaId, permalink, publishedAt, lastError, syncedAt, updatedAt`

| Status | Meaning |
|---|---|
| `PENDING` | waiting |
| `PUBLISHING` | being posted |
| `PUBLISHED` | posted |
| `FAILED` | Cadence posts it itself |
| (`handedAt` set) | Cadence handed it over: posted right away, never cancelled by a sync |
| `MISSED` | too late |
| `CANCELLED` | no longer scheduled in Cadence |
| `UNCONFIRMED` | may be live; you check |

Every field is quoted, so multi-line captions with commas and emoji are fine. `mediaKeys` holds R2 keys separated by `|`. Finished rows are dropped after `KEEP_DAYS` (30).

**Stop the twin before editing the file by hand.** It keeps the schedule in memory and rewrites the file on every change.

## Limits

- **One Instagram account per twin** (`IG_USER_ID`). A sync for any other account gets a 409, and Cadence posts that account itself.
- **Late changes.** A caption edit or phone handoff that doesn't change the post's state reaches the twin on the next 2-minute sync. This matters only when the laptop is off, because otherwise Cadence hands each post over at its time with the latest version.
- **Laptop-off posts skip Cadence's checks.** The burst guard, quota reserve and dialogue cap run in Cadence's publish step. When the laptop is off, the twin posts at the times Cadence picked, which Smart distribute and Smart Hold already chose with those rules.

## Viewing the planned reels

Set `VIEW_USER` and `VIEW_PASS` (12+ characters) in `.env`, restart the twin, then open `https://<your twin>/` and sign in on the login screen. You stay signed in on that browser for 7 days (an httpOnly cookie) or until you press **Sign out**. Changing `VIEW_USER`, `VIEW_PASS` or `API_KEY` signs everyone out, and 8 wrong passwords from one address lock it out for 15 minutes. Without the two settings the UI is off: the login screen says so, nobody can sign in, and publishing is unaffected.

The page lists the reels waiting to go out, plays each one from R2, and shows the last 7 days below. **All posts** also shows image and carousel posts. Lists over 10 entries come in pages (10, 20 or 50 rows, or **View all**), as in Cadence. **Calendar** shows a month at a time in your own time zone; click a post to play it.

**Publish now** (on a waiting post, in the list or the calendar) has the twin post it at once, before its time and without the usual 60 seconds between posts. Cadence records it as published by the twin on its next sync, so it isn't posted again at its time. If Instagram refuses it, the post stays on the schedule at its original time and the card shows why.

## Trending songs

Cadence's **R&D → Trending songs** list (Malayalam songs and BGMs popular on Reels, found by Claude or marked by you) is pushed here with `PUT /songs`: on the next tick after the list changes, at each of the four daily syncs, and when you press **Sync** on that page in Cadence. Each push replaces the whole list, which is kept in `DATA_DIR/songs.json` across restarts. A push isn't a schedule sync, so it never changes a post and doesn't count as Cadence being on.

Sign in and open **Songs** in the top bar (`/view/songs`). Each song has its sample Reel, a search on Instagram and the page Claude found it on. Use it for a post sent to the phone when the laptop is off: add the song from Instagram's music library. Only instagram.com Reel, post and audio links are kept as samples, and only web links as sources.
