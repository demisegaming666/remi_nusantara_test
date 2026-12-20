/* Remi Nusantara service worker: serves over-the-air updated files.
 * Files come from the newest complete "remi-ota-*" cache (one that has an __ota_ok marker).
 * With no such cache this worker does nothing, so the bundled app loads as normal.
 * A new update that fails to start (3 navigations without a health ping) is rolled back. */
const PREFIX = 'remi-ota-', META = 'remi-ota-meta';
const SCOPE = self.registration.scope;
const OK = SCOPE + '__ota_ok';
let active = null, at = 0;

async function getActive(force) {
  if (!force && Date.now() - at < 3000) return active;
  const keys = (await caches.keys()).filter(k => k.startsWith(PREFIX) && k !== META).sort().reverse();
  active = null;
  for (const k of keys) { if (await (await caches.open(k)).match(OK)) { active = k; break; } }
  at = Date.now();
  return active;
}
async function metaGet(name) { const r = await (await caches.open(META)).match(SCOPE + name); return r ? r.json().catch(() => null) : null; }
async function metaPut(name, data) { await (await caches.open(META)).put(SCOPE + name, new Response(JSON.stringify(data))); }
async function metaDel(name) { await (await caches.open(META)).delete(SCOPE + name); }

async function rollbackIfUnhealthy(name) {
  const t = await metaGet('trial');
  if (!t || t.name !== name || t.healthy) return false;
  if (t.launches >= 2) {
    let rev = '';
    try { const m = await (await caches.open(name)).match(OK); rev = (await m.json()).rev || ''; } catch (e) {}
    const bad = (await metaGet('bad')) || [];
    if (rev) { bad.push(rev); await metaPut('bad', bad.slice(-20)); }
    await caches.delete(name); await metaDel('trial'); active = null; at = 0;
    return true;
  }
  t.launches++; await metaPut('trial', t);
  return false;
}

async function ranged(req, res) {
  const h = req.headers.get('range');
  if (!h) return res;
  const m = /bytes=(\d*)-(\d*)/.exec(h);
  if (!m) return res;
  const buf = await res.clone().arrayBuffer(), size = buf.byteLength;
  let s = m[1] ? +m[1] : 0, e = m[2] ? +m[2] : size - 1;
  if (!m[1] && m[2]) { s = size - +m[2]; e = size - 1; }
  e = Math.min(e, size - 1);
  if (s > e || s >= size) return new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + size } });
  return new Response(buf.slice(s, e + 1), { status: 206, headers: {
    'content-type': res.headers.get('content-type') || 'application/octet-stream',
    'content-range': `bytes ${s}-${e}/${size}`, 'content-length': String(e - s + 1), 'accept-ranges': 'bytes' } });
}

async function serve(req, rel, retried) {
  const name = await getActive();
  if (name) {
    if (req.mode === 'navigate' && rel === 'index.html' && !retried) {
      if (await rollbackIfUnhealthy(name)) return serve(req, rel, true);
    }
    const hit = await (await caches.open(name)).match(SCOPE + rel);
    if (hit) return ranged(req, hit);
  }
  return fetch(req);
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => { await self.clients.claim(); await getActive(true); })()));
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || !req.url.startsWith(SCOPE)) return;
  let rel = req.url.slice(SCOPE.length).split('#')[0].split('?')[0];
  if (!rel || rel.endsWith('/')) rel += 'index.html';
  if (rel === 'sw.js' || rel === 'ota-manifest.json' || rel.startsWith('__ota')) return;
  e.respondWith(serve(req, rel, false));
});
self.addEventListener('message', e => {
  const d = e.data || [], port = e.ports && e.ports[0];
  const done = () => { try { port && port.postMessage('ok'); } catch (x) {} };
  if (d.t === 'applied') e.waitUntil((async () => { await metaPut('trial', { name: d.name, launches: 0, healthy: false }); await getActive(true); done(); })());
  else if (d.t === 'healthy') e.waitUntil((async () => { const t = await metaGet('trial'); if (t && !t.healthy) { t.healthy = true; await metaPut('trial', t); } done(); })());
  else if (d.t === 'refresh') e.waitUntil((async () => { await getActive(true); done(); })());
});
