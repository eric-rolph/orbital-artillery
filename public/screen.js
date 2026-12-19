/* ==========================================================================
 * Orbital Artillery — COUCH PARTY SCREEN (Orchestrator)
 * ========================================================================== */

import { DT, MAX_STEPS, verifyOrbitClearance } from './screen/physics.js';
import {
  applyControllerInput,
  applyUpgradeChoice,
  createGameState,
  handlePlayerDropped,
  maybeStartMatch,
  prepareNextRound,
  resetMatch,
  serializeSnapshot,
  stepWorld,
  updateBodies,
} from './screen/state.js';
import { createRenderer } from './screen/renderer.js';
import { createScreenNetwork } from './screen/network.js';
import { createScreenUI } from './screen/ui.js';
import { createAudioEngine } from './shared/audio.js';

let state = createGameState({ ruleset: 'duel', mapId: 'kepler' });

const clearance = verifyOrbitClearance(state.system);
for (const warning of clearance.warnings) console.warn(warning);

const canvas = document.getElementById('game');
const renderer = createRenderer(canvas);
const ui = createScreenUI();
const audio = createAudioEngine();

let p1Keyboard = false;
let p2Bot = false;
let lastSnapSentAt = 0;
let lastCraterLenSent = 0;
let lastRoundSent = 1;

const kbdP1Btn = document.getElementById('kbd-p1-btn');
const botP2Btn = document.getElementById('bot-p2-btn');
const mapSelect = document.getElementById('map-select');
const rulesetSelect = document.getElementById('ruleset-select');
const muteBtn = document.getElementById('mute-btn');
const hudMuteBtn = document.getElementById('hud-mute-btn');

function syncMuteButtons() {
  const label = audio.isMuted() ? 'SFX OFF' : 'SFX ON';
  if (muteBtn) muteBtn.textContent = label;
  if (hudMuteBtn) hudMuteBtn.textContent = audio.isMuted() ? 'MUTED' : 'SFX';
}
syncMuteButtons();
[muteBtn, hudMuteBtn].forEach((b) => {
  b?.addEventListener('click', () => {
    audio.setMuted(!audio.isMuted());
    if (!audio.isMuted()) audio.unlock();
    syncMuteButtons();
  });
});
window.addEventListener('pointerdown', () => audio.unlock(), { once: true });
window.addEventListener('keydown', () => audio.unlock(), { once: true });

function effectiveBothReady() {
  const p1Up = network.isPlayerReady(1) || p1Keyboard;
  const p2Up = network.isPlayerReady(2) || p2Bot;
  return p1Up && p2Up;
}

function tryStartMatch() {
  state.turrets[0].connected = network.isPlayerReady(1) || p1Keyboard;
  state.turrets[1].connected = network.isPlayerReady(2) || p2Bot;
  state.turrets[1].isBot = p2Bot && !network.isPlayerReady(2);
  const outcome = maybeStartMatch(state, effectiveBothReady());
  if (outcome === 'started' || outcome === 'resumed') {
    ui.enterMatchView();
    if (outcome === 'resumed') ui.hideBanner(state);
  }
}

const stepHooks = {
  onBannerExpire() {
    ui.hideBanner(state);
  },
  onEvent(ev) {
    network.broadcast('event', ev);
    switch (ev.type) {
      case 'fire': audio.fire(ev.weapon, ev.power); break;
      case 'graze': audio.graze(); break;
      case 'orbit-boost': audio.orbitBoost(ev.tier); break;
      case 'sat-deploy': audio.satDeploy(); break;
      case 'sat-laser': audio.satLaser(); break;
      case 'comet-shatter': audio.cometShatter(); break;
      case 'lock': audio.lockIn(); break;
      case 'emote': audio.emote(); break;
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
  onGameOver(shooter) {
    ui.showBanner(state, `PLAYER ${shooter.id} WINS`, shooter.color, 5, () => {
      const next = resetMatch(state, effectiveBothReady());
      lastCraterLenSent = 0;
      if (next === 'lobby') {
        ui.showLobby();
        ui.updateLobby(network, { p1Keyboard, p2Bot });
      }
    });
  },
  onScore(shooter, proj) {
    if (proj.boosted) {
      ui.showBanner(state, `SLINGSHOT! PLAYER ${shooter.id} +${state.system.grazeMult || 2}`, '#ffd166', 1.4);
    } else {
      ui.showBanner(state, `PLAYER ${shooter.id} SCORES`, shooter.color, 1.2);
    }
  },
  onDraftStart(shooter, loser, choices, points) {
    ui.showBanner(state, `PLAYER ${shooter.id} +${points} PT`, shooter.color, 1.1);
  },
};

const network = createScreenNetwork({
  onRoomReady(code) {
    ui.showRoomReady(code);
  },
  onPlayerConnectionChange(playerId, up) {
    const turret = state.turrets[playerId - 1];
    if (turret) {
      if (playerId === 1 && up) p1Keyboard = false;
      if (playerId === 2 && up) {
        p2Bot = false;
        turret.isBot = false;
      }
      turret.connected = up || (playerId === 1 && p1Keyboard) || (playerId === 2 && p2Bot);
    }
    ui.markPlayerConnection(playerId, up || (playerId === 1 && p1Keyboard) || (playerId === 2 && p2Bot));
  },
  onLobbyChange() {
    ui.updateLobby(network, { p1Keyboard, p2Bot });
  },
  onPlayerReady() {
    tryStartMatch();
  },
  onPlayerDropped(playerId) {
    ui.updateLobby(network, { p1Keyboard, p2Bot });
    if (!effectiveBothReady() && handlePlayerDropped(state)) {
      ui.showBanner(state, `PLAYER ${playerId} DISCONNECTED`, '#ffd166', 9999);
    }
  },
  onControllerInput(playerId, msg) {
    applyControllerInput(state, playerId, msg, stepHooks);
  },
});

// Lobby toggles
kbdP1Btn?.addEventListener('click', () => {
  p1Keyboard = !p1Keyboard;
  kbdP1Btn.classList.toggle('active', p1Keyboard);
  kbdP1Btn.textContent = p1Keyboard ? 'Keyboard Active ✔' : 'Use Keyboard';
  ui.markPlayerConnection(1, p1Keyboard || network.isPlayerReady(1));
  ui.updateLobby(network, { p1Keyboard, p2Bot });
  tryStartMatch();
});

botP2Btn?.addEventListener('click', () => {
  p2Bot = !p2Bot;
  botP2Btn.classList.toggle('active', p2Bot);
  botP2Btn.textContent = p2Bot ? 'AI Bot Active ✔' : 'Add AI Bot';
  ui.markPlayerConnection(2, p2Bot || network.isPlayerReady(2));
  ui.updateLobby(network, { p1Keyboard, p2Bot });
  tryStartMatch();
});

mapSelect?.addEventListener('change', () => {
  state.mapId = mapSelect.value;
  prepareNextRound(state, undefined, mapSelect.value, state.mutatorId);
});

rulesetSelect?.addEventListener('change', () => {
  if (rulesetSelect.value === 'wego') {
    state.ruleset = 'duel';
    state.turnMode = 'wego';
  } else {
    state.ruleset = rulesetSelect.value;
    state.turnMode = 'realtime';
  }
  resetMatch(state, effectiveBothReady());
});

// Optional P1 Keyboard + Mouse on Couch Screen when Keyboard mode is active
const held = new Set();
window.addEventListener('keydown', (e) => {
  held.add(e.code);
  if (state.phase === 'draft' && ['Digit1', 'Digit2', 'Digit3'].includes(e.code)) {
    const idx = Number(e.code.replace('Digit', '')) - 1;
    const card = state.draftChoices[idx];
    if (card) applyUpgradeChoice(state, state.draftLoserId || 1, card.id, stepHooks);
    return;
  }
  if (!p1Keyboard) return;
  if (e.code === 'Space') { e.preventDefault(); applyControllerInput(state, 1, { t: 'fire' }, stepHooks); }
  else if (e.code === 'KeyE' || e.code === 'KeyF') applyControllerInput(state, 1, { t: 'shield' }, stepHooks);
  else if (e.code === 'KeyR') applyControllerInput(state, 1, { t: 'ability' }, stepHooks);
  else if (['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5'].includes(e.code)) {
    applyControllerInput(state, 1, { t: 'weapon', w: Number(e.code.replace('Digit', '')) - 1 }, stepHooks);
  }
  const d = (held.has('KeyD') || held.has('ArrowRight') ? 1 : 0) - (held.has('KeyA') || held.has('ArrowLeft') ? 1 : 0);
  applyControllerInput(state, 1, { t: 'move', d }, stepHooks);
});

window.addEventListener('keyup', (e) => {
  held.delete(e.code);
  if (!p1Keyboard) return;
  const d = (held.has('KeyD') || held.has('ArrowRight') ? 1 : 0) - (held.has('KeyA') || held.has('ArrowLeft') ? 1 : 0);
  applyControllerInput(state, 1, { t: 'move', d }, stepHooks);
});

// Expose live accessors on window so public/harness.html's iframe assertions
// (turrets, projectiles, phase) remain 100% compatible under <script type="module">.
Object.defineProperties(window, {
  turrets: {
    get: () => state.turrets,
    configurable: true,
  },
  projectiles: {
    get: () => state.projectiles,
    set: (value) => { state.projectiles = value; },
    configurable: true,
  },
  phase: {
    get: () => state.phase,
    set: (value) => { state.phase = value; },
    configurable: true,
  },
});

let lastTime = null;
let accumulator = 0;

function frame(now) {
  requestAnimationFrame(frame);
  if (lastTime === null) lastTime = now;
  const dtReal = Math.min(0.25, Math.max(0, (now - lastTime) / 1000));
  lastTime = now;

  if (p1Keyboard) {
    const t1 = state.turrets[0];
    if (held.has('KeyQ')) applyControllerInput(state, 1, { t: 'aim', a: t1.aim - 1.5 * dtReal });
    if (held.has('KeyC')) applyControllerInput(state, 1, { t: 'aim', a: t1.aim + 1.5 * dtReal });
    if (held.has('KeyW') || held.has('ArrowUp')) applyControllerInput(state, 1, { t: 'power', p: t1.power + 0.45 * dtReal });
    if (held.has('KeyS') || held.has('ArrowDown')) applyControllerInput(state, 1, { t: 'power', p: t1.power - 0.45 * dtReal });
  }

  accumulator += dtReal;
  let steps = 0;
  while (accumulator >= DT && steps < MAX_STEPS) {
    stepWorld(state, DT, stepHooks);
    accumulator -= DT;
    steps++;
  }
  if (steps === MAX_STEPS) accumulator = 0;

  // Send compact state back to connected phones at ~12Hz for private radar, HP, and draft UI!
  if (now - lastSnapSentAt >= 80) {
    lastSnapSentAt = now;
    if (state.roundNumber !== lastRoundSent) {
      lastRoundSent = state.roundNumber;
      lastCraterLenSent = 0;
    }
    const snap = serializeSnapshot(state, lastCraterLenSent);
    lastCraterLenSent = snap.crLen;
    network.broadcast('state', snap);
  }

  renderer.render(state);
}

function syncScoresLoop() {
  ui.syncScores(state.turrets, state, (loserId, cardId) => {
    applyUpgradeChoice(state, loserId, cardId, stepHooks);
  });
  requestAnimationFrame(syncScoresLoop);
}

window.addEventListener('resize', renderer.resize);
renderer.resize();
updateBodies(state);
network.connect();
requestAnimationFrame(frame);
requestAnimationFrame(syncScoresLoop);
