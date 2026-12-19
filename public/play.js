/* ==========================================================================
 * Orbital Artillery — Unified Play Arena (Online 1v1, Quick Match, Solo & 2P)
 * ========================================================================== */

import {
  DT,
  MAX_STEPS,
  SUDDEN_DEATH_TIME,
  UPGRADE_CARDS,
  computeOrbitalPhase,
  verifyOrbitClearance,
} from './screen/physics.js';
import {
  applyControllerInput,
  applyGuestEvent,
  applySnapshot,
  computeMedals,
  createGameState,
  handlePlayerDropped,
  prepareNextRound,
  resetMatch,
  serializeSnapshot,
  startCountdown,
  stepGuestVisuals,
  stepWorld,
  updateBodies,
} from './screen/state.js';
import { createRenderer } from './screen/renderer.js';
import { createScreenNetwork } from './screen/network.js';
import { createGuestNetwork } from './shared/guest-net.js';
import { createAudioEngine } from './shared/audio.js';

const url = new URL(location.href);
const queryCode = (url.searchParams.get('code') || url.searchParams.get('join') || '').toUpperCase();
const queryMode = url.searchParams.get('mode') || (queryCode ? 'guest' : 'solo');
const queryTurn = url.searchParams.get('turn') === 'wego' ? 'wego' : 'realtime';
const forceRelay = url.searchParams.get('relay') === '1';

let roleMode = queryMode; // 'solo' | 'host' | 'guest' | 'quickmatch' | 'local2p'
let localPlayerId = roleMode === 'guest' ? 2 : 1; // 0 if spectator
let isAuthoritative = roleMode !== 'guest';

const canvas = document.getElementById('game');
const renderer = createRenderer(canvas);
const audio = createAudioEngine();

let state = createGameState({
  ruleset: 'duel',
  turnMode: queryTurn,
  mapId: 'kepler',
  mutatorId: 'none',
});
verifyOrbitClearance(state.system);

let hostNet = null;
let guestNet = null;
let quickMatchWs = null;
let dropGraceTimer = null;
let dropCountdown = 0;
let lastSnapSentAt = 0;
let lastCraterLenSent = 0;
let lastRoundSent = 1;
let lastDraftRenderedKey = '';
let lastRenderedGameOverKey = '';
let manualPowerLock = false;
let hintDismissed = false;

// ==========================  DOM REFS  ==========================
const modeBadge = document.getElementById('mode-badge');
const roomPill = document.getElementById('room-pill');
const roomCodeTxt = document.getElementById('room-code-txt');
const copyLinkBtn = document.getElementById('copy-link-btn');
const qrBtn = document.getElementById('qr-btn');
const mapSelect = document.getElementById('map-select');
const turnSelect = document.getElementById('turn-select');
const mutatorSelect = document.getElementById('mutator-select');
const botDiffSelect = document.getElementById('bot-diff-select');
const inviteFromSoloBtn = document.getElementById('invite-from-solo-btn');
const musicBtn = document.getElementById('music-btn');
const muteBtn = document.getElementById('mute-btn');
const phasePill = document.getElementById('phase-pill');
const orbitalPhaseTxt = document.getElementById('orbital-phase-txt');
const statusTxt = document.getElementById('status-txt');
const hintToast = document.getElementById('hint-toast');

const p1Label = document.getElementById('p1-label');
const p2Label = document.getElementById('p2-label');
const p1Score = document.getElementById('p1-score');
const p2Score = document.getElementById('p2-score');
const p1Hp = document.getElementById('p1-hp');
const p2Hp = document.getElementById('p2-hp');
const p1En = document.getElementById('p1-en');
const p2En = document.getElementById('p2-en');
const p1Cards = document.getElementById('p1-cards');
const p2Cards = document.getElementById('p2-cards');

const pwrSlider = document.getElementById('pwr-slider');
const pwrReadout = document.getElementById('pwr-readout');
const moveLeftBtn = document.getElementById('move-left');
const moveRightBtn = document.getElementById('move-right');
const shieldBtn = document.getElementById('shield-btn');
const pingBtn = document.getElementById('ping-btn');
const fireBtn = document.getElementById('fire-btn');
const weaponBtns = [...document.querySelectorAll('.w-btn')];
const emoteBtns = [...document.querySelectorAll('.emote-btn')];

const draftOverlay = document.getElementById('draft-overlay');
const draftTitle = document.getElementById('draft-title');
const draftSub = document.getElementById('draft-sub');
const draftGrid = document.getElementById('draft-grid');
const gameoverOverlay = document.getElementById('gameover-overlay');
const winnerTitle = document.getElementById('winner-title');
const winnerSub = document.getElementById('winner-sub');
const statsGrid = document.getElementById('stats-grid');
const rematchBtn = document.getElementById('rematch-btn');
const qrOverlay = document.getElementById('qr-overlay');
const qrBox = document.getElementById('qr-box');
const qrCodeTxt = document.getElementById('qr-code-txt');
const qrCopyBtn = document.getElementById('qr-copy-btn');
const qrCloseBtn = document.getElementById('qr-close-btn');
const dropOverlay = document.getElementById('drop-overlay');
const dropSub = document.getElementById('drop-sub');
const continueBotBtn = document.getElementById('continue-bot-btn');
const bannerEl = document.getElementById('banner');
const bannerMsgEl = document.getElementById('banner-msg');

turnSelect.value = queryTurn;

// ==========================  AUDIO & MUSIC  ==========================
function syncAudioUI() {
  muteBtn.textContent = audio.isMuted() ? 'SFX OFF' : 'SFX ON';
  musicBtn.textContent = audio.isMusicEnabled() && !audio.isMuted() ? 'MUSIC ON' : 'MUSIC OFF';
}
syncAudioUI();
muteBtn.addEventListener('click', () => {
  audio.setMuted(!audio.isMuted());
  if (!audio.isMuted()) audio.unlock();
  syncAudioUI();
});
musicBtn.addEventListener('click', () => {
  audio.setMusicEnabled(!audio.isMusicEnabled());
  if (audio.isMusicEnabled() && !audio.isMuted()) audio.unlock();
  syncAudioUI();
});
window.addEventListener('pointerdown', () => audio.unlock(), { once: true });
window.addEventListener('keydown', () => audio.unlock(), { once: true });

function dismissHint() {
  if (hintDismissed) return;
  hintDismissed = true;
  hintToast?.classList.add('hidden');
}

// ==========================  STEP HOOKS  ==========================
function showBanner(text, color = '#fff', seconds = 1.4) {
  bannerMsgEl.textContent = text;
  bannerMsgEl.style.color = color;
  bannerEl.classList.add('show');
  state.bannerTimer = seconds;
}

const stepHooks = {
  onBannerExpire() {
    bannerEl.classList.remove('show');
  },
  onRematch() {
    lastRenderedGameOverKey = '';
    lastCraterLenSent = 0;
  },
  onEvent(ev) {
    if (hostNet) hostNet.broadcast('event', ev);
    switch (ev.type) {
      case 'fire': audio.fire(ev.weapon, ev.power); break;
      case 'graze': audio.graze(); break;
      case 'orbit-boost': audio.orbitBoost(ev.tier); break;
      case 'sat-deploy': audio.satDeploy(); break;
      case 'sat-laser': audio.satLaser(); break;
      case 'comet-shatter': audio.cometShatter(); break;
      case 'emote': audio.emote(); break;
      case 'lock': audio.lockIn(); break;
      case 'split': audio.split(); break;
      case 'well': audio.wellDeploy(); break;
      case 'airburst': audio.airburst(); break;
      case 'retro': audio.retro(); break;
      case 'impact': audio.impact(ev.weapon === 2 ? 0.85 : 0.45, false); break;
      case 'hit': audio.impact(ev.boosted ? 1.0 : 0.7, true); break;
      case 'parry': audio.parry(); break;
      case 'shield': audio.shieldUp(); break;
      case 'vaporize': audio.vaporize(); break;
      case 'pickup': audio.pickup(); break;
      case 'flare-warn': audio.flareWarn(); break;
      case 'flare-boom': audio.flareBoom(); break;
      case 'round-win': audio.roundWin(false); break;
      case 'match-win': audio.roundWin(true); break;
    }
  },
  onScore(shooter, proj) {
    if (proj.boosted) {
      showBanner(`SOLAR BOOST! P${shooter.id} +${state.system.grazeMult || 2}`, '#ffd166', 1.4);
    } else {
      showBanner(`PLAYER ${shooter.id} TAKES ROUND`, shooter.color, 1.3);
    }
  },
  onDraftStart(shooter, loser, choices, points) {
    showBanner(`PLAYER ${shooter.id} +${points} PT`, shooter.color, 1.1);
  },
  onGameOver(shooter) {
    showBanner(`PLAYER ${shooter.id} WINS`, shooter.color, 2.4);
  },
};

// ==========================  INPUT DISPATCH  ==========================
function dispatchLocalInput(msg, targetPlayerId = localPlayerId) {
  if (!targetPlayerId) return;
  if (msg.t === 'fire') dismissHint();
  if (isAuthoritative) {
    applyControllerInput(state, targetPlayerId, msg, stepHooks);
  } else if (guestNet) {
    if (msg.t === 'aim' || msg.t === 'power' || msg.t === 'weapon' || msg.t === 'ping') {
      applyControllerInput(state, targetPlayerId, msg);
    }
    guestNet.sendInput(msg);
  }
}

function getInviteUrl() {
  const code = hostNet?.getRoomCode() || guestNet?.getRoomCode() || '';
  return `${location.origin}/play.html?code=${code}`;
}

function showQRModal() {
  const invite = getInviteUrl();
  const code = hostNet?.getRoomCode() || guestNet?.getRoomCode() || '····';
  qrCodeTxt.textContent = code;
  qrBox.innerHTML = '';
  if (window.QRCode && typeof window.QRCode.toCanvas === 'function') {
    const c = document.createElement('canvas');
    window.QRCode.toCanvas(c, invite, { width: 150, margin: 1 }, () => {});
    qrBox.appendChild(c);
  }
  qrOverlay.classList.add('show');
}

// ==========================  MODE SETUP  ==========================
function enterSoloMode() {
  roleMode = 'solo';
  localPlayerId = 1;
  isAuthoritative = true;
  state.turrets[0].connected = true;
  state.turrets[0].isBot = false;
  state.turrets[1].connected = true;
  state.turrets[1].isBot = true;
  state.turrets[1].botDifficulty = botDiffSelect.value;

  modeBadge.textContent = 'SOLO VS AI';
  p1Label.textContent = 'YOU (P1)';
  p2Label.textContent = 'AI BOT';
  botDiffSelect.style.display = 'inline-block';
  inviteFromSoloBtn.style.display = 'inline-block';
  roomPill.style.display = 'none';
  copyLinkBtn.style.display = 'none';
  qrBtn.style.display = 'none';
  statusTxt.textContent = '';

  resetMatch(state, true);
  startCountdown(state, 1.5);
}

function enterLocal2PMode() {
  roleMode = 'local2p';
  localPlayerId = 0;
  isAuthoritative = true;
  state.turrets[0].connected = true;
  state.turrets[0].isBot = false;
  state.turrets[1].connected = true;
  state.turrets[1].isBot = false;

  modeBadge.textContent = '2P KEYBOARD';
  p1Label.textContent = 'P1 (WASD+SPACE)';
  p2Label.textContent = 'P2 (ARROWS+ENTER)';
  botDiffSelect.style.display = 'none';
  inviteFromSoloBtn.style.display = 'none';
  statusTxt.textContent = 'P1: Q/E Aim · W/S Pwr · A/D Move · Space | P2: ,/. Aim · Arrows · Enter';

  resetMatch(state, true);
  startCountdown(state, 2);
}

function startHostMode(overrideCode) {
  roleMode = 'host';
  localPlayerId = 1;
  isAuthoritative = true;

  state.turrets[0].connected = true;
  state.turrets[0].isBot = false;
  state.turrets[1].connected = true;
  state.turrets[1].isBot = true;
  state.turrets[1].botDifficulty = botDiffSelect.value;

  modeBadge.textContent = 'ONLINE HOST';
  p1Label.textContent = 'YOU (HOST P1)';
  p2Label.textContent = 'WARMUP BOT';
  botDiffSelect.style.display = 'none';
  inviteFromSoloBtn.style.display = 'none';
  roomPill.style.display = 'inline';
  copyLinkBtn.style.display = 'inline-block';
  qrBtn.style.display = 'inline-block';
  statusTxt.textContent = 'Warming up vs AI — waiting for P2';

  resetMatch(state, true);
  startCountdown(state, 1.5);

  if (hostNet) hostNet.disconnect();
  hostNet = createScreenNetwork(
    {
      onRoomReady(code) {
        roomCodeTxt.textContent = code;
        const nextUrl = new URL(location.href);
        nextUrl.searchParams.set('mode', 'host');
        nextUrl.searchParams.set('code', code);
        history.replaceState(null, '', nextUrl);
      },
      onPlayerReady(pid) {
        if (pid === 2) {
          clearInterval(dropGraceTimer);
          dropOverlay.classList.remove('show');
          state.turrets[1].isBot = false;
          state.turrets[1].connected = true;
          p2Label.textContent = hostNet.isPlayerRelay(2) ? 'PLAYER 2 (RELAY)' : 'PLAYER 2 (P2P)';
          statusTxt.textContent = hostNet.isPlayerRelay(2) ? 'Relay Connected' : 'Direct P2P';
          lastCraterLenSent = 0;
          resetMatch(state, true);
          startCountdown(state, 3);
        }
      },
      onLobbyChange() {
        if (hostNet?.isPlayerReady(2)) {
          p2Label.textContent = hostNet.isPlayerRelay(2) ? 'PLAYER 2 (RELAY)' : 'PLAYER 2 (P2P)';
        }
      },
      onSpectatorReady() {
        lastCraterLenSent = 0;
        const cnt = hostNet.getSpectatorCount();
        if (cnt > 0) statusTxt.textContent = `${cnt} spectator${cnt > 1 ? 's' : ''}`;
      },
      onPlayerDropped(pid) {
        if (pid === 2 && !state.turrets[1].isBot) {
          handlePlayerDropped(state);
          dropCountdown = 15;
          dropSub.textContent = `Waiting for Player 2 to reconnect… ${dropCountdown}s`;
          dropOverlay.classList.add('show');
          clearInterval(dropGraceTimer);
          dropGraceTimer = setInterval(() => {
            dropCountdown--;
            if (dropCountdown <= 0) {
              clearInterval(dropGraceTimer);
              dropSub.textContent = 'Connection timed out. Continue vs AI or return home.';
            } else {
              dropSub.textContent = `Waiting for Player 2 to reconnect… ${dropCountdown}s`;
            }
          }, 1000);
        }
      },
      onControllerInput(pid, msg) {
        applyControllerInput(state, pid, msg, stepHooks);
      },
    },
    { mode: 'online', disableStorage: true, initialCode: overrideCode || '' },
  );
  hostNet.connect(overrideCode);
}

function startGuestMode(code) {
  roleMode = 'guest';
  isAuthoritative = false;
  localPlayerId = 2;

  modeBadge.textContent = 'ONLINE GUEST';
  roomPill.style.display = 'inline';
  roomCodeTxt.textContent = code;
  statusTxt.textContent = `Connecting to ${code}…`;
  mapSelect.disabled = true;
  turnSelect.disabled = true;
  mutatorSelect.disabled = true;

  p1Label.textContent = 'HOST (P1)';
  p2Label.textContent = 'YOU (P2)';

  guestNet = createGuestNetwork({
    onJoined({ playerId, role }) {
      localPlayerId = role === 'spectator' ? 0 : playerId;
      if (role === 'spectator') {
        modeBadge.textContent = 'SPECTATOR';
        p2Label.textContent = 'PLAYER 2';
        document.getElementById('controls-bar').style.display = 'none';
        rematchBtn.style.display = 'none';
      }
      statusTxt.textContent = 'Joined! Linking…';
    },
    onTransportChange(kind) {
      statusTxt.textContent = kind === 'p2p' ? 'Direct P2P Connected' : 'Connected via Relay';
    },
    onState(snap) {
      applySnapshot(state, snap, localPlayerId);
      mapSelect.value = state.mapId;
      turnSelect.value = state.turnMode;
      mutatorSelect.value = state.mutatorId;
      dropOverlay.classList.remove('show');
    },
    onEvent(ev) {
      applyGuestEvent(state, ev, audio);
    },
    onHostOffline() {
      dropSub.textContent = 'Host screen disconnected. Waiting for host to return…';
      continueBotBtn.style.display = 'none';
      dropOverlay.classList.add('show');
    },
    onError(msg) {
      statusTxt.textContent = msg;
      showBanner(msg, '#ff6b6b', 4);
    },
  });
  guestNet.connect(code, { forceRelay });
}

function startQuickMatchMode() {
  roleMode = 'quickmatch';
  enterSoloMode();
  modeBadge.textContent = 'QUICK MATCH';
  inviteFromSoloBtn.style.display = 'none';
  statusTxt.textContent = 'Searching for challenger (warm up vs AI)…';

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  quickMatchWs = new WebSocket(`${proto}://${location.host}/api/quickmatch`);
  quickMatchWs.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'queued') {
      statusTxt.textContent = 'In queue — waiting for challenger…';
    } else if (msg.type === 'matched' && msg.code) {
      try { quickMatchWs.close(); } catch {}
      quickMatchWs = null;
      if (msg.role === 'host') startHostMode(msg.code);
      else startGuestMode(msg.code);
    }
  });
  quickMatchWs.addEventListener('error', () => {
    statusTxt.textContent = 'Quick Match unavailable — playing Solo vs AI';
  });
}

if (queryMode === 'local2p') enterLocal2PMode();
else if (queryMode === 'quickmatch') startQuickMatchMode();
else if (queryMode === 'host') startHostMode(queryCode || undefined);
else if (queryCode) startGuestMode(queryCode);
else enterSoloMode();

// ==========================  UI EVENTS  ==========================
inviteFromSoloBtn.addEventListener('click', () => {
  startHostMode();
  setTimeout(showQRModal, 350);
});

copyLinkBtn.addEventListener('click', async () => {
  const link = getInviteUrl();
  try {
    await navigator.clipboard.writeText(link);
    copyLinkBtn.textContent = 'COPIED!';
    setTimeout(() => { copyLinkBtn.textContent = 'COPY INVITE'; }, 1600);
  } catch {
    showQRModal();
  }
});

qrBtn.addEventListener('click', showQRModal);
qrCloseBtn.addEventListener('click', () => qrOverlay.classList.remove('show'));
qrCopyBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(getInviteUrl());
    qrCopyBtn.textContent = 'COPIED!';
    setTimeout(() => { qrCopyBtn.textContent = 'COPY LINK'; }, 1500);
  } catch {}
});

continueBotBtn.addEventListener('click', () => {
  clearInterval(dropGraceTimer);
  dropOverlay.classList.remove('show');
  state.turrets[1].isBot = true;
  state.turrets[1].connected = true;
  p2Label.textContent = 'AI BOT';
  state.phase = 'playing';
});

mapSelect.addEventListener('change', () => {
  if (!isAuthoritative) return;
  state.mapId = mapSelect.value;
  prepareNextRound(state, undefined, mapSelect.value, mutatorSelect.value);
  startCountdown(state, 1.5);
});

turnSelect.addEventListener('change', () => {
  if (!isAuthoritative) return;
  state.turnMode = turnSelect.value === 'wego' ? 'wego' : 'realtime';
  prepareNextRound(state, undefined, mapSelect.value, mutatorSelect.value);
  startCountdown(state, 1.5);
});

mutatorSelect.addEventListener('change', () => {
  if (!isAuthoritative) return;
  state.mutatorId = mutatorSelect.value;
  prepareNextRound(state, undefined, mapSelect.value, mutatorSelect.value);
  startCountdown(state, 1.5);
});

botDiffSelect.addEventListener('change', () => {
  state.turrets[1].botDifficulty = botDiffSelect.value;
});

rematchBtn.addEventListener('click', () => {
  dispatchLocalInput({ t: 'rematch' });
});

for (const btn of emoteBtns) {
  btn.addEventListener('click', () => {
    const text = btn.dataset.em;
    if (text) dispatchLocalInput({ t: 'emote', m: text });
  });
}

// ==========================  DIRECT VECTOR AIM + POWER CONTROLS  ==========================
function screenToWorld(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const cx = (clientX - rect.left) * dpr;
  const cy = (clientY - rect.top) * dpr;
  const { scale, ox, oy } = renderer.view;
  return {
    x: (cx - ox) / scale,
    y: (cy - oy) / scale,
  };
}

function powerFromDistance(dist) {
  return Math.max(0.05, Math.min(1, (dist - 55) / 260));
}

let activePointerDown = false;
let lastPointerWorld = null;

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  if (e.target !== canvas) return;
  const pid = roleMode === 'local2p' ? 1 : localPlayerId;
  if (!pid) return;
  const turret = state.turrets[pid - 1];
  if (!turret) return;

  if (e.button === 2) {
    dispatchLocalInput({ t: 'shield' }, pid);
    return;
  }

  activePointerDown = true;
  const w = screenToWorld(e.clientX, e.clientY);
  lastPointerWorld = w;
  const dx = w.x - turret.x;
  const dy = w.y - turret.y;
  dispatchLocalInput({ t: 'aim', a: Math.atan2(dy, dx) }, pid);
  if (!manualPowerLock && !e.shiftKey) {
    const p = powerFromDistance(Math.hypot(dx, dy));
    dispatchLocalInput({ t: 'power', p }, pid);
    syncPowerSlider(p);
  }
  if (e.pointerType !== 'touch') {
    dispatchLocalInput({ t: 'fire' }, pid);
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (e.target !== canvas) return;
  const pid = roleMode === 'local2p' ? 1 : localPlayerId;
  if (!pid) return;
  if (e.pointerType === 'touch' && !activePointerDown) return;
  const turret = state.turrets[pid - 1];
  if (!turret) return;

  const w = screenToWorld(e.clientX, e.clientY);
  const dx = w.x - turret.x;
  const dy = w.y - turret.y;
  if (e.shiftKey && lastPointerWorld) {
    const prevA = Math.atan2(lastPointerWorld.y - turret.y, lastPointerWorld.x - turret.x);
    const nextA = Math.atan2(dy, dx);
    const delta = Math.atan2(Math.sin(nextA - prevA), Math.cos(nextA - prevA));
    dispatchLocalInput({ t: 'aim', a: turret.aim + delta * 0.25 }, pid);
  } else {
    dispatchLocalInput({ t: 'aim', a: Math.atan2(dy, dx) }, pid);
    if (!manualPowerLock) {
      const p = powerFromDistance(Math.hypot(dx, dy));
      dispatchLocalInput({ t: 'power', p }, pid);
      syncPowerSlider(p);
    }
  }
  lastPointerWorld = w;
});

window.addEventListener('pointerup', (e) => {
  if (activePointerDown && e.pointerType === 'touch') {
    const pid = roleMode === 'local2p' ? 1 : localPlayerId;
    if (pid) dispatchLocalInput({ t: 'fire' }, pid);
  }
  activePointerDown = false;
});

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const pid = roleMode === 'local2p' ? 1 : localPlayerId;
  if (!pid) return;
  manualPowerLock = true;
  const turret = state.turrets[pid - 1];
  const nextP = Math.max(0, Math.min(1, turret.power + (e.deltaY < 0 ? 0.04 : -0.04)));
  dispatchLocalInput({ t: 'power', p: nextP }, pid);
  syncPowerSlider(nextP);
}, { passive: false });

function syncPowerSlider(p) {
  const pct = Math.round(p * 100);
  pwrSlider.value = String(pct);
  pwrReadout.textContent = `${pct}%`;
}

pwrSlider.addEventListener('input', () => {
  const pid = roleMode === 'local2p' ? 1 : localPlayerId;
  if (!pid) return;
  manualPowerLock = true;
  const p = Number(pwrSlider.value) / 100;
  pwrReadout.textContent = `${pwrSlider.value}%`;
  dispatchLocalInput({ t: 'power', p }, pid);
});

for (const btn of weaponBtns) {
  btn.addEventListener('click', () => {
    const pid = roleMode === 'local2p' ? 1 : localPlayerId;
    if (!pid) return;
    dispatchLocalInput({ t: 'weapon', w: Number(btn.dataset.w) }, pid);
  });
}

function bindHoldButton(el, onStart, onEnd) {
  el.addEventListener('pointerdown', (e) => { e.preventDefault(); onStart(); });
  el.addEventListener('pointerup', () => onEnd());
  el.addEventListener('pointercancel', () => onEnd());
  el.addEventListener('pointerleave', () => onEnd());
}

bindHoldButton(moveLeftBtn, () => dispatchLocalInput({ t: 'move', d: -1 }), () => dispatchLocalInput({ t: 'move', d: 0 }));
bindHoldButton(moveRightBtn, () => dispatchLocalInput({ t: 'move', d: 1 }), () => dispatchLocalInput({ t: 'move', d: 0 }));
bindHoldButton(pingBtn, () => dispatchLocalInput({ t: 'ping', on: true }), () => dispatchLocalInput({ t: 'ping', on: false }));

shieldBtn.addEventListener('click', () => dispatchLocalInput({ t: 'shield' }));
fireBtn.addEventListener('click', () => dispatchLocalInput({ t: 'fire' }));

const heldKeys = new Set();

window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  const code = e.code;
  heldKeys.add(code);

  const p1 = roleMode === 'local2p' ? 1 : localPlayerId;
  if (state.phase === 'draft' && ['Digit1', 'Digit2', 'Digit3'].includes(code)) {
    const idx = Number(code.replace('Digit', '')) - 1;
    const card = state.draftChoices[idx];
    if (card) dispatchLocalInput({ t: 'upgrade', c: card.id }, state.draftLoserId || p1);
    return;
  }

  if (code === 'Space') {
    e.preventDefault();
    if (p1) dispatchLocalInput({ t: 'fire' }, p1);
  } else if (code === 'KeyE' || code === 'KeyF') {
    if (p1) dispatchLocalInput({ t: 'shield' }, p1);
  } else if (code === 'KeyR') {
    if (p1) dispatchLocalInput({ t: 'ability' }, p1);
  } else if (code === 'KeyQ') {
    if (p1 && roleMode !== 'local2p') dispatchLocalInput({ t: 'ping', on: true }, p1);
  } else if (['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5'].includes(code)) {
    if (p1) dispatchLocalInput({ t: 'weapon', w: Number(code.replace('Digit', '')) - 1 }, p1);
  } else if (roleMode === 'local2p') {
    if (code === 'Enter') dispatchLocalInput({ t: 'fire' }, 2);
    else if (code === 'Slash') dispatchLocalInput({ t: 'shield' }, 2);
    else if (code === 'Digit6') dispatchLocalInput({ t: 'weapon', w: 0 }, 2);
    else if (code === 'Digit7') dispatchLocalInput({ t: 'weapon', w: 1 }, 2);
    else if (code === 'Digit8') dispatchLocalInput({ t: 'weapon', w: 2 }, 2);
    else if (code === 'Digit9') dispatchLocalInput({ t: 'weapon', w: 3 }, 2);
    else if (code === 'Digit0') dispatchLocalInput({ t: 'weapon', w: 4 }, 2);
  }

  if (roleMode === 'local2p') {
    const d1 = (heldKeys.has('KeyD') ? 1 : 0) - (heldKeys.has('KeyA') ? 1 : 0);
    const d2 = (heldKeys.has('ArrowRight') ? 1 : 0) - (heldKeys.has('ArrowLeft') ? 1 : 0);
    dispatchLocalInput({ t: 'move', d: d1 }, 1);
    dispatchLocalInput({ t: 'move', d: d2 }, 2);
  } else if (p1) {
    const d = (heldKeys.has('KeyD') || heldKeys.has('ArrowRight') ? 1 : 0) -
              (heldKeys.has('KeyA') || heldKeys.has('ArrowLeft') ? 1 : 0);
    dispatchLocalInput({ t: 'move', d }, p1);
  }
});

window.addEventListener('keyup', (e) => {
  heldKeys.delete(e.code);
  const p1 = roleMode === 'local2p' ? 1 : localPlayerId;
  if (e.code === 'KeyQ' && p1 && roleMode !== 'local2p') {
    dispatchLocalInput({ t: 'ping', on: false }, p1);
  }
  if (roleMode === 'local2p') {
    const d1 = (heldKeys.has('KeyD') ? 1 : 0) - (heldKeys.has('KeyA') ? 1 : 0);
    const d2 = (heldKeys.has('ArrowRight') ? 1 : 0) - (heldKeys.has('ArrowLeft') ? 1 : 0);
    dispatchLocalInput({ t: 'move', d: d1 }, 1);
    dispatchLocalInput({ t: 'move', d: d2 }, 2);
  } else if (p1) {
    const d = (heldKeys.has('KeyD') || heldKeys.has('ArrowRight') ? 1 : 0) -
              (heldKeys.has('KeyA') || heldKeys.has('ArrowLeft') ? 1 : 0);
    dispatchLocalInput({ t: 'move', d }, p1);
  }
});

function processContinuousKeys(dt) {
  if (roleMode === 'local2p') {
    const t1 = state.turrets[0];
    const t2 = state.turrets[1];
    if (heldKeys.has('KeyQ')) applyControllerInput(state, 1, { t: 'aim', a: t1.aim - 1.4 * dt });
    if (heldKeys.has('KeyE')) applyControllerInput(state, 1, { t: 'aim', a: t1.aim + 1.4 * dt });
    if (heldKeys.has('KeyW')) applyControllerInput(state, 1, { t: 'power', p: t1.power + 0.45 * dt });
    if (heldKeys.has('KeyS')) applyControllerInput(state, 1, { t: 'power', p: t1.power - 0.45 * dt });

    if (heldKeys.has('Comma')) applyControllerInput(state, 2, { t: 'aim', a: t2.aim - 1.4 * dt });
    if (heldKeys.has('Period')) applyControllerInput(state, 2, { t: 'aim', a: t2.aim + 1.4 * dt });
    if (heldKeys.has('ArrowUp')) applyControllerInput(state, 2, { t: 'power', p: t2.power + 0.45 * dt });
    if (heldKeys.has('ArrowDown')) applyControllerInput(state, 2, { t: 'power', p: t2.power - 0.45 * dt });
    return;
  }

  const pid = localPlayerId;
  if (!pid) return;
  const t = state.turrets[pid - 1];
  if (!t) return;
  let changedP = false;
  let nextP = t.power;
  if (heldKeys.has('KeyW') || heldKeys.has('ArrowUp')) { nextP += 0.45 * dt; changedP = true; }
  if (heldKeys.has('KeyS') || heldKeys.has('ArrowDown')) { nextP -= 0.45 * dt; changedP = true; }
  if (changedP) {
    manualPowerLock = true;
    nextP = Math.max(0, Math.min(1, nextP));
    dispatchLocalInput({ t: 'power', p: nextP }, pid);
    syncPowerSlider(nextP);
  }
}

// ==========================  HUD & OVERLAY SYNC  ==========================
function renderCardsChips(el, cards) {
  const key = (cards || []).join(',');
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.innerHTML = '';
  for (const id of cards || []) {
    const def = UPGRADE_CARDS.find((c) => c.id === id);
    if (!def) continue;
    const chip = document.createElement('span');
    chip.className = 'card-chip';
    chip.textContent = def.badge;
    chip.title = `${def.name}: ${def.desc}`;
    el.appendChild(chip);
  }
}

function renderMatchStats(t1, t2) {
  const buildCol = (t, title, cls) => {
    const s = t.stats || {};
    const acc = s.shots > 0 ? Math.round((s.hits / s.shots) * 100) : 0;
    const medals = computeMedals(s);
    const medalsHtml = medals.map((m) => `<span class="medal-pill" title="${m.desc}">★ ${m.title}</span>`).join('');
    return `
      <div class="stat-col">
        <div class="p-name ${cls}" style="margin-bottom:6px;">${title} · ${t.score} PTS</div>
        <div class="stat-line"><span>Accuracy</span><b>${acc}% (${s.hits || 0}/${s.shots || 0})</b></div>
        <div class="stat-line"><span>Sun Grazes</span><b>${s.grazes || 0}</b></div>
        <div class="stat-line"><span>180°/360° Orbits</span><b>${s.orbits || 0}</b></div>
        <div class="stat-line"><span>Shield Parries</span><b>${s.parries || 0}</b></div>
        <div class="stat-line"><span>Max Single Hit</span><b>${s.maxShotDmg || 0} DMG</b></div>
        <div class="medals-row">${medalsHtml || '<span style="font-size:0.72rem; opacity:0.5;">No medals this match</span>'}</div>
      </div>
    `;
  };
  statsGrid.innerHTML = buildCol(t1, p1Label.textContent, 'p1c') + buildCol(t2, p2Label.textContent, 'p2c');
}

function syncHUD() {
  const [t1, t2] = state.turrets;
  p1Score.textContent = String(t1.score);
  p2Score.textContent = String(t2.score);
  const hp1Pct = Math.max(0, Math.round((t1.hp / (t1.maxHp || 100)) * 100));
  const hp2Pct = Math.max(0, Math.round((t2.hp / (t2.maxHp || 100)) * 100));
  p1Hp.style.width = `${hp1Pct}%`;
  p2Hp.style.width = `${hp2Pct}%`;
  p1Hp.classList.toggle('low', hp1Pct <= 30);
  p2Hp.classList.toggle('low', hp2Pct <= 30);
  p1En.style.width = `${Math.round((t1.energy / (t1.maxEnergy || 3)) * 100)}%`;
  p2En.style.width = `${Math.round((t2.energy / (t2.maxEnergy || 3)) * 100)}%`;
  renderCardsChips(p1Cards, t1.cards);
  renderCardsChips(p2Cards, t2.cards);

  // Orbital phase & WeGo telemetry pill
  if (state.turnMode === 'wego' && state.phase === 'playing') {
    phasePill.classList.add('wego');
    orbitalPhaseTxt.textContent = state.wegoSubPhase === 'plan'
      ? `WEGO PLAN · ${Math.max(0, state.planTimer).toFixed(1)}s`
      : 'VOLLEY IN FLIGHT';
  } else if (state.flarePhase !== 'idle') {
    phasePill.classList.add('wego');
    orbitalPhaseTxt.textContent = state.flarePhase === 'telegraph' ? 'SOLAR FLARE IMMINENT' : 'CORONAL WAVE!';
  } else if (state.roundTime > SUDDEN_DEATH_TIME) {
    phasePill.classList.add('wego');
    orbitalPhaseTxt.textContent = 'STAR COLLAPSING · HIGH GRAVITY';
  } else {
    phasePill.classList.remove('wego');
    const op = computeOrbitalPhase(state.system, state.simTime);
    orbitalPhaseTxt.textContent = op.phase === 'CONJUNCTION'
      ? 'CONJUNCTION · OPEN LANE'
      : op.phase === 'OPPOSITION'
        ? 'OPPOSITION · SLINGSHOT'
        : 'ORBITAL TRANSIT';
  }

  // Adaptive synth music tension (0..1)
  const minHpFrac = Math.min(hp1Pct, hp2Pct) / 100;
  const tension = Math.min(
    1,
    (1 - minHpFrac) * 0.65 +
    (state.flarePhase !== 'idle' ? 0.35 : 0) +
    (state.roundTime > SUDDEN_DEATH_TIME ? 0.35 : 0),
  );
  audio.updateMusicTension(tension);

  const myTurret = localPlayerId ? state.turrets[localPlayerId - 1] : state.turrets[0];
  if (myTurret) {
    for (const btn of weaponBtns) {
      btn.classList.toggle('active', Number(btn.dataset.w) === (myTurret.weapon || 0));
    }
    shieldBtn.disabled = myTurret.shieldCd > 0 || state.phase !== 'playing';
    shieldBtn.textContent = myTurret.shieldCd > 0 ? `SHIELD ${Math.ceil(myTurret.shieldCd)}s` : 'SHIELD';

    if (state.turnMode === 'wego' && state.wegoSubPhase === 'plan' && state.phase === 'playing') {
      fireBtn.classList.toggle('locked', !!myTurret.lockedIn);
      fireBtn.textContent = myTurret.lockedIn ? 'LOCKED ✔' : 'LOCK IN';
    } else {
      fireBtn.classList.remove('locked');
      const armed = state.projectiles.find(
        (p) => p.owner === myTurret.id && !p.abilityUsed && !p.isChild && p.age >= 0.14 && p.weapon > 0,
      );
      fireBtn.textContent = armed
        ? (armed.weapon === 1 ? 'SPLIT!' : armed.weapon === 2 ? 'BURST!' : armed.weapon === 3 ? 'ANCHOR!' : 'DEPLOY!')
        : 'FIRE';
    }
  }

  // Draft overlay
  if (state.phase === 'draft') {
    const canPick = roleMode === 'local2p' || state.draftLoserId === localPlayerId;
    const key = `${state.roundNumber}:${state.draftLoserId}:${canPick}:${state.draftChoices.map((c) => c.id).join(',')}`;
    if (lastDraftRenderedKey !== key) {
      lastDraftRenderedKey = key;
      draftTitle.textContent = canPick ? 'PICK A SOLAR TECH CARD' : `PLAYER ${state.draftLoserId} DRAFTING…`;
      draftGrid.innerHTML = '';
      state.draftChoices.forEach((card, i) => {
        const b = document.createElement('button');
        b.className = 'draft-card';
        b.disabled = !canPick;
        b.innerHTML = `
          <span class="draft-badge">${card.badge} · [${i + 1}]</span>
          <span class="draft-title">${card.name}</span>
          <span class="draft-desc">${card.desc}</span>
        `;
        b.addEventListener('click', () => {
          dispatchLocalInput({ t: 'upgrade', c: card.id }, state.draftLoserId || localPlayerId);
        });
        draftGrid.appendChild(b);
      });
    }
    draftSub.textContent = `Auto-picking in ${Math.max(0, Math.ceil(state.draftTimer))}s`;
    draftOverlay.classList.add('show');
  } else {
    lastDraftRenderedKey = '';
    draftOverlay.classList.remove('show');
  }

  // Post-match overlay + Mutual Rematch vote counter
  if (state.phase === 'gameover') {
    const votes = state.rematchVotes || [];
    const goKey = `${t1.score}-${t2.score}-${votes.join(',')}`;
    if (lastRenderedGameOverKey !== goKey) {
      lastRenderedGameOverKey = goKey;
      const w = t1.score >= t2.score ? t1 : t2;
      winnerTitle.textContent = `PLAYER ${w.id} WINS THE MATCH!`;
      winnerTitle.style.color = w.color;
      winnerSub.textContent = `Final Score: ${t1.score} — ${t2.score} (${state.roundNumber} rounds)`;
      renderMatchStats(t1, t2);
      const votedByMe = localPlayerId && votes.includes(localPlayerId);
      const isOnlinePvP = !t1.isBot && !t2.isBot && (roleMode === 'host' || roleMode === 'guest');
      rematchBtn.textContent = isOnlinePvP
        ? (votedByMe ? `REMATCH (${votes.length}/2 WAITING…)` : `REMATCH (${votes.length}/2)`)
        : 'PLAY AGAIN';
      gameoverOverlay.classList.add('show');
    }
  } else {
    lastRenderedGameOverKey = '';
    gameoverOverlay.classList.remove('show');
  }
}

// ==========================  MAIN LOOP  ==========================
let lastTime = null;
let accumulator = 0;

function frame(now) {
  requestAnimationFrame(frame);
  if (lastTime === null) lastTime = now;
  const dtReal = Math.min(0.25, Math.max(0, (now - lastTime) / 1000));
  lastTime = now;

  processContinuousKeys(dtReal);

  if (isAuthoritative) {
    accumulator += dtReal;
    let steps = 0;
    while (accumulator >= DT && steps < MAX_STEPS) {
      stepWorld(state, DT, stepHooks);
      accumulator -= DT;
      steps++;
    }
    if (steps === MAX_STEPS) accumulator = 0;

    if (hostNet && now - lastSnapSentAt >= 40) {
      lastSnapSentAt = now;
      if (state.roundNumber !== lastRoundSent) {
        lastRoundSent = state.roundNumber;
        lastCraterLenSent = 0;
      }
      const snap = serializeSnapshot(state, lastCraterLenSent);
      lastCraterLenSent = snap.crLen;
      hostNet.broadcast('state', snap);
    }
  } else {
    stepGuestVisuals(state, dtReal);
  }

  renderer.render(state, { localPlayerId, showAimTelemetry: localPlayerId > 0 });
  syncHUD();
}

window.addEventListener('resize', renderer.resize);
renderer.resize();
updateBodies(state);
requestAnimationFrame(frame);
