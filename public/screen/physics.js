/* ==========================================================================
 * Orbital Artillery — Physics & Clockwork Solar System ("Kepler's Duel")
 * ==========================================================================
 *
 * Pure, DOM-free simulation primitives shared across Screen, Online Host/Guest,
 * Bot AI, and unit tests:
 *   • Deterministic seeded terrain heightfields (128-entry radial LUT) + live
 *     crater deformation.
 *   • Closed-form heliocentric elliptical orbits, planet spin, binary stars,
 *     Trojan moons, and temporary Singularity gravity wells.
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
// shot goes white-hot and scores BONUS damage/points on a hit. 1.35 keeps the
// ring safely inside the inner planet's perihelion surface so no turret stands in it.
export const GRAZE_FACTOR = 1.35;

export const LUT_N = 128;
export const TERRAIN_ROUGHNESS = 0.13;
export const OOB_MARGIN = 400;
export const TRAIL_MAX = 44;
export const PREVIEW_STEPS = 200;
export const PREVIEW_TACTICAL_STEPS = 78; // ~0.65s short tactical sight
export const PREVIEW_PING_STEPS = 240;    // ~2.0s active radar scan sight
export const PREVIEW_STRIDE = 6;

// Combat & movement tuning
export const MAX_HP = 100;
export const MAX_ENERGY = 3.0;
export const ENERGY_REGEN = 0.48;         // charges per second
export const WALK_SPEED = 1.05;           // rad/s around planet circumference
export const WALK_FUEL_MAX = 1.0;
export const WALK_FUEL_DRAIN = 0.42;      // per second while crawling
export const WALK_FUEL_REGEN = 0.24;      // per second while stationary
export const SHIELD_DURATION = 0.5;
export const SHIELD_COOLDOWN = 5.5;
export const FLARE_CHARGE_MAX = 3;
export const FLARE_TELEGRAPH_S = 2.4;
export const FLARE_WAVE_SPEED = 520;
export const SUDDEN_DEATH_TIME = 75;

// Weapons: distinct tactical options built on the exact same gravity field.
// Every weapon has an active mid-flight 2nd-tap ability so there is zero dead time!
export const WEAPONS = [
  {
    id: 0,
    key: 'plasma',
    name: 'PLASMA',
    short: 'PLAS',
    desc: 'Fast arc. 2x Sun Graze. Tap FIRE mid-flight for Retro-Drop!',
    cost: 1.0,
    speedScale: 1.0,
    damage: 40,
    splashR: 48,
    splashDmg: 18,
    craterR: 14,
    craterDepth: 5,
    color: '#ffffff',
  },
  {
    id: 1,
    key: 'cluster',
    name: 'CLUSTER',
    short: 'CLST',
    desc: 'Tap FIRE mid-flight to split into 3 comets.',
    cost: 1.5,
    speedScale: 0.96,
    damage: 24,
    splashR: 40,
    splashDmg: 14,
    craterR: 10,
    craterDepth: 3,
    splitCount: 3,
    splitSpread: 0.17,
    autoSplitTime: 1.4,
    color: '#ff9df5',
  },
  {
    id: 2,
    key: 'seismic',
    name: 'SEISMIC',
    short: 'SEIS',
    desc: 'Carves craters. Tap FIRE mid-flight for Airburst shockwave.',
    cost: 2.0,
    speedScale: 0.86,
    damage: 52,
    splashR: 88,
    splashDmg: 34,
    craterR: 40,
    craterDepth: 21,
    color: '#ff8e53',
  },
  {
    id: 3,
    key: 'singularity',
    name: 'ANOMALY',
    short: 'WELL',
    desc: 'Tap FIRE mid-flight to anchor a bending gravity well.',
    cost: 2.0,
    speedScale: 0.90,
    damage: 22,
    splashR: 46,
    splashDmg: 16,
    craterR: 10,
    craterDepth: 3,
    deployTime: 1.5,
    wellGm: 2900000,
    wellLife: 4.8,
    wellR: 120,
    color: '#b98cff',
  },
  {
    id: 4,
    key: 'orbiter',
    name: 'ORBITER',
    short: 'SAT',
    desc: 'Tap FIRE mid-flight to circularize an armed solar satellite.',
    cost: 2.5,
    speedScale: 0.88,
    damage: 28,
    splashR: 42,
    splashDmg: 16,
    craterR: 10,
    craterDepth: 3,
    satLife: 9.5,
    satShots: 3,
    satBoltDmg: 20,
    color: '#34d399',
  },
];

// ROUNDS-style between-round upgrade cards offered to the round loser!
export const UPGRADE_CARDS = [
  { id: 'ricochet', name: 'RICOCHET CORE', desc: 'Shells bounce off arena borders +25% dmg after bounce.', badge: 'BOUNCE' },
  { id: 'siphon', name: 'SOLAR SIPHON', desc: 'Sun Graze heals +22 HP and restores +1.2 Energy.', badge: 'HEAL' },
  { id: 'twin', name: 'TWIN SALVO', desc: 'Every shot launches a trailing twin micro-comet.', badge: 'TWIN' },
  { id: 'crater', name: 'SEISMIC PAYLOAD', desc: '+35% splash radius & 1.7x crater carving.', badge: 'BLAST' },
  { id: 'parry', name: 'MIRROR PARRY', desc: 'Shield reflects enemy shells back at 1.4x speed!', badge: 'REFLECT' },
  { id: 'capacitor', name: 'OVERCLOCK CORE', desc: '+1 Max Energy & +45% faster capacitor recharge.', badge: 'ENERGY' },
  { id: 'seeker', name: 'MAGNETIC WARHEAD', desc: 'Shells gently home in within 135px of enemy turret.', badge: 'SEEK' },
  { id: 'boots', name: 'THRUSTER TREADS', desc: '1.8x crawl speed, fast fuel & +25 Max HP.', badge: 'MOBILITY' },
  { id: 'velocity', name: 'RAIL BARREL', desc: '+22% muzzle speed & +45% targeting radar length.', badge: 'RAIL' },
  { id: 'kepler', name: 'KEPLER MASTER', desc: 'Half-orbit & Full-orbit slingshots deal +50% extra dmg & refund 1⚡.', badge: 'ORBIT' },
  { id: 'satlink', name: 'SATELLITE UPLINK', desc: 'Orbiter satellites fire +2 extra bolts & charge faster.', badge: 'DRONE' },
  { id: 'novacore', name: 'NOVA SHELLS', desc: 'Direct hits trigger an EMP blast that drains 1.2 enemy ⚡.', badge: 'NOVA' },
];

// Arena presets — all satisfy orbit clearance invariants!
export const ARENA_MAPS = {
  kepler: {
    id: 'kepler',
    name: "KEPLER'S DUEL",
    desc: 'Fast elliptical clockwork around a blazing star.',
    periodScale: 1.0,
    sunRadius: SUN_RADIUS,
    grazeFactor: GRAZE_FACTOR,
    sunGmMult: 2.5,
    grazeMult: 2,
    binary: false,
    moons: [],
  },
  binary: {
    id: 'binary',
    name: 'BINARY TWINS',
    desc: 'Twin counter-orbiting suns create figure-8 slingshots.',
    periodScale: 0.95,
    sunRadius: 30,
    grazeFactor: 2.95, // 88.5px ring cleanly inside inner planet perihelion
    sunGmMult: 2.5,
    grazeMult: 2,
    binary: true,
    binaryOrbitR: 48,
    binaryPeriod: 13,
    moons: [],
  },
  gauntlet: {
    id: 'gauntlet',
    name: 'TROJAN BELT',
    desc: 'Orbiting shepherd moons weave moving cover across lanes.',
    periodScale: 1.0,
    sunRadius: SUN_RADIUS,
    grazeFactor: GRAZE_FACTOR,
    sunGmMult: 2.5,
    grazeMult: 2,
    binary: false,
    // Trojan moons share planet ellipses at fixed phase offsets so they never collide!
    moons: [
      { id: 'm0', planetIdx: 0, phiOffset: Math.PI * 0.68, r: 19, gmScale: 0.22, color: '#8ba4d6' },
      { id: 'm1', planetIdx: 0, phiOffset: -Math.PI * 0.68, r: 17, gmScale: 0.18, color: '#7891c4' },
      { id: 'm2', planetIdx: 1, phiOffset: Math.PI * 0.55, r: 22, gmScale: 0.28, color: '#d89b72' },
    ],
  },
  abyss: {
    id: 'abyss',
    name: 'EVENT HORIZON',
    desc: 'Dense black hole core — huge curves & 3x Abyssal Graze.',
    periodScale: 0.85,
    sunRadius: 30,
    grazeFactor: 2.95,
    sunGmMult: 3.4,
    grazeMult: 3,
    isBlackHole: true,
    binary: false,
    moons: [],
  },
};

export const MUTATORS = [
  { id: 'none', name: 'STANDARD PHYSICS', desc: 'Pure Keplerian duel.' },
  { id: 'overdrive', name: 'HYPER ORBITS', desc: '2x orbital speed & faster spin!' },
  { id: 'ricochet', name: 'RICOCHET ARENA', desc: 'Shells bounce off arena borders once.' },
  { id: 'micro-sun', name: 'GRAVITY LENS', desc: 'Tiny star, massive 1.6x slingshot gravity.' },
  { id: 'heavy-craters', name: 'SHATTERED WORLDS', desc: '2x crater size & explosive knockback.' },
  { id: 'solar-storm', name: 'SOLAR STORM', desc: 'Frequent flares — use planet night-side cover!' },
];

// Inner world orbits at 30s, outer at 48s; they counter-rotate.
// Ellipses are x-stretched to exploit the 16:9 world. Radii/sizes are chosen
// so the two planets can never touch and the inner one always clears the
// sun's corona and graze ring.
export const DEFAULT_PLANET_CONFIGS = [
  {
    id: 0,
    baseR: 66,
    Rx: 280,
    Ry: 175,
    period: 30,
    phi: 0,
    spin: +(Math.PI * 2) / 46,
    color: '#6b8cff',
    glow: '#3a56c9',
    biome: 'cobalt',
  },
  {
    id: 1,
    baseR: 72,
    Rx: 470,
    Ry: 345,
    period: 48,
    phi: Math.PI,
    spin: -(Math.PI * 2) / 52,
    color: '#ff9d5c',
    glow: '#c9622a',
    biome: 'rust',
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
 * Roughness is kept bounded so orbit clearances stay provable.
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

/** Tangent slope angle offset (in local planet coords) so turrets sit flush on hills/craters. */
export function lutSlope(pl, localAngle) {
  const eps = (Math.PI * 2) / LUT_N;
  const r1 = lutRadius(pl, localAngle - eps);
  const r2 = lutRadius(pl, localAngle + eps);
  return Math.atan2(r2 - r1, 2 * eps * pl.baseR);
}

/** Recompute planet.maxR after terrain deformation. */
export function recomputeMaxR(pl) {
  let maxR = 0;
  for (let i = 0; i < LUT_N; i++) {
    if (pl.lut[i] > maxR) maxR = pl.lut[i];
  }
  pl.maxR = maxR;
  return maxR;
}

/** Carve a physical crater directly into a planet's radial heightfield LUT. */
export function carveCrater(pl, localAngle, radius = 24, depth = 12) {
  const angSpan = Math.max(0.12, radius / pl.baseR);
  const minR = pl.baseR * 0.56;
  for (let i = 0; i < LUT_N; i++) {
    const th = (i / LUT_N) * Math.PI * 2;
    let diff = Math.atan2(Math.sin(th - localAngle), Math.cos(th - localAngle));
    diff = Math.abs(diff);
    if (diff < angSpan) {
      const k = 0.5 * (1 + Math.cos((Math.PI * diff) / angSpan));
      pl.lut[i] = Math.max(minR, pl.lut[i] - depth * k);
    }
  }
  recomputeMaxR(pl);
  if (Array.isArray(pl.impactCraters)) {
    const surfR = lutRadius(pl, localAngle);
    pl.impactCraters.push({ ang: localAngle, r: surfR, span: angSpan, depth });
    if (pl.impactCraters.length > 24) pl.impactCraters.shift();
  }
  pl.dirtyTexture = true;
}

/**
 * Compute current planetary alignment phase relative to the central sun.
 * Returns { phase: 'CONJUNCTION'|'OPPOSITION'|'SLINGSHOT', alignment: -1..1 }.
 */
export function computeOrbitalPhase(system, simTime) {
  const { sun, planets } = system;
  if (!planets || planets.length < 2) {
    return { phase: 'SLINGSHOT', alignment: 0 };
  }
  const c0 = planetPosAt(planets[0], simTime, sun);
  const c1 = planetPosAt(planets[1], simTime, sun);
  const v0x = c0.x - sun.x;
  const v0y = c0.y - sun.y;
  const v1x = c1.x - sun.x;
  const v1y = c1.y - sun.y;
  const m0 = Math.hypot(v0x, v0y) || 1;
  const m1 = Math.hypot(v1x, v1y) || 1;
  const dot = (v0x * v1x + v0y * v1y) / (m0 * m1);
  if (dot > 0.62) return { phase: 'CONJUNCTION', alignment: dot };
  if (dot < -0.62) return { phase: 'OPPOSITION', alignment: dot };
  return { phase: 'SLINGSHOT', alignment: dot };
}

/**
 * True when world point (x, y) lies inside a planet's night-side solar shadow
 * (eclipsed from the central star). Used by both the umbra renderer and Solar
 * Flare shelter checks so visuals and physics match 1:1.
 */
export function isInSolarShadow(x, y, planet, sun) {
  const px = planet.x - sun.x;
  const py = planet.y - sun.y;
  const pDist = Math.hypot(px, py) || 1;
  const ux = px / pDist;
  const uy = py / pDist;

  // Vector from planet center to test point
  const rx = x - planet.x;
  const ry = y - planet.y;
  const along = rx * ux + ry * uy; // > 0 means behind the planet away from sun
  if (along < -planet.baseR * 0.08) return false;
  const perp = Math.abs(rx * -uy + ry * ux);
  const coneRadius = planet.baseR * (1.02 + Math.max(0, along) * 0.0005);
  return perp <= coneRadius;
}

/** Create the central sun body (gm is populated by createSolarSystem). */
export function createSun() {
  return { x: WORLD_W / 2, y: WORLD_H / 2, r: SUN_RADIUS, gm: 0 };
}

/** Build a pure planet data object with deterministic terrain and surface features. */
export function createPlanet(cfg, seed, periodScale = 1.0) {
  const rng = mulberry32((seed >>> 0) ^ Math.imul(cfg.id + 1, 0x9e3779b9));
  const { lut, maxR } = makeTerrain(rng, cfg.baseR, TERRAIN_ROUGHNESS);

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

  // Rich procedural craters for pre-baked surface textures.
  const craters = [];
  for (let i = 0; i < 9; i++) {
    const a = rng() * Math.PI * 2;
    const d = (0.15 + rng() * 0.55) * cfg.baseR;
    craters.push({
      x: Math.cos(a) * d,
      y: Math.sin(a) * d,
      r: cfg.baseR * (0.08 + rng() * 0.14),
    });
  }

  const effectivePeriod = cfg.period * periodScale;
  const effectiveSpin = cfg.spin / periodScale;

  return {
    ...cfg,
    period: effectivePeriod,
    spin: effectiveSpin,
    w: (Math.PI * 2) / effectivePeriod, // orbital angular rate
    gm: GRAV * cfg.baseR * cfg.baseR,
    lut,
    maxR,
    blotches,
    craters,
    impactCraters: [], // dynamic craters carved during match
    dirtyTexture: true,
    x: 0,
    y: 0,
    rot: 0, // populated by updateBodies()
  };
}

/** Build the complete heliocentric system for a given seed + optional map/mutator. */
export function createSolarSystem(
  seed = 0,
  planetConfigs = DEFAULT_PLANET_CONFIGS,
  options = {},
) {
  const normalizedSeed = seed >>> 0;
  const mapId = options.mapId && ARENA_MAPS[options.mapId] ? options.mapId : 'kepler';
  const mutatorId = options.mutatorId || 'none';
  const map = ARENA_MAPS[mapId];

  const periodScale = (map.periodScale || 1.0) * (mutatorId === 'overdrive' ? 0.52 : 1.0);
  const sun = createSun();
  const planets = planetConfigs.map((cfg) => createPlanet(cfg, normalizedSeed, periodScale));
  const maxPlanetGm = Math.max(...planets.map((p) => p.gm));

  let sunRadius = map.sunRadius ?? SUN_RADIUS;
  let grazeFactor = map.grazeFactor ?? GRAZE_FACTOR;
  let sunGmMult = map.sunGmMult ?? 2.5;
  if (mutatorId === 'micro-sun') {
    sunRadius = Math.min(sunRadius, 32);
    grazeFactor = Math.min(Math.max(grazeFactor, 2.75), 2.75);
    sunGmMult *= 1.55;
  }

  sun.r = sunRadius;
  sun.gm = sunGmMult * maxPlanetGm;
  const grazeR = sun.r * grazeFactor;

  const moons = (map.moons || []).map((m) => {
    const host = planets[m.planetIdx];
    return {
      ...m,
      Rx: host.Rx,
      Ry: host.Ry,
      w: host.w,
      phi: host.phi + m.phiOffset,
      gm: host.gm * m.gmScale,
      x: 0,
      y: 0,
    };
  });

  return {
    seed: normalizedSeed,
    mapId,
    mutatorId,
    isBinary: !!map.binary,
    isBlackHole: !!map.isBlackHole,
    binaryOrbitR: map.binaryOrbitR || 0,
    binaryW: map.binary ? (Math.PI * 2) / map.binaryPeriod : 0,
    grazeMult: map.grazeMult || 2,
    sun,
    grazeR,
    planets,
    moons,
  };
}

/**
 * Resolve star body position(s) at time t.
 * For standard single-star maps this returns `[system.sun]` directly.
 */
export function sunBodiesAt(system, t) {
  const { sun, isBinary, binaryOrbitR, binaryW } = system;
  if (!isBinary) return [sun];
  const a = binaryW * t;
  const ox = Math.cos(a) * binaryOrbitR;
  const oy = Math.sin(a) * binaryOrbitR;
  const halfGm = sun.gm * 0.52;
  return [
    { x: sun.x + ox, y: sun.y + oy, r: sun.r, gm: halfGm },
    { x: sun.x - ox, y: sun.y - oy, r: sun.r, gm: halfGm },
  ];
}

/** Closed-form planet or moon center at time t. */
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
 * Gravitational acceleration at (x, y) at time t from star(s), planets, moons,
 * and active Singularity gravity wells.
 * Shared identically by live simulation and the time-true trajectory preview.
 */
export function gravityAt(system, x, y, t, wells = null, gravMult = 1) {
  const { sun, planets, moons } = system;
  let ax = 0;
  let ay = 0;

  // Star pull (single star fast-path keeps exact arithmetic parity).
  if (!system.isBinary) {
    const dx = sun.x - x;
    const dy = sun.y - y;
    const r2 = dx * dx + dy * dy + SOFTENING * SOFTENING;
    const invR = 1 / Math.sqrt(r2);
    const a = (sun.gm * gravMult) / r2;
    ax += a * dx * invR;
    ay += a * dy * invR;
  } else {
    const suns = sunBodiesAt(system, t);
    for (const s of suns) {
      const dx = s.x - x;
      const dy = s.y - y;
      const r2 = dx * dx + dy * dy + SOFTENING * SOFTENING;
      const invR = 1 / Math.sqrt(r2);
      const a = (s.gm * gravMult) / r2;
      ax += a * dx * invR;
      ay += a * dy * invR;
    }
  }

  for (const p of planets) {
    const c = planetPosAt(p, t, sun);
    const dx = c.x - x;
    const dy = c.y - y;
    const r2 = dx * dx + dy * dy + SOFTENING * SOFTENING;
    const invR = 1 / Math.sqrt(r2);
    const a = p.gm / r2;
    ax += a * dx * invR;
    ay += a * dy * invR;
  }

  if (moons && moons.length > 0) {
    for (const m of moons) {
      const c = planetPosAt(m, t, sun);
      const dx = c.x - x;
      const dy = c.y - y;
      const r2 = dx * dx + dy * dy + SOFTENING * SOFTENING;
      const invR = 1 / Math.sqrt(r2);
      const a = m.gm / r2;
      ax += a * dx * invR;
      ay += a * dy * invR;
    }
  }

  if (wells && wells.length > 0) {
    for (const w of wells) {
      const dx = w.x - x;
      const dy = w.y - y;
      const r2 = dx * dx + dy * dy + 900; // generous softening for smooth curve slingshots
      const invR = 1 / Math.sqrt(r2);
      const a = w.gm / r2;
      ax += a * dx * invR;
      ay += a * dy * invR;
    }
  }

  return { ax, ay };
}

/** Check whether a turret holds a given upgrade card. */
export function hasCard(turret, cardId) {
  return Array.isArray(turret?.cards) && turret.cards.includes(cardId);
}

/** Create a newly fired projectile inheriting its planet's orbital velocity. */
export function createProjectile(turret, system, simTime, weaponId = 0, options = {}) {
  const { sun, grazeR } = system;
  const weapon = WEAPONS[weaponId] || WEAPONS[0];
  const dir = turret.aim;
  const speedBoost = hasCard(turret, 'velocity') ? 1.22 : 1.0;
  const baseSpeed = MIN_SPEED + turret.power * (MAX_SPEED - MIN_SPEED);
  const speed = baseSpeed * (weapon.speedScale ?? 1) * speedBoost;
  const sx = turret.x + Math.cos(dir) * BARREL_LEN;
  const sy = turret.y + Math.sin(dir) * BARREL_LEN;
  const pv = planetVelAt(turret.planet, simTime);
  const vx = Math.cos(dir) * speed + pv.vx;
  const vy = Math.sin(dir) * speed + pv.vy;
  const baseBounces = system.mutatorId === 'ricochet' ? 1 : 0;
  const cardBounces = hasCard(turret, 'ricochet') ? 1 : 0;

  return {
    id: options.id || 0,
    x: sx,
    y: sy,
    vx,
    vy,
    owner: turret.id,
    weapon: weapon.id,
    age: 0,
    life: PROJ_LIFETIME,
    muzzle: Math.hypot(vx, vy),
    splitDone: false,
    abilityUsed: false,
    isChild: false,
    bounced: false,
    bouncesLeft: baseBounces + cardBounces,
    hasSeeker: hasCard(turret, 'seeker'),
    hasCraterCard: hasCard(turret, 'crater'),
    orbitAnglePrev: Math.atan2(sy - sun.y, sx - sun.x),
    orbitSweep: 0,
    orbitTier: 0, // 0 = direct, 1 = >=180deg slingshot, 2 = >=360deg full Kepler orbit!
    // Initialized from actual spawn position and entry-gated so a shot must
    // cross INTO the graze ring during flight before its exit earns bonus.
    inGraze: (sx - sun.x) ** 2 + (sy - sun.y) ** 2 < grazeR * grazeR,
    enteredGraze: false,
    boosted: false,
    trail: [],
  };
}

/** Split a Cluster projectile into 3 diverging comets. */
export function splitClusterProjectile(p, nextIdFn) {
  const w = WEAPONS[1];
  const speed = Math.hypot(p.vx, p.vy);
  const baseAngle = Math.atan2(p.vy, p.vx);
  const children = [];
  const offsets = [-w.splitSpread, 0, w.splitSpread];
  for (const off of offsets) {
    const a = baseAngle + off;
    const boostSpeed = off === 0 ? speed * 1.04 : speed * 0.98;
    children.push({
      id: nextIdFn ? nextIdFn() : 0,
      x: p.x + Math.cos(a) * 6,
      y: p.y + Math.sin(a) * 6,
      vx: Math.cos(a) * boostSpeed,
      vy: Math.sin(a) * boostSpeed,
      owner: p.owner,
      weapon: 1,
      age: p.age,
      life: Math.min(p.life, 6.5),
      muzzle: boostSpeed,
      splitDone: true,
      abilityUsed: true,
      isChild: true,
      bounced: p.bounced,
      bouncesLeft: p.bouncesLeft || 0,
      hasSeeker: p.hasSeeker,
      hasCraterCard: p.hasCraterCard,
      orbitAnglePrev: p.orbitAnglePrev,
      orbitSweep: p.orbitSweep || 0,
      orbitTier: p.orbitTier || 0,
      inGraze: p.inGraze,
      enteredGraze: p.enteredGraze,
      boosted: p.boosted,
      trail: [{ x: p.x, y: p.y }],
    });
  }
  return children;
}

/** Advance a single projectile by one fixed timestep dt at simulation time t. */
export function integrateProjectile(p, system, dt, t, wells = null, gravMult = 1, turrets = null) {
  const { sun, grazeR } = system;
  const g = gravityAt(system, p.x, p.y, t, wells, gravMult);
  p.vx += g.ax * dt;
  p.vy += g.ay * dt;

  // Magnetic Warhead upgrade: gentle terminal homing within 135px of enemy.
  if (p.hasSeeker && turrets) {
    for (const tu of turrets) {
      if (tu.id === p.owner) continue;
      const dx = tu.x - p.x;
      const dy = tu.y - p.y;
      const d = Math.hypot(dx, dy);
      if (d > 10 && d < 135) {
        const pull = 360 * (1 - d / 135);
        p.vx += (dx / d) * pull * dt;
        p.vy += (dy / d) * pull * dt;
      }
    }
  }

  p.x += p.vx * dt;
  p.y += p.vy * dt;
  p.life -= dt;
  p.age = (p.age || 0) + dt;

  // Optional arena border ricochet (mutator or card).
  if (p.bouncesLeft > 0) {
    let bounced = false;
    if (p.x < PROJ_R && p.vx < 0) { p.x = PROJ_R; p.vx = -p.vx * 0.92; bounced = true; }
    else if (p.x > WORLD_W - PROJ_R && p.vx > 0) { p.x = WORLD_W - PROJ_R; p.vx = -p.vx * 0.92; bounced = true; }
    if (p.y < PROJ_R && p.vy < 0) { p.y = PROJ_R; p.vy = -p.vy * 0.92; bounced = true; }
    else if (p.y > WORLD_H - PROJ_R && p.vy > 0) { p.y = WORLD_H - PROJ_R; p.vy = -p.vy * 0.92; bounced = true; }
    if (bounced) {
      p.bouncesLeft--;
      p.bounced = true;
    }
  }

  // Sun-graze bounty (entry-gated).
  const dxs = p.x - sun.x;
  const dys = p.y - sun.y;
  const insideGraze = dxs * dxs + dys * dys < grazeR * grazeR;
  if (!p.inGraze && insideGraze) p.enteredGraze = true;
  const justBoosted = p.inGraze && !insideGraze && p.enteredGraze && !p.boosted;
  if (justBoosted) p.boosted = true;
  p.inGraze = insideGraze;

  // Cumulative heliocentric orbital sweep (tracks 180° slingshots & 360° full orbits!)
  const curAng = Math.atan2(dys, dxs);
  if (Number.isFinite(p.orbitAnglePrev)) {
    const delta = Math.atan2(Math.sin(curAng - p.orbitAnglePrev), Math.cos(curAng - p.orbitAnglePrev));
    p.orbitSweep = (p.orbitSweep || 0) + delta;
  }
  p.orbitAnglePrev = curAng;
  const absSweep = Math.abs(p.orbitSweep || 0);
  p.justOrbitTier = 0;
  if ((p.orbitTier || 0) < 2 && absSweep >= Math.PI * 1.92) {
    p.orbitTier = 2;
    p.justOrbitTier = 2;
  } else if ((p.orbitTier || 0) < 1 && absSweep >= Math.PI * 0.95) {
    p.orbitTier = 1;
    p.justOrbitTier = 1;
  }

  p.trail.push({ x: p.x, y: p.y });
  if (p.trail.length > TRAIL_MAX) p.trail.shift();

  return justBoosted;
}

/** Find which planet a world coordinate impacts at time t (for crater carving / debris). */
export function findImpactedPlanet(x, y, system, t, pad = PROJ_R) {
  const { sun, planets } = system;
  for (const pl of planets) {
    if (hitsPlanet(pl, x, y, t, pad, sun)) return pl;
  }
  return null;
}

/** Returns 'alive' or an outcome object describing why the projectile ended. */
export function classifyProjectile(p, system, turrets, t) {
  const { sun, planets, moons } = system;
  if (p.life <= 0) return { reason: 'fizzle' };
  if (
    p.x < -OOB_MARGIN ||
    p.x > WORLD_W + OOB_MARGIN ||
    p.y < -OOB_MARGIN ||
    p.y > WORLD_H + OOB_MARGIN
  ) {
    return { reason: 'oob' };
  }

  if (!system.isBinary) {
    const dx = sun.x - p.x;
    const dy = sun.y - p.y;
    if (dx * dx + dy * dy <= (sun.r + PROJ_R) * (sun.r + PROJ_R)) {
      return { reason: 'sun' };
    }
  } else {
    for (const s of sunBodiesAt(system, t)) {
      const dx = s.x - p.x;
      const dy = s.y - p.y;
      if (dx * dx + dy * dy <= (s.r + PROJ_R) * (s.r + PROJ_R)) {
        return { reason: 'sun' };
      }
    }
  }

  for (const pl of planets) {
    if (hitsPlanet(pl, p.x, p.y, t, PROJ_R, sun)) {
      return { reason: 'planet' };
    }
  }

  if (moons && moons.length > 0) {
    for (const m of moons) {
      const mc = planetPosAt(m, t, sun);
      const dx = mc.x - p.x;
      const dy = mc.y - p.y;
      if (dx * dx + dy * dy <= (m.r + PROJ_R) * (m.r + PROJ_R)) {
        return { reason: 'moon', moon: m };
      }
    }
  }

  for (const turret of turrets) {
    if (turret.id === p.owner) continue;
    const hitR = turret.shieldTimer > 0 ? TURRET_HIT_R + 18 : TURRET_HIT_R;
    const dx = turret.x - p.x;
    const dy = turret.y - p.y;
    if (dx * dx + dy * dy <= (hitR + PROJ_R) * (hitR + PROJ_R)) {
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
  wells = null,
  weaponId = 0,
  gravMult = 1,
) {
  const { sun, planets, moons, grazeR } = system;
  const weapon = WEAPONS[weaponId] || WEAPONS[0];
  const dir = turret.aim;
  const speedBoost = hasCard(turret, 'velocity') ? 1.22 : 1.0;
  const speed = (MIN_SPEED + turret.power * (MAX_SPEED - MIN_SPEED)) * (weapon.speedScale ?? 1) * speedBoost;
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
  let bouncesLeft = (system.mutatorId === 'ricochet' ? 1 : 0) + (hasCard(turret, 'ricochet') ? 1 : 0);
  let closestEnemyDist = Infinity;
  let closestEnemyTime = 0;
  let prevAng = Math.atan2(y - sun.y, x - sun.x);
  let orbitSweep = 0;
  let orbitTier = 0;
  const points = [];

  for (let i = 0; i < steps; i++) {
    const tf = simTime + (i + 1) * DT;
    const g = gravityAt(system, x, y, tf, wells, gravMult);
    vx += g.ax * DT;
    vy += g.ay * DT;
    x += vx * DT;
    y += vy * DT;
    stepsSimulated = i + 1;

    if (bouncesLeft > 0) {
      let bounced = false;
      if (x < PROJ_R && vx < 0) { x = PROJ_R; vx = -vx * 0.92; bounced = true; }
      else if (x > WORLD_W - PROJ_R && vx > 0) { x = WORLD_W - PROJ_R; vx = -vx * 0.92; bounced = true; }
      if (y < PROJ_R && vy < 0) { y = PROJ_R; vy = -vy * 0.92; bounced = true; }
      else if (y > WORLD_H - PROJ_R && vy > 0) { y = WORLD_H - PROJ_R; vy = -vy * 0.92; bounced = true; }
      if (bounced) bouncesLeft--;
    }

    // Dies in star?
    const dxs = x - sun.x;
    const dys = y - sun.y;
    const ds2 = dxs * dxs + dys * dys;
    if (!system.isBinary) {
      if (ds2 <= (sun.r + PROJ_R) * (sun.r + PROJ_R)) {
        endReason = 'sun';
        break;
      }
    } else {
      let hitStar = false;
      for (const s of sunBodiesAt(system, tf)) {
        const sdx = s.x - x;
        const sdy = s.y - y;
        if (sdx * sdx + sdy * sdy <= (s.r + PROJ_R) * (s.r + PROJ_R)) {
          hitStar = true;
          break;
        }
      }
      if (hitStar) {
        endReason = 'sun';
        break;
      }
    }

    // Entry-gated graze bookkeeping.
    const ig = ds2 < grazeR * grazeR;
    if (!inGraze && ig) enteredGraze = true;
    if (inGraze && !ig && enteredGraze) boosted = true;
    inGraze = ig;

    const curAng = Math.atan2(dys, dxs);
    orbitSweep += Math.atan2(Math.sin(curAng - prevAng), Math.cos(curAng - prevAng));
    prevAng = curAng;
    const absSweep = Math.abs(orbitSweep);
    if (absSweep >= Math.PI * 1.92) orbitTier = 2;
    else if (absSweep >= Math.PI * 0.95) orbitTier = Math.max(orbitTier, 1);

    // Ends on enemy turret at its future position.
    if (enemy) {
      const ep = turretPosAt(enemy, tf, sun);
      const ex = ep.x - x;
      const ey = ep.y - y;
      const dist = Math.hypot(ex, ey);
      if (dist < closestEnemyDist) {
        closestEnemyDist = dist;
        closestEnemyTime = (i + 1) * DT;
      }
      if (dist <= TURRET_HIT_R + PROJ_R) {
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
    if (!blocked && moons && moons.length > 0) {
      for (const m of moons) {
        const mc = planetPosAt(m, tf, sun);
        const mdx = mc.x - x;
        const mdy = mc.y - y;
        if (mdx * mdx + mdy * mdy <= (m.r + PROJ_R) * (m.r + PROJ_R)) {
          blocked = true;
          break;
        }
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
      points.push({ step: i, x, y, boosted, orbitTier });
    }
  }

  return {
    points,
    endReason,
    stepsSimulated,
    finalPos: { x, y },
    boosted,
    orbitTier,
    closestEnemyDist,
    closestEnemyTime,
  };
}
