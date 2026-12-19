/* ==========================================================================
 * Orbital Artillery — Screen Signaling & Multi-Peer WebRTC Mesh
 * ==========================================================================
 *
 * One Screen talks to up to TWO phones simultaneously. Because WebRTC is
 * point-to-point, the Screen maintains a Map<playerId, Peer> where every
 * entry holds its own RTCPeerConnection, RTCDataChannel, and early-ICE queue,
 * all multiplexed over a single signaling WebSocket tagged by player id.
 *
 * The Screen is always the offerer and each phone is always the answerer, so
 * roles are fixed and there is no glare. If P2P fails (cellular / symmetric
 * NAT), the Durable Object relays controller inputs over the signaling socket.
 * ========================================================================== */

// Public STUN only (no TURN): on a LAN host candidates connect directly with
// zero server bandwidth; STUN handles cross-subnet NAT without adding a relay.
export const RTC_CONFIG = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

export const RECONNECT_DELAY_MS = 1500;
export const ROOM_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;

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

  /** @type {Map<number, {pc: RTCPeerConnection, dc: RTCDataChannel|null, ready: boolean, pending: RTCIceCandidateInit[]}>} */
  const peers = new Map();
  const relayPlayers = new Set();
  let signalSocket = null;
  let roomCode = '';
  let hostToken = '';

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

  function sendSignal(playerId, data) {
    const openState = WebSocketCtor.OPEN ?? 1;
    if (signalSocket && signalSocket.readyState === openState) {
      try {
        signalSocket.send(JSON.stringify({ type: 'signal', target: playerId, data }));
      } catch {}
    }
  }

  function teardownPeer(playerId) {
    const peer = peers.get(playerId);
    if (!peer) return;
    peers.delete(playerId);
    peer.pending.length = 0;
    try { peer.dc && peer.dc.close(); } catch {}
    try { peer.pc.close(); } catch {}
    callbacks.onPlayerConnectionChange?.(playerId, false);
    callbacks.onLobbyChange?.();
  }

  function wireDataChannel(playerId, dc) {
    dc.addEventListener('open', () => {
      const peer = peers.get(playerId);
      if (!peer || peer.dc !== dc) return;
      peer.ready = true;
      callbacks.onPlayerConnectionChange?.(playerId, true);
      callbacks.onLobbyChange?.();
      callbacks.onPlayerReady?.(playerId);
    });
    dc.addEventListener('close', () => {
      const peer = peers.get(playerId);
      if (!peer || peer.dc !== dc) return;
      peer.ready = false;
      callbacks.onPlayerConnectionChange?.(playerId, false);
      callbacks.onPlayerDropped?.(playerId);
    });
    // Gameplay hot path — entirely P2P over WebRTC.
    dc.addEventListener('message', (ev) => {
      const peer = peers.get(playerId);
      if (!peer || peer.dc !== dc) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      callbacks.onControllerInput?.(playerId, msg);
    });
  }

  async function startPeer(playerId) {
    teardownPeer(playerId);

    const pc = new RTCPeerConnectionCtor(RTC_CONFIG);
    const peer = { pc, dc: null, ready: false, pending: [] };
    peers.set(playerId, peer);
    callbacks.onLobbyChange?.();

    const dc = pc.createDataChannel('input', { ordered: true });
    peer.dc = dc;
    wireDataChannel(playerId, dc);

    pc.addEventListener('icecandidate', (e) => {
      if (peers.get(playerId) !== peer) return;
      if (e.candidate) sendSignal(playerId, { candidate: e.candidate });
    });

    pc.addEventListener('connectionstatechange', () => {
      const current = peers.get(playerId);
      if (!current || current.pc !== pc) return;
      // 'disconnected' is transient (e.g. Wi-Fi blip) and self-heals; only
      // terminal states mark the player down.
      if (['failed', 'closed'].includes(pc.connectionState)) {
        current.pending.length = 0;
        if (!relayPlayers.has(playerId)) {
          callbacks.onPlayerConnectionChange?.(playerId, false);
        }
      } else if (pc.connectionState === 'connected') {
        if (current.dc && current.dc.readyState === 'open') {
          callbacks.onPlayerConnectionChange?.(playerId, true);
        }
      }
    });

    const offer = await pc.createOffer();
    if (peers.get(playerId) !== peer) return;
    await pc.setLocalDescription(offer);
    if (peers.get(playerId) !== peer) return;
    sendSignal(playerId, { sdp: pc.localDescription });
  }

  async function handleSignal(playerId, data) {
    const peer = peers.get(playerId);
    if (!peer || !data || typeof data !== 'object') return;
    const { pc } = peer;

    if (data.sdp) {
      const desc = RTCSessionDescriptionCtor ? new RTCSessionDescriptionCtor(data.sdp) : data.sdp;
      await pc.setRemoteDescription(desc);
      if (peers.get(playerId) !== peer) return;
      for (const c of peer.pending.splice(0)) {
        if (peers.get(playerId) !== peer) return;
        try {
          const cand = RTCIceCandidateCtor ? new RTCIceCandidateCtor(c) : c;
          await pc.addIceCandidate(cand);
          if (peers.get(playerId) !== peer) return;
        } catch (err) {
          if (peers.get(playerId) !== peer) return;
          logger.warn('ICE add failed', err);
        }
      }
    } else if (data.candidate) {
      if (pc.remoteDescription && pc.remoteDescription.type) {
        try {
          const cand = RTCIceCandidateCtor ? new RTCIceCandidateCtor(data.candidate) : data.candidate;
          await pc.addIceCandidate(cand);
          if (peers.get(playerId) !== peer) return;
        } catch (err) {
          if (peers.get(playerId) !== peer) return;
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
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'room-created':
        roomCode = msg.code;
        if (typeof msg.hostToken === 'string') hostToken = msg.hostToken;
        try {
          storage?.setItem?.('oa-room', roomCode);
          if (hostToken) storage?.setItem?.('oa-token', hostToken);
        } catch {}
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

  function connect() {
    const proto = loc.protocol === 'https:' ? 'wss' : 'ws';
    let stored = '';
    let storedToken = '';
    try {
      stored = storage?.getItem?.('oa-room') || '';
      storedToken = storage?.getItem?.('oa-token') || '';
    } catch {}
    const prev = roomCode || stored;
    const prevToken = hostToken || storedToken;
    const resume = ROOM_CODE_RE.test(prev) && prevToken
      ? `?code=${prev}&token=${encodeURIComponent(prevToken)}`
      : '';
    signalSocket = new WebSocketCtor(`${proto}://${loc.host}/api/screen${resume}`);

    signalSocket.addEventListener('message', (ev) => {
      handleSignalingMessage(ev.data);
    });

    signalSocket.addEventListener('close', (ev) => {
      // 4010 = another screen took over this room; abandon it to avoid ping-pong.
      // 4003 = unauthorized / stale host token; drop stored room+token so reconnect mints fresh.
      if (ev.code === 4010 || ev.code === 4003) {
        roomCode = '';
        hostToken = '';
        try {
          storage?.removeItem?.('oa-room');
          storage?.removeItem?.('oa-token');
        } catch {}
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
      schedule(connect, RECONNECT_DELAY_MS);
    });
  }

  return {
    connect,
    startPeer,
    handleSignal,
    handleSignalingMessage,
    sendSignal,
    teardownPeer,
    isPlayerReady,
    isPlayerRelay,
    bothReady,
    hasPeer,
    getSlotState,
    getRoomCode: () => roomCode,
    getHostToken: () => hostToken,
    peers,
    relayPlayers,
  };
}
