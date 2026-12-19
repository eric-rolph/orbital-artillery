/* ==========================================================================
 * Orbital Artillery — Game State, Combat Loop, Cards, Bot AI & Snapshots
 * ==========================================================================
 *
 * Pure, DOM-free state container and state transitions supporting:
 *   • Two rulesets: 'classic' (1-hit point mode) & 'duel' (100 HP + Upgrade Cards)
 *   • 4 weapons with active mid-flight 2nd-tap abilities
 *   • Planet crawling, Pulse Shield / Mirror Parry, Terrain Craters, Supply Pods
 *   • Solar Instability Flares (night-side shadow cover!)
 *   • Bot AI powered by the time-true trajectory preview oracle
 *   • Compact Host->Guest & Screen->Controller state snapshots
 * ========================================================================== */

import {
  ARENA_MAPS,
  DT,
  ENERGY_REGEN,
  FIRE_COOLDOWN,
  FLARE_CHARGE_MAX,
  FLARE_TELEGRAPH_S,
  FLARE_WAVE_SPEED,
  MAX_ENERGY,
  MAX_HP,
  MUTATORS,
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
  carveCrater,
  classifyProjectile,
  computeTrajectoryPreview,
  createProjectile,
  createSolarSystem,
  findImpactedPlanet,
  hasCard,
  integrateProjectile,
  lutRadius,
  lutSlope,
  mulberry32,
  planetPosAt,
  splitClusterProjectile,
} from './physics.js';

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
    recoil: 0,
    cooldown: 0,
    connected: false,
    isBot: false,
    botDifficulty: 'kepler',
    botTimer: 0,
    flash: 0,
    cards: [],
    lastShotPoints: [],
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

/** Emit a discrete game event (for audio, haptics, and online guest sync). */
function pushEvent(state, hooks, ev) {
  state.pendingEvents.push(ev);
  if (state.pendingEvents.length > 64) state.pendingEvents.shift();
  hooks?.onEvent?.(ev);
}

function spawnParticle(state, x, y, vx, vy, color, life = 0.5, size = 3, kind = 'spark') {
  if (state.particles.length > 260) state.particles.shift();
  state.particles.push({ x, y, vx, vy, color, life, maxLife: life, size, kind });
}

function spawnRing(state, x, y, maxR, color, life = 0.45, lineWidth = 3) {
  if (state.rings.length > 32) state.rings.shift();
  state.rings.push({ x, y, maxR, color, life, maxLife: life, lineWidth });
}

function spawnPopup(state, x, y, text, color = '#fff', life = 1.1) {
  if (state.popups.length > 24) state.popups.shift();
  state.popups.push({ x, y, vy: -38, text, color, life, maxLife: life });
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
      0.32 + Math.random() * 0.42,
      size * (0.6 + Math.random() * 0.8),
      'spark',
    );
  }
}

/** Create the authoritative match state for the Screen or Online Host. */
export function createGameState(options = {}) {
  const seed = options.seed !== undefined
    ? options.seed >>> 0
    : ((Math.random() * 0xffffffff) >>> 0);
  const mapId = options.mapId || 'kepler';
  const mutatorId = options.mutatorId || 'none';
  const ruleset = options.ruleset || 'classic'; // 'classic' | 'duel'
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
    pods: [],
    craters: [], // applied crater descriptors for snapshot sync
    fx: [],      // legacy 'vaporize' effects preserved for tests
    particles: [],
    rings: [],
    popups: [],
    pendingEvents: [],
    simTime: 0,
    roundTime: 0,
    podTimer: 12,
    sunCharge: 0,
    flarePhase: 'idle', // 'idle' | 'telegraph' | 'sweeping'
    flareTimer: 0,
    flareRadius: 0,
    flareHitMask: 0,
    shake: 0,
    hitstop: 0,
    slowMoTimer: 0,
    timeScale: 1,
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

/** Rebuild the solar system for a new round while keeping scores, cards, and connections. */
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
  state.pods = [];
  state.craters = [];
  state.fx = [];
  state.particles = [];
  state.rings = [];
  state.popups = [];
  state.roundTime = 0;
  state.podTimer = 11;
  state.sunCharge = 0;
  state.flarePhase = 'idle';
  state.flareTimer = 0;
  state.flareRadius = 0;
  state.flareHitMask = 0;
  state.slowMoTimer = 0;
  state.timeScale = 1;
  state.hitstop = 0;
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
  startCountdown(state, 2.2);
  hooks.onDraftComplete?.(playerId, valid);
  return true;
}

/**
 * Apply one parsed controller packet from either transport (P2P or WS relay).
 * Packet shapes:
 *   { t:'aim', a:<rad> } | { t:'power', p:<0..1> } | { t:'fire' } |
 *   { t:'move', d:<-1|0|1> } | { t:'weapon', w:<0..3> } |
 *   { t:'shield' } | { t:'ability' } | { t:'ping', on:<bool> } |
 *   { t:'upgrade', c:<cardId> }
 */
export function applyControllerInput(state, playerId, msg, hooks = {}) {
  if (!msg || typeof msg !== 'object') return false;
  const turret = state.turrets[playerId - 1];
  if (!turret) return false;

  switch (msg.t) {
    case 'hello':
      return true;
    // Number.isFinite (not typeof) guards against NaN/Infinity poisoning physics.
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
    case 'fire':
      // For special weapons (Cluster / Seismic / Anomaly), pressing fire while an
      // armed shot is mid-flight triggers its 2nd-tap skill ability!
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
  turret.shieldTimer = SHIELD_DURATION + (hasCard(turret, 'parry') ? 0.12 : 0);
  turret.shieldCd = SHIELD_COOLDOWN * (hasCard(turret, 'parry') ? 0.6 : 1);
  spawnRing(state, turret.x, turret.y, 46, '#7ce8ff', 0.35, 3);
  pushEvent(state, hooks, { type: 'shield', playerId: turret.id, x: turret.x, y: turret.y });
  return true;
}

/** Trigger mid-flight special only for active armed non-Plasma projectiles. */
function tryTriggerSpecialMidFlight(state, turret, hooks = {}) {
  for (let i = state.projectiles.length - 1; i >= 0; i--) {
    const p = state.projectiles[i];
    if (p.owner !== turret.id || p.abilityUsed || p.isChild || p.age < 0.14) continue;
    if (p.weapon === 0) continue; // Plasma keeps rapid-fire on FIRE button; use ability/cooldown for retro!
    return executeProjectileAbility(state, p, i, hooks);
  }
  return false;
}

/** Explicitly trigger mid-flight ability on the newest armed projectile (any weapon). */
export function triggerMidFlightAbility(state, turret, hooks = {}) {
  if (state.phase !== 'playing') return false;
  for (let i = state.projectiles.length - 1; i >= 0; i--) {
    const p = state.projectiles[i];
    if (p.owner !== turret.id || p.abilityUsed || p.isChild || p.age < 0.12) continue;
    return executeProjectileAbility(state, p, i, hooks);
  }
  return false;
}

function executeProjectileAbility(state, p, idx, hooks = {}) {
  p.abilityUsed = true;
  if (p.weapon === 1 && !p.splitDone) {
    // Cluster Split!
    p.splitDone = true;
    const children = splitClusterProjectile(p, () => state.nextProjId++);
    state.projectiles.splice(idx, 1, ...children);
    spawnExplosion(state, p.x, p.y, '#ff9df5', 14, 140, 3, 40);
    pushEvent(state, hooks, { type: 'split', playerId: p.owner, x: p.x, y: p.y });
    return true;
  }
  if (p.weapon === 3) {
    // Deploy Singularity Gravity Well!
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
  if (p.weapon === 2) {
    // Seismic Airburst Shockwave!
    const w = WEAPONS[2];
    const burstR = w.splashR * (p.hasCraterCard ? 1.35 : 1.15);
    state.projectiles.splice(idx, 1);
    applySplashDamage(state, p.x, p.y, p, burstR, w.splashDmg * 1.1, hooks);
    // Shove other projectiles away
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
    // Plasma Retro-Drop Brake!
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
export function fireTurret(state, turret, hooks = {}) {
  if (state.phase !== 'playing') return null;
  if (turret.cooldown > 0) return null;

  const weaponId = state.ruleset === 'duel' ? (turret.weapon || 0) : 0;
  const weapon = WEAPONS[weaponId] || WEAPONS[0];

  if (state.ruleset === 'duel') {
    if (turret.energy < weapon.cost - 1e-6) return null;
    turret.energy = Math.max(0, turret.energy - weapon.cost);
  }

  turret.cooldown = FIRE_COOLDOWN;
  turret.recoil = 1.0;

  const proj = createProjectile(turret, state.system, state.simTime, weaponId, {
    id: state.nextProjId++,
  });
  state.projectiles.push(proj);

  // Record a preview ghost of the fired arc so players can walk shots in!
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

  // Twin Salvo upgrade card launches a companion micro-shell slightly behind.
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

  // Muzzle blast particles
  const mx = turret.x + Math.cos(turret.aim) * 44;
  const my = turret.y + Math.sin(turret.aim) * 44;
  for (let i = 0; i < 6; i++) {
    const spread = (Math.random() - 0.5) * 0.6;
    const sp = 90 + Math.random() * 140;
    spawnParticle(
      state,
      mx,
      my,
      Math.cos(turret.aim + spread) * sp,
      Math.sin(turret.aim + spread) * sp,
      weapon.color,
      0.22 + Math.random() * 0.14,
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

/**
 * Score a turret hit, clear live projectiles, and advance the phase machine.
 * Hooks allow the UI layer to display banners without coupling DOM into state.
 */
export function resolveTurretHit(state, targetTurret, proj, hooks = {}) {
  if (state.phase !== 'playing') return null;
  const shooter = state.turrets[proj.owner - 1];
  if (!shooter) return null;

  const points = proj.boosted ? (state.system.grazeMult || 2) : 1;
  shooter.score += points;
  targetTurret.flash = 0.8;
  state.projectiles = [];
  state.shake = Math.min(24, state.shake + 14);
  state.hitstop = 0.055;
  spawnExplosion(state, targetTurret.x, targetTurret.y, shooter.color, 34, 290, 4.5, 95);

  if (shooter.score >= WIN_SCORE) {
    state.phase = 'gameover';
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
  state.shake = Math.min(22, state.shake + (isDirect ? 10 : 5));
  if (isDirect) state.hitstop = Math.max(state.hitstop, proj.boosted ? 0.06 : 0.035);

  const color = proj.boosted ? '#ffd166' : (state.turrets[proj.owner - 1]?.color || '#ff6b6b');
  spawnPopup(
    state,
    target.x,
    target.y - 34,
    proj.boosted ? `-${dmg} SOLAR!` : `-${dmg}`,
    color,
    1.15,
  );
  pushEvent(state, hooks, {
    type: 'hit',
    targetId: target.id,
    shooterId: proj.owner,
    damage: dmg,
    boosted: !!proj.boosted,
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
  const mult = (proj.boosted ? (state.system.grazeMult || 2) : 1) * (proj.bounced ? 1.25 : 1);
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

  // Defensive Shield Check: pop shield if an enemy projectile threatens!
  if (bot.shieldCd <= 0 && bot.shieldTimer <= 0) {
    for (const p of state.projectiles) {
      if (p.owner === bot.id) continue;
      const d = Math.hypot(p.x - bot.x, p.y - bot.y);
      if (d < 95) {
        activateShield(state, bot, hooks);
        break;
      }
    }
  }

  // Crawl toward sun-facing / enemy-facing hemisphere when spun away.
  const toSunX = state.sun.x - bot.x;
  const toSunY = state.sun.y - bot.y;
  const nx = Math.cos(bot.normalAngle);
  const ny = Math.sin(bot.normalAngle);
  const facing = nx * toSunX + ny * toSunY;
  if (facing < -10 && bot.fuel > 0.25) {
    bot.moveDir = (bot.id === 1 ? 1 : -1);
  } else {
    bot.moveDir = 0;
  }

  // Mid-flight special trigger for bot
  for (let i = state.projectiles.length - 1; i >= 0; i--) {
    const p = state.projectiles[i];
    if (p.owner === bot.id && !p.abilityUsed && !p.isChild && p.age > 0.45) {
      const d = Math.hypot(enemy.x - p.x, enemy.y - p.y);
      if (p.weapon === 1 && d < 240) {
        executeProjectileAbility(state, p, i, hooks);
      } else if (p.weapon === 2 && d < 92) {
        executeProjectileAbility(state, p, i, hooks);
      } else if (p.weapon === 3 && d < 210 && d > 95) {
        executeProjectileAbility(state, p, i, hooks);
      }
    }
  }

  bot.botTimer -= dt;
  if (bot.botTimer > 0) return;

  const diff = bot.botDifficulty || 'kepler';
  const interval = diff === 'cadet' ? 1.5 : diff === 'nemesis' ? 0.55 : 0.95;
  const scatter = diff === 'cadet' ? 0.22 : diff === 'nemesis' ? 0.035 : 0.095;
  bot.botTimer = interval * (0.8 + Math.random() * 0.4);

  if (bot.cooldown > 0 || bot.energy < 1.0) return;

  // Choose weapon affordably
  let chosenWeapon = 0;
  if (bot.energy >= 2.0 && Math.random() < 0.35) {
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
      const scoreDist = res.closestEnemyDist - (res.boosted ? 22 : 0);
      if (scoreDist < best.dist) {
        best = { dist: scoreDist, aim: bot.aim, power: pwr, boosted: res.boosted };
      }
    }
  }

  bot.aim = best.aim + (Math.random() - 0.5) * scatter;
  bot.power = Math.max(0.15, Math.min(0.98, best.power + (Math.random() - 0.5) * scatter * 0.5));
  if (best.dist < 190 || facing > -20) {
    fireTurret(state, bot, hooks);
  } else {
    bot.aim = savedAim;
    bot.power = savedPower;
  }
}

/** Advance the entire world by one fixed timestep dt. */
export function stepWorld(state, realDt, hooks = {}) {
  // Handle brief impact hitstop cleanly without breaking fixed test steps.
  if (state.hitstop > 0) {
    state.hitstop = Math.max(0, state.hitstop - realDt);
  }

  // Slow-mo kill-cam decay.
  if (state.slowMoTimer > 0) {
    state.slowMoTimer = Math.max(0, state.slowMoTimer - realDt);
    state.timeScale = 0.34;
  } else {
    state.timeScale = 1.0;
  }

  const dt = realDt * (state.hitstop > 0 ? 0.12 : state.timeScale);

  // Visual particles, rings, popups, shake always animate smoothly.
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
  for (const pop of state.popups) {
    pop.y += pop.vy * realDt;
    pop.life -= realDt;
  }
  state.popups = state.popups.filter((pop) => pop.life > 0);

  // Solar system runs on rails in EVERY phase.
  state.simTime += dt;
  updateBodies(state);

  for (const t of state.turrets) {
    if (t.cooldown > 0) t.cooldown = Math.max(0, t.cooldown - dt);
    if (t.flash > 0) t.flash = Math.max(0, t.flash - dt);
    if (t.recoil > 0) t.recoil = Math.max(0, t.recoil - dt * 3.8);
    if (t.shieldTimer > 0) t.shieldTimer = Math.max(0, t.shieldTimer - dt);
    if (t.shieldCd > 0) t.shieldCd = Math.max(0, t.shieldCd - dt);

    if (state.ruleset === 'duel') {
      const regenMult = hasCard(t, 'capacitor') ? 1.45 : 1.0;
      t.energy = Math.min(t.maxEnergy, t.energy + ENERGY_REGEN * regenMult * dt);

      const walkMult = hasCard(t, 'boots') ? 1.8 : 1.0;
      if (t.moveDir !== 0 && t.fuel > 0) {
        t.anchorAngle += t.moveDir * WALK_SPEED * walkMult * dt;
        t.fuel = Math.max(0, t.fuel - WALK_FUEL_DRAIN * (hasCard(t, 'boots') ? 0.55 : 1) * dt);
      } else if (t.moveDir === 0) {
        t.fuel = Math.min(WALK_FUEL_MAX, t.fuel + WALK_FUEL_REGEN * (hasCard(t, 'boots') ? 1.7 : 1) * dt);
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

  // Draft timer auto-pick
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
    }
    return;
  }
  if (state.phase !== 'playing') return;

  state.roundTime += dt;

  // Step Bot AI players
  stepBot(state, state.turrets[0], state.turrets[1], dt, hooks);
  stepBot(state, state.turrets[1], state.turrets[0], dt, hooks);

  // Supply Pods & Solar Flare cadence (duel mode)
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

    // Solar Storm mutator builds ambient flare charge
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
      // Check daylight exposure on each turret as wave passes
      for (let i = 0; i < 2; i++) {
        const bit = 1 << i;
        if (state.flareHitMask & bit) continue;
        const t = state.turrets[i];
        const dSun = Math.hypot(t.x - state.sun.x, t.y - state.sun.y);
        if (Math.abs(dSun - state.flareRadius) < 26) {
          state.flareHitMask |= bit;
          const nx = Math.cos(t.normalAngle);
          const ny = Math.sin(t.normalAngle);
          const toSunX = (state.sun.x - t.x) / dSun;
          const toSunY = (state.sun.y - t.y) / dSun;
          const exposure = nx * toSunX + ny * toSunY;
          if (exposure > 0.12 && t.shieldTimer <= 0) {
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
            spawnPopup(state, t.x, t.y - 30, exposure <= 0.12 ? 'ECLIPSE SAFE' : 'SHIELDED', '#7cc4ff', 0.9);
          }
        }
      }
      if (state.flareRadius > 980) {
        state.flarePhase = 'idle';
      }
    }
  }

  const gravMult = currentGravMult(state);

  // Integrate projectiles + handle auto-splits + sun-graze boosts + slow-mo kill cam
  const spawnedChildren = [];
  const keepAfterAuto = [];
  for (let i = 0; i < state.projectiles.length; i++) {
    const p = state.projectiles[i];
    const justBoosted = integrateProjectile(p, state.system, dt, state.simTime, state.wells, gravMult, state.turrets);

    if (justBoosted) {
      spawnRing(state, p.x, p.y, 48, '#ffd166', 0.42, 3);
      spawnPopup(state, p.x, p.y - 24, `${state.system.grazeMult || 2}x SOLAR BOOST!`, '#ffd166', 1.0);
      pushEvent(state, hooks, { type: 'graze', playerId: p.owner, x: p.x, y: p.y });

      if (state.ruleset === 'duel') {
        const owner = state.turrets[p.owner - 1];
        if (owner && hasCard(owner, 'siphon')) {
          owner.hp = Math.min(owner.maxHp, owner.hp + 22);
          owner.energy = Math.min(owner.maxEnergy, owner.energy + 1.2);
          spawnPopup(state, owner.x, owner.y - 34, '+22 HP SIPHON', '#34d399', 1.0);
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

    // Slow-mo kill-cam cue when a boosted/lethal shell closes in on enemy turret
    if (state.ruleset === 'duel' && p.age > 0.7 && p.boosted && state.slowMoTimer <= 0) {
      const enemy = state.turrets[p.owner === 1 ? 1 : 0];
      if (enemy && enemy.hp <= 80) {
        const rx = enemy.x - p.x;
        const ry = enemy.y - p.y;
        const dist = Math.hypot(rx, ry);
        if (dist < 88 && rx * p.vx + ry * p.vy > 0) {
          state.slowMoTimer = 0.42;
        }
      }
    }

    // Auto-split cluster after autoSplitTime if still un-split in duel mode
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

    keepAfterAuto.push(p);
  }
  state.projectiles = [...keepAfterAuto, ...spawnedChildren];

  // Supply Pod pickups (shot-through!)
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

  // Mid-air Projectile-vs-Projectile interception (boosted shots cleave normal shots!)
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
          if (a.boosted && !b.boosted) {
            deadIndices.add(j);
          } else if (b.boosted && !a.boosted) {
            deadIndices.add(i);
          } else {
            deadIndices.add(i);
            deadIndices.add(j);
          }
          const mx = (a.x + b.x) * 0.5;
          const my = (a.y + b.y) * 0.5;
          spawnExplosion(state, mx, my, '#fff', 12, 160, 2.8, 36);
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
        // Shield Block or Mirror Parry Reflect!
        if (hasCard(target, 'parry')) {
          const outAngle = Math.atan2(p.y - target.y, p.x - target.x);
          const speed = Math.hypot(p.vx, p.vy) * 1.4;
          p.vx = Math.cos(outAngle) * speed;
          p.vy = Math.sin(outAngle) * speed;
          p.x = target.x + Math.cos(outAngle) * (TURRET_HIT_R + 24);
          p.y = target.y + Math.sin(outAngle) * (TURRET_HIT_R + 24);
          p.owner = target.id;
          survivors.push(p);
          spawnPopup(state, target.x, target.y - 34, 'REFLECTED!', '#7ce8ff', 1.0);
        } else {
          spawnPopup(state, target.x, target.y - 34, 'PARRIED!', '#7ce8ff', 0.9);
        }
        spawnRing(state, target.x, target.y, 58, '#7ce8ff', 0.35, 4);
        pushEvent(state, hooks, { type: 'parry', playerId: target.id, x: target.x, y: target.y });
        continue;
      }

      if (state.ruleset === 'classic') {
        // Score at most one hit per step; resolveTurretHit clears projectiles and
        // advances the phase machine, so return immediately to avoid resurrecting them.
        resolveTurretHit(state, target, p, hooks);
        return;
      }

      const w = WEAPONS[p.weapon] || WEAPONS[0];
      const dmg = w.damage * (p.boosted ? (state.system.grazeMult || 2) : 1) * (p.bounced ? 1.25 : 1);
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
    sc: +state.sunCharge.toFixed(2),
    fp: state.flarePhase,
    fr: Math.round(state.flareRadius),
    dl: state.draftLoserId,
    dc: state.draftChoices.map((c) => c.id),
    dt: +state.draftTimer.toFixed(1),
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
      sh: +t.shieldTimer.toFixed(2),
      shCd: +t.shieldCd.toFixed(2),
      fl: +t.flash.toFixed(2),
      rc: +t.recoil.toFixed(2),
      conn: t.connected,
      bot: t.isBot,
      cards: t.cards,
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
      l: +p.life.toFixed(2),
      ag: +p.age.toFixed(2),
      ab: p.abilityUsed ? 1 : 0,
      sp: p.splitDone ? 1 : 0,
      ch: p.isChild ? 1 : 0,
      bl: p.bouncesLeft || 0,
      bc: p.bounced ? 1 : 0,
    })),
    wl: state.wells.map((w) => ({
      id: w.id,
      o: w.owner,
      x: Math.round(w.x),
      y: Math.round(w.y),
      gm: w.gm,
      r: w.r,
      l: +w.life.toFixed(2),
      ml: w.maxLife,
    })),
    pd: state.pods.map((pod) => ({
      id: pod.id,
      Rx: pod.Rx,
      Ry: pod.Ry,
      w: pod.w,
      phi: pod.phi,
      r: pod.r,
      kind: pod.kind,
    })),
  };
}

/**
 * Apply an incoming Host snapshot onto a Guest's local state container.
 * Preserves local player's predicted aim/power/weapon while smoothly syncing
 * world time, projectiles (with existing trail continuity!), craters, and events.
 */
export function applySnapshot(state, snap, localPlayerId = 2) {
  if (!snap || snap.t !== 'snap') return;

  // Rebuild solar system if seed/map/mutator changed (new round or initial join).
  if (
    snap.sd !== state.seed ||
    snap.mp !== state.mapId ||
    snap.mu !== state.mutatorId
  ) {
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
    for (let i = 0; i < 2; i++) {
      state.turrets[i].planet = fresh.planets[i];
    }
  }

  state.ruleset = snap.rs || 'duel';
  state.roundNumber = snap.rn || 1;
  state.phase = snap.ph;
  state.countdown = snap.cd;
  state.roundTime = snap.rt || 0;
  state.sunCharge = snap.sc || 0;
  state.flarePhase = snap.fp || 'idle';
  state.flareRadius = snap.fr || 0;
  state.draftLoserId = snap.dl || 0;
  state.draftTimer = snap.dt || 0;
  if (Array.isArray(snap.dc)) {
    state.draftChoices = snap.dc.map((id) => UPGRADE_CARDS.find((c) => c.id === id)).filter(Boolean);
  }

  // Smooth simTime sync (blend tiny jitter, snap large jumps).
  const dtErr = snap.st - state.simTime;
  if (Math.abs(dtErr) > 0.25) state.simTime = snap.st;
  else state.simTime += dtErr * 0.45;

  // Apply any newly carved craters so guest terrain matches host identically.
  if (Array.isArray(snap.cr) && snap.cr.length > 0) {
    for (const c of snap.cr) {
      const pl = state.planets[c.pid];
      if (pl) carveCrater(pl, c.ang, c.r, c.d);
      state.craters.push(c);
    }
  }

  // Sync turrets (keep local player's aim/power responsive when actively adjusting).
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
      dst.shieldTimer = src.sh;
      dst.shieldCd = src.shCd;
      dst.flash = Math.max(dst.flash, src.fl || 0);
      dst.recoil = Math.max(dst.recoil, src.rc || 0);
      dst.connected = src.conn;
      dst.isBot = src.bot;
      dst.cards = Array.isArray(src.cards) ? src.cards : [];
    }
  }

  // Sync projectiles while preserving trail ribbons for matching projectile IDs!
  const prevById = new Map(state.projectiles.map((p) => [p.id, p]));
  state.projectiles = (snap.pr || []).map((src) => {
    const old = prevById.get(src.id);
    const trail = old ? old.trail : [{ x: src.x, y: src.y }];
    return {
      id: src.id,
      owner: src.o,
      weapon: src.w,
      x: src.x,
      y: src.y,
      vx: src.vx,
      vy: src.vy,
      boosted: !!src.b,
      life: src.l,
      age: src.ag,
      abilityUsed: !!src.ab,
      splitDone: !!src.sp,
      isChild: !!src.ch,
      bouncesLeft: src.bl || 0,
      bounced: !!src.bc,
      inGraze: false,
      enteredGraze: false,
      trail,
    };
  });

  state.wells = (snap.wl || []).map((w) => ({
    id: w.id,
    owner: w.o,
    x: w.x,
    y: w.y,
    gm: w.gm,
    r: w.r,
    life: w.l,
    maxLife: w.ml,
  }));

  state.pods = (snap.pd || []).map((pod) => ({ ...pod, x: 0, y: 0 }));
  updateBodies(state);
}

/** Smooth 60/120fps extrapolation on the Guest between 25Hz host snapshots. */
export function stepGuestVisuals(state, dt) {
  if (state.shake > 0) state.shake = Math.max(0, state.shake - dt * 34);
  for (const p of state.particles) {
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.vx *= 0.97;
    p.vy *= 0.97;
    p.life -= dt;
  }
  state.particles = state.particles.filter((p) => p.life > 0);
  for (const r of state.rings) r.life -= dt;
  state.rings = state.rings.filter((r) => r.life > 0);
  for (const pop of state.popups) {
    pop.y += pop.vy * dt;
    pop.life -= dt;
  }
  state.popups = state.popups.filter((pop) => pop.life > 0);
  for (const f of state.fx) f.life -= dt;
  state.fx = state.fx.filter((f) => f.life > 0);

  state.simTime += dt;
  updateBodies(state);

  for (const t of state.turrets) {
    if (t.flash > 0) t.flash = Math.max(0, t.flash - dt);
    if (t.recoil > 0) t.recoil = Math.max(0, t.recoil - dt * 3.8);
    if (t.shieldTimer > 0) t.shieldTimer = Math.max(0, t.shieldTimer - dt);
  }
  if (state.phase === 'countdown' && state.countdown > 0) {
    state.countdown = Math.max(0, state.countdown - dt);
  }
  if (state.phase === 'playing') {
    const gravMult = currentGravMult(state);
    for (const p of state.projectiles) {
      integrateProjectile(p, state.system, dt, state.simTime, state.wells, gravMult, state.turrets);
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
      spawnPopup(state, ev.x, ev.y - 24, `${state.system.grazeMult || 2}x SOLAR BOOST!`, '#ffd166', 1.0);
      audio?.graze();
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
      spawnExplosion(state, ev.x, ev.y, ev.boosted ? '#ffd166' : '#ff6b6b', 24, 220, 4, 65);
      spawnPopup(
        state,
        ev.x,
        ev.y - 34,
        ev.boosted ? `-${ev.damage} SOLAR!` : `-${ev.damage}`,
        ev.boosted ? '#ffd166' : '#ff8e8e',
        1.15,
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
    case 'flare-warn':
      audio?.flareWarn();
      break;
    case 'flare-boom':
      state.shake = Math.min(18, state.shake + 6);
      audio?.flareBoom();
      break;
    case 'round-win':
      audio?.roundWin(false);
      break;
    case 'match-win':
      audio?.roundWin(true);
      break;
  }
}

/**
 * Reset match scores and projectiles. Returns 'countdown' if both players are
 * still ready, or 'lobby' if a player dropped during the win banner.
 */
export function resetMatch(state, bothReady) {
  for (const t of state.turrets) {
    t.score = 0;
    t.cooldown = 0;
    t.flash = 0;
    t.cards = [];
    t.maxHp = MAX_HP;
    t.hp = MAX_HP;
    t.maxEnergy = MAX_ENERGY;
    t.energy = MAX_ENERGY;
    t.fuel = WALK_FUEL_MAX;
    t.shieldTimer = 0;
    t.shieldCd = 0;
    t.lastShotPoints = [];
  }
  state.roundNumber = 0;
  if (state.ruleset === 'duel') {
    prepareNextRound(state);
  } else {
    state.projectiles = [];
    state.wells = [];
    state.pods = [];
  }
  if (!bothReady) {
    state.phase = 'lobby';
    return 'lobby';
  }
  startCountdown(state, 3);
  return 'countdown';
}

/**
 * Transition out of lobby/paused when both players have a live input transport.
 * Returns 'started' | 'resumed' | 'noop'.
 */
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

/**
 * Handle a player disconnect. Pauses live play and clears in-flight shots so
 * frozen projectiles cannot be swept into a turret on resume.
 */
export function handlePlayerDropped(state) {
  if (state.phase === 'playing' || state.phase === 'countdown') {
    state.phase = 'paused';
    state.projectiles = [];
    return true;
  }
  return false;
}
