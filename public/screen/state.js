/* ==========================================================================
 * Orbital Artillery — Game State & Match Rules
 * ==========================================================================
 *
 * Pure, DOM-free state container and state transitions:
 *   • Turret creation and world body synchronization
 *   • Validated controller input handling (aim, power, fire)
 *   • Fixed-timestep world step, collision resolution, scoring, win detection
 *   • Phase state machine: lobby | countdown | playing | paused | gameover
 * ========================================================================== */

import {
  FIRE_COOLDOWN,
  WIN_SCORE,
  classifyProjectile,
  createProjectile,
  createSolarSystem,
  integrateProjectile,
  lutRadius,
  planetPosAt,
} from './physics.js';

/** Create a turret anchored at a local surface angle on its home planet. */
export function createTurret(id, planet, anchorAngle, defaultAim, color) {
  return {
    id,
    planet,
    color,
    x: 0,
    y: 0,
    anchorAngle,
    anchorR: lutRadius(planet, anchorAngle),
    aim: defaultAim,
    power: 0.5,
    score: 0,
    cooldown: 0,
    connected: false,
    flash: 0,
  };
}

/** Recompute every on-rails body and turret world position for `state.simTime`. */
export function updateBodies(state) {
  const { sun, planets } = state.system;
  for (const pl of planets) {
    const c = planetPosAt(pl, state.simTime, sun);
    pl.x = c.x;
    pl.y = c.y;
    pl.rot = pl.spin * state.simTime;
  }
  for (const t of state.turrets) {
    const a = t.anchorAngle + t.planet.rot;
    t.x = t.planet.x + Math.cos(a) * t.anchorR;
    t.y = t.planet.y + Math.sin(a) * t.anchorR;
  }
}

/** Create the authoritative match state for the Screen. */
export function createGameState(options = {}) {
  const seed = options.seed !== undefined
    ? options.seed >>> 0
    : ((Math.random() * 0xffffffff) >>> 0);
  const system = createSolarSystem(seed, options.planetConfigs);
  const turrets = [
    createTurret(1, system.planets[0], -Math.PI * 0.62, -0.15, '#ff6b6b'),
    createTurret(2, system.planets[1], -Math.PI * 0.38, Math.PI + 0.15, '#4dd0ff'),
  ];

  const state = {
    seed,
    system,
    sun: system.sun,
    grazeR: system.grazeR,
    planets: system.planets,
    turrets,
    projectiles: [],
    fx: [],
    simTime: 0,
    phase: 'lobby', // 'lobby' | 'countdown' | 'playing' | 'paused' | 'gameover'
    countdown: 0,
    bannerTimer: 0,
  };
  updateBodies(state);
  return state;
}

/**
 * Apply one parsed controller packet from either transport (P2P or WS relay).
 * Packet shapes: { t:'aim', a:<rad> } | { t:'power', p:<0..1> } | { t:'fire' }
 */
export function applyControllerInput(state, playerId, msg) {
  if (!msg || typeof msg !== 'object') return false;
  const turret = state.turrets[playerId - 1];
  if (!turret) return false;

  switch (msg.t) {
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
    case 'fire':
      return fireTurret(state, turret) !== null;
    default:
      return false;
  }
}

/** Spawn a projectile from `turret` if playing and off cooldown. */
export function fireTurret(state, turret) {
  if (state.phase !== 'playing') return null;
  if (turret.cooldown > 0) return null;
  turret.cooldown = FIRE_COOLDOWN;

  const proj = createProjectile(turret, state.system, state.simTime);
  state.projectiles.push(proj);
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

  const points = proj.boosted ? 2 : 1;
  shooter.score += points;
  targetTurret.flash = 0.8;
  state.projectiles = [];

  if (shooter.score >= WIN_SCORE) {
    state.phase = 'gameover';
    hooks.onGameOver?.(shooter, proj, points);
    return { type: 'gameover', shooter, points };
  }

  state.phase = 'countdown';
  state.countdown = 1.2;
  hooks.onScore?.(shooter, proj, points);
  return { type: 'score', shooter, points };
}

/** Advance the entire world by one fixed timestep dt. */
export function stepWorld(state, dt, hooks = {}) {
  // The solar system runs on rails in EVERY phase; only gameplay consequences
  // (projectiles, scoring) are gated on 'playing' below.
  state.simTime += dt;
  updateBodies(state);

  for (const t of state.turrets) {
    if (t.cooldown > 0) t.cooldown = Math.max(0, t.cooldown - dt);
    if (t.flash > 0) t.flash = Math.max(0, t.flash - dt);
  }
  for (const f of state.fx) f.life -= dt;
  state.fx = state.fx.filter((f) => f.life > 0);

  if (state.bannerTimer > 0) {
    state.bannerTimer -= dt;
    if (state.bannerTimer <= 0) {
      state.bannerTimer = 0;
      hooks.onBannerExpire?.();
    }
  }

  if (state.phase === 'countdown') {
    state.countdown -= dt;
    if (state.countdown <= 0) {
      state.countdown = 0;
      state.phase = 'playing';
    }
    return;
  }
  if (state.phase !== 'playing') return;

  for (const p of state.projectiles) {
    integrateProjectile(p, state.system, dt, state.simTime);
  }

  const survivors = [];
  for (const p of state.projectiles) {
    const outcome = classifyProjectile(p, state.system, state.turrets, state.simTime);
    if (outcome === 'alive') {
      survivors.push(p);
      continue;
    }
    if (outcome.reason === 'sun') {
      state.fx.push({ x: p.x, y: p.y, r: 10, life: 0.5, maxLife: 0.5, type: 'vaporize' });
      continue;
    }
    if (outcome.hitTurret) {
      // Score at most one hit per step; resolveTurretHit clears projectiles and
      // advances the phase machine, so return immediately to avoid resurrecting them.
      resolveTurretHit(state, outcome.hitTurret, p, hooks);
      return;
    }
  }
  state.projectiles = survivors;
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
  }
  state.projectiles = [];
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
