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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return json({ ok: true, service: 'remi-room-relay', version: 1 });
    const match = url.pathname.match(/^\/room\/([1-6][A-HJ-NP-Z2-9]{5})$/i);
    if (!match) return json({ error: 'Use /room/{roomCode} or /health' }, 404);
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
