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
  `CREATE INDEX IF NOT EXISTS ev_type ON events(type, gid)`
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
async function venueExists(env, origin, id) {
  if (!/^[a-z0-9-]{1,40}$/.test(id)) return false;
  const hit = venueCache.get(id);
  if (hit && Date.now() - hit.t < 10 * 60000) return hit.ok;
  let ok = false;
  try {
    const r = await env.ASSETS.fetch(new Request(`${origin}/venues/${id}.json`));
    if (r.ok) { const t = await r.text(); ok = t.trim().startsWith('{') && !!JSON.parse(t); }
  } catch (e) { ok = false; }
  venueCache.set(id, { ok, t: Date.now() });
  return ok;
}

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/events' && request.method === 'POST') return await postEvents(request, env);
      if (url.pathname === '/api/stats' && request.method === 'GET') return await getStats(request, env);
      if (url.pathname.startsWith('/api/')) return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: 'server error', detail: String(e && e.message || e).slice(0, 200) }, 500);
    }
    return env.ASSETS.fetch(request);   // everything else: the app, exactly as before
  }
};
