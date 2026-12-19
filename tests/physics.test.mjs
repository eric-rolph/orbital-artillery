import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BARREL_LEN,
  DT,
  GRAZE_FACTOR,
  LUT_N,
  MAX_SPEED,
  MIN_SPEED,
  OOB_MARGIN,
  PREVIEW_STEPS,
  PREVIEW_STRIDE,
  PROJ_LIFETIME,
  PROJ_R,
  SUN_RADIUS,
  TRAIL_MAX,
  TURRET_HIT_R,
  WORLD_H,
  WORLD_W,
  carveCrater,
  classifyProjectile,
  computeOrbitalPhase,
  computeTrajectoryPreview,
  createProjectile,
  createSolarSystem,
  gravityAt,
  hitsPlanet,
  integrateProjectile,
  isInSolarShadow,
  lutRadius,
  makeTerrain,
  mulberry32,
  planetPosAt,
  planetVelAt,
  splitClusterProjectile,
  sunBodiesAt,
  turretPosAt,
  verifyOrbitClearance,
} from '../public/screen/physics.js';
import { createGameState, fireTurret, stepWorld, updateBodies } from '../public/screen/state.js';

describe('PRNG & procedural terrain generation', () => {
  it('mulberry32 is deterministic for a given seed and stays in [0, 1)', () => {
    const a = mulberry32(0x1234abcd);
    const b = mulberry32(0x1234abcd);
    const c = mulberry32(0x99990001);

    const seqA = Array.from({ length: 20 }, () => a());
    const seqB = Array.from({ length: 20 }, () => b());
    const seqC = Array.from({ length: 20 }, () => c());

    assert.deepEqual(seqA, seqB);
    assert.notDeepEqual(seqA, seqC);
    for (const v of seqA) {
      assert.ok(v >= 0 && v < 1, `expected [0, 1), got ${v}`);
    }
  });

  it('makeTerrain builds a 128-entry radial LUT with exact maxR and wrap-around lookup', () => {
    const { lut, maxR } = makeTerrain(mulberry32(42), 70, 0.10);
    assert.equal(lut.length, LUT_N);

    let computedMax = 0;
    for (let i = 0; i < LUT_N; i++) {
      assert.ok(Number.isFinite(lut[i]));
      assert.ok(lut[i] > 50 && lut[i] < 95, `unexpected radius ${lut[i]}`);
      if (lut[i] > computedMax) computedMax = lut[i];
    }
    assert.equal(Math.fround(maxR), computedMax);

    const planet = { lut };
    assert.equal(lutRadius(planet, 0), lut[0]);
    assert.equal(lutRadius(planet, Math.PI * 2), lut[0]);
    assert.equal(lutRadius(planet, -Math.PI * 2), lut[0]);
    assert.equal(lutRadius(planet, -Math.PI / 2), lutRadius(planet, (3 * Math.PI) / 2));
  });
});

describe('Solar system layout & orbit clearance invariants', () => {
  it('createSolarSystem builds reproducible worlds with calibrated sun GM and graze ring', () => {
    const s1 = createSolarSystem(2026);
    const s2 = createSolarSystem(2026);
    const s3 = createSolarSystem(2027);

    assert.equal(s1.planets.length, 2);
    assert.equal(s1.sun.x, WORLD_W / 2);
    assert.equal(s1.sun.y, WORLD_H / 2);
    assert.equal(s1.sun.r, SUN_RADIUS);
    assert.equal(s1.grazeR, SUN_RADIUS * GRAZE_FACTOR);
    assert.equal(s1.sun.gm, 2.5 * Math.max(...s1.planets.map((p) => p.gm)));
    assert.deepEqual(Array.from(s1.planets[0].lut), Array.from(s2.planets[0].lut));
    assert.notDeepEqual(Array.from(s1.planets[0].lut), Array.from(s3.planets[0].lut));
    for (const pl of s1.planets) {
      assert.equal(pl.blotches.length, 5);
    }
  });

  it('default planet orbits clear each other and the sun graze ring across many seeds', () => {
    for (let seed = 0; seed < 30; seed++) {
      const sys = createSolarSystem(seed * 7919 + 13);
      const report = verifyOrbitClearance(sys);
      assert.equal(report.ok, true, `seed ${seed} failed: ${report.warnings.join('; ')}`);
      assert.ok(report.minPlanetGap >= report.requiredPlanetGap);
      for (const gc of report.grazeClearances) {
        assert.ok(gc.closest > gc.minAllowed);
      }
    }
  });

  it('verifyOrbitClearance detects overlapping orbits and graze-ring violations', () => {
    const badSystem = createSolarSystem(7, [
      { id: 0, baseR: 66, Rx: 130, Ry: 130, period: 60, phi: 0, spin: 0.1, color: '#fff', glow: '#fff' },
      { id: 1, baseR: 72, Rx: 150, Ry: 150, period: 90, phi: Math.PI, spin: -0.1, color: '#fff', glow: '#fff' },
    ]);
    const report = verifyOrbitClearance(badSystem);
    assert.equal(report.ok, false);
    assert.ok(report.warnings.some((w) => w.includes('Orbit clearance violated')));
    assert.ok(report.warnings.some((w) => w.includes('Graze-ring clearance violated')));
  });
});

describe('Orbital kinematics, gravity field & collisions', () => {
  it('planetPosAt traces closed-form ellipses and planetVelAt matches its derivative', () => {
    const sys = createSolarSystem(101);
    const pl = sys.planets[0];

    const p0 = planetPosAt(pl, 0, sys.sun);
    assert.ok(Math.abs(p0.x - (sys.sun.x + pl.Rx)) < 1e-9);
    assert.ok(Math.abs(p0.y - sys.sun.y) < 1e-9);

    // Full period returns to starting coordinates.
    const pFull = planetPosAt(pl, pl.period, sys.sun);
    assert.ok(Math.abs(pFull.x - p0.x) < 1e-9);
    assert.ok(Math.abs(pFull.y - p0.y) < 1e-9);

    // Central difference derivative matches analytic planetVelAt.
    const t = 17.3;
    const h = 1e-5;
    const before = planetPosAt(pl, t - h, sys.sun);
    const after = planetPosAt(pl, t + h, sys.sun);
    const vel = planetVelAt(pl, t);
    assert.ok(Math.abs(vel.vx - (after.x - before.x) / (2 * h)) < 1e-5);
    assert.ok(Math.abs(vel.vy - (after.y - before.y) / (2 * h)) < 1e-5);
  });

  it('turretPosAt moves with planet orbit and spin', () => {
    const state = createGameState({ seed: 55 });
    const t1 = state.turrets[0];
    const pos0 = turretPosAt(t1, 0, state.sun);
    const posLater = turretPosAt(t1, 10, state.sun);

    const d0 = Math.hypot(pos0.x - state.planets[0].x, pos0.y - state.planets[0].y);
    assert.ok(Math.abs(d0 - t1.anchorR) < 1e-9);
    assert.notEqual(pos0.x, posLater.x);
    assert.notEqual(pos0.y, posLater.y);
  });

  it('gravityAt pulls toward bodies, weakens with distance, and stays finite at core', () => {
    const sys = createSolarSystem(77);
    // Point to the right of the sun (far from both planets at t=0: p0 at +280, p1 at -470)
    const gNear = gravityAt(sys, sys.sun.x + 120, sys.sun.y, 0);
    const gFar = gravityAt(sys, sys.sun.x + 700, sys.sun.y, 0);
    // At +120, sun is to the left (dominant pull -x), p0 is at +280 (+x weaker)
    assert.ok(gNear.ax < 0, `expected pull toward sun (-x), got ${gNear.ax}`);
    assert.ok(gFar.ax < 0);
    assert.ok(Math.abs(gNear.ax) > Math.abs(gFar.ax));

    // At the exact sun core, softening prevents NaN/Infinity.
    const gCore = gravityAt(sys, sys.sun.x, sys.sun.y, 0);
    assert.ok(Number.isFinite(gCore.ax) && Number.isFinite(gCore.ay));
  });

  it('hitsPlanet checks broad-phase, padded terrain radius, and spin angle', () => {
    const sys = createSolarSystem(33);
    const pl = sys.planets[0];
    const t = 12.5;
    const c = planetPosAt(pl, t, sys.sun);

    assert.equal(hitsPlanet(pl, c.x, c.y, t, 0, sys.sun), true);
    assert.equal(hitsPlanet(pl, c.x + pl.maxR + 50, c.y, t, PROJ_R, sys.sun), false);

    // Right at surface angle local=0 (world angle = pl.spin * t):
    const worldAngle = pl.spin * t;
    const surfR = lutRadius(pl, 0);
    const insideX = c.x + Math.cos(worldAngle) * (surfR + PROJ_R - 0.5);
    const insideY = c.y + Math.sin(worldAngle) * (surfR + PROJ_R - 0.5);
    const outsideX = c.x + Math.cos(worldAngle) * (surfR + PROJ_R + 0.5);
    const outsideY = c.y + Math.sin(worldAngle) * (surfR + PROJ_R + 0.5);

    assert.equal(hitsPlanet(pl, insideX, insideY, t, PROJ_R, sys.sun), true);
    assert.equal(hitsPlanet(pl, outsideX, outsideY, t, PROJ_R, sys.sun), false);
  });
});

describe('Projectile integration, sun-graze bounty & classification', () => {
  it('createProjectile applies muzzle speed scaling and inherits planet velocity', () => {
    const state = createGameState({ seed: 9 });
    const t1 = state.turrets[0];
    t1.aim = 0;
    t1.power = 0;
    const pv = planetVelAt(t1.planet, state.simTime);

    const pMin = createProjectile(t1, state.system, state.simTime);
    assert.ok(Math.abs(pMin.x - (t1.x + BARREL_LEN)) < 1e-9);
    assert.ok(Math.abs(pMin.y - t1.y) < 1e-9);
    assert.ok(Math.abs(pMin.vx - (MIN_SPEED + pv.vx)) < 1e-9);
    assert.ok(Math.abs(pMin.vy - pv.vy) < 1e-9);
    assert.equal(pMin.life, PROJ_LIFETIME);

    t1.power = 1;
    const pMax = createProjectile(t1, state.system, state.simTime);
    assert.ok(Math.abs(pMax.vx - (MAX_SPEED + pv.vx)) < 1e-9);
  });

  it('integrateProjectile is deterministic and caps trail length at TRAIL_MAX', () => {
    const s1 = createGameState({ seed: 1234 });
    const s2 = createGameState({ seed: 1234 });
    const p1 = createProjectile(s1.turrets[0], s1.system, 0);
    const p2 = createProjectile(s2.turrets[0], s2.system, 0);

    for (let i = 1; i <= 60; i++) {
      integrateProjectile(p1, s1.system, DT, i * DT);
      integrateProjectile(p2, s2.system, DT, i * DT);
    }

    assert.equal(p1.x, p2.x);
    assert.equal(p1.y, p2.y);
    assert.equal(p1.vx, p2.vx);
    assert.equal(p1.vy, p2.vy);
    assert.equal(p1.trail.length, TRAIL_MAX);
  });

  it('sun-graze bounty requires entering AND exiting the graze ring in flight', () => {
    const sys = createSolarSystem(44);
    const { sun, grazeR } = sys;

    // Case 1: starts outside, crosses inside, then exits -> boosted = true
    const p = {
      x: sun.x - grazeR - 5,
      y: sun.y + grazeR - 8,
      vx: 900,
      vy: 0,
      owner: 1,
      life: 10,
      muzzle: 900,
      inGraze: false,
      enteredGraze: false,
      boosted: false,
      trail: [],
    };
    let sawInside = false;
    for (let i = 1; i <= 80; i++) {
      integrateProjectile(p, sys, DT, i * DT);
      if (p.inGraze) sawInside = true;
      if (p.boosted) break;
    }
    assert.equal(sawInside, true);
    assert.equal(p.boosted, true);

    // Case 2: spawned ALREADY inside graze ring and flies out -> must NOT boost (entry-gated!)
    const exploitProj = {
      x: sun.x + grazeR - 2,
      y: sun.y,
      vx: 1500,
      vy: 0,
      owner: 1,
      life: 10,
      muzzle: 1500,
      inGraze: true,
      enteredGraze: false,
      boosted: false,
      trail: [],
    };
    for (let i = 1; i <= 20; i++) {
      integrateProjectile(exploitProj, sys, DT, i * DT);
    }
    assert.equal(exploitProj.inGraze, false);
    assert.equal(exploitProj.enteredGraze, false);
    assert.equal(exploitProj.boosted, false);
  });

  it('classifyProjectile handles fizzle, oob, sun, planet, enemy turret, self-ignore, and alive', () => {
    const state = createGameState({ seed: 88 });
    updateBodies(state);
    const { system, turrets, sun, planets } = state;

    const base = { x: 100, y: 100, vx: 0, vy: 0, owner: 1, life: 5 };
    assert.equal(classifyProjectile(base, system, turrets, 0), 'alive');

    assert.deepEqual(
      classifyProjectile({ ...base, life: 0 }, system, turrets, 0),
      { reason: 'fizzle' },
    );
    assert.deepEqual(
      classifyProjectile({ ...base, x: -OOB_MARGIN - 1 }, system, turrets, 0),
      { reason: 'oob' },
    );
    assert.deepEqual(
      classifyProjectile({ ...base, x: WORLD_W + OOB_MARGIN + 1 }, system, turrets, 0),
      { reason: 'oob' },
    );
    assert.deepEqual(
      classifyProjectile({ ...base, y: WORLD_H + OOB_MARGIN + 1 }, system, turrets, 0),
      { reason: 'oob' },
    );
    assert.deepEqual(
      classifyProjectile({ ...base, x: sun.x + sun.r + PROJ_R - 0.1, y: sun.y }, system, turrets, 0),
      { reason: 'sun' },
    );
    assert.deepEqual(
      classifyProjectile({ ...base, x: planets[0].x, y: planets[0].y }, system, turrets, 0),
      { reason: 'planet' },
    );

    // Own turret does NOT self-score (place safely outside planet surface along outward normal)
    const t1 = turrets[0];
    const outAngle = t1.anchorAngle + t1.planet.rot;
    const ownHitPos = {
      ...base,
      owner: 1,
      x: t1.x + Math.cos(outAngle) * (TURRET_HIT_R - 2),
      y: t1.y + Math.sin(outAngle) * (TURRET_HIT_R - 2),
    };
    assert.equal(classifyProjectile(ownHitPos, system, turrets, 0), 'alive');

    // Enemy turret DOES score
    const t2 = turrets[1];
    const enemyOut = t2.anchorAngle + t2.planet.rot;
    const enemyHitPos = {
      ...base,
      owner: 1,
      x: t2.x + Math.cos(enemyOut) * (TURRET_HIT_R - 2),
      y: t2.y + Math.sin(enemyOut) * (TURRET_HIT_R - 2),
    };
    const outcome = classifyProjectile(enemyHitPos, system, turrets, 0);
    assert.equal(outcome.reason, 'turret');
    assert.equal(outcome.hitTurret, t2);
  });
});

describe('Time-true trajectory preview parity', () => {
  it('matches live stepWorld projectile integration step-for-step', () => {
    const state = createGameState({ seed: 202604 });
    state.phase = 'playing';
    const shooter = state.turrets[0];
    const enemy = state.turrets[1];
    // Aim safely outward into open space so the shot flies all 200 steps.
    shooter.aim = -Math.PI * 0.45;
    shooter.power = 0.72;

    const preview = computeTrajectoryPreview(
      shooter,
      enemy,
      state.system,
      state.simTime,
      PREVIEW_STEPS,
      PREVIEW_STRIDE,
    );
    assert.ok(preview.points.length > 10);

    const proj = fireTurret(state, shooter);
    assert.ok(proj);

    const pointByStep = new Map(preview.points.map((pt) => [pt.step, pt]));
    for (let i = 0; i < preview.stepsSimulated; i++) {
      stepWorld(state, DT);
      const expected = pointByStep.get(i);
      if (expected) {
        assert.equal(state.projectiles.length, 1);
        assert.ok(
          Math.abs(state.projectiles[0].x - expected.x) < 1e-9,
          `step ${i} x mismatch: ${state.projectiles[0].x} vs ${expected.x}`,
        );
        assert.ok(
          Math.abs(state.projectiles[0].y - expected.y) < 1e-9,
          `step ${i} y mismatch: ${state.projectiles[0].y} vs ${expected.y}`,
        );
        assert.equal(state.projectiles[0].boosted, expected.boosted);
      }
    }
  });

  it('terminates with endReason="sun" when aimed directly into the sun', () => {
    const state = createGameState({ seed: 505 });
    const shooter = state.turrets[0];
    const enemy = state.turrets[1];
    shooter.aim = Math.atan2(state.sun.y - shooter.y, state.sun.x - shooter.x);
    shooter.power = 1;

    const preview = computeTrajectoryPreview(shooter, enemy, state.system, state.simTime);
    assert.equal(preview.endReason, 'sun');
    assert.ok(preview.stepsSimulated < PREVIEW_STEPS);
  });

  it('terminates with endReason="planet" when aimed back into its own planet', () => {
    const state = createGameState({ seed: 505 });
    const shooter = state.turrets[0];
    const enemy = state.turrets[1];
    // Aim straight toward the center of the shooter's own planet
    shooter.aim = Math.atan2(shooter.planet.y - shooter.y, shooter.planet.x - shooter.x);
    shooter.power = 0.2;

    const preview = computeTrajectoryPreview(shooter, enemy, state.system, state.simTime);
    assert.equal(preview.endReason, 'planet');
  });
});

describe('Arena maps, crater carving, weapons & singularity wells', () => {
  it('supports binary, gauntlet, and abyss maps while satisfying orbit clearance', () => {
    for (const mapId of ['kepler', 'binary', 'gauntlet', 'abyss']) {
      const sys = createSolarSystem(1234, undefined, { mapId });
      const report = verifyOrbitClearance(sys);
      assert.equal(report.ok, true, `${mapId} clearance failed: ${report.warnings.join('; ')}`);
      if (mapId === 'binary') {
        const suns = sunBodiesAt(sys, 2.5);
        assert.equal(suns.length, 2);
      }
      if (mapId === 'gauntlet') {
        assert.equal(sys.moons.length, 3);
      }
      if (mapId === 'abyss') {
        assert.equal(sys.isBlackHole, true);
        assert.equal(sys.grazeMult, 3);
      }
    }
  });

  it('carveCrater deforms terrain LUT, flags dirtyTexture, and clamps minimum depth', () => {
    const sys = createSolarSystem(42);
    const pl = sys.planets[0];
    pl.dirtyTexture = false;
    const before = lutRadius(pl, 0);
    carveCrater(pl, 0, 32, 18);
    const after = lutRadius(pl, 0);
    assert.ok(after < before, `expected crater dip (${after} < ${before})`);
    assert.equal(pl.dirtyTexture, true);

    // Massive repeated craters cannot shrink below minimum core floor
    for (let k = 0; k < 20; k++) carveCrater(pl, 0, 36, 50);
    assert.ok(lutRadius(pl, 0) >= pl.baseR * 0.55);
  });

  it('splitClusterProjectile creates 3 diverging children preserving boosted status', () => {
    const sys = createSolarSystem(7);
    const parent = {
      x: 500, y: 400, vx: 300, vy: 0, owner: 1, weapon: 1, age: 0.6,
      life: 10, inGraze: false, enteredGraze: true, boosted: true, bouncesLeft: 1,
    };
    let seq = 100;
    const children = splitClusterProjectile(parent, () => seq++);
    assert.equal(children.length, 3);
    for (const c of children) {
      assert.equal(c.boosted, true);
      assert.equal(c.splitDone, true);
      assert.equal(c.isChild, true);
      assert.equal(c.bouncesLeft, 1);
    }
  });

  it('gravityAt includes temporary Singularity wells', () => {
    const sys = createSolarSystem(5);
    const gBase = gravityAt(sys, 1100, 300, 0, []);
    const gWell = gravityAt(sys, 1100, 300, 0, [{ x: 1100, y: 200, gm: 2900000 }]);
    assert.ok(gWell.ay < gBase.ay, 'expected upward pull toward well at y=200');
  });

  it('tracks orbital sweep tiers (180° slingshot & 360° Kepler orbit) and umbra solar shadows', () => {
    const sys = createSolarSystem(19);
    const { sun, planets } = sys;
    // Planet 0 starts at (sun.x + Rx, sun.y)
    const p0 = planets[0];
    p0.x = sun.x + p0.Rx;
    p0.y = sun.y;

    // Point on far night-side behind planet -> inside solar shadow cone!
    assert.equal(isInSolarShadow(p0.x + p0.baseR + 10, p0.y, p0, sun), true);
    // Point on sunlit face toward the sun -> NOT in shadow!
    assert.equal(isInSolarShadow(p0.x - p0.baseR, p0.y, p0, sun), false);

    // At t=0 planets are opposite (phi=0 and phi=PI) -> OPPOSITION
    assert.equal(computeOrbitalPhase(sys, 0).phase, 'OPPOSITION');

    // Simulate a circular orbiting projectile around the sun and verify orbitTier reaches 2!
    const orbitR = 140;
    const vCirc = Math.sqrt(sun.gm / orbitR);
    const proj = {
      x: sun.x + orbitR,
      y: sun.y,
      vx: 0,
      vy: vCirc,
      owner: 1,
      weapon: 0,
      age: 0,
      life: 20,
      inGraze: false,
      enteredGraze: false,
      boosted: false,
      orbitAnglePrev: 0,
      orbitSweep: 0,
      orbitTier: 0,
      trail: [],
    };
    const soloSun = { ...sys, planets: [], moons: [] };
    let sawTier1 = false;
    let sawTier2 = false;
    for (let i = 1; i <= 1600; i++) {
      integrateProjectile(proj, soloSun, DT, i * DT);
      if (proj.orbitTier === 1) sawTier1 = true;
      if (proj.orbitTier === 2) { sawTier2 = true; break; }
    }
    assert.equal(sawTier1, true);
    assert.equal(sawTier2, true);
  });
});
