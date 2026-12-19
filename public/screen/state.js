/* ==========================================================================
 * Orbital Artillery — Game State, Combat Loop, WeGo Turns, Satellites,
 * Comets, Orbital Loop Style Bonuses, Cards, Bot AI & Snapshots
 * ========================================================================== */

import {
  DT,
  ENERGY_REGEN,
  FIRE_COOLDOWN,
  FLARE_CHARGE_MAX,
  FLARE_TELEGRAPH_S,
  FLARE_WAVE_SPEED,
  MAX_ENERGY,
  MAX_HP,
  PROJ_R,
  SHIELD_COOLDOWN,
  SHIELD_DURATION,
  SUDDEN_DEATH_TIME,
  TURRET_HIT_R,
  UPGRADE_CARDS,
  WALK_FUEL_DRAIN,
  WALK_FUEL_MAX,
  WALK_FUEL_REGEN,
  WALK_SPEED,
  WEAPONS,
  WIN_SCORE,
  WORLD_H,
  WORLD_W,
  carveCrater,
  classifyProjectile,
  computeTrajectoryPreview,
  createProjectile,
  createSolarSystem,
  findImpactedPlanet,
  gravityAt,
  hasCard,
  integrateProjectile,
  isInSolarShadow,
  lutRadius,
  lutSlope,
  mulberry32,
  planetPosAt,
  splitClusterProjectile,
} from './physics.js';

export const ALLOWED_EMOTES = ['NICE SHOT!', 'WHAT A CURVE!', 'PARRIED!', 'SOLAR!', 'NOOO!', 'GG!'];
export const WEGO_PLAN_SECONDS = 7.0;
export const WEGO_EXEC_MAX_SECONDS = 6.2;

function createPlayerStats() {
  return {
    shots: 0,
    hits: 0,
    grazes: 0,
    orbits: 0,
    parries: 0,
    craters: 0,
    comets: 0,
    maxShotDmg: 0,
  };
}

/** Derive celebratory end-of-match medals from a player's telemetry stats. */
export function computeMedals(stats) {
  const medals = [];
  if (!stats) return medals;
  if (stats.orbits >= 1) medals.push({ title: "KEPLER'S GHOST", desc: 'Landed a 180°/360° orbital curve' });
  if (stats.grazes >= 2) medals.push({ title: 'SUN SKIMMER', desc: 'Master of the solar corona' });
  if (stats.parries >= 1) medals.push({ title: 'IRON DOME', desc: 'Deflected incoming ordnance' });
  if (stats.craters >= 4) medals.push({ title: 'WORLD BREAKER', desc: 'Reshaped planetary terrain' });
  if (stats.comets >= 1) medals.push({ title: 'COMET HUNTER', desc: 'Shattered an icy Halley comet' });
  if (stats.shots >= 3 && stats.hits / stats.shots >= 0.55) {
    medals.push({ title: 'SHARPSHOOTER', desc: `${Math.round((stats.hits / stats.shots) * 100)}% shot accuracy` });
  }
  if (stats.maxShotDmg >= 80) medals.push({ title: 'SOLAR SUPERNOVA', desc: `${stats.maxShotDmg} DMG single strike` });
  return medals.slice(0, 4);
}

/** Create a turret anchored at a local surface angle on its home planet. */
export function createTurret(id, planet, anchorAngle, defaultAim, color) {
  return {
    id,
    planet,
    color,
    x: 0,
    y: 0,
    normalAngle: anchorAngle,
    slopeAngle: 0,
    anchorAngle,
    anchorR: lutRadius(planet, anchorAngle),
    aim: defaultAim,
    power: 0.52,
    score: 0,
    hp: MAX_HP,
    maxHp: MAX_HP,
    energy: MAX_ENERGY,
    maxEnergy: MAX_ENERGY,
    fuel: WALK_FUEL_MAX,
    moveDir: 0,
    weapon: 0,
    shieldTimer: 0,
    shieldCd: 0,
    pinging: false,
    lockedIn: false,
    recoil: 0,
    cooldown: 0,
    connected: false,
    isBot: false,
    botDifficulty: 'kepler',
    botTimer: 0,
    flash: 0,
    cards: [],
    lastShotPoints: [],
    stats: createPlayerStats(),
  };
}

/** Recompute every on-rails body and turret world position for `state.simTime`. */
export function updateBodies(state) {
  const { sun, planets, moons } = state.system;
  for (const pl of planets) {
    const c = planetPosAt(pl, state.simTime, sun);
    pl.x = c.x;
    pl.y = c.y;
    pl.rot = pl.spin * state.simTime;
  }
  if (moons) {
    for (const m of moons) {
      const c = planetPosAt(m, state.simTime, sun);
      m.x = c.x;
      m.y = c.y;
    }
  }
  for (const t of state.turrets) {
    t.anchorR = lutRadius(t.planet, t.anchorAngle);
    const a = t.anchorAngle + t.planet.rot;
    t.x = t.planet.x + Math.cos(a) * t.anchorR;
    t.y = t.planet.y + Math.sin(a) * t.anchorR;
    t.normalAngle = a;
    t.slopeAngle = lutSlope(t.planet, t.anchorAngle);
  }
  for (const pod of state.pods) {
    const c = planetPosAt(pod, state.simTime, sun);
    pod.x = c.x;
    pod.y = c.y;
  }
}

function pushEvent(state, hooks, ev) {
  state.pendingEvents.push(ev);
  if (state.pendingEvents.length > 64) state.pendingEvents.shift();
  hooks?.onEvent?.(ev);
}

function spawnParticle(state, x, y, vx, vy, color, life = 0.5, size = 3, kind = 'spark') {
  if (state.particles.length > 320) state.particles.shift();
  state.particles.push({ x, y, vx, vy, color, life, maxLife: life, size, kind });
}

function spawnRing(state, x, y, maxR, color, life = 0.45, lineWidth = 3) {
  if (state.rings.length > 36) state.rings.shift();
  state.rings.push({ x, y, maxR, color, life, maxLife: life, lineWidth });
}

function spawnPopup(state, x, y, text, color = '#fff', life = 1.15) {
  if (state.popups.length > 28) state.popups.shift();
  state.popups.push({ x, y, vy: -38, text, color, life, maxLife: life });
}

function spawnBeam(state, x1, y1, x2, y2, color = '#34d399', life = 0.24) {
  if (state.beams.length > 16) state.beams.shift();
  state.beams.push({ x1, y1, x2, y2, color, life, maxLife: life });
}

function spawnExplosion(state, x, y, color, count = 16, speed = 180, size = 3.5, maxR = 54) {
  spawnRing(state, x, y, maxR, color, 0.38, 3.5);
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.4;
    const sp = speed * (0.35 + Math.random() * 0.85);
    spawnParticle(
      state,
      x,
      y,
      Math.cos(a) * sp,
      Math.sin(a) * sp,
      i % 3 === 0 ? '#ffffff' : color,
      0.32 + Math.random() * 0.45,
      size * (0.6 + Math.random() * 0.8),
      'spark',
    );
  }
}

function triggerCameraFocus(state, x, y, zoom = 1.14, duration = 0.75) {
  state.cameraFocus = { x, y };
  state.cameraTargetZoom = Math.max(state.cameraTargetZoom || 1, zoom);
  state.cameraFocusTimer = Math.max(state.cameraFocusTimer || 0, duration);
}

/** Check clear line of sight between two points vs central sun. */
function hasSunLineOfSight(x1, y1, x2, y2, sun) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1) return true;
  const t = Math.max(0, Math.min(1, ((sun.x - x1) * dx + (sun.y - y1) * dy) / len2));
  const cx = x1 + dx * t;
  const cy = y1 + dy * t;
  return Math.hypot(cx - sun.x, cy - sun.y) > sun.r + 12;
}

/** Create the authoritative match state for the Screen or Online Host. */
export function createGameState(options = {}) {
  const seed = options.seed !== undefined
    ? options.seed >>> 0
    : ((Math.random() * 0xffffffff) >>> 0);
  const mapId = options.mapId || 'kepler';
  const mutatorId = options.mutatorId || 'none';
  const ruleset = options.ruleset || 'classic'; // 'classic' | 'duel'
  const turnMode = options.turnMode === 'wego' ? 'wego' : 'realtime';
  const system = createSolarSystem(seed, options.planetConfigs, { mapId, mutatorId });
  const turrets = [
    createTurret(1, system.planets[0], -Math.PI * 0.62, -0.15, '#ff6b6b'),
    createTurret(2, system.planets[1], -Math.PI * 0.38, Math.PI + 0.15, '#4dd0ff'),
  ];

  const state = {
    seed,
    mapId: system.mapId,
    mutatorId: system.mutatorId,
    ruleset,
    turnMode,
    wegoSubPhase: 'plan', // 'plan' | 'execute' (used when turnMode === 'wego')
    planTimer: WEGO_PLAN_SECONDS,
    execTimer: 0,
    roundNumber: 1,
    nextProjId: 1,
    nextPodId: 1,
    system,
    sun: system.sun,
    grazeR: system.grazeR,
    planets: system.planets,
    moons: system.moons,
    turrets,
    projectiles: [],
    wells: [],
    satellites: [],
    comets: [],
    pods: [],
    craters: [],
    beams: [],
    emotes: [],
    fx: [],
    particles: [],
    rings: [],
    popups: [],
    pendingEvents: [],
    simTime: 0,
    roundTime: 0,
    podTimer: 12,
    cometTimer: 20,
    sunCharge: 0,
    flarePhase: 'idle', // 'idle' | 'telegraph' | 'sweeping'
    flareTimer: 0,
    flareRadius: 0,
    flareHitMask: 0,
    shake: 0,
    hitstop: 0,
    slowMoTimer: 0,
    timeScale: 1,
    cameraZoom: 1,
    cameraTargetZoom: 1,
    cameraFocus: { x: WORLD_W / 2, y: WORLD_H / 2 },
    cameraFocusTimer: 0,
    rematchVotes: [],
    phase: 'lobby', // 'lobby' | 'countdown' | 'playing' | 'paused' | 'draft' | 'gameover'
    countdown: 0,
    bannerTimer: 0,
    draftLoserId: 0,
    draftChoices: [],
    draftTimer: 0,
    skipDraft: !!options.skipDraft,
  };
  updateBodies(state);
  return state;
}

/** Rebuild the solar system for a new round while keeping scores, cards, stats, and connections. */
export function prepareNextRound(state, nextSeed, nextMapId, nextMutatorId) {
  const seed = (nextSeed !== undefined ? nextSeed : ((Math.random() * 0xffffffff) >>> 0)) >>> 0;
  const mapId = nextMapId || state.mapId;
  const mutatorId = nextMutatorId ?? state.mutatorId;
  const system = createSolarSystem(seed, undefined, { mapId, mutatorId });

  state.seed = seed;
  state.mapId = system.mapId;
  state.mutatorId = system.mutatorId;
  state.system = system;
  state.sun = system.sun;
  state.grazeR = system.grazeR;
  state.planets = system.planets;
  state.moons = system.moons;
  state.projectiles = [];
  state.wells = [];
  state.satellites = [];
  state.comets = [];
  state.pods = [];
  state.craters = [];
  state.beams = [];
  state.fx = [];
  state.particles = [];
  state.rings = [];
  state.popups = [];
  state.roundTime = 0;
  state.podTimer = 11;
  state.cometTimer = 18;
  state.sunCharge = 0;
  state.flarePhase = 'idle';
  state.flareTimer = 0;
  state.flareRadius = 0;
  state.flareHitMask = 0;
  state.slowMoTimer = 0;
  state.timeScale = 1;
  state.hitstop = 0;
  state.cameraTargetZoom = 1;
  state.cameraFocusTimer = 0;
  state.wegoSubPhase = 'plan';
  state.planTimer = WEGO_PLAN_SECONDS;
  state.execTimer = 0;
  state.roundNumber += 1;

  const defaultAngles = [-Math.PI * 0.62, -Math.PI * 0.38];
  for (let i = 0; i < 2; i++) {
    const t = state.turrets[i];
    t.planet = system.planets[i];
    t.anchorAngle = defaultAngles[i];
    t.anchorR = lutRadius(t.planet, t.anchorAngle);
    t.maxHp = MAX_HP + (hasCard(t, 'boots') ? 25 : 0);
    t.hp = t.maxHp;
    t.maxEnergy = MAX_ENERGY + (hasCard(t, 'capacitor') ? 1.0 : 0);
    t.energy = t.maxEnergy;
    t.fuel = WALK_FUEL_MAX;
    t.moveDir = 0;
    t.lockedIn = false;
    t.cooldown = 0;
    t.shieldTimer = 0;
    t.shieldCd = 0;
    t.flash = 0;
    t.lastShotPoints = [];
  }
  updateBodies(state);
}

/** Pick 3 distinct upgrade cards the player doesn't already hold. */
export function rollDraftChoices(turret, seed = Date.now()) {
  const pool = UPGRADE_CARDS.filter((c) => !hasCard(turret, c.id));
  const candidates = pool.length >= 3 ? [...pool] : [...UPGRADE_CARDS];
  const rng = mulberry32((seed >>> 0) ^ (turret.id * 9973));
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  return candidates.slice(0, 3);
}

/** Apply a chosen draft upgrade card and launch the next round countdown. */
export function applyUpgradeChoice(state, playerId, cardId, hooks = {}) {
  if (state.phase !== 'draft') return false;
  if (state.draftLoserId && playerId !== state.draftLoserId) return false;
  const turret = state.turrets[playerId - 1];
  if (!turret) return false;
  const valid = state.draftChoices.find((c) => c.id === cardId) || UPGRADE_CARDS.find((c) => c.id === cardId);
  if (!valid) return false;

  if (!turret.cards.includes(valid.id)) {
    turret.cards.push(valid.id);
  }
  pushEvent(state, hooks, { type: 'upgrade', playerId, card: valid });
  prepareNextRound(state);
  startCountdown(state, 2.0);
  hooks.onDraftComplete?.(playerId, valid);
  return true;
}

/** Launch simultaneous volley in WeGo mode! */
function launchWeGoVolley(state, hooks = {}) {
  state.wegoSubPhase = 'execute';
  state.execTimer = WEGO_EXEC_MAX_SECONDS;
  for (const t of state.turrets) {
    t.lockedIn = false;
    t.moveDir = 0;
    // Guarantee enough energy to launch chosen weapon (fall back to Plasma if short).
    const w = WEAPONS[t.weapon || 0] || WEAPONS[0];
    if (t.energy < w.cost) t.weapon = 0;
    t.cooldown = 0;
    fireTurret(state, t, hooks, true);
  }
  pushEvent(state, hooks, { type: 'wego-fire' });
}

/**
 * Apply one parsed controller packet from either transport (P2P or WS relay).
 */
export function applyControllerInput(state, playerId, msg, hooks = {}) {
  if (!msg || typeof msg !== 'object') return false;
  const turret = state.turrets[playerId - 1];
  if (!turret) return false;

  switch (msg.t) {
    case 'hello':
      return true;
    case 'aim':
      if (Number.isFinite(msg.a)) {
        turret.aim = msg.a;
        return true;
      }
      return false;
    case 'power':
      if (Number.isFinite(msg.p)) {
        turret.power = Math.max(0, Math.min(1, msg.p));
        return true;
      }
      return false;
    case 'move':
      if (Number.isFinite(msg.d)) {
        turret.moveDir = msg.d > 0.2 ? 1 : msg.d < -0.2 ? -1 : 0;
        return true;
      }
      return false;
    case 'weapon':
      if (Number.isInteger(msg.w) && msg.w >= 0 && msg.w < WEAPONS.length) {
        turret.weapon = msg.w;
        return true;
      }
      return false;
    case 'ping':
      turret.pinging = !!msg.on;
      return true;
    case 'shield':
      return activateShield(state, turret, hooks);
    case 'ability':
      return triggerMidFlightAbility(state, turret, hooks);
    case 'upgrade':
      return applyUpgradeChoice(state, playerId, msg.c, hooks);
    case 'emote': {
      const text = typeof msg.m === 'string' ? msg.m.trim().slice(0, 18).toUpperCase() : '';
      if (!text) return false;
      state.emotes = state.emotes.filter((e) => e.playerId !== playerId);
      state.emotes.push({ playerId, text, life: 2.6, maxLife: 2.6 });
      pushEvent(state, hooks, { type: 'emote', playerId, text });
      return true;
    }
    case 'rematch': {
      if (state.phase !== 'gameover') return false;
      if (!state.rematchVotes.includes(playerId)) state.rematchVotes.push(playerId);
      const needsTwo = !state.turrets[0].isBot && !state.turrets[1].isBot && state.turrets[1].connected;
      if (!needsTwo || state.rematchVotes.length >= 2) {
        state.rematchVotes = [];
        resetMatch(state, true);
        startCountdown(state, 2);
        hooks.onRematch?.();
      } else {
        pushEvent(state, hooks, { type: 'rematch-vote', playerId, count: state.rematchVotes.length });
      }
      return true;
    }
    case 'lock':
      if (state.phase === 'playing' && state.turnMode === 'wego' && state.wegoSubPhase === 'plan') {
        turret.lockedIn = true;
        pushEvent(state, hooks, { type: 'lock', playerId });
        if (state.turrets[0].lockedIn && state.turrets[1].lockedIn) {
          launchWeGoVolley(state, hooks);
        }
        return true;
      }
      return false;
    case 'fire':
      // In WeGo Planning phase, pressing FIRE locks in your secret shot!
      if (state.phase === 'playing' && state.turnMode === 'wego' && state.wegoSubPhase === 'plan') {
        turret.lockedIn = true;
        pushEvent(state, hooks, { type: 'lock', playerId });
        if (state.turrets[0].lockedIn && state.turrets[1].lockedIn) {
          launchWeGoVolley(state, hooks);
        }
        return true;
      }
      // In WeGo Execute phase, pressing FIRE triggers mid-flight abilities only.
      if (state.phase === 'playing' && state.turnMode === 'wego' && state.wegoSubPhase === 'execute') {
        return triggerMidFlightAbility(state, turret, hooks);
      }
      // Real-time duel: special weapons trigger 2nd-tap mid-flight ability before firing again.
      if (state.ruleset === 'duel' && tryTriggerSpecialMidFlight(state, turret, hooks)) {
        return true;
      }
      return fireTurret(state, turret, hooks) !== null;
    default:
      return false;
  }
}

/** Activate the turret's Pulse Deflector Shield. */
export function activateShield(state, turret, hooks = {}) {
  if (state.phase !== 'playing') return false;
  if (turret.shieldCd > 0 || turret.shieldTimer > 0) return false;
  turret.shieldTimer = SHIELD_DURATION + (hasCard(turret, 'parry') ? 0.14 : 0);
  turret.shieldCd = SHIELD_COOLDOWN * (hasCard(turret, 'parry') ? 0.6 : 1);
  spawnRing(state, turret.x, turret.y, 46, '#7ce8ff', 0.35, 3);
  pushEvent(state, hooks, { type: 'shield', playerId: turret.id, x: turret.x, y: turret.y });
  return true;
}

function tryTriggerSpecialMidFlight(state, turret, hooks = {}) {
  for (let i = state.projectiles.length - 1; i >= 0; i--) {
    const p = state.projectiles[i];
    if (p.owner !== turret.id || p.abilityUsed || p.isChild || p.age < 0.14) continue;
    if (p.weapon === 0) continue;
    return executeProjectileAbility(state, p, i, hooks);
  }
  return false;
}

export function triggerMidFlightAbility(state, turret, hooks = {}) {
  if (state.phase !== 'playing') return false;
  for (let i = state.projectiles.length - 1; i >= 0; i--) {
    const p = state.projectiles[i];
    if (p.owner !== turret.id || p.abilityUsed || p.isChild || p.age < 0.12) continue;
    return executeProjectileAbility(state, p, i, hooks);
  }
  return false;
}

function deployOrbiterSatellite(state, p, idx, hooks = {}) {
  const { sun } = state.system;
  const owner = state.turrets[p.owner - 1];
  const w = WEAPONS[4];
  const dx = p.x - sun.x;
  const dy = p.y - sun.y;
  const orbitR = Math.max(state.grazeR + 28, Math.min(410, Math.hypot(dx, dy)));
  const ang = Math.atan2(dy, dx);
  // Angular momentum sign decides CW vs CCW circular orbit!
  const cross = dx * p.vy - dy * p.vx;
  const dir = cross >= 0 ? 1 : -1;
  const omega = dir * (225 / orbitR);
  const extraShots = owner && hasCard(owner, 'satlink') ? 2 : 0;

  // Keep max 2 active satellites per player
  const existing = state.satellites.filter((s) => s.owner === p.owner);
  if (existing.length >= 2) {
    const oldestId = existing[0].id;
    state.satellites = state.satellites.filter((s) => s.id !== oldestId);
  }

  state.satellites.push({
    id: state.nextProjId++,
    owner: p.owner,
    orbitR,
    angle: ang,
    omega,
    x: sun.x + Math.cos(ang) * orbitR,
    y: sun.y + Math.sin(ang) * orbitR,
    life: w.satLife,
    maxLife: w.satLife,
    fireCd: 1.0,
    shotsLeft: w.satShots + extraShots,
    fastCharge: !!(owner && hasCard(owner, 'satlink')),
  });
  state.projectiles.splice(idx, 1);
  spawnRing(state, p.x, p.y, 54, '#34d399', 0.45, 3);
  spawnPopup(state, p.x, p.y - 22, 'ORBITER LOCKED!', '#34d399', 1.0);
  pushEvent(state, hooks, { type: 'sat-deploy', playerId: p.owner, x: p.x, y: p.y });
  return true;
}

function executeProjectileAbility(state, p, idx, hooks = {}) {
  p.abilityUsed = true;
  if (p.weapon === 1 && !p.splitDone) {
    p.splitDone = true;
    const children = splitClusterProjectile(p, () => state.nextProjId++);
    state.projectiles.splice(idx, 1, ...children);
    spawnExplosion(state, p.x, p.y, '#ff9df5', 14, 140, 3, 40);
    pushEvent(state, hooks, { type: 'split', playerId: p.owner, x: p.x, y: p.y });
    return true;
  }
  if (p.weapon === 3) {
    const w = WEAPONS[3];
    state.wells.push({
      id: state.nextProjId++,
      owner: p.owner,
      x: p.x,
      y: p.y,
      gm: w.wellGm,
      r: w.wellR,
      life: w.wellLife,
      maxLife: w.wellLife,
    });
    state.projectiles.splice(idx, 1);
    spawnRing(state, p.x, p.y, 110, '#b98cff', 0.55, 3);
    pushEvent(state, hooks, { type: 'well', playerId: p.owner, x: p.x, y: p.y });
    return true;
  }
  if (p.weapon === 4) {
    return deployOrbiterSatellite(state, p, idx, hooks);
  }
  if (p.weapon === 2) {
    const w = WEAPONS[2];
    const burstR = w.splashR * (p.hasCraterCard ? 1.35 : 1.15);
    state.projectiles.splice(idx, 1);
    applySplashDamage(state, p.x, p.y, p, burstR, w.splashDmg * 1.1, hooks);
    for (const other of state.projectiles) {
      const dx = other.x - p.x;
      const dy = other.y - p.y;
      const d = Math.hypot(dx, dy);
      if (d > 1 && d < 220) {
        const push = (1 - d / 220) * 320;
        other.vx += (dx / d) * push;
        other.vy += (dy / d) * push;
      }
    }
    state.shake = Math.min(22, state.shake + 9);
    spawnExplosion(state, p.x, p.y, '#ff8e53', 26, 240, 4, burstR);
    pushEvent(state, hooks, { type: 'airburst', playerId: p.owner, x: p.x, y: p.y });
    return true;
  }
  if (p.weapon === 0) {
    p.vx *= 0.56;
    p.vy *= 0.56;
    spawnRing(state, p.x, p.y, 34, '#7cc4ff', 0.3, 2.5);
    spawnExplosion(state, p.x, p.y, '#7cc4ff', 8, 90, 2.5, 24);
    pushEvent(state, hooks, { type: 'retro', playerId: p.owner, x: p.x, y: p.y });
    return true;
  }
  return false;
}

/** Spawn a projectile from `turret` if playing, off cooldown, and has energy (in duel). */
export function fireTurret(state, turret, hooks = {}, bypassWeGoGate = false) {
  if (state.phase !== 'playing') return null;
  if (!bypassWeGoGate && turret.cooldown > 0) return null;

  const weaponId = state.ruleset === 'duel' ? (turret.weapon || 0) : 0;
  const weapon = WEAPONS[weaponId] || WEAPONS[0];

  if (state.ruleset === 'duel') {
    if (turret.energy < weapon.cost - 1e-6) return null;
    turret.energy = Math.max(0, turret.energy - weapon.cost);
  }

  turret.cooldown = FIRE_COOLDOWN;
  turret.recoil = 1.0;
  turret.stats.shots += 1;

  const proj = createProjectile(turret, state.system, state.simTime, weaponId, {
    id: state.nextProjId++,
  });
  state.projectiles.push(proj);

  const enemy = state.turrets[turret.id === 1 ? 1 : 0];
  const ghost = computeTrajectoryPreview(
    turret,
    enemy,
    state.system,
    state.simTime,
    180,
    6,
    state.wells,
    weaponId,
    currentGravMult(state),
  );
  turret.lastShotPoints = ghost.points;

  if (state.ruleset === 'duel' && hasCard(turret, 'twin')) {
    const originalAim = turret.aim;
    turret.aim = originalAim + (turret.id === 1 ? 0.045 : -0.045);
    const twin = createProjectile(turret, state.system, state.simTime, weaponId, {
      id: state.nextProjId++,
    });
    twin.vx *= 0.94;
    twin.vy *= 0.94;
    twin.isChild = true;
    twin.abilityUsed = true;
    state.projectiles.push(twin);
    turret.aim = originalAim;
  }

  const mx = turret.x + Math.cos(turret.aim) * 44;
  const my = turret.y + Math.sin(turret.aim) * 44;
  for (let i = 0; i < 7; i++) {
    const spread = (Math.random() - 0.5) * 0.65;
    const sp = 95 + Math.random() * 145;
    spawnParticle(
      state,
      mx,
      my,
      Math.cos(turret.aim + spread) * sp,
      Math.sin(turret.aim + spread) * sp,
      weapon.color,
      0.24 + Math.random() * 0.16,
      2.6,
    );
  }
  state.shake = Math.min(18, state.shake + 2.2);
  pushEvent(state, hooks, {
    type: 'fire',
    playerId: turret.id,
    weapon: weaponId,
    power: turret.power,
    x: mx,
    y: my,
  });
  return proj;
}

/** Start a match/round countdown. */
export function startCountdown(state, seconds = 3) {
  state.phase = 'countdown';
  state.countdown = seconds;
}

/** Score a turret hit, clear live projectiles, and advance the phase machine. */
export function resolveTurretHit(state, targetTurret, proj, hooks = {}) {
  if (state.phase !== 'playing') return null;
  const shooter = state.turrets[proj.owner - 1];
  if (!shooter) return null;

  const isOrbitalKill = (proj.orbitTier || 0) >= 2;
  const points = (proj.boosted || isOrbitalKill) ? (state.system.grazeMult || 2) : 1;
  shooter.score += points;
  targetTurret.flash = 0.8;
  state.projectiles = [];
  state.shake = Math.min(26, state.shake + 15);
  state.hitstop = 0.06;
  triggerCameraFocus(state, targetTurret.x, targetTurret.y, 1.18, 1.1);
  spawnExplosion(state, targetTurret.x, targetTurret.y, shooter.color, 38, 310, 4.8, 105);

  if (shooter.score >= WIN_SCORE) {
    state.phase = 'gameover';
    state.rematchVotes = [];
    pushEvent(state, hooks, { type: 'match-win', winnerId: shooter.id, boosted: !!proj.boosted, points });
    hooks.onGameOver?.(shooter, proj, points);
    return { type: 'gameover', shooter, points };
  }

  if (state.ruleset === 'duel' && !state.skipDraft) {
    state.phase = 'draft';
    state.draftLoserId = targetTurret.id;
    state.draftChoices = rollDraftChoices(targetTurret, state.seed + state.roundNumber * 7919);
    state.draftTimer = 14;
    pushEvent(state, hooks, {
      type: 'round-win',
      winnerId: shooter.id,
      loserId: targetTurret.id,
      boosted: !!proj.boosted,
      points,
    });
    hooks.onDraftStart?.(shooter, targetTurret, state.draftChoices, points);
    return { type: 'draft', shooter, loser: targetTurret, points };
  }

  state.phase = 'countdown';
  state.countdown = 1.2;
  if (state.ruleset === 'duel') {
    prepareNextRound(state);
    state.countdown = 1.8;
  }
  pushEvent(state, hooks, { type: 'round-win', winnerId: shooter.id, boosted: !!proj.boosted, points });
  hooks.onScore?.(shooter, proj, points);
  return { type: 'score', shooter, points };
}

function computeShotMultiplier(state, proj) {
  const shooter = state.turrets[proj.owner - 1];
  let mult = 1;
  if (proj.boosted) mult *= (state.system.grazeMult || 2);
  if (proj.bounced) mult *= 1.25;
  const orbitTier = proj.orbitTier || 0;
  if (orbitTier >= 2) mult *= (shooter && hasCard(shooter, 'kepler') ? 2.6 : 2.1);
  else if (orbitTier === 1) mult *= (shooter && hasCard(shooter, 'kepler') ? 1.5 : 1.25);
  return mult;
}

function applyDamageToTurret(state, target, amount, proj, hooks, isDirect = true) {
  if (state.phase !== 'playing') return false;
  if (state.ruleset === 'classic') {
    if (!isDirect) return false;
    resolveTurretHit(state, target, proj, hooks);
    return true;
  }

  const dmg = Math.max(1, Math.round(amount));
  target.hp = Math.max(0, target.hp - dmg);
  target.flash = isDirect ? 0.8 : 0.45;
  state.shake = Math.min(24, state.shake + (isDirect ? 11 : 5));

  const shooter = state.turrets[proj.owner - 1];
  if (shooter && shooter.id !== target.id) {
    if (isDirect) shooter.stats.hits += 1;
    if (dmg > shooter.stats.maxShotDmg) shooter.stats.maxShotDmg = dmg;
    if ((proj.orbitTier || 0) >= 1) shooter.stats.orbits += 1;
    if (isDirect && hasCard(shooter, 'novacore')) {
      target.energy = Math.max(0, target.energy - 1.2);
      spawnPopup(state, target.x, target.y - 52, 'EMP DRAIN!', '#b98cff', 0.9);
    }
  }

  if (isDirect) {
    state.hitstop = Math.max(state.hitstop, (proj.boosted || (proj.orbitTier || 0) >= 2) ? 0.065 : 0.035);
    if (proj.boosted || (proj.orbitTier || 0) >= 2) {
      triggerCameraFocus(state, target.x, target.y, 1.15, 0.7);
    }
  }

  const color = (proj.orbitTier || 0) >= 2
    ? '#7ce8ff'
    : proj.boosted
      ? '#ffd166'
      : (shooter?.color || '#ff6b6b');
  const tag = (proj.orbitTier || 0) >= 2
    ? `-${dmg} 360° KEPLER!`
    : proj.boosted
      ? `-${dmg} SOLAR!`
      : (proj.orbitTier === 1 ? `-${dmg} SLINGSHOT!` : `-${dmg}`);
  spawnPopup(state, target.x, target.y - 34, tag, color, 1.25);

  pushEvent(state, hooks, {
    type: 'hit',
    targetId: target.id,
    shooterId: proj.owner,
    damage: dmg,
    boosted: !!proj.boosted,
    orbitTier: proj.orbitTier || 0,
    x: target.x,
    y: target.y,
  });

  if (target.hp <= 0) {
    resolveTurretHit(state, target, proj, hooks);
    return true;
  }
  return false;
}

function applySplashDamage(state, x, y, proj, splashR, baseSplashDmg, hooks) {
  const mult = computeShotMultiplier(state, proj);
  for (const turret of state.turrets) {
    if (turret.shieldTimer > 0) continue;
    const d = Math.hypot(turret.x - x, turret.y - y);
    if (d <= splashR + TURRET_HIT_R) {
      const falloff = Math.max(0.25, 1 - d / (splashR + TURRET_HIT_R));
      const killed = applyDamageToTurret(state, turret, baseSplashDmg * mult * falloff, proj, hooks, false);
      if (killed) return true;
    }
  }
  return false;
}

function currentGravMult(state) {
  if (state.roundTime <= SUDDEN_DEATH_TIME) return 1.0;
  return 1.0 + Math.min(0.65, (state.roundTime - SUDDEN_DEATH_TIME) * 0.015);
}

function spawnComet(state) {
  const fromLeft = Math.random() < 0.5;
  const fromTop = Math.random() < 0.5;
  const x = fromLeft ? -40 : WORLD_W + 40;
  const y = fromTop ? 90 + Math.random() * 180 : WORLD_H - 90 - Math.random() * 180;
  const tx = WORLD_W * (0.42 + Math.random() * 0.16);
  const ty = WORLD_H * (fromTop ? 0.62 : 0.38);
  const ang = Math.atan2(ty - y, tx - x);
  const speed = 265 + Math.random() * 55;
  state.comets.push({
    id: state.nextProjId++,
    x,
    y,
    vx: Math.cos(ang) * speed,
    vy: Math.sin(ang) * speed,
    r: 14,
    life: 11,
    trail: [],
  });
}

/** Step AI Bot controller when enabled for a turret. */
export function stepBot(state, bot, enemy, dt, hooks = {}) {
  if (!bot.isBot || !enemy) return;
  if (state.phase === 'draft' && state.draftLoserId === bot.id) {
    if (state.draftTimer < 12.6 && state.draftChoices.length > 0) {
      const pick = state.draftChoices[Math.floor(Math.random() * state.draftChoices.length)];
      applyUpgradeChoice(state, bot.id, pick.id, hooks);
    }
    return;
  }
  if (state.phase !== 'playing') return;

  // Defensive Shield Check
  if (bot.shieldCd <= 0 && bot.shieldTimer <= 0) {
    for (const p of state.projectiles) {
      if (p.owner === bot.id) continue;
      if (Math.hypot(p.x - bot.x, p.y - bot.y) < 95) {
        activateShield(state, bot, hooks);
        break;
      }
    }
  }

  // Crawl into eclipse shadow during flare telegraph, otherwise toward sun-facing hemisphere
  const inShadow = isInSolarShadow(bot.x, bot.y, bot.planet, state.sun);
  if (state.flarePhase === 'telegraph' || state.flarePhase === 'sweeping') {
    bot.moveDir = !inShadow && bot.fuel > 0.15 ? 1 : 0;
  } else {
    const toSunX = state.sun.x - bot.x;
    const toSunY = state.sun.y - bot.y;
    const facing = Math.cos(bot.normalAngle) * toSunX + Math.sin(bot.normalAngle) * toSunY;
    bot.moveDir = facing < -10 && bot.fuel > 0.25 ? (bot.id === 1 ? 1 : -1) : 0;
  }

  // Mid-flight special trigger for bot
  for (let i = state.projectiles.length - 1; i >= 0; i--) {
    const p = state.projectiles[i];
    if (p.owner === bot.id && !p.abilityUsed && !p.isChild && p.age > 0.45) {
      const d = Math.hypot(enemy.x - p.x, enemy.y - p.y);
      if (p.weapon === 1 && d < 240) executeProjectileAbility(state, p, i, hooks);
      else if (p.weapon === 2 && d < 92) executeProjectileAbility(state, p, i, hooks);
      else if (p.weapon === 3 && d < 210 && d > 95) executeProjectileAbility(state, p, i, hooks);
      else if (p.weapon === 4 && p.age > 0.85) executeProjectileAbility(state, p, i, hooks);
    }
  }

  // In WeGo mode: pick aim cleanly once and lock in!
  if (state.turnMode === 'wego') {
    if (state.wegoSubPhase !== 'plan' || bot.lockedIn) return;
    if (state.planTimer > WEGO_PLAN_SECONDS - 1.1) return;
  } else {
    bot.botTimer -= dt;
    if (bot.botTimer > 0) return;
  }

  const diff = bot.botDifficulty || 'kepler';
  const interval = diff === 'cadet' ? 1.5 : diff === 'nemesis' ? 0.55 : 0.95;
  const scatter = diff === 'cadet' ? 0.22 : diff === 'nemesis' ? 0.032 : 0.09;
  bot.botTimer = interval * (0.8 + Math.random() * 0.4);

  if (state.turnMode !== 'wego' && (bot.cooldown > 0 || bot.energy < 1.0)) return;

  let chosenWeapon = 0;
  if (bot.energy >= 2.5 && state.satellites.filter((s) => s.owner === bot.id).length === 0 && Math.random() < 0.28) {
    chosenWeapon = 4;
  } else if (bot.energy >= 2.0 && Math.random() < 0.32) {
    chosenWeapon = Math.random() < 0.55 ? 2 : 3;
  } else if (bot.energy >= 1.5 && Math.random() < 0.35) {
    chosenWeapon = 1;
  }
  bot.weapon = chosenWeapon;

  const baseAngle = Math.atan2(enemy.y - bot.y, enemy.x - bot.x);
  let best = { dist: Infinity, aim: baseAngle, power: 0.6, boosted: false };
  const gravMult = currentGravMult(state);
  const savedAim = bot.aim;
  const savedPower = bot.power;

  const angleCandidates = [-1.1, -0.75, -0.45, -0.22, -0.08, 0, 0.08, 0.22, 0.45, 0.75, 1.1];
  const powerCandidates = [0.32, 0.5, 0.68, 0.85, 0.96];

  for (const aOff of angleCandidates) {
    for (const pwr of powerCandidates) {
      bot.aim = baseAngle + aOff;
      bot.power = pwr;
      const res = computeTrajectoryPreview(
        bot,
        enemy,
        state.system,
        state.simTime,
        190,
        12,
        state.wells,
        chosenWeapon,
        gravMult,
      );
      if (res.endReason === 'planet' && res.stepsSimulated < 18) continue;
      if (res.endReason === 'sun') continue;
      const scoreDist = res.closestEnemyDist - (res.boosted ? 24 : 0) - (res.orbitTier ? 18 : 0);
      if (scoreDist < best.dist) {
        best = { dist: scoreDist, aim: bot.aim, power: pwr, boosted: res.boosted };
      }
    }
  }

  bot.aim = best.aim + (Math.random() - 0.5) * scatter;
  bot.power = Math.max(0.15, Math.min(0.98, best.power + (Math.random() - 0.5) * scatter * 0.5));

  if (state.turnMode === 'wego') {
    bot.lockedIn = true;
    if (state.turrets[0].lockedIn && state.turrets[1].lockedIn) {
      launchWeGoVolley(state, hooks);
    }
    return;
  }

  if (best.dist < 190 || !inShadow) {
    fireTurret(state, bot, hooks);
  } else {
    bot.aim = savedAim;
    bot.power = savedPower;
  }
}

/** Advance the entire world by one fixed timestep dt. */
export function stepWorld(state, realDt, hooks = {}) {
  if (state.hitstop > 0) state.hitstop = Math.max(0, state.hitstop - realDt);

  if (state.slowMoTimer > 0) {
    state.slowMoTimer = Math.max(0, state.slowMoTimer - realDt);
    state.timeScale = 0.34;
  } else {
    state.timeScale = 1.0;
  }

  // Smooth cinematic camera zoom spring
  if (state.cameraFocusTimer > 0) {
    state.cameraFocusTimer = Math.max(0, state.cameraFocusTimer - realDt);
    if (state.cameraFocusTimer <= 0) state.cameraTargetZoom = 1.0;
  }
  state.cameraZoom += (state.cameraTargetZoom - state.cameraZoom) * Math.min(1, realDt * 6);

  // In WeGo Planning phase, slow orbital drift gently so players can plot curves!
  const wegoSlow = (state.phase === 'playing' && state.turnMode === 'wego' && state.wegoSubPhase === 'plan') ? 0.18 : 1.0;
  const dt = realDt * (state.hitstop > 0 ? 0.12 : state.timeScale) * wegoSlow;

  if (state.shake > 0) state.shake = Math.max(0, state.shake - realDt * 34);
  for (const p of state.particles) {
    p.x += p.vx * realDt;
    p.y += p.vy * realDt;
    p.vx *= 0.97;
    p.vy *= 0.97;
    p.life -= realDt;
  }
  state.particles = state.particles.filter((p) => p.life > 0);
  for (const r of state.rings) r.life -= realDt;
  state.rings = state.rings.filter((r) => r.life > 0);
  for (const b of state.beams) b.life -= realDt;
  state.beams = state.beams.filter((b) => b.life > 0);
  for (const e of state.emotes) e.life -= realDt;
  state.emotes = state.emotes.filter((e) => e.life > 0);
  for (const pop of state.popups) {
    pop.y += pop.vy * realDt;
    pop.life -= realDt;
  }
  state.popups = state.popups.filter((pop) => pop.life > 0);

  state.simTime += dt;
  updateBodies(state);

  for (const t of state.turrets) {
    if (t.cooldown > 0) t.cooldown = Math.max(0, t.cooldown - realDt);
    if (t.flash > 0) t.flash = Math.max(0, t.flash - realDt);
    if (t.recoil > 0) t.recoil = Math.max(0, t.recoil - realDt * 3.8);
    if (t.shieldTimer > 0) t.shieldTimer = Math.max(0, t.shieldTimer - realDt);
    if (t.shieldCd > 0) t.shieldCd = Math.max(0, t.shieldCd - realDt);

    if (state.ruleset === 'duel') {
      const regenMult = hasCard(t, 'capacitor') ? 1.45 : 1.0;
      t.energy = Math.min(t.maxEnergy, t.energy + ENERGY_REGEN * regenMult * realDt);

      const walkMult = hasCard(t, 'boots') ? 1.8 : 1.0;
      if (t.moveDir !== 0 && t.fuel > 0) {
        t.anchorAngle += t.moveDir * WALK_SPEED * walkMult * realDt;
        t.fuel = Math.max(0, t.fuel - WALK_FUEL_DRAIN * (hasCard(t, 'boots') ? 0.55 : 1) * realDt);
      } else if (t.moveDir === 0) {
        t.fuel = Math.min(WALK_FUEL_MAX, t.fuel + WALK_FUEL_REGEN * (hasCard(t, 'boots') ? 1.7 : 1) * realDt);
      }
    }
  }

  for (const f of state.fx) f.life -= dt;
  state.fx = state.fx.filter((f) => f.life > 0);

  for (const w of state.wells) w.life -= dt;
  state.wells = state.wells.filter((w) => w.life > 0);

  if (state.bannerTimer > 0) {
    state.bannerTimer -= realDt;
    if (state.bannerTimer <= 0) {
      state.bannerTimer = 0;
      hooks.onBannerExpire?.();
    }
  }

  if (state.phase === 'draft') {
    stepBot(state, state.turrets[0], state.turrets[1], realDt, hooks);
    stepBot(state, state.turrets[1], state.turrets[0], realDt, hooks);
    state.draftTimer -= realDt;
    if (state.draftTimer <= 0 && state.draftChoices.length > 0) {
      const pick = state.draftChoices[0];
      applyUpgradeChoice(state, state.draftLoserId || 1, pick.id, hooks);
    }
    return;
  }

  if (state.phase === 'countdown') {
    state.countdown -= realDt;
    if (state.countdown <= 0) {
      state.countdown = 0;
      state.phase = 'playing';
      if (state.turnMode === 'wego') {
        state.wegoSubPhase = 'plan';
        state.planTimer = WEGO_PLAN_SECONDS;
        state.turrets[0].lockedIn = false;
        state.turrets[1].lockedIn = false;
      }
    }
    return;
  }
  if (state.phase !== 'playing') return;

  // Handle WeGo Simultaneous Turn phase transitions
  if (state.turnMode === 'wego') {
    if (state.wegoSubPhase === 'plan') {
      stepBot(state, state.turrets[0], state.turrets[1], realDt, hooks);
      stepBot(state, state.turrets[1], state.turrets[0], realDt, hooks);
      state.planTimer -= realDt;
      if (state.planTimer <= 0) {
        launchWeGoVolley(state, hooks);
      }
      return;
    }
    state.execTimer -= realDt;
    if (state.execTimer <= 0 || (state.projectiles.length === 0 && state.execTimer < WEGO_EXEC_MAX_SECONDS - 0.6)) {
      state.wegoSubPhase = 'plan';
      state.planTimer = WEGO_PLAN_SECONDS;
      state.turrets[0].lockedIn = false;
      state.turrets[1].lockedIn = false;
      // Refresh energy generously between tactical volleys
      for (const t of state.turrets) t.energy = Math.min(t.maxEnergy, t.energy + 1.4);
      return;
    }
  }

  state.roundTime += dt;

  // Step Bot AI
  stepBot(state, state.turrets[0], state.turrets[1], dt, hooks);
  stepBot(state, state.turrets[1], state.turrets[0], dt, hooks);

  // Supply Pods, Halley Comets, Satellites & Solar Flares (duel mode)
  if (state.ruleset === 'duel') {
    state.podTimer -= dt;
    if (state.podTimer <= 0 && state.pods.length < 2) {
      state.podTimer = 15;
      state.pods.push({
        id: state.nextPodId++,
        Rx: 375,
        Ry: 258,
        w: ((Math.PI * 2) / 34) * (state.pods.length % 2 === 0 ? 1 : -1),
        phi: (state.simTime * 1.7) % (Math.PI * 2),
        r: 15,
        kind: state.nextPodId % 2 === 0 ? 'repair' : 'charge',
        x: 0,
        y: 0,
      });
    }

    state.cometTimer -= dt;
    if (state.cometTimer <= 0 && state.comets.length < 1) {
      state.cometTimer = 24;
      spawnComet(state);
    }

    // Integrate Halley Comets under central sun pull
    const liveComets = [];
    for (const cm of state.comets) {
      const g = gravityAt(state.system, cm.x, cm.y, state.simTime, null, 0.45);
      cm.vx += g.ax * dt;
      cm.vy += g.ay * dt;
      cm.x += cm.vx * dt;
      cm.y += cm.vy * dt;
      cm.life -= dt;
      cm.trail.push({ x: cm.x, y: cm.y });
      if (cm.trail.length > 32) cm.trail.shift();
      if (
        cm.life > 0 &&
        cm.x > -240 && cm.x < WORLD_W + 240 &&
        cm.y > -240 && cm.y < WORLD_H + 240 &&
        Math.hypot(cm.x - state.sun.x, cm.y - state.sun.y) > state.sun.r + cm.r
      ) {
        liveComets.push(cm);
      }
    }
    state.comets = liveComets;

    // Step Orbiter Defense Satellites
    const liveSats = [];
    for (const sat of state.satellites) {
      sat.angle += sat.omega * dt;
      sat.x = state.sun.x + Math.cos(sat.angle) * sat.orbitR;
      sat.y = state.sun.y + Math.sin(sat.angle) * sat.orbitR;
      sat.life -= dt;
      sat.fireCd -= dt;

      if (sat.fireCd <= 0 && sat.shotsLeft > 0) {
        const enemy = state.turrets[sat.owner === 1 ? 1 : 0];
        if (enemy && hasSunLineOfSight(sat.x, sat.y, enemy.x, enemy.y, state.sun)) {
          sat.shotsLeft -= 1;
          sat.fireCd = sat.fastCharge ? 1.6 : 2.3;
          spawnBeam(state, sat.x, sat.y, enemy.x, enemy.y, '#34d399', 0.25);
          pushEvent(state, hooks, {
            type: 'sat-laser',
            playerId: sat.owner,
            x1: sat.x,
            y1: sat.y,
            x2: enemy.x,
            y2: enemy.y,
          });
          if (enemy.shieldTimer > 0) {
            spawnPopup(state, enemy.x, enemy.y - 34, 'LASER BLOCKED!', '#7ce8ff', 0.9);
            pushEvent(state, hooks, { type: 'parry', playerId: enemy.id, x: enemy.x, y: enemy.y });
          } else {
            const killed = applyDamageToTurret(
              state,
              enemy,
              WEAPONS[4].satBoltDmg,
              { owner: sat.owner, boosted: false, orbitTier: 0 },
              hooks,
              true,
            );
            if (killed) return;
          }
        }
      }
      if (sat.life > 0 && sat.shotsLeft > 0) liveSats.push(sat);
    }
    state.satellites = liveSats;

    if (state.mutatorId === 'solar-storm' && state.flarePhase === 'idle') {
      state.sunCharge += dt * 0.22;
      if (state.sunCharge >= FLARE_CHARGE_MAX) {
        state.flarePhase = 'telegraph';
        state.flareTimer = FLARE_TELEGRAPH_S;
        state.sunCharge = 0;
        pushEvent(state, hooks, { type: 'flare-warn' });
      }
    }

    if (state.flarePhase === 'telegraph') {
      state.flareTimer -= dt;
      if (state.flareTimer <= 0) {
        state.flarePhase = 'sweeping';
        state.flareRadius = state.sun.r;
        state.flareHitMask = 0;
        state.shake = Math.min(18, state.shake + 6);
        pushEvent(state, hooks, { type: 'flare-boom' });
      }
    } else if (state.flarePhase === 'sweeping') {
      state.flareRadius += FLARE_WAVE_SPEED * dt;
      for (let i = 0; i < 2; i++) {
        const bit = 1 << i;
        if (state.flareHitMask & bit) continue;
        const t = state.turrets[i];
        const dSun = Math.hypot(t.x - state.sun.x, t.y - state.sun.y);
        if (Math.abs(dSun - state.flareRadius) < 26) {
          state.flareHitMask |= bit;
          const shadowed = isInSolarShadow(t.x, t.y, t.planet, state.sun);
          if (!shadowed && t.shieldTimer <= 0) {
            const killed = applyDamageToTurret(
              state,
              t,
              18,
              { owner: i === 0 ? 2 : 1, boosted: false },
              hooks,
              false,
            );
            if (killed) return;
          } else {
            spawnPopup(state, t.x, t.y - 30, shadowed ? 'UMBRA SAFE' : 'SHIELDED', '#7ce8ff', 0.95);
          }
        }
      }
      if (state.flareRadius > 980) state.flarePhase = 'idle';
    }
  }

  const gravMult = currentGravMult(state);

  // Integrate projectiles + sun graze + orbital loops + auto-splits + kill-cam
  const spawnedChildren = [];
  const keepAfterAuto = [];
  for (let i = 0; i < state.projectiles.length; i++) {
    const p = state.projectiles[i];
    const justBoosted = integrateProjectile(p, state.system, dt, state.simTime, state.wells, gravMult, state.turrets);
    const ownerTurret = state.turrets[p.owner - 1];

    if (justBoosted) {
      if (ownerTurret) ownerTurret.stats.grazes += 1;
      spawnRing(state, p.x, p.y, 48, '#ffd166', 0.42, 3);
      spawnPopup(state, p.x, p.y - 24, `${state.system.grazeMult || 2}× SOLAR BOOST!`, '#ffd166', 1.05);
      pushEvent(state, hooks, { type: 'graze', playerId: p.owner, x: p.x, y: p.y });

      if (state.ruleset === 'duel') {
        if (ownerTurret && hasCard(ownerTurret, 'siphon')) {
          ownerTurret.hp = Math.min(ownerTurret.maxHp, ownerTurret.hp + 22);
          ownerTurret.energy = Math.min(ownerTurret.maxEnergy, ownerTurret.energy + 1.2);
          spawnPopup(state, ownerTurret.x, ownerTurret.y - 34, '+22 HP SIPHON', '#34d399', 1.0);
        }
        if (state.flarePhase === 'idle') {
          state.sunCharge += 1;
          if (state.sunCharge >= FLARE_CHARGE_MAX) {
            state.flarePhase = 'telegraph';
            state.flareTimer = FLARE_TELEGRAPH_S;
            state.sunCharge = 0;
            pushEvent(state, hooks, { type: 'flare-warn' });
          }
        }
      }
    }

    // Orbital Loop Style Boosts (180° Half-Orbit / 360° Full Kepler Orbit!)
    if (state.ruleset === 'duel' && p.justOrbitTier > 0) {
      const isFull = p.justOrbitTier >= 2;
      spawnRing(state, p.x, p.y, isFull ? 68 : 42, isFull ? '#7ce8ff' : '#9ad0ff', 0.45, 3);
      spawnPopup(
        state,
        p.x,
        p.y - 24,
        isFull ? '360° KEPLER ORBIT! 2.1×' : '180° SLINGSHOT! +25%',
        isFull ? '#7ce8ff' : '#c4e1ff',
        1.15,
      );
      if (ownerTurret && (isFull || hasCard(ownerTurret, 'kepler'))) {
        ownerTurret.energy = Math.min(ownerTurret.maxEnergy, ownerTurret.energy + 1.0);
      }
      pushEvent(state, hooks, { type: 'orbit-boost', tier: p.justOrbitTier, playerId: p.owner, x: p.x, y: p.y });
    }

    // Slow-mo kill-cam cue for boosted or full-orbit shots nearing enemy
    if (state.ruleset === 'duel' && p.age > 0.65 && (p.boosted || (p.orbitTier || 0) >= 2) && state.slowMoTimer <= 0) {
      const enemy = state.turrets[p.owner === 1 ? 1 : 0];
      if (enemy && enemy.hp <= 85) {
        const rx = enemy.x - p.x;
        const ry = enemy.y - p.y;
        const dist = Math.hypot(rx, ry);
        if (dist < 92 && rx * p.vx + ry * p.vy > 0) {
          state.slowMoTimer = 0.42;
          triggerCameraFocus(state, enemy.x, enemy.y, 1.16, 0.75);
        }
      }
    }

    // Auto-split cluster after autoSplitTime
    if (
      state.ruleset === 'duel' &&
      p.weapon === 1 &&
      !p.splitDone &&
      !p.isChild &&
      p.age >= WEAPONS[1].autoSplitTime
    ) {
      p.splitDone = true;
      p.abilityUsed = true;
      spawnedChildren.push(...splitClusterProjectile(p, () => state.nextProjId++));
      spawnExplosion(state, p.x, p.y, '#ff9df5', 12, 130, 3, 38);
      pushEvent(state, hooks, { type: 'split', playerId: p.owner, x: p.x, y: p.y });
      continue;
    }

    // Auto-deploy Orbiter satellite after 1.15s in open space if not manually deployed
    if (
      state.ruleset === 'duel' &&
      p.weapon === 4 &&
      !p.abilityUsed &&
      !p.isChild &&
      p.age >= 1.15
    ) {
      p.abilityUsed = true;
      deployOrbiterSatellite(state, p, i, hooks);
      i--; // spliced current element
      continue;
    }

    keepAfterAuto.push(p);
  }
  state.projectiles = [...keepAfterAuto, ...spawnedChildren];

  // Supply Pod pickups
  if (state.pods.length > 0 && state.projectiles.length > 0) {
    const remainingPods = [];
    for (const pod of state.pods) {
      let claimedBy = null;
      for (const p of state.projectiles) {
        if (Math.hypot(p.x - pod.x, p.y - pod.y) <= pod.r + PROJ_R + 6) {
          claimedBy = state.turrets[p.owner - 1];
          break;
        }
      }
      if (claimedBy) {
        if (pod.kind === 'repair') {
          claimedBy.hp = Math.min(claimedBy.maxHp, claimedBy.hp + 25);
          spawnPopup(state, pod.x, pod.y - 18, '+25 HP POD', '#34d399', 1.1);
        } else {
          claimedBy.energy = claimedBy.maxEnergy;
          claimedBy.fuel = WALK_FUEL_MAX;
          spawnPopup(state, pod.x, pod.y - 18, 'FULL CHARGE!', '#7cc4ff', 1.1);
        }
        spawnExplosion(state, pod.x, pod.y, '#34d399', 16, 150, 3, 45);
        pushEvent(state, hooks, { type: 'pickup', playerId: claimedBy.id, kind: pod.kind, x: pod.x, y: pod.y });
      } else {
        remainingPods.push(pod);
      }
    }
    state.pods = remainingPods;
  }

  // Halley Comet Shatter!
  if (state.comets.length > 0 && state.projectiles.length > 0) {
    const remainingComets = [];
    for (const cm of state.comets) {
      let hunter = null;
      for (const p of state.projectiles) {
        if (Math.hypot(p.x - cm.x, p.y - cm.y) <= cm.r + PROJ_R + 8) {
          hunter = state.turrets[p.owner - 1];
          break;
        }
      }
      if (hunter) {
        hunter.stats.comets += 1;
        hunter.hp = Math.min(hunter.maxHp, hunter.hp + 30);
        hunter.energy = hunter.maxEnergy;
        hunter.fuel = WALK_FUEL_MAX;
        spawnExplosion(state, cm.x, cm.y, '#a5f3fc', 32, 260, 4, 88);
        spawnPopup(state, cm.x, cm.y - 24, 'COMET SHATTER! +30 HP & ⚡', '#a5f3fc', 1.35);
        state.shake = Math.min(20, state.shake + 7);
        pushEvent(state, hooks, { type: 'comet-shatter', playerId: hunter.id, x: cm.x, y: cm.y });
      } else {
        remainingComets.push(cm);
      }
    }
    state.comets = remainingComets;
  }

  // Shoot down enemy Orbiter Satellites!
  if (state.satellites.length > 0 && state.projectiles.length > 0) {
    const survivingSats = [];
    const spentProj = new Set();
    for (const sat of state.satellites) {
      let killedSat = false;
      for (let i = 0; i < state.projectiles.length; i++) {
        const p = state.projectiles[i];
        if (p.owner === sat.owner || spentProj.has(i)) continue;
        if (Math.hypot(p.x - sat.x, p.y - sat.y) <= 18 + PROJ_R) {
          killedSat = true;
          spentProj.add(i);
          spawnExplosion(state, sat.x, sat.y, '#34d399', 18, 175, 3, 46);
          spawnPopup(state, sat.x, sat.y - 18, 'SAT DESTROYED!', '#ffd166', 1.0);
          pushEvent(state, hooks, { type: 'impact', surface: 'sat', weapon: p.weapon, x: sat.x, y: sat.y });
          break;
        }
      }
      if (!killedSat) survivingSats.push(sat);
    }
    state.satellites = survivingSats;
    if (spentProj.size > 0) {
      state.projectiles = state.projectiles.filter((_, i) => !spentProj.has(i));
    }
  }

  // Mid-air Projectile-vs-Projectile interception
  if (state.ruleset === 'duel' && state.projectiles.length > 1) {
    const deadIndices = new Set();
    for (let i = 0; i < state.projectiles.length; i++) {
      if (deadIndices.has(i)) continue;
      for (let j = i + 1; j < state.projectiles.length; j++) {
        if (deadIndices.has(j)) continue;
        const a = state.projectiles[i];
        const b = state.projectiles[j];
        if (a.owner === b.owner) continue;
        if (Math.hypot(a.x - b.x, a.y - b.y) <= PROJ_R * 2.5) {
          if (a.boosted && !b.boosted) deadIndices.add(j);
          else if (b.boosted && !a.boosted) deadIndices.add(i);
          else { deadIndices.add(i); deadIndices.add(j); }
          const mx = (a.x + b.x) * 0.5;
          const my = (a.y + b.y) * 0.5;
          spawnExplosion(state, mx, my, '#fff', 14, 170, 2.8, 38);
          spawnPopup(state, mx, my - 16, 'INTERCEPT!', '#fff', 0.85);
          pushEvent(state, hooks, { type: 'intercept', x: mx, y: my });
        }
      }
    }
    if (deadIndices.size > 0) {
      state.projectiles = state.projectiles.filter((_, idx) => !deadIndices.has(idx));
    }
  }

  // Collision classification
  const survivors = [];
  for (const p of state.projectiles) {
    const outcome = classifyProjectile(p, state.system, state.turrets, state.simTime);
    if (outcome === 'alive') {
      survivors.push(p);
      continue;
    }
    if (outcome.reason === 'sun') {
      state.fx.push({ x: p.x, y: p.y, r: 10, life: 0.5, maxLife: 0.5, type: 'vaporize' });
      spawnExplosion(state, p.x, p.y, '#ffcf5c', 12, 130, 3, 34);
      pushEvent(state, hooks, { type: 'vaporize', x: p.x, y: p.y });
      continue;
    }
    if (outcome.reason === 'planet' || outcome.reason === 'moon') {
      const w = WEAPONS[p.weapon] || WEAPONS[0];
      const pl = outcome.reason === 'planet'
        ? findImpactedPlanet(p.x, p.y, state.system, state.simTime, PROJ_R + 2)
        : null;
      if (pl && state.ruleset === 'duel') {
        const localAng = Math.atan2(p.y - pl.y, p.x - pl.x) - pl.rot;
        const craterMult = (state.mutatorId === 'heavy-craters' ? 1.85 : 1) * (p.hasCraterCard ? 1.7 : 1);
        const cRad = w.craterR * craterMult;
        const cDepth = w.craterDepth * craterMult;
        carveCrater(pl, localAng, cRad, cDepth);
        state.craters.push({ pid: pl.id, ang: localAng, r: cRad, d: cDepth });
        if (state.craters.length > 64) state.craters.shift();
        const shooter = state.turrets[p.owner - 1];
        if (shooter) shooter.stats.craters += 1;
      }
      const burstColor = pl ? pl.color : '#a8b8d8';
      const splashR = w.splashR * (p.hasCraterCard ? 1.35 : 1);
      spawnExplosion(state, p.x, p.y, burstColor, 18, 175, 3.5, splashR);
      state.shake = Math.min(18, state.shake + (p.weapon === 2 ? 7 : 3));
      pushEvent(state, hooks, {
        type: 'impact',
        surface: outcome.reason,
        weapon: p.weapon,
        x: p.x,
        y: p.y,
      });

      if (state.ruleset === 'duel') {
        const killed = applySplashDamage(state, p.x, p.y, p, splashR, w.splashDmg, hooks);
        if (killed) return;
      }
      continue;
    }
    if (outcome.hitTurret) {
      const target = outcome.hitTurret;
      if (target.shieldTimer > 0 && state.ruleset === 'duel') {
        target.stats.parries += 1;
        if (hasCard(target, 'parry')) {
          const outAngle = Math.atan2(p.y - target.y, p.x - target.x);
          const speed = Math.hypot(p.vx, p.vy) * 1.4;
          p.vx = Math.cos(outAngle) * speed;
          p.vy = Math.sin(outAngle) * speed;
          p.x = target.x + Math.cos(outAngle) * (TURRET_HIT_R + 24);
          p.y = target.y + Math.sin(outAngle) * (TURRET_HIT_R + 24);
          p.owner = target.id;
          survivors.push(p);
          spawnPopup(state, target.x, target.y - 34, 'REFLECTED!', '#7ce8ff', 1.05);
        } else {
          spawnPopup(state, target.x, target.y - 34, 'PARRIED!', '#7ce8ff', 0.95);
        }
        spawnRing(state, target.x, target.y, 58, '#7ce8ff', 0.35, 4);
        pushEvent(state, hooks, { type: 'parry', playerId: target.id, x: target.x, y: target.y });
        continue;
      }

      if (state.ruleset === 'classic') {
        resolveTurretHit(state, target, p, hooks);
        return;
      }

      const w = WEAPONS[p.weapon] || WEAPONS[0];
      const dmg = w.damage * computeShotMultiplier(state, p);
      spawnExplosion(state, p.x, p.y, target.color, 26, 230, 4, 66);
      const killed = applyDamageToTurret(state, target, dmg, p, hooks, true);
      if (killed) return;
    }
  }
  state.projectiles = survivors;
}

/** Serialize a compact authoritative snapshot for Online Guests and Phone Controllers. */
export function serializeSnapshot(state, craterOffset = 0) {
  return {
    t: 'snap',
    st: +state.simTime.toFixed(4),
    rt: +state.roundTime.toFixed(2),
    ph: state.phase,
    cd: +state.countdown.toFixed(2),
    sd: state.seed,
    rn: state.roundNumber,
    mp: state.mapId,
    mu: state.mutatorId,
    rs: state.ruleset,
    tm: state.turnMode,
    ws: state.wegoSubPhase,
    pt: +state.planTimer.toFixed(2),
    sc: +state.sunCharge.toFixed(2),
    fp: state.flarePhase,
    fr: Math.round(state.flareRadius),
    dl: state.draftLoserId,
    dc: state.draftChoices.map((c) => c.id),
    dt: +state.draftTimer.toFixed(1),
    rv: state.rematchVotes,
    crLen: state.craters.length,
    cr: state.craters.slice(craterOffset),
    tu: state.turrets.map((t) => ({
      id: t.id,
      ang: +t.anchorAngle.toFixed(4),
      aim: +t.aim.toFixed(4),
      p: +t.power.toFixed(3),
      hp: Math.round(t.hp),
      mhp: t.maxHp,
      sc: t.score,
      en: +t.energy.toFixed(2),
      men: t.maxEnergy,
      fu: +t.fuel.toFixed(2),
      w: t.weapon,
      lk: t.lockedIn ? 1 : 0,
      sh: +t.shieldTimer.toFixed(2),
      shCd: +t.shieldCd.toFixed(2),
      fl: +t.flash.toFixed(2),
      rc: +t.recoil.toFixed(2),
      conn: t.connected,
      bot: t.isBot,
      cards: t.cards,
      stats: t.stats,
    })),
    pr: state.projectiles.map((p) => ({
      id: p.id,
      o: p.owner,
      w: p.weapon,
      x: +p.x.toFixed(1),
      y: +p.y.toFixed(1),
      vx: +p.vx.toFixed(1),
      vy: +p.vy.toFixed(1),
      b: p.boosted ? 1 : 0,
      ot: p.orbitTier || 0,
      l: +p.life.toFixed(2),
      ag: +p.age.toFixed(2),
      ab: p.abilityUsed ? 1 : 0,
      sp: p.splitDone ? 1 : 0,
      ch: p.isChild ? 1 : 0,
      bl: p.bouncesLeft || 0,
      bc: p.bounced ? 1 : 0,
    })),
    wl: state.wells.map((w) => ({
      id: w.id, o: w.owner, x: Math.round(w.x), y: Math.round(w.y),
      gm: w.gm, r: w.r, l: +w.life.toFixed(2), ml: w.maxLife,
    })),
    sa: state.satellites.map((s) => ({
      id: s.id, o: s.owner, or: Math.round(s.orbitR), a: +s.angle.toFixed(3),
      om: +s.omega.toFixed(3), l: +s.life.toFixed(2), ml: s.maxLife, sl: s.shotsLeft,
    })),
    cm: state.comets.map((c) => ({
      id: c.id, x: +c.x.toFixed(1), y: +c.y.toFixed(1), vx: +c.vx.toFixed(1), vy: +c.vy.toFixed(1), r: c.r,
    })),
    pd: state.pods.map((pod) => ({
      id: pod.id, Rx: pod.Rx, Ry: pod.Ry, w: pod.w, phi: pod.phi, r: pod.r, kind: pod.kind,
    })),
  };
}

/** Apply an incoming Host snapshot onto a Guest's local state container. */
export function applySnapshot(state, snap, localPlayerId = 2) {
  if (!snap || snap.t !== 'snap') return;

  if (snap.sd !== state.seed || snap.mp !== state.mapId || snap.mu !== state.mutatorId) {
    const fresh = createSolarSystem(snap.sd, undefined, { mapId: snap.mp, mutatorId: snap.mu });
    state.seed = snap.sd;
    state.mapId = snap.mp;
    state.mutatorId = snap.mu;
    state.system = fresh;
    state.sun = fresh.sun;
    state.grazeR = fresh.grazeR;
    state.planets = fresh.planets;
    state.moons = fresh.moons;
    state.craters = [];
    for (let i = 0; i < 2; i++) state.turrets[i].planet = fresh.planets[i];
  }

  state.ruleset = snap.rs || 'duel';
  state.turnMode = snap.tm === 'wego' ? 'wego' : 'realtime';
  state.wegoSubPhase = snap.ws || 'plan';
  state.planTimer = snap.pt ?? WEGO_PLAN_SECONDS;
  state.roundNumber = snap.rn || 1;
  state.phase = snap.ph;
  state.countdown = snap.cd;
  state.roundTime = snap.rt || 0;
  state.sunCharge = snap.sc || 0;
  state.flarePhase = snap.fp || 'idle';
  state.flareRadius = snap.fr || 0;
  state.draftLoserId = snap.dl || 0;
  state.draftTimer = snap.dt || 0;
  state.rematchVotes = Array.isArray(snap.rv) ? snap.rv : [];
  if (Array.isArray(snap.dc)) {
    state.draftChoices = snap.dc.map((id) => UPGRADE_CARDS.find((c) => c.id === id)).filter(Boolean);
  }

  const dtErr = snap.st - state.simTime;
  if (Math.abs(dtErr) > 0.25) state.simTime = snap.st;
  else state.simTime += dtErr * 0.45;

  if (Array.isArray(snap.cr) && snap.cr.length > 0) {
    for (const c of snap.cr) {
      const pl = state.planets[c.pid];
      if (pl) carveCrater(pl, c.ang, c.r, c.d);
      state.craters.push(c);
    }
  }

  if (Array.isArray(snap.tu)) {
    for (let i = 0; i < 2; i++) {
      const src = snap.tu[i];
      const dst = state.turrets[i];
      if (!src || !dst) continue;
      const isLocal = dst.id === localPlayerId;
      dst.anchorAngle = src.ang;
      if (!isLocal) {
        dst.aim = src.aim;
        dst.power = src.p;
        dst.weapon = src.w;
      }
      dst.hp = src.hp;
      dst.maxHp = src.mhp || MAX_HP;
      dst.score = src.sc;
      dst.energy = src.en;
      dst.maxEnergy = src.men || MAX_ENERGY;
      dst.fuel = src.fu;
      dst.lockedIn = !!src.lk;
      dst.shieldTimer = src.sh;
      dst.shieldCd = src.shCd;
      dst.flash = Math.max(dst.flash, src.fl || 0);
      dst.recoil = Math.max(dst.recoil, src.rc || 0);
      dst.connected = src.conn;
      dst.isBot = src.bot;
      dst.cards = Array.isArray(src.cards) ? src.cards : [];
      if (src.stats) dst.stats = src.stats;
    }
  }

  const prevById = new Map(state.projectiles.map((p) => [p.id, p]));
  state.projectiles = (snap.pr || []).map((src) => {
    const old = prevById.get(src.id);
    const trail = old ? old.trail : [{ x: src.x, y: src.y }];
    return {
      id: src.id, owner: src.o, weapon: src.w, x: src.x, y: src.y, vx: src.vx, vy: src.vy,
      boosted: !!src.b, orbitTier: src.ot || 0, life: src.l, age: src.ag,
      abilityUsed: !!src.ab, splitDone: !!src.sp, isChild: !!src.ch,
      bouncesLeft: src.bl || 0, bounced: !!src.bc, inGraze: false, enteredGraze: false, trail,
    };
  });

  state.wells = (snap.wl || []).map((w) => ({
    id: w.id, owner: w.o, x: w.x, y: w.y, gm: w.gm, r: w.r, life: w.l, maxLife: w.ml,
  }));

  state.satellites = (snap.sa || []).map((s) => ({
    id: s.id, owner: s.o, orbitR: s.or, angle: s.a, omega: s.om,
    x: state.sun.x + Math.cos(s.a) * s.or, y: state.sun.y + Math.sin(s.a) * s.or,
    life: s.l, maxLife: s.ml, shotsLeft: s.sl,
  }));

  const prevComets = new Map(state.comets.map((c) => [c.id, c]));
  state.comets = (snap.cm || []).map((c) => {
    const old = prevComets.get(c.id);
    return { ...c, trail: old ? old.trail : [{ x: c.x, y: c.y }] };
  });

  state.pods = (snap.pd || []).map((pod) => ({ ...pod, x: 0, y: 0 }));
  updateBodies(state);
}

/** Smooth 60/120fps extrapolation on the Guest between 25Hz host snapshots. */
export function stepGuestVisuals(state, dt) {
  if (state.shake > 0) state.shake = Math.max(0, state.shake - dt * 34);
  if (state.cameraFocusTimer > 0) {
    state.cameraFocusTimer = Math.max(0, state.cameraFocusTimer - dt);
    if (state.cameraFocusTimer <= 0) state.cameraTargetZoom = 1.0;
  }
  state.cameraZoom += (state.cameraTargetZoom - state.cameraZoom) * Math.min(1, dt * 6);

  for (const p of state.particles) {
    p.x += p.vx * dt; p.y += p.vy * dt; p.vx *= 0.97; p.vy *= 0.97; p.life -= dt;
  }
  state.particles = state.particles.filter((p) => p.life > 0);
  for (const r of state.rings) r.life -= dt;
  state.rings = state.rings.filter((r) => r.life > 0);
  for (const b of state.beams) b.life -= dt;
  state.beams = state.beams.filter((b) => b.life > 0);
  for (const e of state.emotes) e.life -= dt;
  state.emotes = state.emotes.filter((e) => e.life > 0);
  for (const pop of state.popups) { pop.y += pop.vy * dt; pop.life -= dt; }
  state.popups = state.popups.filter((pop) => pop.life > 0);
  for (const f of state.fx) f.life -= dt;
  state.fx = state.fx.filter((f) => f.life > 0);

  const wegoSlow = (state.phase === 'playing' && state.turnMode === 'wego' && state.wegoSubPhase === 'plan') ? 0.18 : 1.0;
  state.simTime += dt * wegoSlow;
  updateBodies(state);

  for (const t of state.turrets) {
    if (t.flash > 0) t.flash = Math.max(0, t.flash - dt);
    if (t.recoil > 0) t.recoil = Math.max(0, t.recoil - dt * 3.8);
    if (t.shieldTimer > 0) t.shieldTimer = Math.max(0, t.shieldTimer - dt);
  }
  for (const sat of state.satellites) {
    sat.angle += sat.omega * dt * wegoSlow;
    sat.x = state.sun.x + Math.cos(sat.angle) * sat.orbitR;
    sat.y = state.sun.y + Math.sin(sat.angle) * sat.orbitR;
  }
  for (const cm of state.comets) {
    cm.x += cm.vx * dt * wegoSlow;
    cm.y += cm.vy * dt * wegoSlow;
    cm.trail.push({ x: cm.x, y: cm.y });
    if (cm.trail.length > 32) cm.trail.shift();
  }
  if (state.phase === 'countdown' && state.countdown > 0) {
    state.countdown = Math.max(0, state.countdown - dt);
  }
  if (state.phase === 'playing') {
    const gravMult = currentGravMult(state);
    for (const p of state.projectiles) {
      integrateProjectile(p, state.system, dt * wegoSlow, state.simTime, state.wells, gravMult, state.turrets);
    }
  }
}

/** Apply visual + audio reaction on Guest when discrete host events arrive. */
export function applyGuestEvent(state, ev, audio) {
  if (!ev || !ev.type) return;
  switch (ev.type) {
    case 'fire':
      state.shake = Math.min(14, state.shake + 2);
      audio?.fire(ev.weapon, ev.power);
      break;
    case 'graze':
      spawnRing(state, ev.x, ev.y, 48, '#ffd166', 0.42, 3);
      spawnPopup(state, ev.x, ev.y - 24, `${state.system.grazeMult || 2}× SOLAR BOOST!`, '#ffd166', 1.05);
      audio?.graze();
      break;
    case 'orbit-boost':
      spawnRing(state, ev.x, ev.y, ev.tier >= 2 ? 68 : 42, '#7ce8ff', 0.45, 3);
      spawnPopup(state, ev.x, ev.y - 24, ev.tier >= 2 ? '360° KEPLER ORBIT! 2.1×' : '180° SLINGSHOT! +25%', '#7ce8ff', 1.15);
      audio?.orbitBoost(ev.tier);
      break;
    case 'sat-deploy':
      spawnRing(state, ev.x, ev.y, 54, '#34d399', 0.45, 3);
      spawnPopup(state, ev.x, ev.y - 22, 'ORBITER LOCKED!', '#34d399', 1.0);
      audio?.satDeploy();
      break;
    case 'sat-laser':
      spawnBeam(state, ev.x1, ev.y1, ev.x2, ev.y2, '#34d399', 0.25);
      audio?.satLaser();
      break;
    case 'comet-shatter':
      spawnExplosion(state, ev.x, ev.y, '#a5f3fc', 30, 250, 4, 86);
      spawnPopup(state, ev.x, ev.y - 24, 'COMET SHATTER! +30 HP & ⚡', '#a5f3fc', 1.35);
      state.shake = Math.min(20, state.shake + 7);
      audio?.cometShatter();
      break;
    case 'emote':
      state.emotes = state.emotes.filter((e) => e.playerId !== ev.playerId);
      state.emotes.push({ playerId: ev.playerId, text: ev.text, life: 2.6, maxLife: 2.6 });
      audio?.emote();
      break;
    case 'lock':
      audio?.lockIn();
      break;
    case 'split':
      spawnExplosion(state, ev.x, ev.y, '#ff9df5', 14, 140, 3, 40);
      audio?.split();
      break;
    case 'well':
      spawnRing(state, ev.x, ev.y, 110, '#b98cff', 0.55, 3);
      audio?.wellDeploy();
      break;
    case 'airburst':
      state.shake = Math.min(20, state.shake + 9);
      spawnExplosion(state, ev.x, ev.y, '#ff8e53', 26, 240, 4, 92);
      audio?.airburst();
      break;
    case 'retro':
      spawnRing(state, ev.x, ev.y, 34, '#7cc4ff', 0.3, 2.5);
      audio?.retro();
      break;
    case 'impact':
      spawnExplosion(state, ev.x, ev.y, '#ffd166', 18, 175, 3.5, 56);
      state.shake = Math.min(18, state.shake + (ev.weapon === 2 ? 7 : 3));
      audio?.impact(ev.weapon === 2 ? 0.85 : 0.45, false);
      break;
    case 'hit':
      state.shake = Math.min(22, state.shake + 10);
      if (ev.boosted || (ev.orbitTier || 0) >= 2) triggerCameraFocus(state, ev.x, ev.y, 1.15, 0.7);
      spawnExplosion(state, ev.x, ev.y, ev.boosted ? '#ffd166' : '#ff6b6b', 24, 220, 4, 65);
      spawnPopup(
        state,
        ev.x,
        ev.y - 34,
        (ev.orbitTier || 0) >= 2 ? `-${ev.damage} 360° KEPLER!` : ev.boosted ? `-${ev.damage} SOLAR!` : `-${ev.damage}`,
        ev.boosted ? '#ffd166' : '#ff8e8e',
        1.2,
      );
      audio?.impact(ev.boosted ? 1.0 : 0.7, true);
      break;
    case 'parry':
      spawnRing(state, ev.x, ev.y, 58, '#7ce8ff', 0.35, 4);
      spawnPopup(state, ev.x, ev.y - 34, 'PARRIED!', '#7ce8ff', 0.9);
      audio?.parry();
      break;
    case 'shield':
      spawnRing(state, ev.x, ev.y, 46, '#7ce8ff', 0.35, 3);
      audio?.shieldUp();
      break;
    case 'vaporize':
      state.fx.push({ x: ev.x, y: ev.y, r: 10, life: 0.5, maxLife: 0.5, type: 'vaporize' });
      spawnExplosion(state, ev.x, ev.y, '#ffcf5c', 12, 130, 3, 34);
      audio?.vaporize();
      break;
    case 'pickup':
      spawnExplosion(state, ev.x, ev.y, '#34d399', 16, 150, 3, 45);
      spawnPopup(state, ev.x, ev.y - 18, ev.kind === 'repair' ? '+25 HP POD' : 'FULL CHARGE!', '#34d399', 1.1);
      audio?.pickup();
      break;
    case 'flare-warn': audio?.flareWarn(); break;
    case 'flare-boom':
      state.shake = Math.min(18, state.shake + 6);
      audio?.flareBoom();
      break;
    case 'round-win': audio?.roundWin(false); break;
    case 'match-win': audio?.roundWin(true); break;
  }
}

/** Reset match scores, stats, cards, and projectiles. */
export function resetMatch(state, bothReady) {
  for (const t of state.turrets) {
    t.score = 0;
    t.cooldown = 0;
    t.flash = 0;
    t.cards = [];
    t.stats = createPlayerStats();
    t.maxHp = MAX_HP;
    t.hp = MAX_HP;
    t.maxEnergy = MAX_ENERGY;
    t.energy = MAX_ENERGY;
    t.fuel = WALK_FUEL_MAX;
    t.shieldTimer = 0;
    t.shieldCd = 0;
    t.lockedIn = false;
    t.lastShotPoints = [];
  }
  state.rematchVotes = [];
  state.roundNumber = 0;
  if (state.ruleset === 'duel') {
    prepareNextRound(state);
  } else {
    state.projectiles = [];
    state.wells = [];
    state.satellites = [];
    state.comets = [];
    state.pods = [];
  }
  if (!bothReady) {
    state.phase = 'lobby';
    return 'lobby';
  }
  startCountdown(state, 3);
  return 'countdown';
}

export function maybeStartMatch(state, bothReady) {
  if (state.phase !== 'lobby' && state.phase !== 'paused') return 'noop';
  if (!bothReady) return 'noop';
  if (state.phase === 'paused') {
    state.phase = 'playing';
    return 'resumed';
  }
  startCountdown(state, 3);
  return 'started';
}

export function handlePlayerDropped(state) {
  if (state.phase === 'playing' || state.phase === 'countdown') {
    state.phase = 'paused';
    state.projectiles = [];
    return true;
  }
  return false;
}
