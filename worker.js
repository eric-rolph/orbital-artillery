/**
 * Orbital Artillery — Signaling, Bidirectional Relay & Matchmaking Worker
 * =====================================================================
 *
 * A Cloudflare Worker (ES Modules) fronting SQLite-backed Durable Objects:
 *   • One RoomDurableObject per 4-char room code (`idFromName(code)`)
 *   • Supports BOTH Couch Party mode (`mode=couch`: Screen + 2 Phone slots)
 *     and Online 1v1 mode (`mode=online`: Host=P1 + Guest=P2 + Spectators)
 *   • WebRTC P2P primary transport with transparent bidirectional WebSocket
 *     relay fallback (`input` Guest->Host, `state`/`event` Host->Guest/Phone)
 *   • `/api/ice` STUN + optional Cloudflare Calls ephemeral TURN credentials
 *   • `/api/quickmatch` FIFO matchmaking queue on a dedicated DO instance
 */

// ---------------------------------------------------------------------------
// Worker entrypoint — pure router. Static files are served by Static Assets
// BEFORE this runs; we only handle `/api/*` and `/health`.
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    switch (url.pathname) {
      case '/api/screen':
        return openRoomAsScreen(request, env);
      case '/api/join':
        return joinRoomAsController(request, env);
      case '/api/quickmatch':
        return joinQuickMatch(request, env);
      case '/api/ice':
        return getIceConfig(env);
      case '/health':
        return new Response('ok', { headers: { 'content-type': 'text/plain' } });
      default:
        if (env.ASSETS) return env.ASSETS.fetch(request);
        return new Response('Not found', { status: 404 });
    }
  },
};

// Unambiguous alphabet: no I/O/0/1 so a code read off a screen can't be mistyped.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Cryptographically-random 4-char room code. 32^4 ≈ 1M combinations. */
export function makeRoomCode() {
  const bytes = new Uint32Array(4);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < 4; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return code;
}

/** Provide STUN + optional ephemeral Cloudflare TURN ICE servers. */
async function getIceConfig(env = {}) {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];

  // Optional static TURN env configuration
  if (env.TURN_URLS && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
    iceServers.push({
      urls: env.TURN_URLS.split(',').map((s) => s.trim()).filter(Boolean),
      username: env.TURN_USERNAME,
      credential: env.TURN_CREDENTIAL,
    });
  }

  // Ephemeral Cloudflare Calls / Realtime TURN credentials (1TB/mo free tier)
  if (env.CF_TURN_TOKEN_ID && env.CF_TURN_API_TOKEN) {
    try {
      const resp = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${env.CF_TURN_TOKEN_ID}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.CF_TURN_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: 3600 }),
        },
      );
      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data?.iceServers)) {
          iceServers.push(...data.iceServers);
        } else if (data?.iceServers) {
          iceServers.push(data.iceServers);
        }
      }
    } catch {
      // Graceful degradation to STUN + WS relay fallback
    }
  }

  return new Response(JSON.stringify({ iceServers }), {
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

function openRoomAsScreen(request, env) {
  if (request.headers.get('Upgrade') !== 'websocket') {
    return new Response('Expected a WebSocket upgrade', { status: 426 });
  }
  const url = new URL(request.url);
  const requested = (url.searchParams.get('code') || '').toUpperCase();
  const code = /^[A-Z2-9]{4}$/.test(requested) ? requested : makeRoomCode();
  const mode = url.searchParams.get('mode') === 'online' ? 'online' : 'couch';
  return forwardToRoom(request, env, code, 'screen', mode);
}

function joinRoomAsController(request, env) {
  if (request.headers.get('Upgrade') !== 'websocket') {
    return new Response('Expected a WebSocket upgrade', { status: 426 });
  }
  const url = new URL(request.url);
  const code = (url.searchParams.get('code') || '').toUpperCase();
  if (!/^[A-Z2-9]{4}$/.test(code)) {
    return new Response('Invalid room code', { status: 400 });
  }
  return forwardToRoom(request, env, code, 'controller');
}

function joinQuickMatch(request, env) {
  if (request.headers.get('Upgrade') !== 'websocket') {
    return new Response('Expected a WebSocket upgrade', { status: 426 });
  }
  return forwardToRoom(request, env, '__QUICKMATCH__', 'matchmake');
}

function forwardToRoom(request, env, code, role, mode) {
  const id = env.ROOMS.idFromName(code);
  const stub = env.ROOMS.get(id);
  const doUrl = new URL(request.url);
  doUrl.searchParams.set('code', code);
  doUrl.searchParams.set('role', role);
  if (mode) doUrl.searchParams.set('mode', mode);
  return stub.fetch(new Request(doUrl.toString(), request));
}

// ===========================================================================
// Durable Object — one live game room (or the __QUICKMATCH__ queue).
// ===========================================================================
export class RoomDurableObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.nextSpecId = 1;

    state.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS room (
          id         INTEGER PRIMARY KEY CHECK (id = 1),
          code       TEXT,
          created_at INTEGER
        );
      `);
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_meta (
          key TEXT PRIMARY KEY,
          val TEXT
        );
      `);
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS players (
          slot       INTEGER PRIMARY KEY,
          joined_at  INTEGER,
          connected  INTEGER NOT NULL DEFAULT 1
        );
      `);
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get('role');
    const code = (url.searchParams.get('code') || '').toUpperCase();
    const mode = url.searchParams.get('mode') === 'online' ? 'online' : 'couch';
    const spectate = url.searchParams.get('spectate') === '1';

    const { 0: client, 1: server } = new WebSocketPair();

    if (role === 'screen') {
      this.attachScreen(server, code, mode);
    } else if (role === 'controller') {
      this.attachController(server, spectate);
    } else if (role === 'matchmake') {
      this.attachMatchmaker(server);
    } else {
      return new Response('Unknown role', { status: 400 });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  /** Queue or pair two players looking for an online Quick Match. */
  attachMatchmaker(server) {
    const waiting = this.state.getWebSockets('mm-wait');
    if (waiting.length > 0) {
      const partner = waiting[0];
      const code = makeRoomCode();
      this.state.acceptWebSocket(server, ['mm-done']);
      server.serializeAttachment({ role: 'mm-done' });
      try {
        partner.send(JSON.stringify({ type: 'matched', role: 'host', code }));
        partner.close(1000, 'matched');
      } catch {}
      try {
        server.send(JSON.stringify({ type: 'matched', role: 'guest', code }));
        server.close(1000, 'matched');
      } catch {}
      return;
    }

    this.state.acceptWebSocket(server, ['mm-wait']);
    server.serializeAttachment({ role: 'mm-wait' });
    server.send(JSON.stringify({ type: 'queued' }));
  }

  /** Register the desktop Screen (or Online Host) socket and hand it its room code. */
  attachScreen(server, code, mode = 'couch') {
    for (const old of this.state.getWebSockets('screen')) {
      try { old.close(4010, 'replaced'); } catch {}
    }

    this.sql.exec(
      `INSERT INTO room (id, code, created_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET code = excluded.code, created_at = excluded.created_at`,
      code,
      Date.now(),
    );
    this.sql.exec(
      `INSERT INTO room_meta (key, val) VALUES ('mode', ?)
         ON CONFLICT(key) DO UPDATE SET val = excluded.val`,
      mode,
    );

    this.state.acceptWebSocket(server, ['screen']);
    server.serializeAttachment({ role: 'screen', mode });

    // Preserve exact payload shape `{ type: 'room-created', code }` in couch mode
    // for backwards compatibility; include `mode` in online mode.
    const createdMsg = mode === 'online'
      ? { type: 'room-created', code, mode }
      : { type: 'room-created', code };
    server.send(JSON.stringify(createdMsg));

    for (const c of this.state.getWebSockets('controller')) {
      const meta = c.deserializeAttachment();
      if (meta?.slot) server.send(JSON.stringify({ type: 'player-joined', playerId: meta.slot }));
    }
    for (const sp of this.state.getWebSockets('spectator')) {
      const meta = sp.deserializeAttachment();
      if (meta?.specId) server.send(JSON.stringify({ type: 'spectator-joined', specId: meta.specId }));
    }
  }

  /** Register a joining controller/guest or spectator. */
  attachController(server, spectateOnly = false) {
    const screens = this.state.getWebSockets('screen');
    if (screens.length === 0) {
      this.state.acceptWebSocket(server, ['reject']);
      server.send(JSON.stringify({ type: 'error', reason: 'no-room', message: 'No screen is hosting this room.' }));
      server.close(4004, 'no-room');
      return;
    }

    const mode = screens[0].deserializeAttachment()?.mode || 'couch';

    if (spectateOnly) {
      return this.attachSpectator(server, screens, mode);
    }

    const used = new Set(
      this.state.getWebSockets('controller').map((ws) => ws.deserializeAttachment()?.slot).filter(Boolean),
    );
    const candidateSlots = mode === 'online' ? [2] : [1, 2];
    let slot = null;
    for (const s of candidateSlots) {
      if (!used.has(s)) { slot = s; break; }
    }

    if (slot === null) {
      if (mode === 'online') {
        // Extra friends opening an active online match link become live spectators!
        return this.attachSpectator(server, screens, mode);
      }
      this.state.acceptWebSocket(server, ['reject']);
      server.send(JSON.stringify({ type: 'error', reason: 'full', message: 'This room already has two players.' }));
      server.close(4001, 'full');
      return;
    }

    this.state.acceptWebSocket(server, ['controller', `p${slot}`]);
    server.serializeAttachment({ role: 'controller', slot });

    this.sql.exec(
      `INSERT INTO players (slot, joined_at, connected) VALUES (?, ?, 1)
         ON CONFLICT(slot) DO UPDATE SET joined_at = excluded.joined_at, connected = 1`,
      slot,
      Date.now(),
    );

    const joinedMsg = mode === 'online'
      ? { type: 'joined', playerId: slot, role: 'player', mode }
      : { type: 'joined', playerId: slot };
    server.send(JSON.stringify(joinedMsg));
    for (const s of screens) s.send(JSON.stringify({ type: 'player-joined', playerId: slot }));
  }

  attachSpectator(server, screens, mode) {
    const specId = `s${this.nextSpecId++}`;
    this.state.acceptWebSocket(server, ['spectator', specId]);
    server.serializeAttachment({ role: 'spectator', specId });
    server.send(JSON.stringify({ type: 'joined', playerId: 0, role: 'spectator', specId, mode }));
    for (const s of screens) {
      s.send(JSON.stringify({ type: 'spectator-joined', specId }));
    }
  }

  webSocketMessage(ws, message) {
    const meta = ws.deserializeAttachment() || {};
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }

    // Relay fallback: Controller/Guest -> Screen/Host
    if (msg.type === 'input' && meta.role === 'controller' && meta.slot) {
      for (const s of this.state.getWebSockets('screen')) {
        s.send(JSON.stringify({ type: 'input', from: meta.slot, data: msg.data }));
      }
      return;
    }

    // Bidirectional relay: Screen/Host -> Controllers & Spectators
    if ((msg.type === 'state' || msg.type === 'event') && meta.role === 'screen') {
      const payload = JSON.stringify({ type: msg.type, data: msg.data });
      if (msg.target) {
        const tag = typeof msg.target === 'string' && msg.target.startsWith('s')
          ? msg.target
          : `p${msg.target}`;
        for (const t of this.state.getWebSockets(tag)) {
          try { t.send(payload); } catch {}
        }
      } else {
        for (const c of this.state.getWebSockets('controller')) {
          try { c.send(payload); } catch {}
        }
        for (const sp of this.state.getWebSockets('spectator')) {
          try { sp.send(payload); } catch {}
        }
      }
      return;
    }

    if (msg.type !== 'signal') return;

    if (meta.role === 'controller') {
      for (const s of this.state.getWebSockets('screen')) {
        s.send(JSON.stringify({ type: 'signal', from: meta.slot, data: msg.data }));
      }
    } else if (meta.role === 'spectator') {
      for (const s of this.state.getWebSockets('screen')) {
        s.send(JSON.stringify({ type: 'signal', from: meta.specId, data: msg.data }));
      }
    } else if (meta.role === 'screen') {
      const tag = typeof msg.target === 'string' && msg.target.startsWith('s')
        ? msg.target
        : `p${msg.target}`;
      const targets = this.state.getWebSockets(tag);
      for (const t of targets) {
        t.send(JSON.stringify({ type: 'signal', from: 'screen', data: msg.data }));
      }
    }
  }

  webSocketClose(ws) {
    this.handleGone(ws);
  }

  webSocketError(ws) {
    this.handleGone(ws);
  }

  handleGone(ws) {
    const meta = ws.deserializeAttachment() || {};
    if (meta.role === 'controller' && meta.slot) {
      this.sql.exec(`UPDATE players SET connected = 0 WHERE slot = ?`, meta.slot);
      for (const s of this.state.getWebSockets('screen')) {
        try { s.send(JSON.stringify({ type: 'player-left', playerId: meta.slot })); } catch {}
      }
    } else if (meta.role === 'spectator' && meta.specId) {
      for (const s of this.state.getWebSockets('screen')) {
        try { s.send(JSON.stringify({ type: 'spectator-left', specId: meta.specId })); } catch {}
      }
    } else if (meta.role === 'screen') {
      const others = this.state.getWebSockets('screen').filter((s) => s !== ws);
      if (others.length === 0) {
        for (const c of this.state.getWebSockets('controller')) {
          try { c.send(JSON.stringify({ type: 'screen-disconnected' })); } catch {}
        }
        for (const sp of this.state.getWebSockets('spectator')) {
          try { sp.send(JSON.stringify({ type: 'screen-disconnected' })); } catch {}
        }
      }
    }
  }
}
