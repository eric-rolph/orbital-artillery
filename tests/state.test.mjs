import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { DT, FIRE_COOLDOWN, TURRET_HIT_R, WIN_SCORE } from '../public/screen/physics.js';
import {
  applyControllerInput,
  createGameState,
  fireTurret,
  handlePlayerDropped,
  maybeStartMatch,
  resetMatch,
  resolveTurretHit,
  startCountdown,
  stepWorld,
} from '../public/screen/state.js';
import { ROOM_CODE_RE, createScreenNetwork, getPlayerSlotState } from '../public/screen/network.js';

describe('Game state & controller input validation', () => {
  it('initializes lobby phase with two positioned turrets and zero scores', () => {
    const state = createGameState({ seed: 42 });
    assert.equal(state.phase, 'lobby');
    assert.equal(state.turrets.length, 2);
    assert.equal(state.turrets[0].id, 1);
    assert.equal(state.turrets[1].id, 2);
    assert.equal(state.turrets[0].score, 0);
    assert.equal(state.turrets[1].score, 0);
    assert.notEqual(state.turrets[0].x, 0);
    assert.notEqual(state.turrets[1].x, 0);
  });

  it('validates aim/power inputs and rejects NaN, Infinity, and bad packets', () => {
    const state = createGameState({ seed: 42 });
    const t1 = state.turrets[0];
    const initialAim = t1.aim;

    assert.equal(applyControllerInput(state, 1, { t: 'aim', a: -0.9 }), true);
    assert.equal(t1.aim, -0.9);

    assert.equal(applyControllerInput(state, 1, { t: 'aim', a: NaN }), false);
    assert.equal(applyControllerInput(state, 1, { t: 'aim', a: Infinity }), false);
    assert.equal(t1.aim, -0.9);

    assert.equal(applyControllerInput(state, 1, { t: 'power', p: 1.8 }), true);
    assert.equal(t1.power, 1);
    assert.equal(applyControllerInput(state, 1, { t: 'power', p: -0.5 }), true);
    assert.equal(t1.power, 0);
    assert.equal(applyControllerInput(state, 1, { t: 'power', p: NaN }), false);
    assert.equal(t1.power, 0);

    assert.equal(applyControllerInput(state, 99, { t: 'aim', a: 1 }), false);
    assert.equal(applyControllerInput(state, 1, null), false);
    assert.notEqual(initialAim, t1.aim);
  });

  it('gates firing on playing phase and FIRE_COOLDOWN', () => {
    const state = createGameState({ seed: 42 });
    assert.equal(applyControllerInput(state, 1, { t: 'fire' }), false);
    assert.equal(state.projectiles.length, 0);

    state.phase = 'playing';
    assert.equal(applyControllerInput(state, 1, { t: 'fire' }), true);
    assert.equal(state.projectiles.length, 1);
    assert.equal(state.turrets[0].cooldown, FIRE_COOLDOWN);

    // Blocked while on cooldown
    assert.equal(fireTurret(state, state.turrets[0]), null);
    assert.equal(state.projectiles.length, 1);

    // Step past cooldown
    const steps = Math.ceil(FIRE_COOLDOWN / DT) + 1;
    for (let i = 0; i < steps; i++) stepWorld(state, DT);
    assert.equal(state.turrets[0].cooldown, 0);
    assert.ok(fireTurret(state, state.turrets[0]));
  });
});

describe('Match lifecycle, scoring & win transitions', () => {
  it('transitions lobby -> countdown -> playing and pauses/resumes on player drop', () => {
    const state = createGameState({ seed: 7 });

    assert.equal(maybeStartMatch(state, false), 'noop');
    assert.equal(state.phase, 'lobby');

    assert.equal(maybeStartMatch(state, true), 'started');
    assert.equal(state.phase, 'countdown');
    assert.equal(state.countdown, 3);

    // Step 3 seconds of countdown -> transitions to playing
    for (let i = 0; i < Math.ceil(3 / DT) + 1; i++) stepWorld(state, DT);
    assert.equal(state.phase, 'playing');
    assert.ok(state.simTime > 3);

    // Fire a shot, then drop a player -> pauses and clears live projectiles
    assert.ok(fireTurret(state, state.turrets[0]));
    assert.equal(state.projectiles.length, 1);
    assert.equal(handlePlayerDropped(state), true);
    assert.equal(state.phase, 'paused');
    assert.equal(state.projectiles.length, 0);

    // Dropping again while paused is a no-op
    assert.equal(handlePlayerDropped(state), false);

    // Both ready again -> resumes directly to playing
    assert.equal(maybeStartMatch(state, true), 'resumed');
    assert.equal(state.phase, 'playing');
  });

  it('awards +1 on normal hit, +2 on sun-grazed hit, and gameover at WIN_SCORE', () => {
    const state = createGameState({ seed: 11 });
    state.phase = 'playing';
    const events = [];
    const hooks = {
      onScore(shooter, proj, points) { events.push({ kind: 'score', id: shooter.id, points }); },
      onGameOver(shooter, proj, points) { events.push({ kind: 'gameover', id: shooter.id, points }); },
    };

    // Normal hit: +1 -> countdown (1.2s)
    const r1 = resolveTurretHit(state, state.turrets[1], { owner: 1, boosted: false }, hooks);
    assert.equal(r1.type, 'score');
    assert.equal(state.turrets[0].score, 1);
    assert.equal(state.turrets[1].flash, 0.8);
    assert.equal(state.phase, 'countdown');
    assert.equal(state.countdown, 1.2);

    // Cannot double-score while outside 'playing'
    assert.equal(resolveTurretHit(state, state.turrets[1], { owner: 1, boosted: true }, hooks), null);
    assert.equal(state.turrets[0].score, 1);

    // Sun-grazed slingshot hit during playing: +2 -> reaches WIN_SCORE (3) -> gameover
    state.phase = 'playing';
    const r2 = resolveTurretHit(state, state.turrets[1], { owner: 1, boosted: true }, hooks);
    assert.equal(r2.type, 'gameover');
    assert.equal(state.turrets[0].score, WIN_SCORE);
    assert.equal(state.phase, 'gameover');
    assert.deepEqual(events, [
      { kind: 'score', id: 1, points: 1 },
      { kind: 'gameover', id: 1, points: 2 },
    ]);
  });

  it('scores at most one turret hit per step and spawns vaporize fx on sun hits', () => {
    const state = createGameState({ seed: 21 });
    state.phase = 'playing';

    // Place a projectile inside the sun -> spawns vaporize fx
    state.projectiles.push({
      x: state.sun.x,
      y: state.sun.y,
      vx: 0,
      vy: 0,
      owner: 1,
      life: 5,
      muzzle: 0,
      inGraze: true,
      enteredGraze: true,
      boosted: false,
      trail: [],
    });
    stepWorld(state, DT);
    assert.equal(state.projectiles.length, 0);
    assert.equal(state.fx.length, 1);
    assert.equal(state.fx[0].type, 'vaporize');

    // Step past fx lifetime -> pruned
    for (let i = 0; i < Math.ceil(0.6 / DT); i++) stepWorld(state, DT);
    assert.equal(state.fx.length, 0);

    // Place TWO enemy-hitting projectiles simultaneously -> only ONE scores and field is cleared
    const t2 = state.turrets[1];
    const out = t2.anchorAngle + t2.planet.rot;
    const hitX = t2.x + Math.cos(out) * (TURRET_HIT_R - 4);
    const hitY = t2.y + Math.sin(out) * (TURRET_HIT_R - 4);
    for (let k = 0; k < 2; k++) {
      state.projectiles.push({
        x: hitX,
        y: hitY,
        vx: 0,
        vy: 0,
        owner: 1,
        life: 5,
        muzzle: 0,
        inGraze: false,
        enteredGraze: false,
        boosted: false,
        trail: [],
      });
    }
    stepWorld(state, DT);
    assert.equal(state.turrets[0].score, 1);
    assert.equal(state.projectiles.length, 0);
    assert.equal(state.phase, 'countdown');
  });

  it('bannerTimer invokes onBannerExpire and resetMatch handles lobby vs countdown', () => {
    const state = createGameState({ seed: 99 });
    let expired = 0;
    state.bannerTimer = 0.05;
    for (let i = 0; i < 10; i++) {
      stepWorld(state, DT, { onBannerExpire: () => { expired++; } });
    }
    assert.equal(expired, 1);
    assert.equal(state.bannerTimer, 0);

    state.turrets[0].score = 3;
    state.turrets[0].cooldown = 0.4;
    state.turrets[1].flash = 0.5;
    assert.equal(resetMatch(state, false), 'lobby');
    assert.equal(state.phase, 'lobby');
    assert.equal(state.turrets[0].score, 0);
    assert.equal(state.turrets[0].cooldown, 0);
    assert.equal(state.turrets[1].flash, 0);

    assert.equal(resetMatch(state, true), 'countdown');
    assert.equal(state.phase, 'countdown');
    assert.equal(state.countdown, 3);

    startCountdown(state, 1.5);
    assert.equal(state.countdown, 1.5);
  });
});

describe('Screen networking & signaling mesh', () => {
  function createMockHarness({ initialRoom = 'HY7R', initialToken = 'tok-1', pcFactory } = {}) {
    const createdSockets = [];
    const createdPcs = [];
    const scheduled = [];
    const warnings = [];

    class MockWebSocket {
      static OPEN = 1;
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.sent = [];
        this.listeners = new Map();
        createdSockets.push(this);
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev);
      }
      send(raw) { this.sent.push(JSON.parse(raw)); }
    }

    class MockDataChannel {
      constructor(label, opts) {
        this.label = label;
        this.opts = opts;
        this.readyState = 'connecting';
        this.listeners = new Map();
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev);
      }
      close() { this.readyState = 'closed'; }
    }

    class MockRTCPeerConnection {
      constructor(cfg) {
        this.cfg = cfg;
        this.connectionState = 'new';
        this.signalingState = 'stable';
        this.localDescription = null;
        this.remoteDescription = null;
        this.addedIce = [];
        this.listeners = new Map();
        this.channels = [];
        createdPcs.push(this);
        if (pcFactory) pcFactory(this);
      }
      createDataChannel(label, opts) {
        const dc = new MockDataChannel(label, opts);
        this.channels.push(dc);
        return dc;
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev);
      }
      async createOffer() { return { type: 'offer', sdp: 'v=0-offer' }; }
      async setLocalDescription(desc) { this.localDescription = desc; }
      async setRemoteDescription(desc) { this.remoteDescription = desc; }
      async addIceCandidate(cand) { this.addedIce.push(cand); }
      close() {
        this.connectionState = 'closed';
        this.signalingState = 'closed';
      }
    }

    const store = new Map();
    if (initialRoom) store.set('oa-room', initialRoom);
    if (initialToken) store.set('oa-token', initialToken);
    const events = [];
    const net = createScreenNetwork(
      {
        onRoomReady: (code) => events.push(['room', code]),
        onPlayerConnectionChange: (id, up) => events.push(['conn', id, up]),
        onLobbyChange: () => events.push(['lobby']),
        onPlayerReady: (id) => events.push(['ready', id]),
        onPlayerDropped: (id) => events.push(['dropped', id]),
        onControllerInput: (id, msg) => events.push(['input', id, msg]),
      },
      {
        WebSocket: MockWebSocket,
        RTCPeerConnection: MockRTCPeerConnection,
        RTCSessionDescription: class MockSessionDescription { constructor(d) { Object.assign(this, d); } },
        RTCIceCandidate: class MockIceCandidate { constructor(c) { Object.assign(this, c); } },
        storage: {
          getItem: (k) => store.get(k) || null,
          setItem: (k, v) => store.set(k, v),
          removeItem: (k) => store.delete(k),
        },
        location: { protocol: 'https:', host: 'orbital.example' },
        setTimeout: (fn, ms) => scheduled.push({ fn, ms }),
        logger: { warn: (...args) => warnings.push(args) },
      },
    );

    return { net, createdSockets, createdPcs, scheduled, store, events, warnings };
  }

  it('getPlayerSlotState maps transport flags to lobby states', () => {
    assert.deepEqual(getPlayerSlotState(false, false, false), { state: 'empty', status: 'waiting…' });
    assert.deepEqual(getPlayerSlotState(false, false, true), { state: 'joined', status: 'connecting…' });
    assert.deepEqual(getPlayerSlotState(true, false, true), { state: 'ready', status: 'ready ✔' });
    assert.deepEqual(getPlayerSlotState(true, true, false), { state: 'ready', status: 'ready ✔ (relay)' });
  });

  it('manages offerer WebRTC peer lifecycle, early ICE queuing, relay fallback, and 4010 takeover', async () => {
    const { net, createdSockets, createdPcs, scheduled, store, events } = createMockHarness();

    net.connect();
    assert.equal(createdSockets.length, 1);
    assert.equal(createdSockets[0].url, 'wss://orbital.example/api/screen?code=HY7R&token=tok-1');

    const ws = createdSockets[0];
    ws.emit('message', { data: JSON.stringify({ type: 'room-created', code: 'HY7R', hostToken: 'tok-1' }) });
    assert.equal(net.getRoomCode(), 'HY7R');
    assert.equal(net.getHostToken(), 'tok-1');

    // Player 1 joins -> screen creates offerer PC + DataChannel and sends offer
    ws.emit('message', { data: JSON.stringify({ type: 'player-joined', playerId: 1 }) });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(createdPcs.length, 1);
    assert.equal(ws.sent[0].type, 'signal');
    assert.equal(ws.sent[0].target, 1);
    assert.equal(ws.sent[0].data.sdp.type, 'offer');

    // Early ICE arrives before answer -> queued, then flushed after SDP answer
    await net.handleSignal(1, { candidate: { candidate: 'ice-early' } });
    assert.equal(createdPcs[0].addedIce.length, 0);
    await net.handleSignal(1, { sdp: { type: 'answer', sdp: 'v=0-answer' } });
    assert.equal(createdPcs[0].addedIce.length, 1);
    assert.equal(createdPcs[0].addedIce[0].candidate, 'ice-early');

    // DataChannel opens -> P1 ready and P2P input delivered
    const dc1 = createdPcs[0].channels[0];
    dc1.readyState = 'open';
    dc1.emit('open', {});
    assert.equal(net.isPlayerReady(1), true);
    dc1.emit('message', { data: JSON.stringify({ t: 'aim', a: 0.5 }) });

    // Player 2 falls back to DO WebSocket relay
    ws.emit('message', { data: JSON.stringify({ type: 'input', from: 2, data: { t: 'fire' } }) });
    assert.equal(net.isPlayerReady(2), true);
    assert.equal(net.isPlayerRelay(2), true);
    assert.equal(net.bothReady(), true);

    // Player 1 leaves -> peer torn down and player dropped callback fires
    ws.emit('message', { data: JSON.stringify({ type: 'player-left', playerId: 1 }) });
    assert.equal(net.isPlayerReady(1), false);
    assert.equal(net.hasPeer(1), false);
    assert.equal(net.bothReady(), false);

    // 4010 takeover clears stored room code and token and schedules reconnect
    ws.emit('close', { code: 4010 });
    assert.equal(net.getRoomCode(), '');
    assert.equal(net.getHostToken(), '');
    assert.equal(store.has('oa-room'), false);
    assert.equal(store.has('oa-token'), false);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, 1500);

    // Verify key callbacks fired
    assert.ok(events.some((e) => e[0] === 'room' && e[1] === 'HY7R'));
    assert.ok(events.some((e) => e[0] === 'input' && e[1] === 1 && e[2].t === 'aim'));
    assert.ok(events.some((e) => e[0] === 'input' && e[1] === 2 && e[2].t === 'fire'));
    assert.ok(events.some((e) => e[0] === 'dropped' && e[1] === 1));
  });

  it('ignores open, close, and message events from a torn-down or superseded DataChannel', async () => {
    const { net, createdSockets, createdPcs, events } = createMockHarness();
    net.connect();
    const ws = createdSockets[0];

    await net.startPeer(1);
    const dc1 = createdPcs[0].channels[0];

    // Tear down peer 1 -> stale events on dc1 must be completely ignored
    net.teardownPeer(1);
    events.length = 0;

    dc1.emit('open', {});
    dc1.emit('message', { data: JSON.stringify({ t: 'aim', a: 0.4 }) });
    dc1.emit('close', {});

    assert.deepEqual(events, []);
    assert.equal(net.isPlayerReady(1), false);

    // Re-join creates a fresh peer + dc2; stale dc1 events still ignored
    ws.emit('message', { data: JSON.stringify({ type: 'player-joined', playerId: 1 }) });
    await Promise.resolve();
    await Promise.resolve();
    events.length = 0;

    dc1.emit('open', {});
    dc1.emit('message', { data: JSON.stringify({ t: 'fire' }) });
    dc1.emit('close', {});
    assert.deepEqual(events, []);

    // Active dc2 still delivers events normally
    const dc2 = createdPcs[1].channels[0];
    dc2.emit('open', {});
    dc2.emit('message', { data: JSON.stringify({ t: 'aim', a: -0.3 }) });
    assert.ok(events.some((e) => e[0] === 'ready' && e[1] === 1));
    assert.ok(events.some((e) => e[0] === 'input' && e[1] === 1 && e[2].a === -0.3));
  });

  it('clears peers and relayPlayers and notifies connection callbacks on 4010 room takeover', async () => {
    const { net, createdSockets, store, events } = createMockHarness();
    net.connect();
    const ws = createdSockets[0];
    ws.emit('message', { data: JSON.stringify({ type: 'room-created', code: 'HY7R' }) });

    // Player 1 on P2P + relay, Player 2 on relay-only
    await net.startPeer(1);
    ws.emit('message', { data: JSON.stringify({ type: 'input', from: 1, data: { t: 'aim', a: 0.1 } }) });
    ws.emit('message', { data: JSON.stringify({ type: 'input', from: 2, data: { t: 'fire' } }) });
    assert.equal(net.peers.size, 1);
    assert.equal(net.relayPlayers.size, 2);

    events.length = 0;
    ws.emit('close', { code: 4010 });

    assert.equal(net.getRoomCode(), '');
    assert.equal(store.has('oa-room'), false);
    assert.equal(net.peers.size, 0);
    assert.equal(net.relayPlayers.size, 0);
    assert.deepEqual(
      events.filter((e) => e[0] === 'conn'),
      [
        ['conn', 1, false],
        ['conn', 2, false],
      ],
    );
    assert.ok(events.some((e) => e[0] === 'lobby'));
  });

  it('protects active relay players when peer connection fails/closes and clears pending ICE', async () => {
    const { net, createdSockets, createdPcs, events } = createMockHarness();
    net.connect();
    const ws = createdSockets[0];

    // Player 1 has a peer with queued early ICE AND is active over relay
    await net.startPeer(1);
    await net.handleSignal(1, { candidate: { candidate: 'p1-early' } });
    ws.emit('message', { data: JSON.stringify({ type: 'input', from: 1, data: { t: 'aim', a: 0.2 } }) });
    assert.equal(net.peers.get(1).pending.length, 1);

    // Player 2 has a peer with queued early ICE and NO relay fallback
    await net.startPeer(2);
    await net.handleSignal(2, { candidate: { candidate: 'p2-early' } });
    assert.equal(net.peers.get(2).pending.length, 1);

    events.length = 0;

    // P1's PC fails -> pending ICE cleared, but connection is NOT marked down because relay is active
    createdPcs[0].connectionState = 'failed';
    createdPcs[0].emit('connectionstatechange', {});
    assert.equal(net.peers.get(1).pending.length, 0);
    assert.deepEqual(events.filter((e) => e[0] === 'conn' && e[1] === 1), []);
    assert.equal(net.isPlayerReady(1), true);

    // P2's PC closes -> pending ICE cleared AND connection marked down
    createdPcs[1].connectionState = 'closed';
    createdPcs[1].emit('connectionstatechange', {});
    assert.equal(net.peers.get(2).pending.length, 0);
    assert.deepEqual(events.filter((e) => e[0] === 'conn' && e[1] === 2), [['conn', 2, false]]);
  });

  it('notifies connection down before player dropped when a relay-only player leaves', () => {
    const { net, createdSockets, events } = createMockHarness();
    net.connect();
    const ws = createdSockets[0];

    // Player 2 connects via relay without any WebRTC peer entry
    ws.emit('message', { data: JSON.stringify({ type: 'input', from: 2, data: { t: 'fire' } }) });
    assert.equal(net.hasPeer(2), false);
    assert.equal(net.isPlayerRelay(2), true);

    events.length = 0;
    ws.emit('message', { data: JSON.stringify({ type: 'player-left', playerId: 2 }) });

    assert.equal(net.isPlayerRelay(2), false);
    assert.equal(net.isPlayerReady(2), false);
    assert.deepEqual(events, [
      ['conn', 2, false],
      ['dropped', 2],
    ]);
  });

  it('hardens async peer/signal races, caps early-ICE queue at 64, and catches signaling rejections', async () => {
    let resolveOffer;
    let setLocalCalls = 0;
    let shouldFailOffer = false;

    const { net, createdSockets, createdPcs, warnings } = createMockHarness({
      pcFactory: (pc) => {
        pc.createOffer = () => {
          if (shouldFailOffer) return Promise.reject(new Error('offer-boom'));
          if (resolveOffer) return new Promise((r) => { resolveOffer = () => r({ type: 'offer', sdp: 'late' }); });
          return Promise.resolve({ type: 'offer', sdp: 'v=0-offer' });
        };
        pc.setLocalDescription = async (desc) => {
          setLocalCalls++;
          pc.localDescription = desc;
        };
      },
    });
    net.connect();
    const ws = createdSockets[0];

    // Early-ICE queue caps at 64 candidates and teardownPeer empties pending
    await net.startPeer(1);
    const peer1 = net.peers.get(1);
    for (let i = 0; i < 70; i++) {
      await net.handleSignal(1, { candidate: { candidate: `cand-${i}` } });
    }
    assert.equal(peer1.pending.length, 64);

    // Closed/failed PC rejects new early-ICE candidates
    peer1.pending.length = 0;
    peer1.pc.signalingState = 'closed';
    await net.handleSignal(1, { candidate: { candidate: 'after-close' } });
    assert.equal(peer1.pending.length, 0);

    // teardownPeer clears pending and suppresses stale icecandidate events
    peer1.pc.signalingState = 'stable';
    await net.handleSignal(1, { candidate: { candidate: 'before-teardown' } });
    assert.equal(peer1.pending.length, 1);
    net.teardownPeer(1);
    assert.equal(peer1.pending.length, 0);
    const sentBefore = ws.sent.length;
    peer1.pc.emit('icecandidate', { candidate: { candidate: 'stale-ice' } });
    assert.equal(ws.sent.length, sentBefore);

    // Async race: peer torn down before createOffer resolves -> no setLocalDescription / sendSignal
    setLocalCalls = 0;
    let triggerOffer;
    resolveOffer = true;
    const origPcCount = createdPcs.length;
    const startPromise = net.startPeer(2);
    triggerOffer = resolveOffer;
    resolveOffer = null;
    assert.equal(createdPcs.length, origPcCount + 1);
    net.teardownPeer(2);
    triggerOffer();
    await startPromise;
    assert.equal(setLocalCalls, 0);
    assert.equal(ws.sent.length, sentBefore);

    // Rejected startPeer / handleSignal from signaling messages are caught and logged
    shouldFailOffer = true;
    ws.emit('message', { data: JSON.stringify({ type: 'player-joined', playerId: 1 }) });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], 'startPeer failed');
  });

  it('requires valid ROOM_CODE_RE + token to resume, clears on 4003, and ignores null/malformed JSON', () => {
    assert.equal(ROOM_CODE_RE.test('HY7R'), true);
    assert.equal(ROOM_CODE_RE.test('ABIO'), false);
    assert.equal(ROOM_CODE_RE.test('AB01'), false);

    // Missing token -> connects without ?code=
    const noTok = createMockHarness({ initialRoom: 'HY7R', initialToken: '' });
    noTok.net.connect();
    assert.equal(noTok.createdSockets[0].url, 'wss://orbital.example/api/screen');

    // Invalid alphabet code (I/O/0/1) -> connects without ?code=
    const badCode = createMockHarness({ initialRoom: 'ABIO', initialToken: 'tok-1' });
    badCode.net.connect();
    assert.equal(badCode.createdSockets[0].url, 'wss://orbital.example/api/screen');

    // Malformed / non-object JSON is safely ignored; 4003 clears stored room + token
    const h = createMockHarness({ initialRoom: 'HY7R', initialToken: 'tok-1' });
    h.net.connect();
    const ws = h.createdSockets[0];
    assert.doesNotThrow(() => ws.emit('message', { data: 'bad-json{' }));
    assert.doesNotThrow(() => ws.emit('message', { data: 'null' }));
    ws.emit('message', { data: JSON.stringify({ type: 'room-created', code: 'HY7R', hostToken: 'tok-2' }) });
    assert.equal(h.store.get('oa-token'), 'tok-2');

    ws.emit('close', { code: 4003 });
    assert.equal(h.net.getRoomCode(), '');
    assert.equal(h.net.getHostToken(), '');
    assert.equal(h.store.has('oa-room'), false);
    assert.equal(h.store.has('oa-token'), false);
    assert.equal(h.scheduled.length, 1);
  });
});

describe('Controller input & JSON guards', () => {
  const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

  it('guards rect.width <= 0 in setPowerFromEvent, malformed WS JSON, and I/O/0/1 in room codes', () => {
    const src = fs.readFileSync(path.join(publicDir, 'controller.js'), 'utf8');
    const makeEl = (id) => ({
      id,
      value: '',
      textContent: '',
      innerHTML: '',
      disabled: false,
      style: { setProperty() {} },
      classList: { add() {}, remove() {} },
      listeners: new Map(),
      addEventListener(t, fn) {
        if (!this.listeners.has(t)) this.listeners.set(t, []);
        this.listeners.get(t).push(fn);
      },
      append() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
    });
    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    };
    const sockets = [];
    class MockWs {
      static OPEN = 1;
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.listeners = new Map();
        sockets.push(this);
      }
      addEventListener(t, fn) {
        if (!this.listeners.has(t)) this.listeners.set(t, []);
        this.listeners.get(t).push(fn);
      }
      emit(t, ev) {
        for (const fn of this.listeners.get(t) || []) fn(ev);
      }
      close() {}
    }

    const ctx = vm.createContext({
      location: { href: 'https://orbital.example/controller.html', protocol: 'https:', host: 'orbital.example' },
      URL,
      WebSocket: MockWs,
      document: {
        documentElement: { style: { setProperty() {} } },
        body: { classList: { add() {}, remove() {} } },
        getElementById: getEl,
        addEventListener() {},
      },
      window: { addEventListener() {} },
      navigator: {},
      requestAnimationFrame: () => 0,
      setTimeout,
      clearTimeout,
      console,
      Math,
      Number,
    });

    // Boot with zero-width powerTrack: power must stay 0.5 (not NaN)
    vm.runInContext(src, ctx);
    assert.equal(vm.runInContext('power', ctx), 0.5);
    assert.equal(getEl('power-pct').textContent, '');

    // Input handler strips I/O/0/1
    const codeInput = getEl('code-input');
    codeInput.value = 'a1o2i';
    for (const fn of codeInput.listeners.get('input') || []) fn();
    assert.equal(codeInput.value, 'A2');

    // Valid code opens WS, and malformed/null WS frames do not throw
    codeInput.value = 'HY7R';
    for (const fn of getEl('connect-btn').listeners.get('click') || []) fn();
    assert.equal(sockets.length, 1);
    assert.doesNotThrow(() => sockets[0].emit('message', { data: 'not-json{' }));
    assert.doesNotThrow(() => sockets[0].emit('message', { data: 'null' }));
  });
});

describe('Screen ES module & harness compatibility', () => {
  const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

  it('screen.html loads screen.js as an ES module', () => {
    const html = fs.readFileSync(path.join(publicDir, 'screen.html'), 'utf8');
    assert.match(html, /<script\s+type="module"\s+src="\/screen\.js"><\/script>/);
  });

  it('screen.js exposes turrets, projectiles, and phase window accessors for harness.html', () => {
    const entry = fs.readFileSync(path.join(publicDir, 'screen.js'), 'utf8');
    assert.match(entry, /Object\.defineProperties\(window,/);
    assert.match(entry, /\bturrets:/);
    assert.match(entry, /\bprojectiles:/);
    assert.match(entry, /\bphase:/);

    // Simulate harness.html's sw.eval(...) expressions against the accessor contract
    const state = createGameState({ seed: 10 });
    const sandbox = vm.createContext({});
    Object.defineProperties(sandbox, {
      turrets: { get: () => state.turrets, configurable: true },
      projectiles: {
        get: () => state.projectiles,
        set: (v) => { state.projectiles = v; },
        configurable: true,
      },
      phase: {
        get: () => state.phase,
        set: (v) => { state.phase = v; },
        configurable: true,
      },
    });
    applyControllerInput(state, 1, { t: 'aim', a: -0.9 });
    applyControllerInput(state, 1, { t: 'power', p: 0.8 });
    assert.equal(vm.runInContext('turrets[0].aim', sandbox), -0.9);
    assert.equal(vm.runInContext('turrets[0].power', sandbox), 0.8);
    vm.runInContext('phase = "playing"', sandbox);
    assert.equal(state.phase, 'playing');
    applyControllerInput(state, 1, { t: 'fire' });
    assert.equal(vm.runInContext('projectiles.length', sandbox), 1);
  });
});
