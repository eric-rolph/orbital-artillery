/* ==========================================================================
 * Orbital Artillery — DESKTOP SCREEN (Orchestrator)
 * ==========================================================================
 *
 * Thin browser entrypoint wiring together the cohesive Screen modules:
 *   • ./screen/physics.js  — pure Keplerian orbits, gravity, collisions, preview
 *   • ./screen/state.js    — pure game state, input validation, match rules
 *   • ./screen/renderer.js — Canvas 2D solar system & HUD effects renderer
 *   • ./screen/network.js  — signaling WebSocket & multi-peer WebRTC mesh
 *   • ./screen/ui.js       — Lobby, QR code, scoreboard & banner DOM layer
 * ========================================================================== */

import { DT, MAX_STEPS, verifyOrbitClearance } from './screen/physics.js';
import {
  applyControllerInput,
  createGameState,
  handlePlayerDropped,
  maybeStartMatch,
  resetMatch,
  stepWorld,
  updateBodies,
} from './screen/state.js';
import { createRenderer } from './screen/renderer.js';
import { createScreenNetwork } from './screen/network.js';
import { createScreenUI } from './screen/ui.js';

const state = createGameState();

// Boot-time safety sweep: verify planet orbit separation & sun graze clearance.
const clearance = verifyOrbitClearance(state.system);
for (const warning of clearance.warnings) {
  console.warn(warning);
}

const canvas = document.getElementById('game');
const renderer = createRenderer(canvas);
const ui = createScreenUI();

function tryStartMatch() {
  const outcome = maybeStartMatch(state, network.bothReady());
  if (outcome === 'started' || outcome === 'resumed') {
    ui.enterMatchView();
    if (outcome === 'resumed') ui.hideBanner(state);
  }
}

const network = createScreenNetwork({
  onRoomReady(code) {
    ui.showRoomReady(code);
  },
  onPlayerConnectionChange(playerId, up) {
    const turret = state.turrets[playerId - 1];
    if (turret) turret.connected = up;
    ui.markPlayerConnection(playerId, up);
  },
  onLobbyChange() {
    ui.updateLobby(network);
  },
  onPlayerReady() {
    tryStartMatch();
  },
  onPlayerDropped(playerId) {
    ui.updateLobby(network);
    if (handlePlayerDropped(state)) {
      ui.showBanner(state, `PLAYER ${playerId} DISCONNECTED`, '#ffd166', 9999);
    }
  },
  onControllerInput(playerId, msg) {
    applyControllerInput(state, playerId, msg);
  },
});

const stepHooks = {
  onBannerExpire() {
    ui.hideBanner(state);
  },
  onGameOver(shooter) {
    ui.showBanner(state, `PLAYER ${shooter.id} WINS`, shooter.color, 5, () => {
      const next = resetMatch(state, network.bothReady());
      if (next === 'lobby') {
        ui.showLobby();
        ui.updateLobby(network);
      }
    });
  },
  onScore(shooter, proj) {
    if (proj.boosted) {
      ui.showBanner(state, `SLINGSHOT! PLAYER ${shooter.id} +2`, '#ffd166', 1.4);
    } else {
      ui.showBanner(state, `PLAYER ${shooter.id} SCORES`, shooter.color, 1.2);
    }
  },
};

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

// Fixed-timestep simulation + render loop.
let lastTime = null;
let accumulator = 0;

function frame(now) {
  requestAnimationFrame(frame);
  if (lastTime === null) lastTime = now;
  // Clamp negative deltas (clock jump) and tab-backgrounded spikes.
  const dtReal = Math.min(0.25, Math.max(0, (now - lastTime) / 1000));
  lastTime = now;

  accumulator += dtReal;
  let steps = 0;
  while (accumulator >= DT && steps < MAX_STEPS) {
    stepWorld(state, DT, stepHooks);
    accumulator -= DT;
    steps++;
  }
  if (steps === MAX_STEPS) accumulator = 0;

  renderer.render(state);
}

function syncScoresLoop() {
  ui.syncScores(state.turrets);
  requestAnimationFrame(syncScoresLoop);
}

window.addEventListener('resize', renderer.resize);
renderer.resize();
updateBodies(state);
network.connect();
requestAnimationFrame(frame);
requestAnimationFrame(syncScoresLoop);
