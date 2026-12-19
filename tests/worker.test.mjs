import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker, { ROOM_CODE_RE, RoomDurableObject } from '../worker.js';

function createMockSocket({ throwOnSend = false } = {}) {
  const sent = [];
  let attachment = null;
  let closed = null;
  return {
    sent,
    get closed() { return closed; },
    send(msg) {
      if (throwOnSend) throw new Error('socket send failed');
      sent.push(JSON.parse(msg));
    },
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

  it('rejects invalid room codes (including I, O, 0, 1) on /api/join with 400', async () => {
    const badCodes = ['', 'ABC', 'ABCDE', 'AB01', 'ABIO', 'AOBC', 'ab!@'];
    for (const code of badCodes) {
      const req = new Request(`https://example.com/api/join?code=${encodeURIComponent(code)}`, {
        headers: { Upgrade: 'websocket' },
      });
      const res = await worker.fetch(req, {});
      assert.equal(res.status, 400, `expected 400 for code "${code}"`);
    }
    assert.equal(ROOM_CODE_RE.test('HY7R'), true);
    assert.equal(ROOM_CODE_RE.test('ABIO'), false);
    assert.equal(ROOM_CODE_RE.test('AB01'), false);
  });

  it('requires host token to target a specific room code on /api/screen', async () => {
    let seenCode = null;
    let seenToken = null;
    const env = {
      ROOMS: {
        idFromName(code) { seenCode = code; return `id:${code}`; },
        get() {
          return {
            async fetch(req) {
              const u = new URL(req.url);
              seenToken = u.searchParams.get('token');
              return new Response('forwarded', { status: 200 });
            },
          };
        },
      },
    };

    // Without token, requested code HY7R is NOT targeted — a fresh code is minted.
    await worker.fetch(new Request('https://example.com/api/screen?code=HY7R', {
      headers: { Upgrade: 'websocket' },
    }), env);
    assert.equal(ROOM_CODE_RE.test(seenCode), true);
    assert.equal(seenToken, null);

    // With token + valid code, requested code and token are forwarded.
    await worker.fetch(new Request('https://example.com/api/screen?code=hy7r&token=secret-tok', {
      headers: { Upgrade: 'websocket' },
    }), env);
    assert.equal(seenCode, 'HY7R');
    assert.equal(seenToken, 'secret-tok');

    // Codes with I/O/0/1 are rejected even with a token; fresh code minted instead.
    await worker.fetch(new Request('https://example.com/api/screen?code=ABIO&token=secret-tok', {
      headers: { Upgrade: 'websocket' },
    }), env);
    assert.notEqual(seenCode, 'ABIO');
    assert.equal(ROOM_CODE_RE.test(seenCode), true);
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

  it('returns 404 when no ASSETS binding matches unknown route', async () => {
    const res = await worker.fetch(new Request('https://example.com/unknown'), {});
    assert.equal(res.status, 404);
  });
});

describe('RoomDurableObject signaling & relay', () => {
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
    assert.equal(screen.sent[0].type, 'room-created');
    assert.equal(screen.sent[0].code, 'HY7R');
    assert.match(screen.sent[0].hostToken, /^[0-9a-f]{32}$/);
    assert.equal(screen.deserializeAttachment().hostToken, screen.sent[0].hostToken);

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

    // Malformed or primitive JSON is ignored safely
    assert.doesNotThrow(() => room.webSocketMessage(p1, 'not-json{'));
    assert.doesNotThrow(() => room.webSocketMessage(p1, 'null'));

    // Player disconnect notifies screen; screen disconnect notifies remaining players
    state.removeClosed(p1);
    room.webSocketClose(p1);
    assert.deepEqual(screen.sent[5], { type: 'player-left', playerId: 1 });

    state.removeClosed(screen);
    room.webSocketClose(screen);
    assert.deepEqual(p2.sent[2], { type: 'screen-disconnected' });
  });

  it('requires matching hostToken before replacing active screen (4010) and guards send failures', () => {
    const state = createMockDoState();
    const room = new RoomDurableObject(state, {});

    const s1 = createMockSocket();
    room.attachScreen(s1, 'HY7R');
    const hostToken = s1.sent[0].hostToken;

    const p1 = createMockSocket();
    room.attachController(p1);

    // Unauthenticated takeover attempt (missing or wrong token) is rejected and does NOT close s1
    const bad1 = createMockSocket();
    room.attachScreen(bad1, 'HY7R');
    assert.equal(bad1.sent[0].type, 'error');
    assert.equal(bad1.sent[0].reason, 'unauthorized');
    assert.equal(bad1.closed.code, 4003);
    assert.equal(s1.closed, null);

    const bad2 = createMockSocket();
    room.attachScreen(bad2, 'HY7R', 'wrong-token');
    assert.equal(bad2.closed.code, 4003);
    assert.equal(s1.closed, null);

    // Matching token replaces s1 with 4010 and replays connected controller
    const s2 = createMockSocket();
    room.attachScreen(s2, 'HY7R', hostToken);
    assert.deepEqual(s1.closed, { code: 4010, reason: 'replaced' });
    assert.deepEqual(s2.sent[0], { type: 'room-created', code: 'HY7R', hostToken });
    assert.deepEqual(s2.sent[1], { type: 'player-joined', playerId: 1 });

    // Send failure on dead/broken socket does not throw in webSocketMessage
    const throwingTarget = createMockSocket({ throwOnSend: true });
    state.acceptWebSocket(throwingTarget, ['controller', 'p2']);
    throwingTarget.serializeAttachment({ role: 'controller', slot: 2 });
    assert.doesNotThrow(() =>
      room.webSocketMessage(s2, JSON.stringify({ type: 'signal', target: 2, data: { sdp: 'x' } })),
    );

    const throwingScreen = createMockSocket({ throwOnSend: true });
    state.acceptWebSocket(throwingScreen, ['screen']);
    throwingScreen.serializeAttachment({ role: 'screen', hostToken });
    assert.doesNotThrow(() =>
      room.webSocketMessage(p1, JSON.stringify({ type: 'input', data: { t: 'fire' } })),
    );
    assert.doesNotThrow(() =>
      room.webSocketMessage(p1, JSON.stringify({ type: 'signal', data: { candidate: 'c' } })),
    );
  });
});

describe('Static frontend pages', () => {
  const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
  for (const file of ['index.html', 'screen.html', 'controller.html', 'harness.html']) {
    it(`${file} declares an inline favicon to avoid 404 console errors`, () => {
      const html = fs.readFileSync(path.join(publicDir, file), 'utf8');
      assert.match(html, /<link\s+rel="icon"\s+href="data:image\/svg\+xml/i);
    });
  }
});
