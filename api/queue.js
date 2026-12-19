const { Redis } = require('@upstash/redis');

// The Upstash Marketplace integration sets KV_REST_API_* (Vercel-style) and/or
// UPSTASH_REDIS_REST_* env vars. Support whichever pair is present.
const redis = new Redis({
  url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
});

const QUEUE_KEY = 'karaoke:queue';
const DELETED_KEY = 'karaoke:deleted';
const SESSION_KEY = 'karaoke:session';   // the session running right now, or null
const HISTORY_KEY = 'karaoke:history';   // lightweight summaries of past sessions
const ARCHIVE_KEY = 'karaoke:archive:';  // + session id -> that session's full songs

const DELETED_MAX = 100; // keep the most recent N deletions for recovery
const HISTORY_MAX = 30;  // keep the most recent N finished sessions

async function readList(key) {
  try {
    const list = await redis.get(key);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

async function readObj(key) {
  try {
    const obj = await redis.get(key);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch (e) {
    return null;
  }
}

async function write(key, value) {
  await redis.set(key, value);
}

// ---------------------------------------------------------------------------
// One-time cleanup: the app briefly ran a multi-session version (Dec 17–18,
// 2026) that stored data under different keys. If that data is still around,
// move it back into the one-session keys above and delete the leftovers.
// Safe to leave in place: once 'karaoke:v2' is gone it does nothing.
// ---------------------------------------------------------------------------
let multiChecked = false;
async function restoreFromMultiSession() {
  if (multiChecked) return;
  if (!(await redis.exists('karaoke:v2'))) { multiChecked = true; return; }
  const lock = await redis.set('karaoke:v2:undo', 1, { nx: true, ex: 60 });
  if (!lock) return; // another request is doing it right now

  const songsKey = (c) => 'karaoke:s:' + c + ':songs';
  const queueKey = (c) => 'karaoke:s:' + c + ':queue';
  const binKey = (c) => 'karaoke:s:' + c + ':bin';

  async function songsOf(code) {
    const [ids, binIds, all] = await Promise.all([
      redis.zrange(queueKey(code), 0, -1),
      redis.zrange(binKey(code), 0, -1, { rev: true }),
      redis.hgetall(songsKey(code)),
    ]);
    const songs = all || {};
    const pick = (id) => songs[String(id)];
    return { queue: ids.map(pick).filter(Boolean), deleted: binIds.map(pick).filter(Boolean) };
  }

  const liveMap = (await redis.hgetall('karaoke:live')) || {};
  const live = Object.keys(liveMap).map((k) => liveMap[k])
    .filter((s) => s && typeof s === 'object')
    .sort((a, b) => b.startedAt - a.startedAt); // newest first

  // Past sessions, newest first.
  const [pastIds, pastInfo] = await Promise.all([
    redis.zrange('karaoke:past', 0, -1, { rev: true }),
    redis.hgetall('karaoke:pastinfo'),
  ]);
  const info = pastInfo || {};
  let history = pastIds.map((id) => info[String(id)]).filter(Boolean);

  // Only one session can run here: keep the newest live one running and
  // close any others into Past sessions, archived like a normal "End session".
  const keep = live[0] || null;
  for (const s of live.slice(1)) {
    const { queue, deleted } = await songsOf(s.id);
    const finished = Object.assign({}, s, { endedAt: Date.now() });
    const songs = queue.concat(deleted.map((x) => Object.assign({}, x, { deleted: true })));
    await write(ARCHIVE_KEY + finished.id, { session: finished, songs: songs });
    history.unshift(summarize(finished, songs));
  }
  history = history.slice(0, HISTORY_MAX);

  if (keep) {
    const { queue, deleted } = await songsOf(keep.id);
    await write(QUEUE_KEY, queue);
    await write(DELETED_KEY, deleted.slice(0, DELETED_MAX));
    await write(SESSION_KEY, { id: keep.id, name: keep.name, startedAt: keep.startedAt });
  }
  await write(HISTORY_KEY, history);

  const leftovers = ['karaoke:live', 'karaoke:past', 'karaoke:pastinfo', 'karaoke:v2', 'karaoke:v2:lock'];
  for (const s of live) leftovers.push(songsKey(s.id), queueKey(s.id), binKey(s.id));
  await redis.del(...leftovers);
  multiChecked = true;
}

function body(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch (e) { resolve({}); }
    });
  });
}

function clean(s, max) {
  return String(s == null ? '' : s).trim().slice(0, max || 120);
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function defaultSessionName(when) {
  const d = new Date(when);
  const month = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()];
  return 'Karaoke Night — ' + month + ' ' + d.getDate();
}

// A finished session keeps a small summary in the history list; its songs live
// under their own key so the host console's polling stays cheap.
function summarize(session, songs) {
  const kept = songs.filter((x) => !x.deleted);
  return {
    id: session.id,
    name: session.name,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    total: kept.length,
    sung: kept.filter((x) => x.done).length,
    removed: songs.length - kept.length,
  };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  if (!(process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL)) {
    res.status(500).json({ error: 'storage not configured' });
    return;
  }

  await restoreFromMultiSession();

  let queue = await readList(QUEUE_KEY);
  let deleted = await readList(DELETED_KEY);
  let history = await readList(HISTORY_KEY);
  let session = await readObj(SESSION_KEY);

  // Songs that predate the sessions feature (or any stray leftovers) get
  // adopted into a session, so nothing is ever stranded outside one.
  if (!session && (queue.length || deleted.length)) {
    session = { id: newId(), name: defaultSessionName(Date.now()), startedAt: Date.now() };
    await write(SESSION_KEY, session);
  }

  const send = (status) =>
    res.status(status || 200).json({ session, queue, deleted, history });

  // Roll the running session into the archive and leave a clean slate behind.
  async function endSession() {
    if (!session) return;
    const finished = Object.assign({}, session, { endedAt: Date.now() });
    const songs = queue
      .map((x) => Object.assign({}, x))
      .concat(deleted.map((x) => Object.assign({}, x, { deleted: true })));

    await write(ARCHIVE_KEY + finished.id, { session: finished, songs: songs });
    history = [summarize(finished, songs)].concat(history).slice(0, HISTORY_MAX);

    queue = [];
    deleted = [];
    session = null;
    await write(HISTORY_KEY, history);
    await write(QUEUE_KEY, queue);
    await write(DELETED_KEY, deleted);
    await write(SESSION_KEY, null);
  }

  if (req.method === 'GET') {
    const params = new URL(req.url, 'http://x').searchParams;

    // ?archive=<id> replays one finished session's full song list.
    const archiveId = params.get('archive');
    if (archiveId) {
      const archive = await readObj(ARCHIVE_KEY + archiveId);
      if (!archive) { res.status(404).json({ error: 'session not found' }); return; }
      res.status(200).json(archive);
      return;
    }

    // ?state=1 is the guest page's cheap poll: is a session running, and how
    // long is the line? No need to ship every song to every phone.
    if (params.get('state')) {
      res.status(200).json({
        session: session,
        waiting: queue.filter((x) => !x.done).length,
        total: queue.length,
      });
      return;
    }

    send();
    return;
  }

  if (req.method === 'POST') {
    const b = await body(req);
    if (!session) { res.status(409).json({ error: 'no active session' }); return; }
    const singer = clean(b.singer, 60);
    const song = clean(b.song, 120);
    const artist = clean(b.artist, 80);
    if (!singer || !song) { res.status(400).json({ error: 'singer and song required' }); return; }
    queue.push({
      id: newId(),
      sessionId: session.id,
      singer, song, artist, done: false
    });
    await write(QUEUE_KEY, queue);
    send();
    return;
  }

  if (req.method === 'PATCH') {
    const b = await body(req);

    if (b.action === 'startSession') {
      // Starting while one is already running archives the old one first.
      await endSession();
      const startedAt = Date.now();
      session = {
        id: newId(),
        name: clean(b.name, 80) || defaultSessionName(startedAt),
        startedAt: startedAt,
      };
      await write(SESSION_KEY, session);
      send();
      return;
    }

    if (b.action === 'endSession') {
      await endSession();
      send();
      return;
    }

    if (b.action === 'renameSession') {
      if (!session) { send(409); return; }
      session = Object.assign({}, session, {
        name: clean(b.name, 80) || defaultSessionName(session.startedAt),
      });
      await write(SESSION_KEY, session);
      send();
      return;
    }

    if (b.action === 'reorder' && Array.isArray(b.order)) {
      const map = {};
      queue.forEach((x) => (map[x.id] = x));
      const next = b.order.map((id) => map[id]).filter(Boolean);
      queue.forEach((x) => { if (!b.order.includes(x.id)) next.push(x); });
      queue = next;
      await write(QUEUE_KEY, queue);
      send();
      return;
    }

    if (b.action === 'restore') {
      const idx = deleted.findIndex((x) => x.id === b.id);
      if (idx !== -1) {
        const item = deleted.splice(idx, 1)[0];
        delete item.deletedAt;
        queue.push(item);
        await write(QUEUE_KEY, queue);
        await write(DELETED_KEY, deleted);
      }
      send();
      return;
    }

    const item = queue.find((x) => x.id === b.id);
    if (!item) { send(404); return; }
    if (typeof b.done === 'boolean') item.done = b.done;
    if (b.singer != null) item.singer = clean(b.singer, 60);
    if (b.song != null) item.song = clean(b.song, 120);
    if (b.artist != null) item.artist = clean(b.artist, 80);
    await write(QUEUE_KEY, queue);
    send();
    return;
  }

  if (req.method === 'DELETE') {
    const b = await body(req);

    // Permanently drop one finished session and everything it held.
    if (b.action === 'purgeSession' && b.id) {
      history = history.filter((x) => x.id !== b.id);
      await write(HISTORY_KEY, history);
      try { await redis.del(ARCHIVE_KEY + b.id); } catch (e) { /* already gone */ }
      send();
      return;
    }

    // Permanently empty the recently-deleted bin.
    if (b.action === 'purgeAll') {
      deleted = [];
      await write(DELETED_KEY, deleted);
      send();
      return;
    }

    // Permanently remove a single entry from the recently-deleted bin.
    if (b.action === 'purge' && b.id) {
      deleted = deleted.filter((x) => x.id !== b.id);
      await write(DELETED_KEY, deleted);
      send();
      return;
    }

    // Clear the whole queue — but keep everything recoverable in the bin.
    if (b.all === true) {
      const stamped = queue.map((x) => Object.assign({}, x, { deletedAt: Date.now() }));
      deleted = stamped.reverse().concat(deleted).slice(0, DELETED_MAX);
      queue = [];
      await write(QUEUE_KEY, queue);
      await write(DELETED_KEY, deleted);
      send();
      return;
    }

    // Soft-delete a single entry: move it from the queue into the bin.
    const idx = queue.findIndex((x) => x.id === b.id);
    if (idx !== -1) {
      const item = Object.assign({}, queue.splice(idx, 1)[0], { deletedAt: Date.now() });
      deleted.unshift(item);
      deleted = deleted.slice(0, DELETED_MAX);
      await write(QUEUE_KEY, queue);
      await write(DELETED_KEY, deleted);
    }
    send();
    return;
  }

  res.status(405).json({ error: 'method not allowed' });
};
