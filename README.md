# Karaoke Night — shared song request app

A live, shared karaoke queue. Guests scan a QR code, add songs, and the host
manages everything from a control panel. The queue is shared across all phones.

## Pages
- `/`      → guest song request page (this is what the QR code points to)
- `/host`  → host console: start/end the session, add, edit, remove, reorder,
             mark sung, clear

## Sessions
Each karaoke night is a **session**, started and ended from the host console —
no more clearing the queue by hand between events.

- **Start session** opens the queue. Until you do, the guest page shows a
  "no session running" screen and the API refuses new songs, so nobody can
  add to a queue you haven't opened.
- **End session** archives the whole night — every song, including ones you
  marked sung or deleted — and leaves the queue empty for next time.
- Past sessions are listed on the host console. Expand one to see its full set
  list, or delete it permanently. The most recent 30 are kept.
- Starting a session while one is running archives the old one first, so you
  can never lose a night by mis-clicking.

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

| Key                    | Holds                                             |
| ---------------------- | ------------------------------------------------- |
| `karaoke:queue`        | the live queue                                     |
| `karaoke:deleted`      | recently-deleted songs, restorable                 |
| `karaoke:session`      | the session running right now, or `null`           |
| `karaoke:history`      | summaries of finished sessions (newest first)      |
| `karaoke:archive:<id>` | one finished session's full song list              |
