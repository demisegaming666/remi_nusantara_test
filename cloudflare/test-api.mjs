// Tests the /api routes against a real SQLite engine (node:sqlite) wrapped like D1.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from './src/index.js';
const sql = new DatabaseSync(':memory:');
const wrap = s => { let args = []; const st = { bind: (...a) => { args = a; return st; },
  first: async () => sql.prepare(s).get(...args) ?? null, all: async () => ({ results: sql.prepare(s).all(...args) }),
  run: async () => { sql.prepare(s).run(...args); return { success: true }; } }; return st; };
const DB = { prepare: wrap, batch: async list => { for (const x of list) await x.run(); return []; } };
const call = (path, method = 'GET', body, token, ip = '1.1.1.1') => worker.fetch(new Request('https://w.test' + path, { method,
  headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip, ...(token ? { authorization: 'Bearer ' + token } : {}) },
  body: body ? JSON.stringify(body) : undefined }), { DB });
let r = await worker.fetch(new Request('https://w.test/api/leaderboard'), {});
assert.equal(r.status, 503, 'no DB binding -> 503, not a crash');
r = await call('/api/register', 'POST', { name: 'Demise <b>', username: 'DEMISE 1!', localId: 'local-123' });
assert.equal(r.status, 201); const acc = await r.json(); const tok = acc.id + '.' + acc.secret;
assert.match(acc.id, /^u_[0-9a-f]{16}$/);
const stored = sql.prepare('SELECT * FROM remi_players WHERE id=?').get(acc.id);
assert.notEqual(stored.secret_hash, acc.secret, 'secret is stored hashed'); assert.equal(stored.name, 'Demise b'); assert.equal(stored.username, 'demise1');
assert.equal((await call('/api/me')).status, 401);
assert.equal((await call('/api/me', 'GET', null, acc.id + '.' + '0'.repeat(48))).status, 401, 'wrong secret rejected');
r = await call('/api/me', 'PUT', { name: 'Demise', meta: { wins: 7, rounds: 12, stars: 3, bestStreak: 4, modes: { 3: 1, 9: 1 }, ach: { first: 111, 'bad key!': 1 }, theme: 'senja', tutorial: true, evil: 'x' } }, tok);
assert.equal(r.status, 200); const put = await r.json();
assert.deepEqual(put.meta.modes, { 3: 1 }); assert.ok(!('evil' in put.meta)); assert.ok(!('bad key!' in put.meta.ach));
r = await (await call('/api/me', 'GET', null, tok)).json(); assert.equal(r.meta.wins, 7); assert.equal(r.meta.theme, 'senja');
r = await (await call('/api/me', 'PUT', { meta: { wins: 999999, rounds: 5 } }, tok)).json(); assert.equal(r.meta.wins, 507, 'counter jump is capped');
const lb = await (await call('/api/leaderboard')).json(); assert.equal(lb.players[0].name, 'Demise'); assert.ok(!('id' in lb.players[0]), 'leaderboard never exposes ids');
for (let i = 0; i < 8; i++) await call('/api/register', 'POST', { name: 'x' }, null, '9.9.9.9');
assert.equal((await call('/api/register', 'POST', { name: 'x' }, null, '9.9.9.9')).status, 429, 'registration rate limit');
assert.equal((await call('/api/me', 'DELETE', null, tok)).status, 200); assert.equal((await call('/api/me', 'GET', null, tok)).status, 401, 'account deleted');
assert.equal((await call('/api/me', 'OPTIONS')).status, 204);
console.log('PASS: register, hashed secret, auth, sanitising, counter cap, leaderboard privacy, rate limit, delete, CORS, no-DB');
