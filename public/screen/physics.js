/* ==========================================================================
 * Orbital Artillery — Physics & Clockwork Solar System ("Kepler's Duel")
 * ==========================================================================
 *
 * Pure, DOM-free simulation primitives:
 *   • Deterministic seeded terrain heightfields (128-entry radial LUT).
 *   • Closed-form heliocentric elliptical orbits and planet spin.
 *   • Inverse-square gravitational field with core softening.
 *   • Fixed-step 2nd-order Velocity Verlet projectile integration, entry-gated
 *     sun-graze bounty tracking, swept collision classification, and time-true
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

/** Surface radius at a LOCAL (unrotated) angle via linear LUT interpolation. */
export function lutRadius(pl, localAngle) {
  const n = pl.lut.length;
  const tau = Math.PI * 2;
  const u = ((((localAngle / tau) % 1) + 1) % 1) * n;
  const i0 = Math.floor(u) % n;
  const i1 = (i0 + 1) % n;
  const frac = u - Math.floor(u);
  return pl.lut[i0] + (pl.lut[i1] - pl.lut[i0]) * frac;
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
 * Uses exact 1/r^2 Keplerian gravity outside physical body radii and applies
 * core softening only inside body radii (r < body.r).
 */
export function gravityAt(system, x, y, t) {
  const { sun, planets } = system;
  let ax = 0;
  let ay = 0;

  {
    const dx = sun.x - x;
    const dy = sun.y - y;
    const d2 = dx * dx + dy * dy;
    if (d2 > 0) {
      const br = sun.r ?? 0;
      const r2 = d2 < br * br ? d2 + SOFTENING * SOFTENING : d2;
      const invR = 1 / Math.sqrt(r2);
      const a = sun.gm / r2;
      ax += a * dx * invR;
      ay += a * dy * invR;
    }
  }

  for (const p of planets) {
    const c = planetPosAt(p, t, sun);
    const dx = c.x - x;
    const dy = c.y - y;
    const d2 = dx * dx + dy * dy;
    if (d2 > 0) {
      const br = p.r ?? p.baseR ?? 0;
      const r2 = d2 < br * br ? d2 + SOFTENING * SOFTENING : d2;
      const invR = 1 / Math.sqrt(r2);
      const a = p.gm / r2;
      ax += a * dx * invR;
      ay += a * dy * invR;
    }
  }
  return { ax, ay };
}

/** Squared minimum distance from point (cx, cy) to segment [(x0, y0), (x1, y1)]. */
export function segmentDistSq(x0, y0, x1, y1, cx, cy) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) {
    const fx = x0 - cx;
    const fy = y0 - cy;
    return fx * fx + fy * fy;
  }
  let s = ((cx - x0) * dx + (cy - y0) * dy) / len2;
  if (s < 0) s = 0;
  else if (s > 1) s = 1;
  const px = x0 + dx * s - cx;
  const py = y0 + dy * s - cy;
  return px * px + py * py;
}

/** Does segment [(x0, y0), (x1, y1)] intersect closed circle (cx, cy, r)? */
export function segmentIntersectsCircle(x0, y0, x1, y1, cx, cy, r) {
  return segmentDistSq(x0, y0, x1, y1, cx, cy) <= r * r;
}

/** Does segment [(x0, y0), (x1, y1)] intersect planet pl's padded terrain at time t? */
export function segmentHitsPlanet(pl, x0, y0, x1, y1, t, pad, sun) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return hitsPlanet(pl, x1, y1, t, pad, sun);

  const c = planetPosAt(pl, t, sun);
  const broad = pl.maxR + pad;
  const fx = x0 - c.x;
  const fy = y0 - c.y;
  const b = fx * dx + fy * dy;
  const cc = fx * fx + fy * fy - broad * broad;
  const disc = b * b - len2 * cc;
  if (disc < 0) return false;

  const sqrtDisc = Math.sqrt(disc);
  const s0 = Math.max(0, (-b - sqrtDisc) / len2);
  const s1 = Math.min(1, (-b + sqrtDisc) / len2);
  if (s1 < s0) return false;

  const subLen = (s1 - s0) * Math.sqrt(len2);
  const steps = Math.max(1, Math.ceil(subLen));
  for (let k = 0; k <= steps; k++) {
    const s = k === steps ? s1 : s0 + ((s1 - s0) * k) / steps;
    const px = s === 1 ? x1 : x0 + dx * s;
    const py = s === 1 ? y1 : y0 + dy * s;
    if (hitsPlanet(pl, px, py, t, pad, sun)) return true;
  }
  return false;
}

/**
 * Check whether the barrel segment (turret, spawn] clips any planet terrain at
 * time t (testing the interior with pad=0 so the surface-anchored turret base
 * does not self-collide, and the spawn point with PROJ_R). Returns hit {x, y} or null.
 */
export function barrelHitsPlanet(turret, sx, sy, system, t) {
  const { sun, planets } = system;
  const tx = turret.x;
  const ty = turret.y;
  const dx = sx - tx;
  const dy = sy - ty;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));

  for (const pl of planets) {
    const c = planetPosAt(pl, t, sun);
    if (!segmentIntersectsCircle(tx, ty, sx, sy, c.x, c.y, pl.maxR + PROJ_R)) continue;

    if (pl === turret.planet || hitsPlanet(pl, tx, ty, t, PROJ_R, sun)) {
      for (let k = 1; k <= steps; k++) {
        const s = k / steps;
        const px = k === steps ? sx : tx + dx * s;
        const py = k === steps ? sy : ty + dy * s;
        if (hitsPlanet(pl, px, py, t, 0, sun)) return { x: px, y: py };
      }
      if (hitsPlanet(pl, sx, sy, t, PROJ_R, sun)) return { x: sx, y: sy };
    } else {
      for (let k = 0; k <= steps; k++) {
        const s = k / steps;
        const px = k === steps ? sx : tx + dx * s;
        const py = k === steps ? sy : ty + dy * s;
        if (hitsPlanet(pl, px, py, t, PROJ_R, sun)) return { x: px, y: py };
      }
    }
  }
  return null;
}

function computeLaunchState(turret, system, simTime) {
  const { sun } = system;
  const dir = turret.aim;
  const speed = MIN_SPEED + turret.power * (MAX_SPEED - MIN_SPEED);
  const sx = turret.x + Math.cos(dir) * BARREL_LEN;
  const sy = turret.y + Math.sin(dir) * BARREL_LEN;
  const pv = planetVelAt(turret.planet, simTime);
  const pc = planetPosAt(turret.planet, simTime, sun);
  const spin = turret.planet.spin || 0;
  const rx = turret.x - pc.x;
  const ry = turret.y - pc.y;
  const vx = Math.cos(dir) * speed + pv.vx - spin * ry;
  const vy = Math.sin(dir) * speed + pv.vy + spin * rx;
  return { x: sx, y: sy, vx, vy };
}

function verletStepAndGraze(state, system, dt, t0, t1) {
  const { sun, grazeR } = system;
  const x0 = state.x;
  const y0 = state.y;

  const g0 = gravityAt(system, x0, y0, t0);
  const halfDt2 = 0.5 * dt * dt;
  const x1 = x0 + state.vx * dt + g0.ax * halfDt2;
  const y1 = y0 + state.vy * dt + g0.ay * halfDt2;
  const g1 = gravityAt(system, x1, y1, t1);

  state.vx += 0.5 * (g0.ax + g1.ax) * dt;
  state.vy += 0.5 * (g0.ay + g1.ay) * dt;
  state.x = x1;
  state.y = y1;

  // Swept entry-gated sun-graze bounty.
  const dx1 = x1 - sun.x;
  const dy1 = y1 - sun.y;
  const insideEnd = dx1 * dx1 + dy1 * dy1 < grazeR * grazeR;
  if (!state.inGraze) {
    if (insideEnd) {
      state.enteredGraze = true;
    } else if (segmentDistSq(x0, y0, x1, y1, sun.x, sun.y) < grazeR * grazeR) {
      state.enteredGraze = true;
      state.boosted = true;
    }
  } else if (!insideEnd && state.enteredGraze) {
    state.boosted = true;
  }
  state.inGraze = insideEnd;

  return { x0, y0 };
}

/**
 * Create a newly fired projectile inheriting its planet's orbital velocity
 * and rotational surface velocity (ω_spin × r).
 */
export function createProjectile(turret, system, simTime) {
  const { sun, grazeR } = system;
  const { x: sx, y: sy, vx, vy } = computeLaunchState(turret, system, simTime);
  const spawnClipped = barrelHitsPlanet(turret, sx, sy, system, simTime) !== null;

  return {
    x: sx,
    y: sy,
    prevX: sx,
    prevY: sy,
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
    spawnClipped,
    trail: [],
  };
}

/** Advance a single projectile by one fixed timestep dt ending at simulation time t. */
export function integrateProjectile(p, system, dt, t) {
  const { x0, y0 } = verletStepAndGraze(p, system, dt, t - dt, t);
  p.prevX = x0;
  p.prevY = y0;
  p.life -= dt;

  p.trail.push({ x: p.x, y: p.y });
  if (p.trail.length > TRAIL_MAX) p.trail.shift();
}

/**
 * Returns 'alive' or an outcome object describing why the projectile ended.
 * Uses consistent collision priority: turret -> planet -> sun -> oob.
 */
export function classifyProjectile(p, system, turrets, t) {
  const { sun, planets } = system;
  if (p.life <= 0) return { reason: 'fizzle' };

  const x0 = p.prevX ?? p.x;
  const y0 = p.prevY ?? p.y;
  const x1 = p.x;
  const y1 = p.y;

  // 1. Turret (enemy only)
  for (const turret of turrets) {
    if (turret.id === p.owner) continue;
    if (segmentIntersectsCircle(x0, y0, x1, y1, turret.x, turret.y, TURRET_HIT_R + PROJ_R)) {
      return { reason: 'turret', hitTurret: turret };
    }
  }

  // 2. Planet terrain
  if (p.spawnClipped) return { reason: 'planet' };
  for (const pl of planets) {
    if (segmentHitsPlanet(pl, x0, y0, x1, y1, t, PROJ_R, sun)) return { reason: 'planet' };
  }

  // 3. Sun
  if (segmentIntersectsCircle(x0, y0, x1, y1, sun.x, sun.y, sun.r + PROJ_R)) {
    return { reason: 'sun' };
  }

  // 4. Out of bounds
  if (
    x1 < -OOB_MARGIN ||
    x1 > WORLD_W + OOB_MARGIN ||
    y1 < -OOB_MARGIN ||
    y1 > WORLD_H + OOB_MARGIN
  ) {
    return { reason: 'oob' };
  }

  return 'alive';
}

/**
 * TIME-TRUE trajectory preview: integrates a ghost shot against the system as
 * it WILL be at (simTime + k·DT), with exact parity to the live integrator,
 * collision priority (turret / planet / sun / oob), swept collision checks,
 * entry-gated graze bookkeeping, and OOB margins.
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
  const launch = computeLaunchState(turret, system, simTime);
  const enemyPosAt = (t) => (
    enemy.planet && Number.isFinite(enemy.anchorAngle)
      ? turretPosAt(enemy, t, sun)
      : enemy
  );

  if (enemy) {
    const ep0 = enemyPosAt(simTime);
    if (segmentIntersectsCircle(turret.x, turret.y, launch.x, launch.y, ep0.x, ep0.y, TURRET_HIT_R + PROJ_R)) {
      return {
        points: [],
        endReason: 'turret',
        stepsSimulated: 0,
        finalPos: { x: launch.x, y: launch.y },
        boosted: false,
      };
    }
  }

  const barrelHit = barrelHitsPlanet(turret, launch.x, launch.y, system, simTime);
  if (barrelHit) {
    return {
      points: [],
      endReason: 'planet',
      stepsSimulated: 0,
      finalPos: barrelHit,
      boosted: false,
    };
  }

  const sim = {
    x: launch.x,
    y: launch.y,
    vx: launch.vx,
    vy: launch.vy,
    inGraze: (launch.x - sun.x) ** 2 + (launch.y - sun.y) ** 2 < grazeR * grazeR,
    enteredGraze: false,
    boosted: false,
  };

  let endReason = 'max-steps';
  let stepsSimulated = 0;
  const points = [];

  for (let i = 0; i < steps; i++) {
    const t0 = simTime + i * DT;
    const t1 = simTime + (i + 1) * DT;
    const { x0, y0 } = verletStepAndGraze(sim, system, DT, t0, t1);
    const x1 = sim.x;
    const y1 = sim.y;
    stepsSimulated = i + 1;

    // 1. Enemy turret at its future position.
    if (enemy) {
      const ep = enemyPosAt(t1);
      if (segmentIntersectsCircle(x0, y0, x1, y1, ep.x, ep.y, TURRET_HIT_R + PROJ_R)) {
        endReason = 'turret';
        break;
      }
    }

    // 2. Planet terrain where planets will be at t1.
    let blocked = false;
    for (const pl of planets) {
      if (segmentHitsPlanet(pl, x0, y0, x1, y1, t1, PROJ_R, sun)) {
        blocked = true;
        break;
      }
    }
    if (blocked) {
      endReason = 'planet';
      break;
    }

    // 3. Sun.
    if (segmentIntersectsCircle(x0, y0, x1, y1, sun.x, sun.y, sun.r + PROJ_R)) {
      endReason = 'sun';
      break;
    }

    // 4. Out of bounds.
    if (x1 < -OOB_MARGIN || x1 > WORLD_W + OOB_MARGIN || y1 < -OOB_MARGIN || y1 > WORLD_H + OOB_MARGIN) {
      endReason = 'oob';
      break;
    }

    if (i % stride === 0) {
      points.push({ step: i, x: x1, y: y1, boosted: sim.boosted });
    }
  }

  return {
    points,
    endReason,
    stepsSimulated,
    finalPos: { x: sim.x, y: sim.y },
    boosted: sim.boosted,
  };
}
