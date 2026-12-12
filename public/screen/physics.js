/* ==========================================================================
 * Orbital Artillery — Physics & Clockwork Solar System ("Kepler's Duel")
 * ==========================================================================
 *
 * Pure, DOM-free simulation primitives:
 *   • Deterministic seeded terrain heightfields (128-entry radial LUT).
 *   • Closed-form heliocentric elliptical orbits and planet spin.
 *   • Inverse-square gravitational field with core softening.
 *   • Fixed-step semi-implicit Euler projectile integration, entry-gated
 *     sun-graze bounty tracking, collision classification, and time-true
 *     trajectory preview with exact parity to live simulation.
 * ========================================================================== */

// Fixed logical world. Rendered scaled/letterboxed to any monitor so physics
// constants stay identical regardless of display resolution.
export const WORLD_W = 1600;
export const WORLD_H = 900;

// Gravity + ballistics tuning.
export const GRAV = 340;           // gravitational strength per unit of (planet radius^2)
export const SOFTENING = 10;       // avoids a divide-by-zero singularity at a body's core
export const MIN_SPEED = 170;      // muzzle speed at power = 0
export const MAX_SPEED = 640;      // muzzle speed at power = 1
export const BARREL_LEN = 46;      // spawn offset from the turret base
export const TURRET_HIT_R = 26;    // how close a shot must pass to a turret to score
export const PROJ_R = 6;
export const FIRE_COOLDOWN = 0.5;  // seconds between shots per player
export const PROJ_LIFETIME = 14;   // seconds before an orbiting shot fizzles out
export const WIN_SCORE = 3;

export const DT = 1 / 120;         // fixed physics timestep
export const MAX_STEPS = 8;        // clamp catch-up to avoid a spiral of death

export const SUN_RADIUS = 66;
// Passing INSIDE this ring and coming back out alive is a "sun graze" — the
// shot goes white-hot and scores DOUBLE on a hit. 1.35 keeps the ring safely
// inside the inner planet's perihelion surface so no turret can stand in it.
export const GRAZE_FACTOR = 1.35;

export const LUT_N = 128;
export const TERRAIN_ROUGHNESS = 0.10;
export const OOB_MARGIN = 400;
export const TRAIL_MAX = 40;
export const PREVIEW_STEPS = 200;
export const PREVIEW_STRIDE = 6;

// Inner world orbits fast (~70s), outer slow (~112s); they counter-rotate.
// Ellipses are x-stretched to exploit the 16:9 world. Radii/sizes are chosen
// so the two planets can never touch and the inner one always clears the
// sun's corona and graze ring.
export const DEFAULT_PLANET_CONFIGS = [
  {
    id: 0,
    baseR: 66,
    Rx: 280,
    Ry: 175,
    period: 70,
    phi: 0,
    spin: +(Math.PI * 2) / 85,
    color: '#6b8cff',
    glow: '#3a56c9',
  },
  {
    id: 1,
    baseR: 72,
    Rx: 470,
    Ry: 345,
    period: 112,
    phi: Math.PI,
    spin: -(Math.PI * 2) / 95,
    color: '#ff9d5c',
    glow: '#c9622a',
  },
];

/** Deterministic 32-bit PRNG (Mulberry32) used for reproducible planet terrain. */
export function mulberry32(seed) {
  let s = seed >>> 0;
  return function next() {
    s = (s + 0x6D2B79F5) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 15), z | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a lumpy radial terrain heightfield r(θ) sampled into a LUT.
 * Roughness is kept modest (±~10% of baseR) so orbit clearances stay provable.
 */
export function makeTerrain(rng, baseR, roughness = TERRAIN_ROUGHNESS) {
  const harmonics = [];
  for (let h = 0; h < 4; h++) {
    harmonics.push({
      k: 2 + h + Math.floor(rng() * 3), // angular frequency
      amp: (roughness * baseR) * (0.4 + rng() * 0.6) / (h + 1),
      ph: rng() * Math.PI * 2,
    });
  }
  const lut = new Float32Array(LUT_N);
  let maxR = 0;
  for (let i = 0; i < LUT_N; i++) {
    const th = (i / LUT_N) * Math.PI * 2;
    let r = baseR;
    for (const hm of harmonics) r += hm.amp * Math.sin(hm.k * th + hm.ph);
    lut[i] = r;
    if (r > maxR) maxR = r;
  }
  return { lut, maxR };
}

/** Surface radius at a LOCAL (unrotated) angle. */
export function lutRadius(pl, localAngle) {
  let idx = Math.round((localAngle / (Math.PI * 2)) * LUT_N) % LUT_N;
  if (idx < 0) idx += LUT_N;
  return pl.lut[idx];
}

/** Create the central sun body (gm is populated by createSolarSystem). */
export function createSun() {
  return { x: WORLD_W / 2, y: WORLD_H / 2, r: SUN_RADIUS, gm: 0 };
}

/** Build a pure planet data object with deterministic terrain and surface blotches. */
export function createPlanet(cfg, seed) {
  const rng = mulberry32((seed >>> 0) ^ Math.imul(cfg.id + 1, 0x9e3779b9));
  const { lut, maxR } = makeTerrain(rng, cfg.baseR, TERRAIN_ROUGHNESS);

  // Dark surface blotches (drawn inside the rotating frame) make spin visible.
  const blotches = [];
  for (let i = 0; i < 5; i++) {
    const a = rng() * Math.PI * 2;
    const d = rng() * cfg.baseR * 0.65;
    blotches.push({
      x: Math.cos(a) * d,
      y: Math.sin(a) * d,
      r: cfg.baseR * (0.12 + rng() * 0.2),
    });
  }

  return {
    ...cfg,
    w: (Math.PI * 2) / cfg.period, // orbital angular rate
    gm: GRAV * cfg.baseR * cfg.baseR,
    lut,
    maxR,
    blotches,
    x: 0,
    y: 0,
    rot: 0, // populated by updateBodies()
  };
}

/** Build the complete heliocentric system for a given seed. */
export function createSolarSystem(seed = 0, planetConfigs = DEFAULT_PLANET_CONFIGS) {
  const normalizedSeed = seed >>> 0;
  const sun = createSun();
  const planets = planetConfigs.map((cfg) => createPlanet(cfg, normalizedSeed));
  sun.gm = 2.5 * Math.max(...planets.map((p) => p.gm));
  const grazeR = sun.r * GRAZE_FACTOR;
  return { seed: normalizedSeed, sun, grazeR, planets };
}

/** Closed-form planet center at time t. */
export function planetPosAt(pl, t, sun) {
  const a = pl.w * t + pl.phi;
  return { x: sun.x + pl.Rx * Math.cos(a), y: sun.y + pl.Ry * Math.sin(a) };
}

/** Closed-form planet velocity at time t (time derivative of the ellipse). */
export function planetVelAt(pl, t) {
  const a = pl.w * t + pl.phi;
  return { vx: -pl.Rx * pl.w * Math.sin(a), vy: pl.Ry * pl.w * Math.cos(a) };
}

/** Closed-form world position of a turret riding its spinning, orbiting planet. */
export function turretPosAt(turret, t, sun) {
  const c = planetPosAt(turret.planet, t, sun);
  const a = turret.anchorAngle + turret.planet.spin * t;
  return {
    x: c.x + Math.cos(a) * turret.anchorR,
    y: c.y + Math.sin(a) * turret.anchorR,
  };
}

/** Does point (x, y) at time t penetrate planet pl's terrain (padded by pad)? */
export function hitsPlanet(pl, x, y, t, pad, sun) {
  const c = planetPosAt(pl, t, sun);
  const dx = x - c.x;
  const dy = y - c.y;
  const d2 = dx * dx + dy * dy;
  const broad = pl.maxR + pad;
  if (d2 > broad * broad) return false; // broad phase
  const r = lutRadius(pl, Math.atan2(dy, dx) - pl.spin * t) + pad; // narrow: LUT
  return d2 <= r * r;
}

/**
 * Safety sweep proving two invariants across all orbital angle pairs:
 *   1. The two planets can never overlap at any pair of orbital angles.
 *   2. No planet surface (hence no turret) ever dips inside the sun's graze ring.
 */
export function verifyOrbitClearance(system) {
  const { sun, planets, grazeR } = system;
  const warnings = [];
  const requiredPlanetGap = planets[0].maxR + planets[1].maxR + 4;
  let minPlanetGap = Infinity;

  for (let i = 0; i < 128; i++) {
    const a1 = (i / 128) * Math.PI * 2;
    const p1x = sun.x + planets[0].Rx * Math.cos(a1);
    const p1y = sun.y + planets[0].Ry * Math.sin(a1);
    for (let j = 0; j < 128; j++) {
      const a2 = (j / 128) * Math.PI * 2;
      const dx = p1x - (sun.x + planets[1].Rx * Math.cos(a2));
      const dy = p1y - (sun.y + planets[1].Ry * Math.sin(a2));
      const d = Math.hypot(dx, dy);
      if (d < minPlanetGap) minPlanetGap = d;
    }
  }
  if (minPlanetGap < requiredPlanetGap) {
    warnings.push(
      `Orbit clearance violated: min ${minPlanetGap.toFixed(1)} < needed ${requiredPlanetGap.toFixed(1)}`,
    );
  }

  const grazeClearances = [];
  for (const p of planets) {
    const closest = Math.min(p.Rx, p.Ry) - p.maxR;
    grazeClearances.push({ id: p.id, closest, minAllowed: grazeR + 4 });
    if (closest <= grazeR + 4) {
      warnings.push(
        `Graze-ring clearance violated: planet ${p.id} approaches ${closest.toFixed(1)} <= ${(grazeR + 4).toFixed(1)}`,
      );
    }
  }

  return {
    ok: warnings.length === 0,
    minPlanetGap,
    requiredPlanetGap,
    grazeClearances,
    warnings,
  };
}

/**
 * Gravitational acceleration at (x, y) at time t from the sun + all planets.
 * Shared identically by live simulation and the time-true trajectory preview.
 */
export function gravityAt(system, x, y, t) {
  const { sun, planets } = system;
  let dx = sun.x - x;
  let dy = sun.y - y;
  let r2 = dx * dx + dy * dy + SOFTENING * SOFTENING;
  let invR = 1 / Math.sqrt(r2);
  let a = sun.gm / r2;
  let ax = a * dx * invR;
  let ay = a * dy * invR;

  for (const p of planets) {
    const c = planetPosAt(p, t, sun);
    dx = c.x - x;
    dy = c.y - y;
    r2 = dx * dx + dy * dy + SOFTENING * SOFTENING;
    invR = 1 / Math.sqrt(r2);
    a = p.gm / r2;
    ax += a * dx * invR;
    ay += a * dy * invR;
  }
  return { ax, ay };
}

/** Create a newly fired projectile inheriting its planet's orbital velocity. */
export function createProjectile(turret, system, simTime) {
  const { sun, grazeR } = system;
  const dir = turret.aim;
  const speed = MIN_SPEED + turret.power * (MAX_SPEED - MIN_SPEED);
  const sx = turret.x + Math.cos(dir) * BARREL_LEN;
  const sy = turret.y + Math.sin(dir) * BARREL_LEN;
  const pv = planetVelAt(turret.planet, simTime);
  const vx = Math.cos(dir) * speed + pv.vx;
  const vy = Math.sin(dir) * speed + pv.vy;

  return {
    x: sx,
    y: sy,
    vx,
    vy,
    owner: turret.id,
    life: PROJ_LIFETIME,
    muzzle: Math.hypot(vx, vy),
    // Initialized from actual spawn position and entry-gated so a shot must
    // cross INTO the graze ring during flight before its exit earns double.
    inGraze: (sx - sun.x) ** 2 + (sy - sun.y) ** 2 < grazeR * grazeR,
    enteredGraze: false,
    boosted: false,
    trail: [],
  };
}

/** Advance a single projectile by one fixed timestep dt at simulation time t. */
export function integrateProjectile(p, system, dt, t) {
  const { sun, grazeR } = system;
  const g = gravityAt(system, p.x, p.y, t);
  p.vx += g.ax * dt;
  p.vy += g.ay * dt;
  p.x += p.vx * dt;
  p.y += p.vy * dt;
  p.life -= dt;

  // Sun-graze bounty (entry-gated).
  const dxs = p.x - sun.x;
  const dys = p.y - sun.y;
  const insideGraze = dxs * dxs + dys * dys < grazeR * grazeR;
  if (!p.inGraze && insideGraze) p.enteredGraze = true;
  if (p.inGraze && !insideGraze && p.enteredGraze) p.boosted = true;
  p.inGraze = insideGraze;

  p.trail.push({ x: p.x, y: p.y });
  if (p.trail.length > TRAIL_MAX) p.trail.shift();
}

/** Returns 'alive' or an outcome object describing why the projectile ended. */
export function classifyProjectile(p, system, turrets, t) {
  const { sun, planets } = system;
  if (p.life <= 0) return { reason: 'fizzle' };
  if (
    p.x < -OOB_MARGIN ||
    p.x > WORLD_W + OOB_MARGIN ||
    p.y < -OOB_MARGIN ||
    p.y > WORLD_H + OOB_MARGIN
  ) {
    return { reason: 'oob' };
  }
  {
    const dx = sun.x - p.x;
    const dy = sun.y - p.y;
    if (dx * dx + dy * dy <= (sun.r + PROJ_R) * (sun.r + PROJ_R)) {
      return { reason: 'sun' };
    }
  }
  for (const pl of planets) {
    if (hitsPlanet(pl, p.x, p.y, t, PROJ_R, sun)) return { reason: 'planet' };
  }
  for (const turret of turrets) {
    if (turret.id === p.owner) continue;
    const dx = turret.x - p.x;
    const dy = turret.y - p.y;
    if (dx * dx + dy * dy <= (TURRET_HIT_R + PROJ_R) * (TURRET_HIT_R + PROJ_R)) {
      return { reason: 'turret', hitTurret: turret };
    }
  }
  return 'alive';
}

/**
 * TIME-TRUE trajectory preview: integrates a ghost shot against the system as
 * it WILL be at (simTime + k·DT), with exact parity to the live integrator,
 * collision padding, entry-gated graze bookkeeping, and OOB margins.
 */
export function computeTrajectoryPreview(
  turret,
  enemy,
  system,
  simTime,
  steps = PREVIEW_STEPS,
  stride = PREVIEW_STRIDE,
) {
  const { sun, planets, grazeR } = system;
  const dir = turret.aim;
  const speed = MIN_SPEED + turret.power * (MAX_SPEED - MIN_SPEED);
  const pv = planetVelAt(turret.planet, simTime);
  let x = turret.x + Math.cos(dir) * BARREL_LEN;
  let y = turret.y + Math.sin(dir) * BARREL_LEN;
  let vx = Math.cos(dir) * speed + pv.vx;
  let vy = Math.sin(dir) * speed + pv.vy;

  let inGraze = (x - sun.x) ** 2 + (y - sun.y) ** 2 < grazeR * grazeR;
  let enteredGraze = false;
  let boosted = false;
  let endReason = 'max-steps';
  let stepsSimulated = 0;
  const points = [];

  for (let i = 0; i < steps; i++) {
    const tf = simTime + (i + 1) * DT;
    const g = gravityAt(system, x, y, tf);
    vx += g.ax * DT;
    vy += g.ay * DT;
    x += vx * DT;
    y += vy * DT;
    stepsSimulated = i + 1;

    // Dies in the sun?
    const dxs = x - sun.x;
    const dys = y - sun.y;
    const ds2 = dxs * dxs + dys * dys;
    if (ds2 <= (sun.r + PROJ_R) * (sun.r + PROJ_R)) {
      endReason = 'sun';
      break;
    }

    // Entry-gated graze bookkeeping.
    const ig = ds2 < grazeR * grazeR;
    if (!inGraze && ig) enteredGraze = true;
    if (inGraze && !ig && enteredGraze) boosted = true;
    inGraze = ig;

    // Ends on enemy turret at its future position.
    if (enemy) {
      const ep = turretPosAt(enemy, tf, sun);
      const ex = ep.x - x;
      const ey = ep.y - y;
      if (ex * ex + ey * ey <= (TURRET_HIT_R + PROJ_R) * (TURRET_HIT_R + PROJ_R)) {
        endReason = 'turret';
        break;
      }
    }

    // Stop at terrain where planets will be at tf.
    let blocked = false;
    for (const pl of planets) {
      if (hitsPlanet(pl, x, y, tf, PROJ_R, sun)) {
        blocked = true;
        break;
      }
    }
    if (blocked) {
      endReason = 'planet';
      break;
    }
    if (x < -OOB_MARGIN || x > WORLD_W + OOB_MARGIN || y < -OOB_MARGIN || y > WORLD_H + OOB_MARGIN) {
      endReason = 'oob';
      break;
    }

    if (i % stride === 0) {
      points.push({ step: i, x, y, boosted });
    }
  }

  return {
    points,
    endReason,
    stepsSimulated,
    finalPos: { x, y },
    boosted,
  };
}
