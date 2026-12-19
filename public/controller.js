/* ==========================================================================
 * Orbital Artillery — SMART HAPTIC CONTROLLER
 * ========================================================================== */

'use strict';

const DEFAULT_RTC_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const PLAYER_COLORS = { 1: '#ff6b6b', 2: '#4dd0ff' };

let rtcConfig = DEFAULT_RTC_CONFIG;

// ------- Connection state -------
let ws = null;
let pc = null;
let channel = null;
let playerId = null;
let roomCode = '';
let pendingIce = [];
let connecting = false;

// ------- Relay fallback state -------
const FORCE_RELAY = new URL(location.href).searchParams.get('relay') === '1';
const RELAY_FALLBACK_MS = 4000;
let relayMode = false;
let relayTimer = null;
let screenOnline = true;

// ------- Input state (streamed to the Screen) -------
let aim = 0;
let power = 0.5;
let aimDirty = false;
let powerDirty = false;
let aimInitializedFromUser = false;
let selectedWeapon = 0;
let lastDraftKey = '';

// ------- Card definitions for phone draft UI -------
const CARD_LABELS = {
  ricochet: ['RICOCHET CORE', 'Shells bounce off arena borders +25% dmg.'],
  siphon: ['SOLAR SIPHON', 'Sun Graze heals +22 HP and +1.2 Energy.'],
  twin: ['TWIN SALVO', 'Launch a trailing companion micro-comet.'],
  crater: ['SEISMIC PAYLOAD', '+35% splash radius & 1.7x crater carving.'],
  parry: ['MIRROR PARRY', 'Shield reflects enemy shells back at 1.4x speed!'],
  capacitor: ['OVERCLOCK CORE', '+1 Max Energy & +45% faster recharge.'],
  seeker: ['MAGNETIC WARHEAD', 'Shells home within 135px of enemy turret.'],
  boots: ['THRUSTER TREADS', '1.8x crawl speed, fast fuel & +25 Max HP.'],
  velocity: ['RAIL BARREL', '+22% muzzle speed & +45% targeting radar.'],
  kepler: ['KEPLER MASTER', '180°/360° orbit slingshots deal +50% dmg & +1⚡.'],
  satlink: ['SATELLITE UPLINK', 'Orbiter satellites fire +2 extra laser bolts.'],
  novacore: ['NOVA SHELLS', 'Direct hits trigger an EMP draining 1.2 enemy ⚡.'],
};

// ==========================  DOM  ==========================
const gate = document.getElementById('gate');
const gateMsg = document.getElementById('gate-msg');
const codeInput = document.getElementById('code-input');
const connectBtn = document.getElementById('connect-btn');
const whoLabel = document.getElementById('who-label');
const roomLabel = document.getElementById('room-label');
const badge = document.getElementById('badge');
const hpFill = document.getElementById('hp-fill');
const enFill = document.getElementById('en-fill');
const pad = document.getElementById('pad');
const radarCanvas = document.getElementById('radar');
const radarCtx = radarCanvas ? radarCanvas.getContext('2d') : null;
const knob = document.getElementById('knob');
const barrelHint = document.getElementById('barrel-hint');
const powerTrack = document.getElementById('power-track');
const powerFill = document.getElementById('power-fill');
const powerThumb = document.getElementById('power-thumb');
const powerPct = document.getElementById('power-pct');
const fireBtn = document.getElementById('fire');
const shieldBtn = document.getElementById('shield-btn');
const crawlLeftBtn = document.getElementById('crawl-left');
const crawlRightBtn = document.getElementById('crawl-right');
const nudgeCcwBtn = document.getElementById('nudge-ccw');
const nudgeCwBtn = document.getElementById('nudge-cw');
const weaponPills = Array.from(document.querySelectorAll('.w-pill'));
const phoneDraft = document.getElementById('phone-draft');
const phoneDraftList = document.getElementById('phone-draft-list');

// ==========================  BOOT  ==========================
(function init() {
  codeInput.addEventListener('input', () => {
    codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z2-9]/g, '').slice(0, 4);
  });
  connectBtn.addEventListener('click', () => {
    const c = codeInput.value.trim().toUpperCase();
    if (/^[A-Z2-9]{4}$/.test(c)) connect(c);
    else gateMsg.textContent = 'Enter a valid 4-character code.';
  });
  codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') connectBtn.click(); });

  const url = new URL(location.href);
  const code = (url.searchParams.get('code') || '').toUpperCase();
  if (/^[A-Z2-9]{4}$/.test(code)) {
    codeInput.value = code;
    connect(code);
  }
})();

async function refreshIceConfig() {
  try {
    const resp = await fetch('/api/ice');
    if (resp && resp.ok) {
      const data = await resp.json();
      if (Array.isArray(data && data.iceServers) && data.iceServers.length > 0) {
        rtcConfig = { iceServers: data.iceServers };
      }
    }
  } catch {}
}

// ==========================  SIGNALING  ==========================
function connect(code) {
  if (connecting) return;
  connecting = true;
  connectBtn.disabled = true;

  roomCode = code;
  gateMsg.textContent = '';
  gateMsg.innerHTML = '<div class="spinner"></div>';

  refreshIceConfig();

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const sock = new WebSocket(`${proto}://${location.host}/api/join?code=${code}`);
  ws = sock;

  sock.addEventListener('message', async (ev) => {
    if (ws !== sock) return;
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case 'joined':
        playerId = msg.playerId;
        onJoined();
        break;
      case 'signal':
        await handleSignal(msg.data);
        break;
      case 'state':
        handleScreenState(msg.data);
        break;
      case 'event':
        handleScreenEvent(msg.data);
        break;
      case 'error':
        failGate(msg.message || 'Could not join room.');
        break;
      case 'screen-disconnected':
        screenOnline = false;
        showGateError('The screen went offline — waiting for it to come back…');
        setDisconnected();
        break;
    }
  });

  sock.addEventListener('error', () => {
    if (ws === sock) failGate('Connection error. Check the code and try again.');
  });
  sock.addEventListener('close', () => {
    if (ws === sock && !playerId) failGate('Could not reach the room. Check the code.');
  });
}

function failGate(text) {
  const oldWs = ws, oldPc = pc;
  ws = null; pc = null; channel = null; playerId = null; pendingIce = [];
  clearTimeout(relayTimer);
  relayMode = false;
  screenOnline = true;
  connecting = false;
  connectBtn.disabled = false;
  try { oldWs && oldWs.close(); } catch {}
  try { oldPc && oldPc.close(); } catch {}
  showGateError(text);
}

function showGateError(text) {
  gate.classList.remove('hidden');
  gateMsg.textContent = text;
}

function onJoined() {
  const color = PLAYER_COLORS[playerId] || '#7cc4ff';
  document.documentElement.style.setProperty('--p', color);
  whoLabel.textContent = `PLAYER ${playerId}`;
  roomLabel.textContent = `ROOM ${roomCode}`;
  badge.style.background = color;

  gateMsg.innerHTML = '<div class="spinner"></div>';
  gateMsg.append(` Joined as Player ${playerId} — linking to the screen…`);

  if (FORCE_RELAY) {
    engageRelay();
  } else {
    createPeer();
    scheduleRelayFallback();
  }
}

function scheduleRelayFallback() {
  clearTimeout(relayTimer);
  relayTimer = setTimeout(() => {
    if (channel && channel.readyState === 'open') return;
    engageRelay();
  }, RELAY_FALLBACK_MS);
}

function engageRelay() {
  if (relayMode) return;
  if (!ws || ws.readyState !== WebSocket.OPEN || !playerId || !screenOnline) return;
  relayMode = true;
  roomLabel.textContent = `ROOM ${roomCode} · RELAY`;
  activateControls();
}

function createPeer() {
  const myPc = new RTCPeerConnection(rtcConfig);
  pc = myPc;

  myPc.addEventListener('icecandidate', (e) => {
    if (pc === myPc && e.candidate) wsSignal({ candidate: e.candidate });
  });

  myPc.addEventListener('datachannel', (e) => {
    if (pc !== myPc) return;
    channel = e.channel;
    channel.addEventListener('open', onChannelOpen);
    channel.addEventListener('close', onChannelClose);
    channel.addEventListener('message', (ev) => {
      if (channel !== e.channel) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'state') handleScreenState(msg.data);
      else if (msg.type === 'event') handleScreenEvent(msg.data);
    });
  });

  myPc.addEventListener('connectionstatechange', () => {
    if (pc !== myPc) return;
    if (['failed', 'closed'].includes(myPc.connectionState)) {
      if (ws && ws.readyState === WebSocket.OPEN && playerId && screenOnline) engageRelay();
      else setDisconnected();
    } else if (myPc.connectionState === 'connected' && channel && channel.readyState === 'open') {
      onChannelOpen();
    }
  });
}

async function handleSignal(data) {
  if (!data || typeof data !== 'object') return;
  screenOnline = true;
  if (FORCE_RELAY) return;

  if (data.sdp) {
    if (pc && pc.remoteDescription) {
      const oldPc = pc;
      pc = null; channel = null; pendingIce = [];
      try { oldPc.close(); } catch {}
    }
    if (!pc) createPeer();

    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    wsSignal({ sdp: pc.localDescription });
    for (const c of pendingIce.splice(0)) {
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (err) { console.warn('ICE add failed', err); }
    }
  } else if (data.candidate) {
    if (!pc) createPeer();
    if (pc.remoteDescription && pc.remoteDescription.type) {
      try { await pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch (err) { console.warn('ICE add failed', err); }
    } else {
      pendingIce.push(data.candidate);
    }
  }
}

function wsSignal(data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'signal', data }));
  }
}

// ==========================  SCREEN TELEMETRY & RADAR  ==========================
function handleScreenState(snap) {
  if (!snap || snap.t !== 'snap' || !playerId) return;
  const me = snap.tu && snap.tu[playerId - 1];
  if (!me) return;

  if (!aimInitializedFromUser && Number.isFinite(me.aim)) {
    updateAimVisuals(me.aim);
  }

  if (hpFill) {
    const hpPct = Math.max(0, Math.min(100, Math.round((me.hp / (me.mhp || 100)) * 100)));
    hpFill.style.width = hpPct + '%';
  }
  if (enFill) {
    const enPct = Math.max(0, Math.min(100, Math.round((me.en / (me.men || 3)) * 100)));
    enFill.style.width = enPct + '%';
  }
  if (shieldBtn) {
    shieldBtn.disabled = me.shCd > 0 || snap.ph !== 'playing';
    shieldBtn.textContent = me.shCd > 0 ? `${Math.ceil(me.shCd)}s` : 'SHIELD';
  }

  // Dynamic FIRE button hint for WeGo Lock-In or armed mid-flight special shell!
  if (snap.tm === 'wego' && snap.ws === 'plan' && snap.ph === 'playing') {
    fireBtn.textContent = me.lk ? 'LOCKED ✔' : 'LOCK IN';
  } else {
    const armed = (snap.pr || []).find(
      (p) => p.o === playerId && !p.ab && !p.ch && p.ag >= 0.14 && p.w > 0,
    );
    if (armed) {
      fireBtn.textContent = armed.w === 1 ? 'SPLIT!' : armed.w === 2 ? 'BURST!' : armed.w === 3 ? 'ANCHOR!' : 'DEPLOY!';
    } else {
      fireBtn.textContent = 'FIRE';
    }
  }

  // Phone Upgrade Draft UI when YOU lost the round!
  if (snap.ph === 'draft' && snap.dl === playerId && Array.isArray(snap.dc)) {
    const key = `${snap.rn}:${snap.dc.join(',')}`;
    if (lastDraftKey !== key) {
      lastDraftKey = key;
      phoneDraftList.innerHTML = '';
      snap.dc.forEach((cid) => {
        const info = CARD_LABELS[cid] || [cid.toUpperCase(), 'Solar upgrade'];
        const btn = document.createElement('button');
        btn.className = 'p-draft-btn';
        btn.innerHTML = `<div style="font-weight:800; color:#ffd166;">${info[0]}</div><div style="font-size:0.82rem; opacity:0.8;">${info[1]}</div>`;
        btn.addEventListener('click', () => {
          send({ t: 'upgrade', c: cid });
          haptic(35);
        });
        phoneDraftList.appendChild(btn);
      });
    }
    phoneDraft.classList.add('show');
  } else {
    lastDraftKey = '';
    phoneDraft.classList.remove('show');
  }

  drawMiniRadar(snap);
}

function handleScreenEvent(ev) {
  if (!ev || !ev.type) return;
  if (ev.type === 'graze' && ev.playerId === playerId) haptic([25, 35, 55]);
  else if (ev.type === 'hit' && ev.targetId === playerId) haptic(90);
  else if (ev.type === 'parry' && ev.playerId === playerId) haptic([20, 20, 20]);
}

function drawMiniRadar(snap) {
  if (!radarCtx) return;
  const w = radarCanvas.width;
  const h = radarCanvas.height;
  const cx = w / 2;
  const cy = h / 2;
  const scale = (w * 0.44) / 550;

  radarCtx.clearRect(0, 0, w, h);

  // Orbit rings
  radarCtx.strokeStyle = 'rgba(255,255,255,0.10)';
  radarCtx.lineWidth = 1;
  radarCtx.beginPath();
  radarCtx.ellipse(cx, cy, 280 * scale, 175 * scale, 0, 0, Math.PI * 2);
  radarCtx.stroke();
  radarCtx.beginPath();
  radarCtx.ellipse(cx, cy, 470 * scale, 345 * scale, 0, 0, Math.PI * 2);
  radarCtx.stroke();

  // Central sun
  radarCtx.fillStyle = '#ffd166';
  radarCtx.beginPath();
  radarCtx.arc(cx, cy, 6, 0, Math.PI * 2);
  radarCtx.fill();

  const st = snap.st || 0;
  const periodScale = snap.mu === 'overdrive' ? 0.52 : 1;
  const p0w = (Math.PI * 2) / (30 * periodScale);
  const p1w = (Math.PI * 2) / (48 * periodScale);
  const p0x = cx + Math.cos(p0w * st) * 280 * scale;
  const p0y = cy + Math.sin(p0w * st) * 175 * scale;
  const p1x = cx + Math.cos(p1w * st + Math.PI) * 470 * scale;
  const p1y = cy + Math.sin(p1w * st + Math.PI) * 345 * scale;

  radarCtx.fillStyle = '#ff6b6b';
  radarCtx.beginPath();
  radarCtx.arc(p0x, p0y, 5, 0, Math.PI * 2);
  radarCtx.fill();

  radarCtx.fillStyle = '#4dd0ff';
  radarCtx.beginPath();
  radarCtx.arc(p1x, p1y, 5, 0, Math.PI * 2);
  radarCtx.fill();

  // Local player aim line on radar
  const myX = playerId === 1 ? p0x : p1x;
  const myY = playerId === 1 ? p0y : p1y;
  radarCtx.strokeStyle = PLAYER_COLORS[playerId] || '#fff';
  radarCtx.lineWidth = 2;
  radarCtx.beginPath();
  radarCtx.moveTo(myX, myY);
  radarCtx.lineTo(myX + Math.cos(aim) * (16 + power * 24), myY + Math.sin(aim) * (16 + power * 24));
  radarCtx.stroke();
}

// ==========================  CHANNEL LIFECYCLE  ==========================
function onChannelOpen(e) {
  if (e && channel && e.target !== channel) return;
  clearTimeout(relayTimer);
  relayMode = false;
  roomLabel.textContent = `ROOM ${roomCode}`;
  screenOnline = true;
  activateControls();
}

function haptic(ms) {
  if (typeof navigator.vibrate !== 'function') return;
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
  try { navigator.vibrate(ms); } catch {}
}

function activateControls() {
  gate.classList.add('hidden');
  document.body.classList.remove('disconnected');
  fireBtn.disabled = false;
  if (shieldBtn) shieldBtn.disabled = false;
  whoLabel.textContent = `PLAYER ${playerId}`;
  powerDirty = true;
  haptic(30);
}

function onChannelClose(e) {
  if (channel && e && e.target !== channel) return;
  if (ws && ws.readyState === WebSocket.OPEN && playerId && screenOnline) engageRelay();
  else setDisconnected();
}

function setDisconnected() {
  document.body.classList.add('disconnected');
  fireBtn.disabled = true;
  if (shieldBtn) shieldBtn.disabled = true;
  whoLabel.textContent = 'DISCONNECTED';
}

function transportUp() {
  if (channel && channel.readyState === 'open') return true;
  return relayMode && ws && ws.readyState === WebSocket.OPEN;
}

function send(obj) {
  if (channel && channel.readyState === 'open') {
    try { channel.send(JSON.stringify(obj)); return; } catch {}
  }
  if (relayMode && ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify({ type: 'input', data: obj })); } catch {}
  }
}

// ==========================  INPUT: AIM DIAL + FINE NUDGE  ==========================
let padActive = false;

function padAngleFromEvent(clientX, clientY) {
  const rect = pad.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  return Math.atan2(clientY - cy, clientX - cx);
}

function updateAimVisuals(a) {
  aim = a;
  const rimPct = 37;
  knob.style.left = (50 + Math.cos(a) * rimPct) + '%';
  knob.style.top = (50 + Math.sin(a) * rimPct) + '%';
  barrelHint.style.transform = `rotate(${a}rad)`;
}

function setAim(a) {
  aimInitializedFromUser = true;
  aimDirty = true;
  updateAimVisuals(a);
}

function onPadStart(e) {
  padActive = true;
  const t = e.touches ? e.touches[0] : e;
  setAim(padAngleFromEvent(t.clientX, t.clientY));
  e.preventDefault();
}
function onPadMove(e) {
  if (!padActive) return;
  const t = e.touches ? e.touches[0] : e;
  setAim(padAngleFromEvent(t.clientX, t.clientY));
  e.preventDefault();
}
function onPadEnd() { padActive = false; }

pad.addEventListener('touchstart', onPadStart, { passive: false });
pad.addEventListener('touchmove', onPadMove, { passive: false });
pad.addEventListener('touchend', onPadEnd);
pad.addEventListener('touchcancel', onPadEnd);
pad.addEventListener('mousedown', onPadStart);
window.addEventListener('mousemove', onPadMove);
window.addEventListener('mouseup', onPadEnd);

nudgeCcwBtn?.addEventListener('click', () => { setAim(aim - 0.026); haptic(8); });
nudgeCwBtn?.addEventListener('click', () => { setAim(aim + 0.026); haptic(8); });

function bindCrawl(el, dir) {
  if (!el) return;
  const start = (e) => { e.preventDefault(); send({ t: 'move', d: dir }); };
  const stop = () => { send({ t: 'move', d: 0 }); };
  el.addEventListener('touchstart', start, { passive: false });
  el.addEventListener('touchend', stop);
  el.addEventListener('touchcancel', stop);
  el.addEventListener('mousedown', start);
  el.addEventListener('mouseup', stop);
  el.addEventListener('mouseleave', stop);
}
bindCrawl(crawlLeftBtn, -1);
bindCrawl(crawlRightBtn, 1);

for (const pill of weaponPills) {
  pill.addEventListener('click', () => {
    selectedWeapon = Number(pill.dataset.w) || 0;
    weaponPills.forEach((b) => b.classList.toggle('active', b === pill));
    send({ t: 'weapon', w: selectedWeapon });
    haptic(12);
  });
}

// ==========================  INPUT: POWER SLIDER  ==========================
let powerActive = false;

function setPowerFromEvent(clientX) {
  const rect = powerTrack.getBoundingClientRect();
  let v = (clientX - rect.left) / rect.width;
  v = Math.max(0, Math.min(1, v));
  power = v;
  powerDirty = true;
  powerFill.style.width = v * 100 + '%';
  powerThumb.style.left = v * 100 + '%';
  powerPct.textContent = Math.round(v * 100) + '%';
}

function onPowerStart(e) {
  powerActive = true;
  const t = e.touches ? e.touches[0] : e;
  setPowerFromEvent(t.clientX);
  e.preventDefault();
}
function onPowerMove(e) {
  if (!powerActive) return;
  const t = e.touches ? e.touches[0] : e;
  setPowerFromEvent(t.clientX);
  e.preventDefault();
}
function onPowerEnd() { powerActive = false; }

powerTrack.addEventListener('touchstart', onPowerStart, { passive: false });
powerTrack.addEventListener('touchmove', onPowerMove, { passive: false });
powerTrack.addEventListener('touchend', onPowerEnd);
powerTrack.addEventListener('touchcancel', onPowerEnd);
powerTrack.addEventListener('mousedown', onPowerStart);
window.addEventListener('mousemove', onPowerMove);
window.addEventListener('mouseup', onPowerEnd);

setPowerFromEvent(powerTrack.getBoundingClientRect().left + powerTrack.getBoundingClientRect().width * power);

// ==========================  INPUT: FIRE & SHIELD  ==========================
function doFire(e) {
  if (e) e.preventDefault();
  if (!transportUp()) return;
  send({ t: 'fire' });
  haptic(40);
}
fireBtn.addEventListener('touchstart', doFire, { passive: false });
fireBtn.addEventListener('mousedown', doFire);

shieldBtn?.addEventListener('touchstart', (e) => {
  e.preventDefault();
  if (transportUp()) { send({ t: 'shield' }); haptic(25); }
}, { passive: false });
shieldBtn?.addEventListener('mousedown', (e) => {
  e.preventDefault();
  if (transportUp()) { send({ t: 'shield' }); haptic(25); }
});

// ==========================  SEND LOOP  ==========================
function pump() {
  requestAnimationFrame(pump);
  if (!transportUp()) return;
  if (aimDirty) { send({ t: 'aim', a: aim }); aimDirty = false; }
  if (powerDirty) { send({ t: 'power', p: power }); powerDirty = false; }
}
requestAnimationFrame(pump);

document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('dblclick', (e) => e.preventDefault());
document.addEventListener('touchmove', (e) => {
  if (e.cancelable) e.preventDefault();
}, { passive: false });
