/* ==========================================================================
 * Orbital Artillery — Screen & Host Signaling + Multi-Peer WebRTC Mesh
 * ==========================================================================
 *
 * One Screen/Host talks to remote phones, guests, and optional spectators.
 * Because WebRTC is point-to-point, we maintain a Map<peerId, Peer> where
 * every entry holds its own RTCPeerConnection, RTCDataChannel, and early-ICE
 * queue, all multiplexed over a single signaling WebSocket tagged by peer id.
 *
 * The Screen/Host is always the offerer and each remote client is always the
 * answerer, so roles are fixed and there is no glare. If P2P fails (cellular /
 * symmetric NAT), the Durable Object relays inputs & state snapshots over the
 * signaling socket transparently.
 * ========================================================================== */

// Default STUN config; upgraded lazily from `/api/ice` when TURN is configured.
export const RTC_CONFIG = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

export const RECONNECT_DELAY_MS = 1500;

/** Pure helper translating transport flags into lobby slot state + label. */
export function getPlayerSlotState(ready, relay, hasPeer) {
  if (ready) {
    return { state: 'ready', status: relay ? 'ready ✔ (relay)' : 'ready ✔' };
  }
  if (hasPeer) {
    return { state: 'joined', status: 'connecting…' };
  }
  return { state: 'empty', status: 'waiting…' };
}

export function createScreenNetwork(callbacks = {}, deps = {}) {
  const WebSocketCtor = deps.WebSocket || globalThis.WebSocket;
  const RTCPeerConnectionCtor = deps.RTCPeerConnection || globalThis.RTCPeerConnection;
  const RTCSessionDescriptionCtor = deps.RTCSessionDescription || globalThis.RTCSessionDescription;
  const RTCIceCandidateCtor = deps.RTCIceCandidate || globalThis.RTCIceCandidate;
  const storage = deps.storage ?? globalThis.sessionStorage;
  const loc = deps.location || globalThis.location;
  const schedule = deps.setTimeout || globalThis.setTimeout;
  const logger = deps.logger || console;
  const fetchFn = deps.fetch === undefined ? globalThis.fetch : deps.fetch;
  const mode = deps.mode === 'online' ? 'online' : 'couch';

  /** @type {Map<number|string, {pc: RTCPeerConnection, dc: RTCDataChannel|null, ready: boolean, pending: RTCIceCandidateInit[]}>} */
  const peers = new Map();
  const relayPlayers = new Set();
  const spectators = new Set();
  let rtcConfig = RTC_CONFIG;
  let signalSocket = null;
  let roomCode = deps.initialCode || '';
  let closedIntentionally = false;

  async function refreshIceConfig() {
    if (!fetchFn || deps.iceUrl === false) return;
    try {
      const resp = await fetchFn(deps.iceUrl || '/api/ice');
      if (resp && resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
          rtcConfig = { iceServers: data.iceServers };
        }
      }
    } catch {
      // Keep default STUN config
    }
  }

  function isPlayerReady(id) {
    return !!peers.get(id)?.ready || relayPlayers.has(id);
  }

  function isPlayerRelay(id) {
    return relayPlayers.has(id);
  }

  function hasPeer(id) {
    return peers.has(id);
  }

  function bothReady() {
    return isPlayerReady(1) && isPlayerReady(2);
  }

  function getSlotState(id) {
    return getPlayerSlotState(isPlayerReady(id), isPlayerRelay(id), hasPeer(id));
  }

  function sendSignal(targetId, data) {
    const openState = WebSocketCtor.OPEN ?? 1;
    if (signalSocket && signalSocket.readyState === openState) {
      signalSocket.send(JSON.stringify({ type: 'signal', target: targetId, data }));
    }
  }

  /** Send a state/event payload to one peer (preferring open P2P DataChannel). */
  function sendToPeer(peerId, type, data) {
    const peer = peers.get(peerId);
    if (peer && peer.ready && peer.dc && peer.dc.readyState === 'open') {
      try {
        peer.dc.send(JSON.stringify({ type, data }));
        return true;
      } catch {}
    }
    const openState = WebSocketCtor.OPEN ?? 1;
    if (signalSocket && signalSocket.readyState === openState) {
      try {
        signalSocket.send(JSON.stringify({ type, target: peerId, data }));
        return true;
      } catch {}
    }
    return false;
  }

  /** Broadcast a state snapshot or discrete event to all active remote peers & spectators. */
  function broadcast(type, data) {
    const targets = new Set([...peers.keys(), ...relayPlayers, ...spectators]);
    if (targets.size === 0) return;
    const rawDc = JSON.stringify({ type, data });
    let needRelay = false;
    for (const id of targets) {
      const peer = peers.get(id);
      if (peer && peer.ready && peer.dc && peer.dc.readyState === 'open') {
        try {
          peer.dc.send(rawDc);
          continue;
        } catch {}
      }
      needRelay = true;
    }
    if (needRelay) {
      const openState = WebSocketCtor.OPEN ?? 1;
      if (signalSocket && signalSocket.readyState === openState) {
        try {
          signalSocket.send(JSON.stringify({ type, data }));
        } catch {}
      }
    }
  }

  function teardownPeer(peerId) {
    const peer = peers.get(peerId);
    if (!peer) return;
    peers.delete(peerId);
    peer.pending.length = 0;
    try { peer.dc && peer.dc.close(); } catch {}
    try { peer.pc.close(); } catch {}
    if (typeof peerId === 'number') {
      callbacks.onPlayerConnectionChange?.(peerId, false);
      callbacks.onLobbyChange?.();
    }
  }

  function wireDataChannel(peerId, dc) {
    dc.addEventListener('open', () => {
      const peer = peers.get(peerId);
      if (!peer || peer.dc !== dc) return;
      peer.ready = true;
      // P2P won — clear any earlier relay flag so snapshots don't double-send!
      if (typeof peerId === 'number') {
        relayPlayers.delete(peerId);
        callbacks.onPlayerConnectionChange?.(peerId, true);
        callbacks.onLobbyChange?.();
        callbacks.onPlayerReady?.(peerId);
      } else {
        callbacks.onSpectatorReady?.(peerId);
      }
    });
    dc.addEventListener('close', () => {
      const peer = peers.get(peerId);
      if (!peer || peer.dc !== dc) return;
      peer.ready = false;
      if (typeof peerId === 'number') {
        callbacks.onPlayerConnectionChange?.(peerId, false);
        callbacks.onPlayerDropped?.(peerId);
      }
    });
    // Gameplay hot path — entirely P2P over WebRTC.
    dc.addEventListener('message', (ev) => {
      const peer = peers.get(peerId);
      if (!peer || peer.dc !== dc) return;
      if (typeof peerId !== 'number') return; // spectators cannot send inputs
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      callbacks.onControllerInput?.(peerId, msg);
    });
  }

  async function startPeer(peerId) {
    teardownPeer(peerId);

    const pc = new RTCPeerConnectionCtor(rtcConfig);
    const peer = { pc, dc: null, ready: false, pending: [] };
    peers.set(peerId, peer);
    if (typeof peerId === 'number') callbacks.onLobbyChange?.();

    const dc = pc.createDataChannel('input', { ordered: true });
    peer.dc = dc;
    wireDataChannel(peerId, dc);

    pc.addEventListener('icecandidate', (e) => {
      if (peers.get(peerId) !== peer) return;
      if (e.candidate) sendSignal(peerId, { candidate: e.candidate });
    });

    pc.addEventListener('connectionstatechange', () => {
      const current = peers.get(peerId);
      if (!current || current.pc !== pc) return;
      // 'disconnected' is transient (e.g. Wi-Fi blip) and self-heals; only
      // terminal states mark the player down.
      if (['failed', 'closed'].includes(pc.connectionState)) {
        current.pending.length = 0;
        if (typeof peerId === 'number' && !relayPlayers.has(peerId)) {
          callbacks.onPlayerConnectionChange?.(peerId, false);
        }
      } else if (pc.connectionState === 'connected') {
        if (typeof peerId === 'number' && current.dc && current.dc.readyState === 'open') {
          callbacks.onPlayerConnectionChange?.(peerId, true);
        }
      }
    });

    const offer = await pc.createOffer();
    if (peers.get(peerId) !== peer) return;
    await pc.setLocalDescription(offer);
    if (peers.get(peerId) !== peer) return;
    sendSignal(peerId, { sdp: pc.localDescription });
  }

  async function handleSignal(peerId, data) {
    const peer = peers.get(peerId);
    if (!peer || !data || typeof data !== 'object') return;
    const { pc } = peer;

    if (data.sdp) {
      const desc = RTCSessionDescriptionCtor ? new RTCSessionDescriptionCtor(data.sdp) : data.sdp;
      await pc.setRemoteDescription(desc);
      if (peers.get(peerId) !== peer) return;
      for (const c of peer.pending.splice(0)) {
        if (peers.get(peerId) !== peer) return;
        try {
          const cand = RTCIceCandidateCtor ? new RTCIceCandidateCtor(c) : c;
          await pc.addIceCandidate(cand);
          if (peers.get(peerId) !== peer) return;
        } catch (err) {
          if (peers.get(peerId) !== peer) return;
          logger.warn('ICE add failed', err);
        }
      }
    } else if (data.candidate) {
      if (pc.remoteDescription && pc.remoteDescription.type) {
        try {
          const cand = RTCIceCandidateCtor ? new RTCIceCandidateCtor(data.candidate) : data.candidate;
          await pc.addIceCandidate(cand);
          if (peers.get(peerId) !== peer) return;
        } catch (err) {
          if (peers.get(peerId) !== peer) return;
          logger.warn('ICE add failed', err);
        }
      } else {
        if (
          pc.signalingState === 'closed' ||
          pc.connectionState === 'closed' ||
          pc.connectionState === 'failed'
        ) {
          return;
        }
        if (peer.pending.length < 64) {
          peer.pending.push(data.candidate);
        }
      }
    }
  }

  function handleSignalingMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {
      case 'room-created':
        roomCode = msg.code;
        callbacks.onRoomReady?.(msg.code);
        break;
      case 'player-joined':
        startPeer(msg.playerId).catch((err) => logger.warn('startPeer failed', err));
        break;
      case 'player-left': {
        const hadPeer = peers.has(msg.playerId);
        const hadRelay = relayPlayers.delete(msg.playerId);
        teardownPeer(msg.playerId);
        if (!hadPeer && hadRelay) {
          callbacks.onPlayerConnectionChange?.(msg.playerId, false);
        }
        callbacks.onPlayerDropped?.(msg.playerId);
        break;
      }
      case 'spectator-joined':
        if (msg.specId) {
          spectators.add(msg.specId);
          startPeer(msg.specId).catch((err) => logger.warn('startPeer spectator failed', err));
          callbacks.onSpectatorCountChange?.(spectators.size);
        }
        break;
      case 'spectator-left':
        if (msg.specId) {
          spectators.delete(msg.specId);
          teardownPeer(msg.specId);
          callbacks.onSpectatorCountChange?.(spectators.size);
        }
        break;
      case 'signal':
        handleSignal(msg.from, msg.data).catch((err) => logger.warn('handleSignal failed', err));
        break;
      case 'input':
        // Relay fallback: first frame also announces the player as ready.
        if (!msg.from || !msg.data || typeof msg.data !== 'object') break;
        if (!relayPlayers.has(msg.from)) {
          relayPlayers.add(msg.from);
          callbacks.onPlayerConnectionChange?.(msg.from, true);
          callbacks.onLobbyChange?.();
          callbacks.onPlayerReady?.(msg.from);
        }
        callbacks.onControllerInput?.(msg.from, msg.data);
        break;
    }
  }

  function connect(overrideCode) {
    closedIntentionally = false;
    if (overrideCode && /^[A-Z2-9]{4}$/.test(overrideCode)) {
      roomCode = overrideCode;
    }
    const proto = loc.protocol === 'https:' ? 'wss' : 'ws';
    let stored = '';
    if (!deps.disableStorage) {
      try { stored = storage?.getItem?.('oa-room') || ''; } catch {}
    }
    const prev = roomCode || stored;
    const params = [];
    if (/^[A-Z2-9]{4}$/.test(prev)) params.push(`code=${prev}`);
    if (mode === 'online') params.push('mode=online');
    const qs = params.length > 0 ? `?${params.join('&')}` : '';

    refreshIceConfig();
    signalSocket = new WebSocketCtor(`${proto}://${loc.host}/api/screen${qs}`);

    signalSocket.addEventListener('message', (ev) => {
      handleSignalingMessage(ev.data);
    });

    signalSocket.addEventListener('close', (ev) => {
      if (closedIntentionally) return;
      // 4010 = another screen took over this room; abandon it to avoid ping-pong.
      if (ev.code === 4010) {
        roomCode = '';
        try { storage?.removeItem?.('oa-room'); } catch {}
        const tornDown = new Set(peers.keys());
        for (const id of [...peers.keys()]) {
          teardownPeer(id);
        }
        for (const id of [...relayPlayers]) {
          relayPlayers.delete(id);
          if (!tornDown.has(id)) {
            callbacks.onPlayerConnectionChange?.(id, false);
          }
        }
        callbacks.onLobbyChange?.();
      }
      schedule(() => connect(), RECONNECT_DELAY_MS);
    });
  }

  function disconnect() {
    closedIntentionally = true;
    for (const id of [...peers.keys()]) teardownPeer(id);
    relayPlayers.clear();
    spectators.clear();
    try { signalSocket && signalSocket.close(); } catch {}
    signalSocket = null;
  }

  return {
    connect,
    disconnect,
    startPeer,
    handleSignal,
    handleSignalingMessage,
    sendSignal,
    sendToPeer,
    broadcast,
    teardownPeer,
    isPlayerReady,
    isPlayerRelay,
    bothReady,
    hasPeer,
    getSlotState,
    getRoomCode: () => roomCode,
    getSpectatorCount: () => spectators.size,
    peers,
    relayPlayers,
  };
}
