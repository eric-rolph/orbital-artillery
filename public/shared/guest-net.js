/* ==========================================================================
 * Orbital Artillery — Guest / Spectator WebRTC Answerer + Relay Client
 * ==========================================================================
 *
 * Connects to an Online Host room (`/api/join?code=XXXX`):
 *   • Receives Player 2 (or Spectator) assignment from RoomDurableObject.
 *   • Fetches `/api/ice` (STUN + optional Cloudflare TURN) and completes the
 *     WebRTC answerer handshake.
 *   • Streams controller inputs to Host over RTCDataChannel and receives
 *     ~25Hz world snapshots + discrete events back over P2P.
 *   • Falls back transparently to the Durable Object WebSocket relay after 3.5s
 *     (or if P2P fails), automatically upgrading back if P2P finishes later.
 * ========================================================================== */

const DEFAULT_ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const RELAY_FALLBACK_MS = 3500;

export function createGuestNetwork(callbacks = {}, deps = {}) {
  const WebSocketCtor = deps.WebSocket || globalThis.WebSocket;
  const RTCPeerConnectionCtor = deps.RTCPeerConnection || globalThis.RTCPeerConnection;
  const RTCSessionDescriptionCtor = deps.RTCSessionDescription || globalThis.RTCSessionDescription;
  const RTCIceCandidateCtor = deps.RTCIceCandidate || globalThis.RTCIceCandidate;
  const loc = deps.location || globalThis.location;
  const fetchFn = deps.fetch === undefined ? globalThis.fetch : deps.fetch;
  const logger = deps.logger || console;

  let ws = null;
  let pc = null;
  let channel = null;
  let playerId = 0;
  let role = 'player';
  let roomCode = '';
  let relayMode = false;
  let relayTimer = null;
  let screenOnline = true;
  let pendingIce = [];
  let rtcConfig = DEFAULT_ICE;
  let forceRelay = false;

  async function refreshIceConfig() {
    if (!fetchFn) return;
    try {
      const resp = await fetchFn('/api/ice');
      if (resp && resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
          rtcConfig = { iceServers: data.iceServers };
        }
      }
    } catch {}
  }

  function wsSignal(data) {
    const open = WebSocketCtor.OPEN ?? 1;
    if (ws && ws.readyState === open) {
      ws.send(JSON.stringify({ type: 'signal', data }));
    }
  }

  function engageRelay() {
    const open = WebSocketCtor.OPEN ?? 1;
    if (relayMode || !ws || ws.readyState !== open || !screenOnline) return;
    relayMode = true;
    // Immediately announce readiness over relay so Host transitions out of
    // Warmup Bot / Lobby right away without waiting for first user keypress.
    if (role !== 'spectator') {
      try { ws.send(JSON.stringify({ type: 'input', data: { t: 'hello' } })); } catch {}
    }
    callbacks.onTransportChange?.('relay');
    callbacks.onReady?.({ playerId, role, transport: 'relay' });
  }

  function scheduleRelayFallback() {
    clearTimeout(relayTimer);
    relayTimer = setTimeout(() => {
      if (channel && channel.readyState === 'open') return;
      engageRelay();
    }, RELAY_FALLBACK_MS);
  }

  function createPeer() {
    const myPc = new RTCPeerConnectionCtor(rtcConfig);
    pc = myPc;

    myPc.addEventListener('icecandidate', (e) => {
      if (pc === myPc && e.candidate) wsSignal({ candidate: e.candidate });
    });

    myPc.addEventListener('datachannel', (e) => {
      if (pc !== myPc) return;
      const ch = e.channel;
      channel = ch;

      ch.addEventListener('open', () => {
        if (channel !== ch) return;
        clearTimeout(relayTimer);
        relayMode = false;
        screenOnline = true;
        callbacks.onTransportChange?.('p2p');
        callbacks.onReady?.({ playerId, role, transport: 'p2p' });
      });

      ch.addEventListener('close', () => {
        if (channel !== ch) return;
        const open = WebSocketCtor.OPEN ?? 1;
        if (ws && ws.readyState === open && screenOnline) {
          engageRelay();
        } else {
          callbacks.onDisconnected?.();
        }
      });

      ch.addEventListener('message', (ev) => {
        if (channel !== ch) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'state') callbacks.onState?.(msg.data);
        else if (msg.type === 'event') callbacks.onEvent?.(msg.data);
      });
    });

    myPc.addEventListener('connectionstatechange', () => {
      if (pc !== myPc) return;
      if (['failed', 'closed'].includes(myPc.connectionState)) {
        const open = WebSocketCtor.OPEN ?? 1;
        if (ws && ws.readyState === open && screenOnline) engageRelay();
        else callbacks.onDisconnected?.();
      }
    });
  }

  async function handleSignal(data) {
    if (!data || typeof data !== 'object' || forceRelay) return;
    screenOnline = true;

    if (data.sdp) {
      if (pc && pc.remoteDescription) {
        const oldPc = pc;
        pc = null;
        channel = null;
        pendingIce = [];
        try { oldPc.close(); } catch {}
      }
      if (!pc) createPeer();
      const desc = RTCSessionDescriptionCtor ? new RTCSessionDescriptionCtor(data.sdp) : data.sdp;
      await pc.setRemoteDescription(desc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      wsSignal({ sdp: pc.localDescription });
      for (const c of pendingIce.splice(0)) {
        try {
          const cand = RTCIceCandidateCtor ? new RTCIceCandidateCtor(c) : c;
          await pc.addIceCandidate(cand);
        } catch (err) {
          logger.warn('Guest ICE add failed', err);
        }
      }
    } else if (data.candidate) {
      if (!pc) createPeer();
      if (pc.remoteDescription && pc.remoteDescription.type) {
        try {
          const cand = RTCIceCandidateCtor ? new RTCIceCandidateCtor(data.candidate) : data.candidate;
          await pc.addIceCandidate(cand);
        } catch (err) {
          logger.warn('Guest ICE add failed', err);
        }
      } else if (pendingIce.length < 64) {
        pendingIce.push(data.candidate);
      }
    }
  }

  async function connect(code, opts = {}) {
    disconnect();
    roomCode = String(code || '').toUpperCase();
    forceRelay = !!opts.forceRelay;
    screenOnline = true;

    await refreshIceConfig();

    const proto = loc.protocol === 'https:' ? 'wss' : 'ws';
    const specQs = opts.spectate ? '&spectate=1' : '';
    const sock = new WebSocketCtor(`${proto}://${loc.host}/api/join?code=${roomCode}${specQs}`);
    ws = sock;

    sock.addEventListener('message', async (ev) => {
      if (ws !== sock) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      switch (msg.type) {
        case 'joined':
          playerId = msg.playerId ?? 2;
          role = msg.role || (playerId === 0 ? 'spectator' : 'player');
          callbacks.onJoined?.({ playerId, role, mode: msg.mode || 'online' });
          if (forceRelay) {
            engageRelay();
          } else {
            createPeer();
            scheduleRelayFallback();
          }
          break;
        case 'signal':
          handleSignal(msg.data).catch((err) => logger.warn('Guest signal failed', err));
          break;
        case 'state':
          callbacks.onState?.(msg.data);
          break;
        case 'event':
          callbacks.onEvent?.(msg.data);
          break;
        case 'screen-disconnected':
          screenOnline = false;
          callbacks.onHostOffline?.();
          break;
        case 'error':
          callbacks.onError?.(msg.message || 'Could not join room.', msg.reason);
          disconnect();
          break;
      }
    });

    sock.addEventListener('error', () => {
      if (ws === sock) callbacks.onError?.('Connection error. Check the code and try again.');
    });

    sock.addEventListener('close', () => {
      if (ws === sock && !playerId) {
        callbacks.onError?.('Room not found or closed.');
      }
    });
  }

  function disconnect() {
    clearTimeout(relayTimer);
    const oldWs = ws;
    const oldPc = pc;
    ws = null;
    pc = null;
    channel = null;
    playerId = 0;
    relayMode = false;
    pendingIce = [];
    try { oldWs && oldWs.close(); } catch {}
    try { oldPc && oldPc.close(); } catch {}
  }

  function transportUp() {
    if (channel && channel.readyState === 'open') return true;
    const open = WebSocketCtor.OPEN ?? 1;
    return relayMode && ws && ws.readyState === open;
  }

  function sendInput(obj) {
    if (role === 'spectator') return;
    if (channel && channel.readyState === 'open') {
      try { channel.send(JSON.stringify(obj)); return; } catch {}
    }
    const open = WebSocketCtor.OPEN ?? 1;
    if (relayMode && ws && ws.readyState === open) {
      try { ws.send(JSON.stringify({ type: 'input', data: obj })); } catch {}
    }
  }

  return {
    connect,
    disconnect,
    transportUp,
    sendInput,
    getPlayerId: () => playerId,
    getRole: () => role,
    getRoomCode: () => roomCode,
    isRelay: () => relayMode,
  };
}
