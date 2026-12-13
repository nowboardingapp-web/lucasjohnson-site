// Lane Scores worker: serves the static app (public/) and a small stats API.
//   POST /api/events   tablets send batches of game events (no player names)
//   GET  /api/stats    stats for the owner's dashboard (needs the STATS_PASSWORD secret)
// Storage: Cloudflare D1, bound as env.DB. Until the database is bound, events wait on the tablets.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     received INTEGER NOT NULL,      -- server time (ms)
     ts INTEGER NOT NULL,            -- tablet time (ms)
     venue TEXT NOT NULL,
     device TEXT, lane INTEGER,
     type TEXT NOT NULL,             -- open | game_start | game_end | tourney_create | tourney_end
     game TEXT, gid TEXT,
     players INTEGER, duration INTEGER,
     outcome TEXT,                   -- win | tie | abandoned | demo_end
     ld TEXT, lh INTEGER, wd INTEGER, -- tablet's local date, hour, weekday
     extra TEXT,
     eid TEXT UNIQUE)                -- tablet's id for the event, so a resend is ignored`,
  `CREATE INDEX IF NOT EXISTS ev_venue_ts ON events(venue, ts)`,
  `CREATE INDEX IF NOT EXISTS ev_type ON events(type, gid)`,
  `CREATE TABLE IF NOT EXISTS tournaments (
     id TEXT PRIMARY KEY,
     venue TEXT NOT NULL,
     version INTEGER NOT NULL,
     status TEXT NOT NULL,           -- live | done | ended
     created INTEGER NOT NULL, updated INTEGER NOT NULL,
     data TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS t_venue ON tournaments(venue, status, updated)`,
  `CREATE TABLE IF NOT EXISTS lanes (
     venue TEXT NOT NULL, lane INTEGER NOT NULL,
     status TEXT, seen INTEGER, device TEXT,       -- what the lane's tablet last reported
     timer_end INTEGER, timer_rev INTEGER DEFAULT 0, timer_by TEXT,
     PRIMARY KEY (venue, lane))`,
  `CREATE TABLE IF NOT EXISTS promos (
     id TEXT PRIMARY KEY, venue TEXT NOT NULL,
     kind TEXT NOT NULL,             -- img | qr
     ord INTEGER NOT NULL, label TEXT, url TEXT,
     mime TEXT, data BLOB, created INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS promo_venue ON promos(venue, ord)`,
  `CREATE TABLE IF NOT EXISTS venue_settings (venue TEXT PRIMARY KEY, promo TEXT)`
];
const TYPES = new Set(['open', 'game_start', 'game_end', 'tourney_create', 'tourney_end']);
const OUTCOMES = new Set(['win', 'tie', 'abandoned', 'demo_end']);
let schemaReady = false;
const venueCache = new Map();

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
const int = (v, lo, hi) => (Number.isFinite(+v) ? Math.max(lo, Math.min(hi, Math.round(+v))) : null);

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  schemaReady = true;
}

// a venue counts only if public/venues/<id>.json exists and is real JSON
async function venueConfig(env, origin, id) {
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(id)) return null;
  const hit = venueCache.get(id);
  if (hit && Date.now() - hit.t < 5 * 60000) return hit.cfg;
  let cfg = null;
  try {
    const r = await env.ASSETS.fetch(new Request(`${origin}/venues/${id}.json`));
    if (r.ok) { const t = await r.text(); if (t.trim().startsWith('{')) cfg = JSON.parse(t); }
  } catch (e) { cfg = null; }
  venueCache.set(id, { cfg, t: Date.now() });
  return cfg;
}
const venueExists = async (env, origin, id) => !!(await venueConfig(env, origin, id));
// staff code for the desk page: deskCode, else the timer code, else the tablet PIN
const deskCode = cfg => String((cfg && (cfg.deskCode || (cfg.features && cfg.features.timer && cfg.features.timer.pin) || cfg.pin)) || '');

async function postEvents(request, env) {
  if (!env.DB) return json({ error: 'stats database not connected yet' }, 503);
  let body; try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  const list = Array.isArray(body && body.events) ? body.events.slice(0, 200) : [];
  if (!list.length) return json({ ok: true, stored: 0 });
  await ensureSchema(env.DB);
  const origin = new URL(request.url).origin, now = Date.now(), rows = [];
  for (const e of list) {
    if (!e || !TYPES.has(e.type)) continue;
    const venue = str(e.venue, 40);
    if (!venue || !(await venueExists(env, origin, venue))) continue;
    const ts = int(e.ts, now - 90 * 86400000, now + 86400000) ?? now;
    rows.push([now, ts, venue, str(e.device, 40), int(e.lane, 0, 99), e.type, str(e.game, 30), str(e.gid, 40),
      int(e.players, 0, 64), int(e.duration, 0, 86400), OUTCOMES.has(e.outcome) ? e.outcome : null,
      /^\d{4}-\d\d-\d\d$/.test(e.ld || '') ? e.ld : null, int(e.lh, 0, 23), int(e.wd, 0, 6),
      e.extra && typeof e.extra === 'object' ? JSON.stringify(e.extra).slice(0, 500) : null, str(e.eid, 40)]);
  }
  if (rows.length) {
    const stmt = env.DB.prepare(`INSERT OR IGNORE INTO events (received, ts, venue, device, lane, type, game, gid, players, duration, outcome, ld, lh, wd, extra, eid)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    await env.DB.batch(rows.map(r => stmt.bind(...r)));
  }
  return json({ ok: true, stored: rows.length });
}

async function getStats(request, env) {
  if (!env.STATS_PASSWORD) return json({ error: 'Stats password not set up yet' }, 503);
  if (request.headers.get('x-stats-key') !== env.STATS_PASSWORD) return json({ error: 'Wrong password' }, 401);
  if (!env.DB) return json({ error: 'stats database not connected yet' }, 503);
  await ensureSchema(env.DB);
  const u = new URL(request.url);
  const venue = u.searchParams.get('venue') || 'all';
  const days = int(u.searchParams.get('days'), 1, 3650) || 30;
  const since = Date.now() - days * 86400000;
  const withDemo = u.searchParams.get('demo') === '1';
  const vf = venue === 'all' ? (withDemo ? '' : " AND venue != 'demo'") : ' AND venue = ?';
  const vb = venue === 'all' ? [] : [venue];
  // the latest game_end per game id wins (an Undo then re-finish counts once)
  const ends = `SELECT * FROM events WHERE type = 'game_end' AND ts >= ?${vf}
    AND id IN (SELECT MAX(id) FROM events WHERE type = 'game_end' GROUP BY gid)`;
  const q = (sql, ...b) => env.DB.prepare(sql).bind(...b).all().then(r => r.results || []);
  const [venues, totals, starts, byGame, byDay, byHour, byVenue, tourneys, lanes] = await Promise.all([
    q(`SELECT venue, COUNT(*) AS events, MAX(ts) AS last FROM events GROUP BY venue ORDER BY venue`),
    q(`SELECT outcome, COUNT(*) AS n, AVG(duration) AS avgdur FROM (${ends}) GROUP BY outcome`, since, ...vb),
    q(`SELECT COUNT(*) AS n FROM events WHERE type = 'game_start' AND ts >= ?${vf}`, since, ...vb),
    q(`SELECT game, COUNT(*) AS played, SUM(outcome IN ('win','tie')) AS finished, SUM(outcome = 'abandoned') AS abandoned,
         AVG(CASE WHEN outcome IN ('win','tie') THEN duration END) AS avgdur, AVG(players) AS avgplayers
       FROM (${ends}) GROUP BY game ORDER BY played DESC`, since, ...vb),
    q(`SELECT COALESCE(ld, date(ts/1000, 'unixepoch')) AS day, COUNT(*) AS n FROM (${ends}) GROUP BY day ORDER BY day`, since, ...vb),
    q(`SELECT wd, lh, COUNT(*) AS n FROM (${ends}) WHERE lh IS NOT NULL GROUP BY wd, lh`, since, ...vb),
    q(`SELECT venue, COUNT(*) AS n FROM (${ends}) GROUP BY venue ORDER BY n DESC`, since, ...vb),
    q(`SELECT type, COUNT(*) AS n, AVG(json_extract(extra, '$.size')) AS avgsize FROM events
       WHERE type IN ('tourney_create','tourney_end') AND ts >= ?${vf} GROUP BY type`, since, ...vb),
    q(`SELECT lane, COUNT(*) AS n FROM (${ends}) WHERE lane IS NOT NULL GROUP BY lane ORDER BY lane`, since, ...vb)
  ]);
  return json({ venue, days, venues, totals, starts: starts[0] ? starts[0].n : 0, byGame, byDay, byHour, byVenue, tourneys, lanes });
}

// ---------- shared tournaments ----------
// Any tablet at a venue can open a tournament, see live results and score matches.
// Saves use a version number: if two tablets save at once, the second gets 409 with the latest copy and retries.
const TMAX = 400000;   // bytes of tournament JSON
const rid = () => crypto.randomUUID().replace(/-/g, '').slice(0, 16);
const tStatus = d => d && d.stage === 'ended' ? 'ended' : d && d.done ? 'done' : 'live';

async function tournaments(request, env, url) {
  if (!env.DB) return json({ error: 'server not connected' }, 503);
  await ensureSchema(env.DB);
  const db = env.DB, origin = url.origin, parts = url.pathname.split('/').filter(Boolean); // api, t, [id]
  const id = parts[2];
  if (!id && request.method === 'GET') {               // list a venue's current tournaments
    const venue = url.searchParams.get('venue') || '';
    if (!(await venueExists(env, origin, venue))) return json({ error: 'unknown venue' }, 404);
    const rows = (await db.prepare(`SELECT id, version, status, created, updated, data FROM tournaments
      WHERE venue = ? AND (status != 'ended' OR ? = 1) AND updated > ? ORDER BY updated DESC LIMIT 60`).bind(venue, url.searchParams.get('all') ? 1 : 0, Date.now() - Math.min(7, Math.max(1, +url.searchParams.get('days') || 3)) * 86400000).all()).results || [];
    return json({ tournaments: rows.map(r => { let d = {}; try { d = JSON.parse(r.data); } catch (e) {}
      return { id: r.id, version: r.version, status: r.status, created: r.created, updated: r.updated, name: d.name || '', n: d.n, format: d.format, game: d.game, bestOf: d.bestOf, done: !!d.done }; }) });
  }
  if (!id && request.method === 'POST') {              // create
    const body = await request.json().catch(() => null);
    if (!body || !(await venueExists(env, origin, body.venue)) || !body.data || typeof body.data !== 'object') return json({ error: 'bad request' }, 400);
    const text = JSON.stringify(body.data); if (text.length > TMAX) return json({ error: 'too big' }, 413);
    const nid = rid(), now = Date.now();
    await db.prepare(`INSERT INTO tournaments (id, venue, version, status, created, updated, data) VALUES (?,?,?,?,?,?,?)`).bind(nid, body.venue, 1, tStatus(body.data), now, now, text).run();
    return json({ id: nid, version: 1 });
  }
  if (!id || !/^[a-z0-9]{8,32}$/.test(id)) return json({ error: 'not found' }, 404);
  const row = await db.prepare(`SELECT id, venue, version, status, updated, data FROM tournaments WHERE id = ?`).bind(id).first();
  if (!row) return json({ error: 'not found' }, 404);
  if (request.method === 'GET') {
    const have = +url.searchParams.get('have');
    if (have && have === row.version) return json({ id, version: row.version, same: true });   // cheap poll
    return json({ id, venue: row.venue, version: row.version, status: row.status, data: JSON.parse(row.data) });
  }
  if (request.method === 'PUT') {
    const body = await request.json().catch(() => null);
    if (!body || !body.data || typeof body.data !== 'object' || !Number.isInteger(body.version)) return json({ error: 'bad request' }, 400);
    const text = JSON.stringify(body.data); if (text.length > TMAX) return json({ error: 'too big' }, 413);
    const res = await db.prepare(`UPDATE tournaments SET data = ?, version = version + 1, status = ?, updated = ? WHERE id = ? AND version = ?`)
      .bind(text, tStatus(body.data), Date.now(), id, body.version).run();
    const changed = res && res.meta ? res.meta.changes : (res && res.changes);
    if (!changed) {
      const cur = await db.prepare(`SELECT version, data FROM tournaments WHERE id = ?`).bind(id).first();
      if (!cur) return json({ error: 'not found' }, 404);
      return json({ error: 'conflict', version: cur.version, data: JSON.parse(cur.data) }, 409);
    }
    return json({ id, version: body.version + 1 });
  }
  if (request.method === 'DELETE') {                   // staff remove a tournament (needs the venue's staff code, if it has one)
    const cfg = await venueConfig(env, origin, row.venue), need = cfg ? deskCode(cfg) : '';
    if (need && String(request.headers.get('x-staff-code') || '') !== String(need)) return json({ error: 'wrong code' }, 401);
    await db.prepare(`DELETE FROM tournaments WHERE id = ?`).bind(id).run();
    return json({ id, deleted: true });
  }
  return json({ error: 'method not allowed' }, 405);
}

// a lane's tablet asks: is a tournament match waiting for me?
async function laneMatch(env, url) {
  if (!env.DB) return json({ error: 'server not connected' }, 503);
  await ensureSchema(env.DB);
  const venue = url.searchParams.get('venue') || '', lane = +url.searchParams.get('lane');
  if (!(await venueExists(env, url.origin, venue)) || !lane) return json({ matches: [] });
  const trow = await env.DB.prepare(`SELECT timer_end, timer_rev FROM lanes WHERE venue = ? AND lane = ?`).bind(venue, lane).first();
  const timer = { end: trow ? trow.timer_end : null, rev: trow ? trow.timer_rev || 0 : 0 };
  const rows = (await env.DB.prepare(`SELECT id, version, data FROM tournaments WHERE venue = ? AND status = 'live' AND updated > ? ORDER BY updated DESC`)
    .bind(venue, Date.now() - 2 * 86400000).all()).results || [];
  const out = [], running = [];
  for (const r of rows) {
    let d; try { d = JSON.parse(r.data); } catch (e) { continue; }
    if (!d.done && (!Array.isArray(d.lanes) || !d.lanes.length || d.lanes.map(Number).includes(lane))) running.push({ tid: r.id, name: d.name || 'Tournament' });
    for (const [mid, lv] of Object.entries(d.live || {})) {
      if (!lv || typeof lv !== 'object' || +lv.lane !== lane || (d.results && d.results[mid] !== undefined)) continue;
      out.push({ tid: r.id, version: r.version, mid, label: lv.label || '', names: lv.names || [], started: !!lv.started, tname: d.name || 'Tournament', game: d.game, bestOf: d.bestOf, throws: d.throws });
    }
  }
  return json({ now: Date.now(), timer, matches: out, running });
}

// ---------- lanes: live status + shared timers ----------
async function lanesApi(request, env, url) {
  if (!env.DB) return json({ error: 'server not connected' }, 503);
  await ensureSchema(env.DB);
  const db = env.DB, path = url.pathname;
  if (path === '/api/lane/busy' && request.method === 'GET') {             // which lanes have a group mid-game (no names)
    const venue = url.searchParams.get('venue') || '';
    if (!(await venueConfig(env, url.origin, venue))) return json({ busy: [] });
    const { results } = await db.prepare(`SELECT lane, status, seen FROM lanes WHERE venue = ? AND seen > ?`).bind(venue, Date.now() - 150000).all();
    const busy = [], live = [];
    for (const r of results || []) {
      let st; try { st = JSON.parse(r.status || '{}'); } catch (e) { continue; }
      if (['play', 'setup', 'winner'].includes(st.screen) && !st.tm) busy.push(r.lane);
      if (st.tm && st.tmid) live.push({ lane: r.lane, tid: st.tid || null, mid: st.tmid, screen: st.screen, players: st.players || [], summary: st.summary || '', series: st.series || null, ms: st.ms || null, seen: r.seen });
    }
    return json({ busy, live });
  }
  if (path === '/api/lane/status' && request.method === 'POST') {          // a lane's tablet checks in
    const b = await request.json().catch(() => null), cfg = b && await venueConfig(env, url.origin, b.venue);
    const lane = b && int(b.lane, 1, 99);
    if (!cfg || !lane || lane > (cfg.lanes || 99)) return json({ error: 'bad request' }, 400);
    const st = b.status && typeof b.status === 'object' ? JSON.stringify(b.status).slice(0, 4000) : null;
    await db.prepare(`INSERT INTO lanes (venue, lane, status, seen, device) VALUES (?,?,?,?,?)
      ON CONFLICT(venue, lane) DO UPDATE SET status = excluded.status, seen = excluded.seen, device = excluded.device`)
      .bind(b.venue, lane, st, Date.now(), str(b.device, 40)).run();
    const row = await db.prepare(`SELECT timer_end, timer_rev FROM lanes WHERE venue = ? AND lane = ?`).bind(b.venue, lane).first();
    return json({ now: Date.now(), timer: { end: row ? row.timer_end : null, rev: row ? row.timer_rev || 0 : 0 } });
  }
  if (path === '/api/lane/timer' && request.method === 'POST') {           // start / change / stop a lane timer
    const b = await request.json().catch(() => null), cfg = b && await venueConfig(env, url.origin, b.venue);
    const lane = b && int(b.lane, 1, 99);
    if (!cfg || !lane || lane > (cfg.lanes || 99)) return json({ error: 'bad request' }, 400);
    if (b.from === 'desk') { const code = deskCode(cfg); if (!code || String(b.code || '') !== code) return json({ error: 'Wrong staff code' }, 401); }
    const end = b.end === null ? null : int(b.end, Date.now() - 86400000, Date.now() + 12 * 3600000);
    await db.prepare(`INSERT INTO lanes (venue, lane, timer_end, timer_rev, timer_by) VALUES (?,?,?,1,?)
      ON CONFLICT(venue, lane) DO UPDATE SET timer_end = excluded.timer_end, timer_rev = COALESCE(lanes.timer_rev, 0) + 1, timer_by = excluded.timer_by`)
      .bind(b.venue, lane, end, b.from === 'desk' ? 'desk' : 'tablet').run();
    const row = await db.prepare(`SELECT timer_end, timer_rev FROM lanes WHERE venue = ? AND lane = ?`).bind(b.venue, lane).first();
    return json({ now: Date.now(), timer: { end: row.timer_end, rev: row.timer_rev } });
  }
  if (path === '/api/desk' && request.method === 'GET') {                  // the desk page reads every lane
    const venue = url.searchParams.get('venue') || '', cfg = await venueConfig(env, url.origin, venue);
    if (!cfg) return json({ error: 'unknown venue' }, 404);
    const code = deskCode(cfg);
    if (!code) return json({ error: 'No staff code is set for this venue yet' }, 503);
    if (request.headers.get('x-desk-code') !== code) return json({ error: 'Wrong staff code' }, 401);
    const rows = (await db.prepare(`SELECT lane, status, seen, device, timer_end, timer_rev, timer_by FROM lanes WHERE venue = ?`).bind(venue).all()).results || [];
    return json({ now: Date.now(), lanes: cfg.lanes || 8, rows: rows.map(r => ({ ...r, status: r.status ? JSON.parse(r.status) : null })) });
  }
  return json({ error: 'not found' }, 404);
}

// Promo screen: photos and QR codes the venue uploads from the front desk page.
//   GET    /api/promos?venue=x          list (public — tablets read it)
//   GET    /api/promos/img/<id>         the photo itself
//   POST   /api/promos/img?venue=x      upload a photo (body = image bytes)          staff code
//   POST   /api/promos/qr               {venue, label, url}                         staff code
//   PUT    /api/promos/order            {venue, ids:[...]}                          staff code
//   PUT    /api/promos/settings         {venue, idleMinutes, seconds, banner, off}  staff code
//   DELETE /api/promos/<id>                                                          staff code
const PROMO_MAX_IMG = 12, PROMO_MAX_QR = 4, PROMO_MAX_BYTES = 1500000;
const promoDefaults = { idleMinutes: 3, seconds: 7, banner: true, off: false };
async function promosApi(request, env, url) {
  if (!env.DB) return json({ error: 'database not connected yet' }, 503);
  const db = env.DB; await ensureSchema(db);
  const path = url.pathname, m = request.method;
  const staffOk = cfg => { const code = deskCode(cfg); return !!code && request.headers.get('x-desk-code') === code; };
  const settingsOf = async venue => { const r = await db.prepare(`SELECT promo FROM venue_settings WHERE venue = ?`).bind(venue).first(); let o = {}; try { o = r && r.promo ? JSON.parse(r.promo) : {}; } catch (e) {} return { ...promoDefaults, ...o, saved: !!(r && r.promo) }; };

  const img = path.match(/^\/api\/promos\/img\/([a-z0-9]{8,32})$/);
  if (img && m === 'GET') {
    const r = await db.prepare(`SELECT mime, data FROM promos WHERE id = ? AND kind = 'img'`).bind(img[1]).first();
    if (!r) return new Response('not found', { status: 404 });
    return new Response(new Uint8Array(r.data), { headers: { 'content-type': r.mime || 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' } });
  }
  if (path === '/api/promos' && m === 'GET') {
    const venue = url.searchParams.get('venue') || '';
    if (!(await venueExists(env, url.origin, venue))) return json({ error: 'unknown venue' }, 404);
    const rows = (await db.prepare(`SELECT id, kind, ord, label, url FROM promos WHERE venue = ? ORDER BY ord, created`).bind(venue).all()).results || [];
    return json({ settings: await settingsOf(venue), items: rows });
  }
  const del = path.match(/^\/api\/promos\/([a-z0-9]{8,32})$/);
  if (del && m === 'DELETE') {
    const row = await db.prepare(`SELECT venue FROM promos WHERE id = ?`).bind(del[1]).first();
    if (!row) return json({ id: del[1], deleted: true });
    if (!staffOk(await venueConfig(env, url.origin, row.venue))) return json({ error: 'wrong code' }, 401);
    await db.prepare(`DELETE FROM promos WHERE id = ?`).bind(del[1]).run();
    return json({ id: del[1], deleted: true });
  }
  const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const nextOrd = async venue => { const r = await db.prepare(`SELECT MAX(ord) AS o FROM promos WHERE venue = ?`).bind(venue).first(); return ((r && r.o) || 0) + 1; };
  const count = async (venue, kind) => (await db.prepare(`SELECT COUNT(*) AS n FROM promos WHERE venue = ? AND kind = ?`).bind(venue, kind).first()).n;

  if (path === '/api/promos/img' && m === 'POST') {
    const venue = url.searchParams.get('venue') || '', cfg = await venueConfig(env, url.origin, venue);
    if (!cfg) return json({ error: 'unknown venue' }, 404);
    if (!staffOk(cfg)) return json({ error: 'wrong code' }, 401);
    const mime = (request.headers.get('content-type') || '').split(';')[0];
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) return json({ error: 'JPEG, PNG or WebP only' }, 415);
    const buf = new Uint8Array(await request.arrayBuffer());
    if (!buf.length || buf.length > PROMO_MAX_BYTES) return json({ error: 'photo too large' }, 413);
    if (await count(venue, 'img') >= PROMO_MAX_IMG) return json({ error: `up to ${PROMO_MAX_IMG} photos` }, 409);
    const id = newId();
    await db.prepare(`INSERT INTO promos (id, venue, kind, ord, mime, data, created) VALUES (?,?,?,?,?,?,?)`).bind(id, venue, 'img', await nextOrd(venue), mime, buf, Date.now()).run();
    return json({ id });
  }
  let body = null; if (m === 'POST' || m === 'PUT') { try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); } }
  const venue = body && str(body.venue, 40), cfg = venue ? await venueConfig(env, url.origin, venue) : null;
  if (body && !cfg) return json({ error: 'unknown venue' }, 404);
  if (body && !staffOk(cfg)) return json({ error: 'wrong code' }, 401);
  if (path === '/api/promos/qr' && m === 'POST') {
    const link = str(body.url, 400) || '', label = str(body.label, 40) || '';
    if (!/^https?:\/\/\S+$/i.test(link.trim())) return json({ error: 'link must start with http:// or https://' }, 400);
    if (await count(venue, 'qr') >= PROMO_MAX_QR) return json({ error: `up to ${PROMO_MAX_QR} QR codes` }, 409);
    const id = newId();
    await db.prepare(`INSERT INTO promos (id, venue, kind, ord, label, url, created) VALUES (?,?,?,?,?,?,?)`).bind(id, venue, 'qr', await nextOrd(venue), label.trim(), link.trim(), Date.now()).run();
    return json({ id });
  }
  if (path === '/api/promos/order' && m === 'PUT') {
    const ids = Array.isArray(body.ids) ? body.ids.filter(x => typeof x === 'string').slice(0, 40) : [];
    await db.batch(ids.map((id, i) => db.prepare(`UPDATE promos SET ord = ? WHERE id = ? AND venue = ?`).bind(i + 1, id, venue)));
    return json({ ok: true });
  }
  if (path === '/api/promos/settings' && m === 'PUT') {
    const cur = await settingsOf(venue), out = {
      idleMinutes: int(body.idleMinutes, 1, 30) ?? cur.idleMinutes, seconds: int(body.seconds, 3, 60) ?? cur.seconds,
      banner: typeof body.banner === 'boolean' ? body.banner : cur.banner, off: typeof body.off === 'boolean' ? body.off : cur.off };
    await db.prepare(`INSERT INTO venue_settings (venue, promo) VALUES (?, ?) ON CONFLICT(venue) DO UPDATE SET promo = excluded.promo`).bind(venue, JSON.stringify(out)).run();
    return json({ settings: { ...out, saved: true } });
  }
  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/events' && request.method === 'POST') return await postEvents(request, env);
      if (url.pathname === '/api/stats' && request.method === 'GET') return await getStats(request, env);
      if (url.pathname === '/api/t' || url.pathname.startsWith('/api/t/')) return await tournaments(request, env, url);
      if (url.pathname === '/api/lane' && request.method === 'GET') return await laneMatch(env, url);
      if (url.pathname === '/api/promos' || url.pathname.startsWith('/api/promos/')) return await promosApi(request, env, url);
      if (url.pathname.startsWith('/api/lane/') || url.pathname === '/api/desk') return await lanesApi(request, env, url);
      if (url.pathname.startsWith('/api/')) return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: 'server error', detail: String(e && e.message || e).slice(0, 200) }, 500);
    }
    // everything else: the app. Pages and venue settings must always be re-checked so tablets never run an old copy.
    const res = await env.ASSETS.fetch(request), type = res.headers.get('content-type') || '';
    if (type.includes('text/html') || type.includes('json')) { const out = new Response(res.body, res); out.headers.set('cache-control', 'no-cache, must-revalidate'); return out; }
    return res;
  }
};
