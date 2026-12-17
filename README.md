# Karaoke Night — shared song request app

A live, shared karaoke queue. Guests scan a QR code, add songs, and the host
manages everything from a control panel. The queue is shared across all phones.

## Pages
- `/`      → guest song request page (this is what the QR code points to)
- `/host`  → host console: start/end sessions; in a session: add, edit, remove, reorder,
             mark sung, clear

## Sessions
Each karaoke night is a **session**, started and ended from the host console.
You can run **several sessions at once** (different rooms, venues or parties);
each one has its own queue, its own guest link and its own QR code.

- `/host` lists every live session and your past sessions. **Start session**
  creates a new one and opens its console at `/host?s=CODE`.
- Every session gets a 5-character code. Guests join it at `/?s=CODE`; the
  session console shows that link, a QR code (`/api/qr?s=CODE`) and a
  **Print sign** button for a printable QR sign.
- The plain guest URL (`/`, used by the printed table cards) still works: with
  one session running it joins that one; with several it asks the guest to
  pick. For cards tied to one session, run
  `node scripts/make-table-cards.js https://YOUR-APP.vercel.app/?s=CODE`.
- **End session** archives that night — every song, including ones marked sung
  or deleted — and leaves other running sessions alone.
- Past sessions are listed on `/host`. Expand one to see its full set list, or
  delete it permanently. The most recent 30 are kept.
- Each change touches one song with a single Redis command, so guests adding
  songs at the same moment never overwrite each other.

Sessions are named (defaults to `Karaoke Night — Sep 4`) and can be renamed
live with the ✎ button.

## Deploy to Vercel (~2 min, free)

### Easiest: drag-and-drop
1. Go to https://vercel.com/new
2. Drag this whole folder into the import box (or connect a Git repo)
3. Click Deploy. No settings to change.
4. You'll get a URL like https://your-app.vercel.app

### Or via CLI
    npm i -g vercel
    vercel login
    vercel deploy --prod

## After deploying
- Guest URL:  https://YOUR-APP.vercel.app
- Host URL:   https://YOUR-APP.vercel.app/host
- Make a QR code for the guest URL at any free QR generator and print it.

## Storage (durable — Upstash Redis)
The queue is stored in an Upstash Redis store, so it's shared across all phones
and survives redeploys/idle. One-time setup:

1. In the Vercel dashboard for this project, go to **Storage → Create Database
   → Upstash (Redis)** (Marketplace) and connect it to the project. The free
   tier is plenty for an event.
2. Connecting it automatically adds the env vars the app reads:
   `KV_REST_API_URL` + `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_URL` +
   `UPSTASH_REDIS_REST_TOKEN`).
3. Redeploy (or `vercel deploy --prod`) so the function picks up the vars.

For local dev, run `vercel env pull .env.local` to pull those vars, then
`vercel dev`.

Redis keys:

| Key                      | Holds                                              |
| ------------------------ | -------------------------------------------------- |
| `karaoke:live`           | hash of the sessions running right now, by code    |
| `karaoke:s:<code>:songs` | one session's songs, by song id                    |
| `karaoke:s:<code>:queue` | sorted set: that session's queue order             |
| `karaoke:s:<code>:bin`   | sorted set: its recently-deleted songs (last 100)  |
| `karaoke:past`           | sorted set of finished sessions, by end time       |
| `karaoke:pastinfo`       | summaries of finished sessions                     |
| `karaoke:archive:<id>`   | one finished session's full song list              |

Data from the single-session version (`karaoke:queue`, `karaoke:deleted`,
`karaoke:session`, `karaoke:history`) is moved into these keys automatically
the first time the new version runs.
