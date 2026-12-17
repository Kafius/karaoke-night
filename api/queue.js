const { Redis } = require('@upstash/redis');

// The Upstash Marketplace integration sets KV_REST_API_* (Vercel-style) and/or
// UPSTASH_REDIS_REST_* env vars. Support whichever pair is present.
const redis = new Redis({
  url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
});

// ---------------------------------------------------------------------------
// Storage layout. Any number of sessions can be live at once; each one has its
// own keys, and every change touches a single song with an atomic Redis command,
// so two guests adding songs at the same moment can never overwrite each other.
//
//   karaoke:live                hash  code -> session {id, name, startedAt}
//   karaoke:s:<code>:songs      hash  song id -> song
//   karaoke:s:<code>:queue      zset  song id, scored by position in the queue
//   karaoke:s:<code>:bin        zset  song id, scored by when it was deleted
//   karaoke:past                zset  finished session id, scored by endedAt
//   karaoke:pastinfo            hash  finished session id -> summary
//   karaoke:archive:<id>        one finished session's full song list
// ---------------------------------------------------------------------------
const LIVE = 'karaoke:live';
const PAST = 'karaoke:past';
const PAST_INFO = 'karaoke:pastinfo';
const ARCHIVE = 'karaoke:archive:';
const songsKey = (code) => 'karaoke:s:' + code + ':songs';
const queueKey = (code) => 'karaoke:s:' + code + ':queue';
const binKey = (code) => 'karaoke:s:' + code + ':bin';

// Keys from the one-session version, moved over once by migrate().
const OLD = {
  queue: 'karaoke:queue',
  deleted: 'karaoke:deleted',
  session: 'karaoke:session',
  history: 'karaoke:history',
};
const MIGRATED = 'karaoke:v2';

const DELETED_MAX = 100; // keep the most recent N deletions per session
const HISTORY_MAX = 30;  // keep the most recent N finished sessions

// Guest codes: short, no look-alike characters (0/O, 1/I/L).
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LEN = 5;

function clean(s, max) {
  return String(s == null ? '' : s).trim().slice(0, max || 120);
}

function cleanCode(s) {
  return String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function randomCode() {
  let c = '';
  while (c.length < CODE_LEN) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  // Always include a letter so the code is never read back as a number.
  return /[A-Z]/.test(c) ? c : randomCode();
}

async function newCode() {
  for (let i = 0; i < 20; i++) {
    const c = randomCode();
    const [live, past, archived] = await Promise.all([
      redis.hexists(LIVE, c),
      redis.zscore(PAST, c),
      redis.exists(ARCHIVE + c),
    ]);
    if (!live && past == null && !archived) return c;
  }
  throw new Error('could not pick a free session code');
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

function body(req) {
  try {
    if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  } catch (e) { return Promise.resolve({}); } // Vercel's parser throws on bad JSON
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch (e) { resolve({}); }
    });
  });
}

// ----------------------------------------------------------------- reading --

async function liveSessions() {
  const all = (await redis.hgetall(LIVE)) || {};
  return Object.keys(all)
    .map((k) => all[k])
    .filter((s) => s && typeof s === 'object')
    .sort((a, b) => a.startedAt - b.startedAt);
}

async function getLive(code) {
  if (!code) return null;
  const s = await redis.hget(LIVE, code);
  return s && typeof s === 'object' ? s : null;
}

async function loadSongs(code) {
  const [ids, binIds, all] = await Promise.all([
    redis.zrange(queueKey(code), 0, -1),
    redis.zrange(binKey(code), 0, -1, { rev: true }),
    redis.hgetall(songsKey(code)),
  ]);
  const songs = all || {};
  const pick = (id) => songs[String(id)];
  return {
    queue: ids.map(pick).filter(Boolean),
    deleted: binIds.map(pick).filter(Boolean),
  };
}

async function loadHistory() {
  const [ids, info] = await Promise.all([
    redis.zrange(PAST, 0, -1, { rev: true }),
    redis.hgetall(PAST_INFO),
  ]);
  const all = info || {};
  return ids.map((id) => all[String(id)]).filter(Boolean);
}

function counts(queue) {
  const waiting = queue.filter((x) => !x.done).length;
  return { total: queue.length, waiting: waiting, sung: queue.length - waiting };
}

// ----------------------------------------------------------------- writing --

async function startSession(name) {
  const code = await newCode();
  const startedAt = Date.now();
  const session = { id: code, name: clean(name, 80) || defaultSessionName(startedAt), startedAt: startedAt };
  await redis.hset(LIVE, { [code]: session });
  return session;
}

// Roll a live session into the archive and remove its working keys.
async function endSession(code) {
  const session = await getLive(code);
  if (!session) return null;
  // Take it off the live list first, so no new songs can land while we archive.
  await redis.hdel(LIVE, code);

  const { queue, deleted } = await loadSongs(code);
  const finished = Object.assign({}, session, { endedAt: Date.now() });
  const songs = queue
    .map((x) => Object.assign({}, x))
    .concat(deleted.map((x) => Object.assign({}, x, { deleted: true })));

  await redis.set(ARCHIVE + finished.id, { session: finished, songs: songs });
  await redis.hset(PAST_INFO, { [finished.id]: summarize(finished, songs) });
  await redis.zadd(PAST, { score: finished.endedAt, member: finished.id });
  await redis.del(songsKey(code), queueKey(code), binKey(code));
  await trimHistory();
  return finished;
}

async function trimHistory() {
  const n = await redis.zcard(PAST);
  if (n <= HISTORY_MAX) return;
  const old = (await redis.zrange(PAST, 0, n - HISTORY_MAX - 1)).map(String);
  if (!old.length) return;
  await redis.zrem(PAST, ...old);
  await redis.hdel(PAST_INFO, ...old);
  await redis.del(...old.map((id) => ARCHIVE + id));
}

async function trimBin(code) {
  const n = await redis.zcard(binKey(code));
  if (n <= DELETED_MAX) return;
  const old = (await redis.zrange(binKey(code), 0, n - DELETED_MAX - 1)).map(String);
  if (!old.length) return;
  await redis.zrem(binKey(code), ...old);
  await redis.hdel(songsKey(code), ...old);
}

async function addSong(code, b) {
  const singer = clean(b.singer, 60);
  const song = clean(b.song, 120);
  const artist = clean(b.artist, 80);
  if (!singer || !song) return { error: 'singer and song required', status: 400 };
  const item = { id: newId(), sessionId: code, singer, song, artist, done: false };
  await redis.hset(songsKey(code), { [item.id]: item });
  // Scored by time, so new songs always go to the end of the line, even
  // after the host has reordered things.
  await redis.zadd(queueKey(code), { score: Date.now(), member: item.id });
  return { item };
}

async function softDelete(code, ids, now) {
  const all = (await redis.hgetall(songsKey(code))) || {};
  for (let i = 0; i < ids.length; i++) {
    const id = String(ids[i]);
    const removed = await redis.zrem(queueKey(code), id);
    const item = all[id];
    if (!removed || !item) continue;
    const at = now + i; // later queue positions count as deleted later
    await redis.hset(songsKey(code), { [id]: Object.assign({}, item, { deletedAt: at }) });
    await redis.zadd(binKey(code), { score: at, member: id });
  }
  await trimBin(code);
}

// --------------------------------------------------------------- migration --

// Move data from the one-session version into the new layout, once.
let migrated = false;
async function migrate() {
  if (migrated) return;
  if (await redis.get(MIGRATED)) { migrated = true; return; }
  const lock = await redis.set(MIGRATED + ':lock', 1, { nx: true, ex: 60 });
  if (!lock) return; // another request is migrating right now

  const [oldSession, oldQueue, oldDeleted, oldHistory] = await Promise.all([
    redis.get(OLD.session),
    redis.get(OLD.queue),
    redis.get(OLD.deleted),
    redis.get(OLD.history),
  ]);
  const queue = Array.isArray(oldQueue) ? oldQueue : [];
  const deleted = Array.isArray(oldDeleted) ? oldDeleted : [];
  const history = Array.isArray(oldHistory) ? oldHistory : [];
  const sess = oldSession && typeof oldSession === 'object' ? oldSession : null;

  if (sess || queue.length || deleted.length) {
    const code = await newCode();
    const startedAt = (sess && sess.startedAt) || Date.now();
    const session = {
      id: code,
      name: (sess && sess.name) || defaultSessionName(startedAt),
      startedAt: startedAt,
    };
    const now = Date.now();
    for (let i = 0; i < queue.length; i++) {
      const x = Object.assign({}, queue[i], { id: String(queue[i].id || newId()), sessionId: code });
      await redis.hset(songsKey(code), { [x.id]: x });
      await redis.zadd(queueKey(code), { score: i, member: x.id });
    }
    for (let i = 0; i < deleted.length; i++) {
      const x = Object.assign({}, deleted[i], { id: String(deleted[i].id || newId()), sessionId: code });
      await redis.hset(songsKey(code), { [x.id]: x });
      await redis.zadd(binKey(code), { score: x.deletedAt || now - i, member: x.id });
    }
    await redis.hset(LIVE, { [code]: session });
  }

  for (const h of history) {
    if (!h || !h.id) continue;
    await redis.hset(PAST_INFO, { [h.id]: h });
    await redis.zadd(PAST, { score: h.endedAt || h.startedAt || 0, member: String(h.id) });
  }

  await redis.del(OLD.session, OLD.queue, OLD.deleted, OLD.history);
  await redis.set(MIGRATED, 1);
  migrated = true;
}

// ----------------------------------------------------------------- handler --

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

  try {
    await migrate();
    await handle(req, res);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'server error' });
  }
};

async function handle(req, res) {
  const params = new URL(req.url, 'http://x').searchParams;
  const b = req.method === 'GET' ? {} : await body(req);
  let code = cleanCode(b.s || params.get('s'));

  // One session's full state, as the host console shows it.
  async function sendSession(status, extra) {
    const session = await getLive(code);
    const songs = session ? await loadSongs(code) : { queue: [], deleted: [] };
    res.status(status || 200).json(Object.assign({ session, queue: songs.queue, deleted: songs.deleted }, extra || {}));
  }

  if (req.method === 'GET') {
    // ?archive=<id> replays one finished session's full song list.
    const archiveId = params.get('archive');
    if (archiveId) {
      const archive = await redis.get(ARCHIVE + clean(archiveId, 40));
      if (!archive) { res.status(404).json({ error: 'session not found' }); return; }
      res.status(200).json(archive);
      return;
    }

    // ?state=1 is the guest page's cheap poll. With ?s=<code> it reports on that
    // session; without one it lists what's live so the guest can pick.
    if (params.get('state')) {
      const live = await liveSessions();
      // Old guest pages and the printed table cards have no code: when exactly
      // one session is running, that's the one they mean.
      if (!code && live.length === 1) code = live[0].id;
      const session = code ? live.find((s) => s.id === code) || null : null;
      const out = { session: session, liveCount: live.length };
      if (session) {
        const { queue } = await loadSongs(code);
        Object.assign(out, { waiting: counts(queue).waiting, total: queue.length });
      }
      if (!code) {
        out.live = await Promise.all(live.map(async (s) => {
          const { queue } = await loadSongs(s.id);
          return { id: s.id, name: s.name, waiting: counts(queue).waiting };
        }));
      }
      res.status(200).json(out);
      return;
    }

    if (code) { await sendSession(); return; }

    // The host's overview: every live session with its numbers, plus history.
    const live = await liveSessions();
    const withCounts = await Promise.all(live.map(async (s) => {
      const { queue } = await loadSongs(s.id);
      return Object.assign({}, s, counts(queue));
    }));
    res.status(200).json({ live: withCounts, history: await loadHistory() });
    return;
  }

  if (req.method === 'POST') {
    if (!code) {
      // Same fallback as above for guest pages that predate session codes.
      const live = await liveSessions();
      if (live.length === 1) code = live[0].id;
    }
    if (!(await getLive(code))) { res.status(409).json({ error: 'no active session' }); return; }
    const r = await addSong(code, b);
    if (r.error) { res.status(r.status).json({ error: r.error }); return; }
    await sendSession(200, { added: r.item });
    return;
  }

  if (req.method === 'PATCH') {
    if (b.action === 'startSession') {
      code = (await startSession(b.name)).id;
      await sendSession();
      return;
    }

    if (!(await getLive(code))) { res.status(409).json({ error: 'no active session', session: null }); return; }

    if (b.action === 'endSession') {
      const finished = await endSession(code);
      res.status(200).json({ session: null, queue: [], deleted: [], ended: finished });
      return;
    }

    if (b.action === 'renameSession') {
      const s = await getLive(code);
      const renamed = Object.assign({}, s, { name: clean(b.name, 80) || defaultSessionName(s.startedAt) });
      await redis.hset(LIVE, { [code]: renamed });
      await sendSession();
      return;
    }

    if (b.action === 'reorder' && Array.isArray(b.order)) {
      // xx: only songs still in the queue get a new position; anything added
      // since the host's page loaded keeps its place at the end.
      const members = b.order.slice(0, 1000).map((id, i) => ({ score: i, member: String(id) }));
      if (members.length) await redis.zadd(queueKey(code), { xx: true }, ...members);
      await sendSession();
      return;
    }

    if (b.action === 'restore') {
      const id = String(b.id || '');
      const removed = id ? await redis.zrem(binKey(code), id) : 0;
      const item = removed ? await redis.hget(songsKey(code), id) : null;
      if (item) {
        const back = Object.assign({}, item);
        delete back.deletedAt;
        await redis.hset(songsKey(code), { [id]: back });
        await redis.zadd(queueKey(code), { score: Date.now(), member: id });
      }
      await sendSession();
      return;
    }

    const id = String(b.id || '');
    const inQueue = id ? (await redis.zscore(queueKey(code), id)) != null : false;
    const item = inQueue ? await redis.hget(songsKey(code), id) : null;
    if (!item) { await sendSession(404); return; }
    if (typeof b.done === 'boolean') item.done = b.done;
    if (b.singer != null) item.singer = clean(b.singer, 60);
    if (b.song != null) item.song = clean(b.song, 120);
    if (b.artist != null) item.artist = clean(b.artist, 80);
    await redis.hset(songsKey(code), { [id]: item });
    await sendSession();
    return;
  }

  if (req.method === 'DELETE') {
    // Permanently drop one finished session and everything it held.
    if (b.action === 'purgeSession' && b.id) {
      const id = clean(b.id, 40);
      await redis.zrem(PAST, id);
      await redis.hdel(PAST_INFO, id);
      await redis.del(ARCHIVE + id);
      res.status(200).json({ history: await loadHistory() });
      return;
    }

    if (!(await getLive(code))) { res.status(409).json({ error: 'no active session', session: null }); return; }

    // Permanently empty the recently-deleted bin.
    if (b.action === 'purgeAll') {
      const ids = (await redis.zrange(binKey(code), 0, -1)).map(String);
      if (ids.length) {
        await redis.zrem(binKey(code), ...ids);
        await redis.hdel(songsKey(code), ...ids);
      }
      await sendSession();
      return;
    }

    // Permanently remove a single entry from the recently-deleted bin.
    if (b.action === 'purge' && b.id) {
      const id = String(b.id);
      if (await redis.zrem(binKey(code), id)) await redis.hdel(songsKey(code), id);
      await sendSession();
      return;
    }

    // Clear the whole queue — but keep everything recoverable in the bin.
    if (b.all === true) {
      const ids = await redis.zrange(queueKey(code), 0, -1);
      await softDelete(code, ids, Date.now());
      await sendSession();
      return;
    }

    // Soft-delete a single entry: move it from the queue into the bin.
    if (b.id) await softDelete(code, [b.id], Date.now());
    await sendSession();
    return;
  }

  res.status(405).json({ error: 'method not allowed' });
}
