/**
 * Remi Nusantara persistent multiplayer relay.
 * Cloudflare Worker + one SQLite-backed Durable Object per room.
 * Room data survives idle periods; WebSocket hibernation avoids keeping a
 * Worker invocation alive while players are connected but inactive.
 */
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Must match SEATORD in client/index.html.
const SEATS = { 2: [1], 3: [1, 2], 4: [2, 1, 3], 5: [1, 2, 3, 4], 6: [3, 1, 5, 2, 4] };
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
});
function pToken(v) { return v; }
function normName(v) { return String(v || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US'); }
function uniqueRoomName(room, requested, clientId) {
  const base = String(requested || 'Player').normalize('NFKC').replace(/[<>\"'&]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s+/g, ' ').slice(0, 24) || 'Player';
  const used = new Set();
  if (room.hostId !== clientId && room.hostName) used.add(normName(room.hostName));
  for (const p of Object.values(room.players || {})) if (p.id !== clientId && p.name) used.add(normName(p.name));
  for (const p of (room.lobby || [])) if (p.id !== clientId && p.name) used.add(normName(p.name));
  if (!used.has(normName(base))) return base;
  for (let i = 2; i < 1000; i++) { const suffix = ` (${i})`; const candidate = base.slice(0, 24 - suffix.length) + suffix; if (!used.has(normName(candidate))) return candidate; }
  return `Player-${clientId.slice(-5)}`;
}
function randomCode() {
  let out = '';
  for (let i = 0; i < 5; i++) out += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return out;
}


/* ===== Player accounts + progress in Cloudflare D1 (binding name: DB) =====
 * Identity is server-issued: /api/register returns an id and a secret. Only a hash of the
 * secret is stored. The client sends "Authorization: Bearer <id>.<secret>" for /api/me.
 * Tables are created automatically on first use. */
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS', 'access-control-max-age': '86400' };
const api = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS, ...extra }
});
const toHex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async s => toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const randHex = n => toHex(crypto.getRandomValues(new Uint8Array(n)));
const cleanText = (v, max) => String(v || '').normalize('NFKC').replace(/[<>\"'&]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s+/g, ' ').slice(0, max);
const cleanUser = v => String(v || '').toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 20);
const sameStr = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const PRESENCE = ['online', 'away', 'busy', 'ingame', 'offline'];
const PRESENCE_TTL = 150000, MAX_FRIENDS = 50, MAX_PENDING = 20;
const newCode = () => [...crypto.getRandomValues(new Uint8Array(8))].map(x => CODE_CHARS[x % 32]).join('');
const normCode = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const validCode = c => /^[A-HJ-NP-Z2-9]{8}$/.test(c);
const effStatus = (r, now) => (now - (r.seen_at || 0) > PRESENCE_TTL ? 'offline' : (PRESENCE.includes(r.presence) ? r.presence : 'offline'));
const shapeFriend = (r, now) => ({ code: r.friend_code, name: r.name, username: r.username, avatar: r.avatar || '', status: effStatus(r, now), lastSeen: r.seen_at || 0 });
const INVITE_TTL = 600000, ROOM_RE = /^[1-6][A-HJ-NP-Z2-9]{5}$/;
const NUM_FIELDS = ['wins', 'rounds', 'melds', 'pentung', 'streak', 'bestStreak', 'onlineRounds', 'onlineWins', 'stars', 'dailyDone'];
const MAX_JUMP = 500; // most a counter may grow in one update (basic anti-cheat)
function cleanMeta(m) {
  m = m && typeof m === 'object' ? m : {};
  const o = {};
  for (const k of NUM_FIELDS) { const v = Number(m[k]); o[k] = Number.isFinite(v) ? Math.max(0, Math.min(1e6, Math.floor(v))) : 0; }
  o.modes = {}; for (const n of [2, 3, 4, 5, 6]) if (m.modes && m.modes[n]) o.modes[n] = 1;
  o.ach = {};
  if (m.ach && typeof m.ach === 'object') {
    let c = 0;
    for (const [k, v] of Object.entries(m.ach)) { if (c++ >= 40) break; if (/^[a-z0-9_]{1,24}$/.test(k)) o.ach[k] = Math.floor(Number(v)) || 0; }
  }
  for (const k of Object.keys(m)) if (/^seen_[a-z]{1,12}$/.test(k) && m[k]) o[k] = 1;
  o.theme = /^[a-z]{1,12}$/.test(m.theme || '') ? m.theme : 'hutan';
  o.tutorial = !!m.tutorial;
  // profile window data: play time, game counters, avatar, status preference, per-mode counts, recent history
  for (const k of ['playSec', 'gamesPlayed', 'gamesWon']) { const v = Number(m[k]); o[k] = Number.isFinite(v) ? Math.max(0, Math.min(1e9, Math.floor(v))) : 0; }
  { const v = Number(m.since); o.since = Number.isFinite(v) ? Math.max(0, Math.min(4e12, Math.floor(v))) : 0; }
  o.avatar = String(m.avatar || '').replace(/[<>"'&\u0000-\u001f\u007f]/g, '').slice(0, 8);
  o.statusPref = ['auto', 'online', 'away', 'busy', 'offline'].includes(m.statusPref) ? m.statusPref : 'auto';
  o.mc = {}; for (const n of [2, 3, 4, 5, 6]) { const v = Number(m.mc && m.mc[n]); if (Number.isFinite(v) && v > 0) o.mc[n] = Math.min(1e6, Math.floor(v)); }
  // only finished games are kept (never one row per round), newest 40
  o.history = (Array.isArray(m.history) ? m.history : []).filter(h => h && h.k === 'G').slice(0, 40).map(h => {
    const t = Math.floor(Number(h.t)), n = Math.floor(Number(h.n)), p = Math.floor(Number(h.p)), rd = Math.floor(Number(h.rd)), du = Math.floor(Number(h.du));
    if (!Number.isFinite(t) || t <= 0 || t > 4e12 || ![2, 3, 4, 5, 6].includes(n)) return null;
    return { t, k: 'G', n, on: h.on ? 1 : 0, r: h.r === 'W' ? 'W' : 'L', p: Number.isFinite(p) ? Math.max(-1e6, Math.min(1e6, p)) : 0,
      rd: Number.isFinite(rd) ? Math.max(0, Math.min(999, rd)) : 0, du: Number.isFinite(du) ? Math.max(0, Math.min(259200, du)) : 0 };
  }).filter(Boolean);
  if (m.daily && typeof m.daily === 'object' && typeof m.daily.k === 'string' && Array.isArray(m.daily.list)) {
    o.daily = { k: m.daily.k.slice(0, 12), bonus: !!m.daily.bonus,
      list: m.daily.list.slice(0, 3).map(c => ({ id: String((c && c.id) || '').slice(0, 12), p: Math.max(0, Math.min(100, Math.floor(Number(c && c.p) || 0))), done: !!(c && c.done) })) };
  }
  return o;
}
let schemaReady = null;
function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS remi_players (
          id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, local_id TEXT,
          name TEXT NOT NULL DEFAULT 'Player', username TEXT,
          wins INTEGER NOT NULL DEFAULT 0, rounds INTEGER NOT NULL DEFAULT 0,
          best_streak INTEGER NOT NULL DEFAULT 0, stars INTEGER NOT NULL DEFAULT 0,
          meta TEXT NOT NULL DEFAULT '{}', reg_ip_hash TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_remi_players_wins ON remi_players(wins DESC, best_streak DESC)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_remi_players_ip ON remi_players(reg_ip_hash, created_at)')
      ]);
      // columns added later: ignore the error when they already exist
      for (const sql of ['ALTER TABLE remi_players ADD COLUMN friend_code TEXT', "ALTER TABLE remi_players ADD COLUMN avatar TEXT DEFAULT ''",
        "ALTER TABLE remi_players ADD COLUMN presence TEXT DEFAULT 'offline'", 'ALTER TABLE remi_players ADD COLUMN seen_at INTEGER DEFAULT 0']) {
        try { await db.prepare(sql).run(); } catch (e) {}
      }
      await db.batch([
        db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_remi_players_code ON remi_players(friend_code)'),
        db.prepare(`CREATE TABLE IF NOT EXISTS remi_friends (a TEXT NOT NULL, b TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, PRIMARY KEY (a, b))`),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_remi_friends_b ON remi_friends(b, status)'),
        db.prepare('CREATE TABLE IF NOT EXISTS remi_invites (from_id TEXT NOT NULL, to_id TEXT NOT NULL, room TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (from_id, to_id))'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_remi_invites_to ON remi_invites(to_id, created_at)')
      ]);
    })().catch(e => { schemaReady = null; throw e; });
  }
  return schemaReady;
}
async function readBody(request, limit = 20000) {
  const text = await request.text();
  if (text.length > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
  try { return JSON.parse(text || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}
async function authPlayer(request, db) {
  const m = (request.headers.get('authorization') || '').match(/^Bearer (u_[0-9a-f]{16})\.([0-9a-f]{48})$/);
  if (!m) return null;
  const row = await db.prepare('SELECT * FROM remi_players WHERE id = ?').bind(m[1]).first();
  if (!row) return null;
  if (!sameStr(row.secret_hash, await sha256(m[2]))) return null;
  if (!row.friend_code) row.friend_code = await ensureCode(db, row.id);
  return row;
}
async function ensureCode(db, id) {
  for (let i = 0; i < 8; i++) {
    try { await db.prepare('UPDATE remi_players SET friend_code = ? WHERE id = ? AND friend_code IS NULL').bind(newCode(), id).run(); } catch (e) { continue; }
    const r = await db.prepare('SELECT friend_code FROM remi_players WHERE id = ?').bind(id).first();
    if (r && r.friend_code) return r.friend_code;
  }
  return null;
}
async function handleApi(request, env, url) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (!env.DB) return api({ error: 'Database is not configured on this Worker' }, 503);
  try {
    await ensureSchema(env.DB);
    const db = env.DB, path = url.pathname;
    if (path === '/api/leaderboard' && request.method === 'GET') {
      const r = await db.prepare('SELECT name, username, wins, best_streak, stars FROM remi_players WHERE wins > 0 ORDER BY wins DESC, best_streak DESC, updated_at ASC LIMIT 20').all();
      return api({ players: (r.results || []).map(x => ({ name: x.name, username: x.username, wins: x.wins, bestStreak: x.best_streak, stars: x.stars })) }, 200, { 'cache-control': 'public, max-age=30' });
    }
    if (path === '/api/register' && request.method === 'POST') {
      const body = await readBody(request, 2000);
      const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
      const ipHash = await sha256('remi-ip:' + ip);
      const recent = await db.prepare('SELECT COUNT(*) AS c FROM remi_players WHERE reg_ip_hash = ? AND created_at > ?').bind(ipHash, Date.now() - 3600000).first();
      if ((recent && recent.c) >= 8) return api({ error: 'Too many new accounts from this network. Try again later.' }, 429);
      const id = 'u_' + randHex(8), secret = randHex(24), now = Date.now();
      await db.prepare('INSERT INTO remi_players (id, secret_hash, local_id, name, username, reg_ip_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, await sha256(secret), cleanText(body.localId, 80) || null, cleanText(body.name, 24) || 'Player', cleanUser(body.username) || null, ipHash, now, now).run();
      const friendCode = await ensureCode(env.DB, id);
      return api({ id, secret, friendCode }, 201);
    }
    if (path === '/api/me') {
      const row = await authPlayer(request, db);
      if (!row) return api({ error: 'Not signed in' }, 401);
      if (request.method === 'GET') {
        let meta = {}; try { meta = JSON.parse(row.meta || '{}'); } catch {}
        return api({ id: row.id, name: row.name, username: row.username, friendCode: row.friend_code, meta });
      }
      if (request.method === 'PUT') {
        const body = await readBody(request);
        const meta = cleanMeta(body.meta);
        const old = { wins: row.wins, rounds: row.rounds, stars: row.stars };
        meta.wins = Math.min(meta.wins, old.wins + MAX_JUMP);
        meta.rounds = Math.min(meta.rounds, old.rounds + MAX_JUMP);
        meta.stars = Math.min(meta.stars, old.stars + MAX_JUMP);
        meta.bestStreak = Math.min(meta.bestStreak, Math.max(meta.wins, 0));
        await db.prepare('UPDATE remi_players SET name = ?, username = ?, wins = ?, rounds = ?, best_streak = ?, stars = ?, meta = ?, avatar = ?, updated_at = ? WHERE id = ?')
          .bind(cleanText(body.name, 24) || row.name, cleanUser(body.username) || row.username, meta.wins, meta.rounds, meta.bestStreak, meta.stars, JSON.stringify(meta), meta.avatar || '', Date.now(), row.id).run();
        return api({ ok: true, meta });
      }
      if (request.method === 'DELETE') {
        await db.prepare('DELETE FROM remi_friends WHERE a = ? OR b = ?').bind(row.id, row.id).run();
        await db.prepare('DELETE FROM remi_invites WHERE from_id = ? OR to_id = ?').bind(row.id, row.id).run();
        await db.prepare('DELETE FROM remi_players WHERE id = ?').bind(row.id).run();
        return api({ ok: true });
      }
    }
    if (path === '/api/invites' && request.method === 'POST') {
      const row = await authPlayer(request, db);
      if (!row) return api({ error: 'Not signed in' }, 401);
      const body = await readBody(request, 500), code = normCode(body.code), room = String(body.room || '').toUpperCase();
      if (!ROOM_RE.test(room)) return api({ error: 'Invalid room code' }, 400);
      const target = validCode(code) ? await db.prepare('SELECT id, name, presence, seen_at FROM remi_players WHERE friend_code = ?').bind(code).first() : null;
      if (!target) return api({ error: 'Friend not found' }, 404);
      const fr = await db.prepare("SELECT 1 AS x FROM remi_friends WHERE status = 'accepted' AND ((a = ? AND b = ?) OR (a = ? AND b = ?))").bind(row.id, target.id, target.id, row.id).first();
      if (!fr) return api({ error: 'You can only invite friends' }, 403);
      const now = Date.now();
      if (effStatus(target, now) === 'busy') return api({ error: target.name + ' has Do not disturb on' }, 409);
      const recent = await db.prepare('SELECT COUNT(*) AS c FROM remi_invites WHERE from_id = ? AND created_at > ?').bind(row.id, now - 60000).first();
      if (((recent && recent.c) || 0) >= 10) return api({ error: 'Too many invitations. Try again in a minute.' }, 429);
      await db.prepare('INSERT OR REPLACE INTO remi_invites (from_id, to_id, room, created_at) VALUES (?, ?, ?, ?)').bind(row.id, target.id, room, now).run();
      return api({ ok: true, name: target.name });
    }
    if (path === '/api/invites' && request.method === 'GET') {
      const row = await authPlayer(request, db);
      if (!row) return api({ error: 'Not signed in' }, 401);
      const now = Date.now();
      await db.prepare('DELETE FROM remi_invites WHERE created_at < ?').bind(now - INVITE_TTL).run();
      const r = await db.prepare('SELECT p.friend_code, p.name, p.username, p.avatar, i.room, i.created_at FROM remi_invites i JOIN remi_players p ON p.id = i.from_id WHERE i.to_id = ? ORDER BY i.created_at DESC LIMIT 10').bind(row.id).all();
      return api({ invites: (r.results || []).map(x => ({ code: x.friend_code, name: x.name, username: x.username, avatar: x.avatar || '', room: x.room, ts: x.created_at })) });
    }
    if (path === '/api/invites/respond' && request.method === 'POST') {
      const row = await authPlayer(request, db);
      if (!row) return api({ error: 'Not signed in' }, 401);
      const body = await readBody(request, 500), code = normCode(body.code);
      const from = validCode(code) ? await db.prepare('SELECT id FROM remi_players WHERE friend_code = ?').bind(code).first() : null;
      const inv = from ? await db.prepare('SELECT room, created_at FROM remi_invites WHERE from_id = ? AND to_id = ?').bind(from.id, row.id).first() : null;
      if (!inv || Date.now() - inv.created_at > INVITE_TTL) return api({ error: 'This invitation has expired' }, 404);
      await db.prepare('DELETE FROM remi_invites WHERE from_id = ? AND to_id = ?').bind(from.id, row.id).run();
      return api({ ok: true, room: body.accept ? inv.room : undefined });
    }
    if (path === '/api/presence' && request.method === 'PUT') {
      const row = await authPlayer(request, db);
      if (!row) return api({ error: 'Not signed in' }, 401);
      const body = await readBody(request, 500);
      if (!PRESENCE.includes(body.status)) return api({ error: 'Unknown status' }, 400);
      await db.prepare('UPDATE remi_players SET presence = ?, seen_at = ? WHERE id = ?').bind(body.status, Date.now(), row.id).run();
      const pend = await db.prepare("SELECT COUNT(*) AS c FROM remi_friends WHERE b = ? AND status = 'pending'").bind(row.id).first();
      return api({ ok: true, pending: (pend && pend.c) || 0 });
    }
    if (path === '/api/friends' && request.method === 'GET') {
      const row = await authPlayer(request, db);
      if (!row) return api({ error: 'Not signed in' }, 401);
      const now = Date.now();
      const f = await db.prepare(`SELECT p.friend_code, p.name, p.username, p.avatar, p.presence, p.seen_at FROM remi_friends f
        JOIN remi_players p ON p.id = (CASE WHEN f.a = ? THEN f.b ELSE f.a END) WHERE f.status = 'accepted' AND (f.a = ? OR f.b = ?) ORDER BY p.name LIMIT 100`).bind(row.id, row.id, row.id).all();
      const inc = await db.prepare("SELECT p.friend_code, p.name, p.username, p.avatar, p.presence, p.seen_at FROM remi_friends f JOIN remi_players p ON p.id = f.a WHERE f.b = ? AND f.status = 'pending' ORDER BY f.created_at DESC LIMIT 50").bind(row.id).all();
      const out = await db.prepare("SELECT p.friend_code, p.name, p.username, p.avatar, p.presence, p.seen_at FROM remi_friends f JOIN remi_players p ON p.id = f.b WHERE f.a = ? AND f.status = 'pending' ORDER BY f.created_at DESC LIMIT 50").bind(row.id).all();
      const plain = r => ({ code: r.friend_code, name: r.name, username: r.username, avatar: r.avatar || '' });
      return api({ friendCode: row.friend_code, friends: (f.results || []).map(r => shapeFriend(r, now)), incoming: (inc.results || []).map(plain), outgoing: (out.results || []).map(plain) });
    }
    if (path === '/api/friends/request' && request.method === 'POST') {
      const row = await authPlayer(request, db);
      if (!row) return api({ error: 'Not signed in' }, 401);
      const body = await readBody(request, 500), code = normCode(body.code);
      if (!validCode(code)) return api({ error: 'That friend code is not valid' }, 400);
      const target = await db.prepare('SELECT id, name FROM remi_players WHERE friend_code = ?').bind(code).first();
      if (!target) return api({ error: 'No player has that friend code' }, 404);
      if (target.id === row.id) return api({ error: 'That is your own code' }, 400);
      const mine = await db.prepare('SELECT status FROM remi_friends WHERE a = ? AND b = ?').bind(row.id, target.id).first();
      const theirs = await db.prepare('SELECT status FROM remi_friends WHERE a = ? AND b = ?').bind(target.id, row.id).first();
      if ((mine && mine.status === 'accepted') || (theirs && theirs.status === 'accepted')) return api({ error: 'You are already friends' }, 409);
      if (mine) return api({ error: 'Request already sent' }, 409);
      const cnt = await db.prepare("SELECT COUNT(*) AS c FROM remi_friends WHERE (a = ? OR b = ?) AND status = 'accepted'").bind(row.id, row.id).first();
      if (((cnt && cnt.c) || 0) >= MAX_FRIENDS) return api({ error: 'Your friend list is full' }, 400);
      if (theirs) { // they already asked you: accept
        await db.prepare("UPDATE remi_friends SET status = 'accepted' WHERE a = ? AND b = ?").bind(target.id, row.id).run();
        return api({ ok: true, accepted: true, name: target.name });
      }
      const pend = await db.prepare("SELECT COUNT(*) AS c FROM remi_friends WHERE a = ? AND status = 'pending'").bind(row.id).first();
      if (((pend && pend.c) || 0) >= MAX_PENDING) return api({ error: 'Too many pending requests' }, 429);
      await db.prepare("INSERT INTO remi_friends (a, b, status, created_at) VALUES (?, ?, 'pending', ?)").bind(row.id, target.id, Date.now()).run();
      return api({ ok: true, accepted: false, name: target.name });
    }
    if (path === '/api/friends/respond' && request.method === 'POST') {
      const row = await authPlayer(request, db);
      if (!row) return api({ error: 'Not signed in' }, 401);
      const body = await readBody(request, 500), code = normCode(body.code);
      const from = validCode(code) ? await db.prepare('SELECT id FROM remi_players WHERE friend_code = ?').bind(code).first() : null;
      if (!from) return api({ error: 'Request not found' }, 404);
      const req = await db.prepare("SELECT status FROM remi_friends WHERE a = ? AND b = ? AND status = 'pending'").bind(from.id, row.id).first();
      if (!req) return api({ error: 'Request not found' }, 404);
      if (body.accept) {
        const cnt = await db.prepare("SELECT COUNT(*) AS c FROM remi_friends WHERE (a = ? OR b = ?) AND status = 'accepted'").bind(row.id, row.id).first();
        if (((cnt && cnt.c) || 0) >= MAX_FRIENDS) return api({ error: 'Your friend list is full' }, 400);
        await db.prepare("UPDATE remi_friends SET status = 'accepted' WHERE a = ? AND b = ?").bind(from.id, row.id).run();
      } else await db.prepare('DELETE FROM remi_friends WHERE a = ? AND b = ?').bind(from.id, row.id).run();
      return api({ ok: true });
    }
    if (path === '/api/friends/remove' && request.method === 'POST') {
      const row = await authPlayer(request, db);
      if (!row) return api({ error: 'Not signed in' }, 401);
      const body = await readBody(request, 500), code = normCode(body.code);
      const other = validCode(code) ? await db.prepare('SELECT id FROM remi_players WHERE friend_code = ?').bind(code).first() : null;
      if (other) await db.prepare('DELETE FROM remi_friends WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)').bind(row.id, other.id, other.id, row.id).run();
      return api({ ok: true });
    }
    return api({ error: 'Not found' }, 404);
  } catch (e) {
    return api({ error: e.status ? e.message : 'Server error' }, e.status || 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return handleApi(request, env, url);
    if (url.pathname === '/health') return json({ ok: true, service: 'remi-room-relay', version: 1 });
    const match = url.pathname.match(/^\/room\/([1-6][A-HJ-NP-Z2-9]{5})$/i);
    if (!match) return json({ error: 'Use /room/{roomCode}, /api/* or /health' }, 404);
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return json({ error: 'WebSocket upgrade required' }, 426);
    }
    const room = match[1].toUpperCase();
    const id = env.ROOMS.idFromName(room);
    return env.ROOMS.get(id).fetch(request);
  }
};

export class RemiRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
  async fetch(request) {
    const url = new URL(request.url);
    let role = url.searchParams.get('role');
    const clientId = (url.searchParams.get('id') || '').slice(0, 80);
    const name = (url.searchParams.get('name') || 'Player').normalize('NFKC').replace(/[<>\"'&]/g, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s+/g, ' ').slice(0, 24) || 'Player';
    const token = url.searchParams.get('token') || '';
    const n = Math.max(2, Math.min(6, Number(url.searchParams.get('n') || 4)));
    if (!['host', 'client'].includes(role) || !clientId || token.length < 16) {
      return json({ error: 'Invalid room identity' }, 400);
    }
    let room = await this.ctx.storage.get('room');
    if (room && role === 'host' && room.hostToken !== token && room.formerHosts?.[clientId]?.token === token) role = 'client';
    if (room?.completed && role === 'client') return json({ error: 'This match has been completed' }, 410);
    if (!room) {
      if (role !== 'host') return json({ error: 'Room not found or expired' }, 404);
      room = { code: url.pathname.split('/').pop(), n, hostId: clientId, hostToken: token,
        hostName: name, formerHosts: {}, players: {}, lobby: [{ id: clientId, name, seat: 0 }],
        started: false, state: null, createdAt: Date.now(), updatedAt: Date.now() };
      await this.ctx.storage.put('room', room);
    }
    let assignedName = name;
    if (role === 'client') {
      const existing = room.players[clientId];
      assignedName = existing && existing.token === token ? (existing.name || name) : uniqueRoomName(room, name, clientId);
    }
    if (role === 'host') {
      if (room.hostToken !== token) return json({ error: 'Host identity rejected' }, 403);
      room.hostId = clientId;
      room.hostName = name;
      room.hostDisconnectedAt = null;
      room.updatedAt = Date.now();
      await this.ctx.storage.put('room', room);
    } else {
      const old = room.players[clientId];
      if (old && old.token !== token) return json({ error: 'Player identity rejected' }, 403);
      if (!old) {
        const former = room.formerHosts?.[clientId];
        if (former && former.token === token) { room.players[clientId] = { id: clientId, name: assignedName, token, seat: former.seat, connected: true, lastSeen: Date.now() }; }
        else {
        // New arrivals after the match starts join as spectators. The host
        // may offer them a CPU seat at the next round boundary.
        if (room.started) {
          room.players[clientId] = { id: clientId, name: assignedName, token, seat: null, spectator: true, connected: true, lastSeen: Date.now() };
        } else {
          const used = new Set(Object.values(room.players).map(p => p.seat).filter(s => s != null));
          const seat = (SEATS[room.n] || SEATS[4]).find(s => !used.has(s) && s !== 0);
          if (seat == null) return json({ error: 'Room is full' }, 409);
          room.players[clientId] = { id: clientId, name: assignedName, token, seat, connected: true, lastSeen: Date.now() };
        }
        }
      } else {
        old.connected = true;
        old.lastSeen = Date.now();
        old.name = old.name || assignedName;
      }
      room.updatedAt = Date.now();
      await this.ctx.storage.put('room', room);
    }

    const replacedSockets = this.sockets().filter(existing => {
      const ea = this.attachment(existing);
      return ea.role === role && ea.id === clientId;
    });
    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
    const attachment = { role, id: clientId, name: role === 'client' ? assignedName : (room.hostName || name), token, connectedAt: Date.now(), lastSeen: Date.now() };
    this.ctx.acceptWebSocket(server, [role, clientId]);
    server.serializeAttachment(attachment);
    this.scheduleAlarm();
    this.send(server, { t: 'connected', role, room: room.code, n: room.n });
    // Accept the replacement before closing the old socket so its close event
    // cannot be mistaken for a genuine host/player departure.
    for (const existing of replacedSockets) { try { existing.close(4001, 'replaced by reconnect'); } catch {} }

    if (role === 'host') {
      this.send(server, { t: 'lobby', players: room.lobby || [{ id: clientId, name: room.hostName || name, seat: 0 }], n: room.n });
      if (room.state) this.send(server, { t: 'restore', state: room.state, lobby: room.lobby, n: room.n, started: room.started });
      // Re-announce already connected clients to the resumed host.
      for (const p of Object.values(room.players)) if (p.connected) this.send(server, { t: 'join', id: p.id, name: p.name, resume: true });
    } else {
      const player = room.players[clientId];
      this.send(server, { t: 'identity', id: clientId, seat: player.seat, spectator: !!player.spectator || player.seat == null, name: player.name, n: room.n, hostId: room.hostId, renamed: player.name !== name });
      if (url.searchParams.get('role') === 'host' && role === 'client') this.send(server, { t: 'demote', seat: player.seat, name: player.name, n: room.n, renamed: player.name !== name });
      const host = this.findHostSocket(room.hostId);
      if (host) this.send(host, { t: 'join', id: clientId, name: player.name, resume: !!player.lastSeatResume });
      else if (room.state) {
        // Keep the room recoverable during the host reconnect grace period.
        // The alarm promotes a connected player only if the host stays away.
        this.send(server, { t: 'host_lost', reconnecting: true });
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  sockets() { return this.ctx.getWebSockets(); }
  attachment(ws) { try { return ws.deserializeAttachment() || {}; } catch { return {}; } }
  send(ws, data) { try { ws.send(JSON.stringify(data)); } catch {} }
  findHostSocket(hostId) {
    return this.sockets().find(ws => { const a = this.attachment(ws); return a.role === 'host' && a.id === hostId; });
  }
  findClientSocket(clientId) {
    return this.sockets().find(ws => { const a = this.attachment(ws); return a.role === 'client' && a.id === clientId; });
  }
  async webSocketMessage(ws, raw) {
    const a = this.attachment(ws);
    let packet;
    try { packet = JSON.parse(raw); } catch { return; }
    if (packet.type === 'ping' || packet.type === 'presence') {
      a.lastSeen = Date.now();
      if (packet.type === 'presence') a.background = !!packet.background; ws.serializeAttachment(a);
      if (packet.type === 'ping') this.send(ws, { type: 'pong', at: Date.now() });
      return;
    }
    if (packet.type !== 'pub' || typeof packet.topic !== 'string') return;
    const topic = packet.topic;
    const payload = packet.payload;
    const room = await this.ctx.storage.get('room');
    if (!room) return;
    a.lastSeen = Date.now(); ws.serializeAttachment(a);

    if (a.role === 'host' && topic.endsWith('/__state')) {
      if (payload && payload.t === 'state' && payload.state) {
        room.state = payload.state;
        room.completed = false;
        room.started = !!payload.started;
        room.lobby = Array.isArray(payload.lobby) ? payload.lobby : room.lobby;
        room.updatedAt = Date.now();
        await this.ctx.storage.put('room', room);
      }
      return;
    }
    if (a.role === 'host' && topic.endsWith('/__complete')) { room.completed = true; room.updatedAt = Date.now(); await this.ctx.storage.put('room', room); return; }
    if (a.role === 'host' && topic.endsWith('/__hb')) return;

    const envelope = JSON.stringify(payload);
    if (topic.endsWith('/chat')) {
      if (!payload || typeof payload.text !== 'string') return;
      const now = Date.now();
      if (now - (a.lastChatAt || 0) < 450) return;
      a.lastChatAt = now; ws.serializeAttachment(a);
      const text = payload.text.trim().slice(0, 500);
      if (!text) return;
      const message = { topic: `/liecar14/${room.code}/chat`, payload: { t: 'chat', id: a.id, name: a.name || 'Player', text, at: now } };
      for (const target of this.sockets()) this.send(target, message);
      return;
    }
    if (topic.endsWith('/rtc')) {
      if (!payload || typeof payload.to !== 'string' || !payload.signal || JSON.stringify(payload.signal).length > 20000) return;
      const targetId = payload.to.slice(0, 80);
      const message = { topic: `/liecar14/${room.code}/rtc`, payload: { t: 'rtc', from: a.id, name: a.name || 'Player', signal: payload.signal } };
      if (targetId === '*') { for (const target of this.sockets()) if (target !== ws) this.send(target, message); }
      else { const target = targetId === room.hostId ? this.findHostSocket(room.hostId) : this.findClientSocket(targetId); if (target) this.send(target, message); }
      return;
    }
    if (topic.endsWith('/h')) {
      if (a.role !== 'client' || !payload || typeof payload !== 'object') return;
      payload.id = a.id; // Never trust a client-supplied player identity.
      const host = this.findHostSocket(room.hostId);
      if (host) this.send(host, { topic, payload: JSON.stringify(payload) });
      return;
    }
    if (topic.endsWith('/all')) {
      if (a.role !== 'host') return;
      if (a.role === 'host' && payload && payload.t === 'lobby' && Array.isArray(payload.players)) {
        room.lobby = payload.players; room.n = Number(payload.n) || room.n; room.updatedAt = Date.now();
        await this.ctx.storage.put('room', room);
      }
      for (const target of this.sockets()) {
        const ta = this.attachment(target);
        if (ta.role === 'client' && target !== ws) this.send(target, { topic, payload: envelope });
      }
      return;
    }
    const privateMatch = topic.match(/\/c\/([^/]+)$/);
    if (privateMatch && a.role === 'host') {
      const target = this.findClientSocket(privateMatch[1]);
      if (target) this.send(target, { topic, payload: envelope });
    }
  }

  async webSocketClose(ws, code, reason) { await this.disconnected(ws, 'closed'); }
  async webSocketError(ws) { await this.disconnected(ws, 'error'); }
  async disconnected(ws, why) {
    const a = this.attachment(ws);
    const replacement = this.sockets().some(other => other !== ws && (() => { const x = this.attachment(other); return x.role === a.role && x.id === a.id; })());
    if (replacement) return;
    const room = await this.ctx.storage.get('room');
    if (!room) return;
    if (a.role === 'client') {
      const p = room.players[a.id];
      if (p) { p.connected = false; p.lastSeen = Date.now(); }
      await this.ctx.storage.put('room', room);
      const host = this.findHostSocket(room.hostId);
      if (host) this.send(host, { t: 'disconnect', id: a.id, reason: why });
      return;
    }
    if (a.role === 'host' && room.hostId === a.id) {
      room.hostDisconnectedAt = Date.now();
      room.updatedAt = Date.now();
      await this.ctx.storage.put('room', room);
      const notice = { t: 'host_lost', reconnecting: true };
      for (const target of this.sockets()) if (this.attachment(target).role === 'client') this.send(target, notice);
      this.scheduleAlarm();
    }
  }

  async promote(ws, id, room, seat) {
    if (!room.state) return;
    const previousHostId = room.hostId;
    const previousHostToken = room.hostToken;
    const previousHostName = room.hostName;
    const previousHostSeat = (room.n - seat) % room.n;
    if (previousHostId && previousHostId !== id && previousHostToken) {
      room.formerHosts = room.formerHosts || {};
      room.formerHosts[previousHostId] = { token: previousHostToken, seat: previousHostSeat, name: previousHostName };
    }
    room.hostId = id;
    room.hostDisconnectedAt = null;
    room.hostToken = pToken(this.attachment(ws).token);
    room.hostName = this.attachment(ws).name || 'Player';
    for (const player of Object.values(room.players)) {
      if (player.id === id) player.seat = 0;
      else player.seat = (player.seat - seat + room.n) % room.n;
    }
    room.lobby = (room.lobby || []).map(entry => ({ ...entry, seat: (entry.seat - seat + room.n) % room.n }));
    if (room.state) room.state.lobby = room.lobby;
    const p = room.players[id];
    if (p) p.connected = true;
    room.updatedAt = Date.now();
    await this.ctx.storage.put('room', room);
    const a = this.attachment(ws);
    a.role = 'host'; a.promoted = true;
    ws.serializeAttachment(a);
    this.send(ws, { t: 'promote', state: room.state, lobby: room.lobby, seat, n: room.n, oldHostName: previousHostName });
    for (const target of this.sockets()) if (target !== ws && this.attachment(target).role === 'client') {
      this.send(target, { t: 'host_migrated', name: p?.name || 'Player', lobby: room.lobby, n: room.n });
    }
  }

  async alarm() {
    const now = Date.now();
    const room = await this.ctx.storage.get('room');
    if (!room) return;
    for (const ws of this.sockets()) {
      const a = this.attachment(ws);
      if (now - (a.lastSeen || a.connectedAt || now) > (a.background ? 300000 : 180000)) {
        try { ws.close(4000, 'heartbeat timeout'); } catch {}
      }
    }
    const current = await this.ctx.storage.get('room');
    if (current?.hostDisconnectedAt && current.state && now - current.hostDisconnectedAt >= 45000 && !this.findHostSocket(current.hostId)) {
      const candidate = this.sockets().find(target => this.attachment(target).role === 'client');
      if (candidate) {
        const ca = this.attachment(candidate);
        const player = current.players[ca.id];
        if (player) await this.promote(candidate, ca.id, current, player.seat);
      }
    }
    if (this.sockets().length) this.scheduleAlarm();
  }
  scheduleAlarm() { this.ctx.storage.setAlarm(Date.now() + 15000).catch(() => {}); }
}
