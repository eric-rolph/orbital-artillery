import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker, { RoomDurableObject } from '../worker.js';

function createMockSocket() {
  const sent = [];
  let attachment = null;
  let closed = null;
  return {
    sent,
    get closed() { return closed; },
    send(msg) { sent.push(JSON.parse(msg)); },
    close(code, reason) { closed = { code, reason }; },
    serializeAttachment(obj) { attachment = obj; },
    deserializeAttachment() { return attachment; },
  };
}

function createMockDoState() {
  const sockets = [];
  const queries = [];
  return {
    queries,
    storage: {
      sql: {
        exec(sql, ...params) { queries.push({ sql, params }); },
      },
    },
    blockConcurrencyWhile(fn) { return fn(); },
    acceptWebSocket(ws, tags = []) {
      sockets.push({ ws, tags });
    },
    getWebSockets(tag) {
      return sockets
        .filter((entry) => !entry.ws.closed && (!tag || entry.tags.includes(tag)))
        .map((entry) => entry.ws);
    },
    removeClosed(ws) {
      ws.close(1000, 'closed');
    },
  };
}

describe('Worker HTTP router', () => {
  it('responds ok on /health', async () => {
    const res = await worker.fetch(new Request('https://example.com/health'), {});
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok');
  });

  it('requires WebSocket upgrade on /api/screen and /api/join', async () => {
    const screenRes = await worker.fetch(new Request('https://example.com/api/screen'), {});
    assert.equal(screenRes.status, 426);

    const joinRes = await worker.fetch(new Request('https://example.com/api/join?code=ABCD'), {});
    assert.equal(joinRes.status, 426);
  });

  it('rejects invalid room codes on /api/join with 400', async () => {
    const badCodes = ['', 'ABC', 'ABCDE', 'AB01', 'ab!@'];
    for (const code of badCodes) {
      const req = new Request(`https://example.com/api/join?code=${encodeURIComponent(code)}`, {
        headers: { Upgrade: 'websocket' },
      });
      const res = await worker.fetch(req, {});
      assert.equal(res.status, 400, `expected 400 for code "${code}"`);
    }
  });

  it('forwards valid /api/join upgrade to matching Durable Object room', async () => {
    let seenCode = null;
    let seenUrl = null;
    const env = {
      ROOMS: {
        idFromName(code) { seenCode = code; return `id:${code}`; },
        get() {
          return {
            async fetch(req) {
              seenUrl = new URL(req.url);
              return new Response('forwarded', { status: 200 });
            },
          };
        },
      },
    };
    const req = new Request('https://example.com/api/join?code=akre', {
      headers: { Upgrade: 'websocket' },
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.equal(seenCode, 'AKRE');
    assert.equal(seenUrl.searchParams.get('code'), 'AKRE');
    assert.equal(seenUrl.searchParams.get('role'), 'controller');
  });

  it('returns STUN ICE config on /api/ice', async () => {
    const res = await worker.fetch(new Request('https://example.com/api/ice'), {});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.iceServers));
    assert.ok(body.iceServers.some((s) => String(s.urls).includes('stun:')));
  });

  it('requires WebSocket upgrade on /api/quickmatch', async () => {
    const res = await worker.fetch(new Request('https://example.com/api/quickmatch'), {});
    assert.equal(res.status, 426);
  });

  it('returns 404 when no ASSETS binding matches unknown route', async () => {
    const res = await worker.fetch(new Request('https://example.com/unknown'), {});
    assert.equal(res.status, 404);
  });
});

describe('RoomDurableObject signaling, online mode & quickmatch', () => {
  it('supports online mode (host=P1, guest=P2, extras=spectator) and bidirectional state relay', () => {
    const state = createMockDoState();
    const room = new RoomDurableObject(state, {});

    const host = createMockSocket();
    room.attachScreen(host, 'ONL2', 'online');
    assert.deepEqual(host.sent[0], { type: 'room-created', code: 'ONL2', mode: 'online' });

    const guest = createMockSocket();
    room.attachController(guest);
    assert.deepEqual(guest.sent[0], { type: 'joined', playerId: 2, role: 'player', mode: 'online' });
    assert.deepEqual(host.sent[1], { type: 'player-joined', playerId: 2 });

    const spec = createMockSocket();
    room.attachController(spec);
    assert.equal(spec.sent[0].type, 'joined');
    assert.equal(spec.sent[0].role, 'spectator');
    assert.equal(spec.sent[0].playerId, 0);

    // Bidirectional state relay from host -> guest & spectator
    room.webSocketMessage(host, JSON.stringify({ type: 'state', data: { st: 1.5 } }));
    assert.deepEqual(guest.sent[1], { type: 'state', data: { st: 1.5 } });
    assert.deepEqual(spec.sent[1], { type: 'state', data: { st: 1.5 } });
  });

  it('pairs two players in quickmatch queue into a shared room code', () => {
    const state = createMockDoState();
    const room = new RoomDurableObject(state, {});

    const q1 = createMockSocket();
    room.attachMatchmaker(q1);
    assert.deepEqual(q1.sent[0], { type: 'queued' });

    const q2 = createMockSocket();
    room.attachMatchmaker(q2);
    assert.equal(q1.sent[1].type, 'matched');
    assert.equal(q1.sent[1].role, 'host');
    assert.equal(q2.sent[0].type, 'matched');
    assert.equal(q2.sent[0].role, 'guest');
    assert.equal(q1.sent[1].code, q2.sent[0].code);
    assert.match(q1.sent[1].code, /^[A-Z2-9]{4}$/);
  });

  it('rejects controllers when no screen is hosting the room', () => {
    const state = createMockDoState();
    const room = new RoomDurableObject(state, {});
    const c1 = createMockSocket();
    room.attachController(c1);

    assert.equal(c1.sent.length, 1);
    assert.equal(c1.sent[0].type, 'error');
    assert.equal(c1.sent[0].reason, 'no-room');
    assert.equal(c1.closed.code, 4004);
  });

  it('assigns slots 1 and 2, rejects a 3rd player, and routes signals + relay inputs', () => {
    const state = createMockDoState();
    const room = new RoomDurableObject(state, {});

    const screen = createMockSocket();
    room.attachScreen(screen, 'HY7R');
    assert.deepEqual(screen.sent[0], { type: 'room-created', code: 'HY7R' });

    const p1 = createMockSocket();
    room.attachController(p1);
    assert.deepEqual(p1.sent[0], { type: 'joined', playerId: 1 });
    assert.deepEqual(screen.sent[1], { type: 'player-joined', playerId: 1 });

    const p2 = createMockSocket();
    room.attachController(p2);
    assert.deepEqual(p2.sent[0], { type: 'joined', playerId: 2 });
    assert.deepEqual(screen.sent[2], { type: 'player-joined', playerId: 2 });

    const p3 = createMockSocket();
    room.attachController(p3);
    assert.equal(p3.sent[0].type, 'error');
    assert.equal(p3.sent[0].reason, 'full');
    assert.equal(p3.closed.code, 4001);

    // Screen -> specific player signaling
    room.webSocketMessage(screen, JSON.stringify({ type: 'signal', target: 2, data: { sdp: 'offer-2' } }));
    assert.deepEqual(p2.sent[1], { type: 'signal', from: 'screen', data: { sdp: 'offer-2' } });
    assert.equal(p1.sent.length, 1);

    // Controller -> Screen signaling
    room.webSocketMessage(p1, JSON.stringify({ type: 'signal', data: { candidate: 'ice-1' } }));
    assert.deepEqual(screen.sent[3], { type: 'signal', from: 1, data: { candidate: 'ice-1' } });

    // Relay fallback input forwarding
    room.webSocketMessage(p2, JSON.stringify({ type: 'input', data: { t: 'fire' } }));
    assert.deepEqual(screen.sent[4], { type: 'input', from: 2, data: { t: 'fire' } });

    // Malformed JSON is ignored safely
    assert.doesNotThrow(() => room.webSocketMessage(p1, 'not-json{'));

    // Player disconnect notifies screen; screen disconnect notifies remaining players
    state.removeClosed(p1);
    room.webSocketClose(p1);
    assert.deepEqual(screen.sent[5], { type: 'player-left', playerId: 1 });

    state.removeClosed(screen);
    room.webSocketClose(screen);
    assert.deepEqual(p2.sent[2], { type: 'screen-disconnected' });
  });
});

describe('Static frontend pages', () => {
  const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
  for (const file of ['index.html', 'screen.html', 'controller.html', 'harness.html', 'play.html']) {
    it(`${file} declares an inline favicon to avoid 404 console errors`, () => {
      const html = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.match(html, /<link\s+rel="icon"\s+href="data:image\/svg\+xml/i);
    });
  }
});
