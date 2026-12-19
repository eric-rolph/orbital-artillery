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
  SOFTENING,
  SUN_RADIUS,
  TRAIL_MAX,
  TURRET_HIT_R,
  WORLD_H,
  WORLD_W,
  barrelHitsPlanet,
  classifyProjectile,
  computeTrajectoryPreview,
  createProjectile,
  createSolarSystem,
  gravityAt,
  hitsPlanet,
  integrateProjectile,
  lutRadius,
  makeTerrain,
  mulberry32,
  planetPosAt,
  planetVelAt,
  segmentHitsPlanet,
  segmentIntersectsCircle,
  turretPosAt,
  verifyOrbitClearance,
} from '../public/screen/physics.js';
import { createGameState, createTurret, fireTurret, stepWorld, updateBodies } from '../public/screen/state.js';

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

  it('lutRadius interpolates smoothly between adjacent LUT samples and matches exact sample points', () => {
    const { lut } = makeTerrain(mulberry32(99), 68, 0.10);
    const planet = { lut };
    const stepAngle = (Math.PI * 2) / LUT_N;

    for (let i = 0; i < LUT_N; i++) {
      const th = i * stepAngle;
      assert.ok(
        Math.abs(lutRadius(planet, th) - lut[i]) < 1e-11,
        `sample ${i} mismatch: ${lutRadius(planet, th)} vs ${lut[i]}`,
      );

      const next = (i + 1) % LUT_N;
      for (const f of [0.25, 0.5, 0.75]) {
        const expected = lut[i] + (lut[next] - lut[i]) * f;
        const actual = lutRadius(planet, (i + f) * stepAngle);
        assert.ok(
          Math.abs(actual - expected) < 1e-11,
          `interp ${i}+${f} mismatch: ${actual} vs ${expected}`,
        );
      }
    }

    // Wrap-around midpoint between LUT_N - 1 and 0
    const wrapMid = lutRadius(planet, -0.5 * stepAngle);
    const expectedWrapMid = 0.5 * (lut[LUT_N - 1] + lut[0]);
    assert.ok(Math.abs(wrapMid - expectedWrapMid) < 1e-11);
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

  it('gravityAt is exact 1/r^2 outside body radii and applies SOFTENING only inside r < body.r', () => {
    const sys = createSolarSystem(77);
    const sunOnly = { sun: sys.sun, planets: [] };

    // Outside and on sun.r: exact GM / r^2 without softening bias
    for (const r of [sys.sun.r, sys.sun.r + 1, sys.sun.r + 80, sys.sun.r + 300]) {
      const g = gravityAt(sunOnly, sys.sun.x + r, sys.sun.y, 0);
      const expected = sys.sun.gm / (r * r);
      assert.ok(
        Math.abs(-g.ax - expected) < 1e-9,
        `outside sun r=${r}: got ${-g.ax}, expected ${expected}`,
      );
      assert.equal(g.ay, 0);
    }

    // Inside sun.r (0 < r < sun.r): softened by SOFTENING
    const rIn = sys.sun.r * 0.5;
    const gIn = gravityAt(sunOnly, sys.sun.x + rIn, sys.sun.y, 0);
    const r2Soft = rIn * rIn + SOFTENING * SOFTENING;
    const expectedSoft = (sys.sun.gm * rIn) / (r2Soft * Math.sqrt(r2Soft));
    assert.ok(Math.abs(-gIn.ax - expectedSoft) < 1e-9);
    assert.ok(-gIn.ax < sys.sun.gm / (rIn * rIn));

    // Exact center returns finite zero self-acceleration
    const gZero = gravityAt(sunOnly, sys.sun.x, sys.sun.y, 0);
    assert.equal(gZero.ax, 0);
    assert.equal(gZero.ay, 0);

    // Planet body radius: exact 1/r^2 outside baseR, softened inside baseR
    const pl = sys.planets[0];
    const planetOnly = { sun: { ...sys.sun, gm: 0 }, planets: [pl] };
    const pc = planetPosAt(pl, 0, sys.sun);
    const rpOut = pl.baseR + 5;
    const gpOut = gravityAt(planetOnly, pc.x + rpOut, pc.y, 0);
    assert.ok(Math.abs(-gpOut.ax - pl.gm / (rpOut * rpOut)) < 1e-9);

    const rpIn = pl.baseR * 0.5;
    const gpIn = gravityAt(planetOnly, pc.x + rpIn, pc.y, 0);
    const rp2Soft = rpIn * rpIn + SOFTENING * SOFTENING;
    const expectedPlanetSoft = (pl.gm * rpIn) / (rp2Soft * Math.sqrt(rp2Soft));
    assert.ok(Math.abs(-gpIn.ax - expectedPlanetSoft) < 1e-9);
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
  it('createProjectile applies muzzle speed scaling and inherits orbital + rotational surface velocity', () => {
    const state = createGameState({ seed: 9 });
    const t1 = state.turrets[0];
    t1.aim = 0;
    t1.power = 0;
    const pv = planetVelAt(t1.planet, state.simTime);
    const pc = planetPosAt(t1.planet, state.simTime, state.sun);
    const rx = t1.x - pc.x;
    const ry = t1.y - pc.y;
    const spinVx = -t1.planet.spin * ry;
    const spinVy = t1.planet.spin * rx;

    const pMin = createProjectile(t1, state.system, state.simTime);
    assert.ok(Math.abs(pMin.x - (t1.x + BARREL_LEN)) < 1e-9);
    assert.ok(Math.abs(pMin.y - t1.y) < 1e-9);
    assert.ok(Math.abs(pMin.vx - (MIN_SPEED + pv.vx + spinVx)) < 1e-9);
    assert.ok(Math.abs(pMin.vy - (pv.vy + spinVy)) < 1e-9);
    assert.equal(pMin.life, PROJ_LIFETIME);

    t1.power = 1;
    const pMax = createProjectile(t1, state.system, state.simTime);
    assert.ok(Math.abs(pMax.vx - (MAX_SPEED + pv.vx + spinVx)) < 1e-9);
    assert.ok(Math.abs(pMax.vy - (pv.vy + spinVy)) < 1e-9);
  });

  it('Velocity Verlet conserves orbital energy dramatically better than Euler', () => {
    const baseSys = createSolarSystem(12);
    const sunOnly = { sun: baseSys.sun, grazeR: baseSys.grazeR, planets: [] };
    const { sun } = sunOnly;

    // Eccentric orbit (e = 0.6) well outside sun.r so gravity is exact 1/r^2
    const rp = 120;
    const e = 0.6;
    const vp = Math.sqrt(((1 + e) * sun.gm) / rp);
    const energy = (p) => 0.5 * (p.vx * p.vx + p.vy * p.vy) - sun.gm / Math.hypot(p.x - sun.x, p.y - sun.y);

    const verletProj = {
      x: sun.x + rp,
      y: sun.y,
      vx: 0,
      vy: vp,
      owner: 1,
      life: 100,
      inGraze: false,
      enteredGraze: false,
      boosted: false,
      trail: [],
    };
    const eulerProj = { x: sun.x + rp, y: sun.y, vx: 0, vy: vp };

    const E0 = energy(verletProj);
    const a = rp / (1 - e);
    const orbitalPeriod = 2 * Math.PI * Math.sqrt((a * a * a) / sun.gm);
    const steps = Math.ceil((2 * orbitalPeriod) / DT);

    let maxVerletDrift = 0;
    let maxEulerDrift = 0;
    for (let i = 1; i <= steps; i++) {
      integrateProjectile(verletProj, sunOnly, DT, i * DT);
      maxVerletDrift = Math.max(maxVerletDrift, Math.abs((energy(verletProj) - E0) / E0));

      const g = gravityAt(sunOnly, eulerProj.x, eulerProj.y, i * DT);
      eulerProj.x += eulerProj.vx * DT;
      eulerProj.y += eulerProj.vy * DT;
      eulerProj.vx += g.ax * DT;
      eulerProj.vy += g.ay * DT;
      maxEulerDrift = Math.max(maxEulerDrift, Math.abs((energy(eulerProj) - E0) / E0));
    }

    assert.ok(maxVerletDrift < 1e-4, `Verlet drift too large: ${maxVerletDrift}`);
    assert.ok(
      maxVerletDrift * 100 < maxEulerDrift,
      `Expected Verlet (${maxVerletDrift}) << Euler (${maxEulerDrift})`,
    );

    // Also verify time-dependent Velocity Verlet evaluates g(x_n, t_n) and g(x_{n+1}, t_{n+1})
    // for an orbiting planet over a single step dt.
    const movingSys = createSolarSystem(5, [
      { id: 0, baseR: 60, Rx: 200, Ry: 150, period: 1.0, phi: 0.3, spin: 0, color: '#fff', glow: '#fff' },
    ]);
    movingSys.sun.gm = 0;
    const t0 = 0.25;
    const stepDt = 0.1;
    const t1 = t0 + stepDt;
    const mp = { x: 850, y: 400, vx: 120, vy: -80, owner: 1, life: 5, inGraze: false, enteredGraze: false, boosted: false, trail: [] };
    const g0 = gravityAt(movingSys, mp.x, mp.y, t0);
    const exX1 = mp.x + mp.vx * stepDt + 0.5 * g0.ax * stepDt * stepDt;
    const exY1 = mp.y + mp.vy * stepDt + 0.5 * g0.ay * stepDt * stepDt;
    const g1 = gravityAt(movingSys, exX1, exY1, t1);
    const exVx1 = mp.vx + 0.5 * (g0.ax + g1.ax) * stepDt;
    const exVy1 = mp.vy + 0.5 * (g0.ay + g1.ay) * stepDt;

    integrateProjectile(mp, movingSys, stepDt, t1);
    assert.ok(Math.abs(mp.x - exX1) < 1e-12);
    assert.ok(Math.abs(mp.y - exY1) < 1e-12);
    assert.ok(Math.abs(mp.vx - exVx1) < 1e-12);
    assert.ok(Math.abs(mp.vy - exVy1) < 1e-12);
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

  it('aligns turret > planet > sun > oob hit priority between classifyProjectile and preview', () => {
    // 1. Direct classifyProjectile priority checks on overlapping bodies
    const state = createGameState({ seed: 88 });
    updateBodies(state);
    const { system, turrets, sun, planets } = state;

    // Enemy turret overlapping its host planet -> 'turret' wins over 'planet'
    const t2 = turrets[1];
    const onTurretAndPlanet = {
      x: t2.x - Math.cos(t2.anchorAngle + t2.planet.rot) * 10,
      y: t2.y - Math.sin(t2.anchorAngle + t2.planet.rot) * 10,
      vx: 0,
      vy: 0,
      owner: 1,
      life: 5,
    };
    assert.equal(hitsPlanet(t2.planet, onTurretAndPlanet.x, onTurretAndPlanet.y, 0, PROJ_R, sun), true);
    assert.equal(classifyProjectile(onTurretAndPlanet, system, turrets, 0).reason, 'turret');

    // Planet overlapping sun -> 'planet' wins over 'sun'
    const overlapSys = createSolarSystem(7, [
      { id: 0, baseR: 60, Rx: 0, Ry: 0, period: 100, phi: 0, spin: 0, color: '#fff', glow: '#fff' },
      { id: 1, baseR: 60, Rx: 500, Ry: 0, period: 100, phi: 0, spin: 0, color: '#fff', glow: '#fff' },
    ]);
    const onPlanetAndSun = { x: sun.x, y: sun.y, vx: 0, vy: 0, owner: 1, life: 5 };
    assert.equal(classifyProjectile(onPlanetAndSun, overlapSys, [], 0).reason, 'planet');

    // Sun overlapping OOB -> 'sun' wins over 'oob'
    const oobSunSys = {
      sun: { x: -OOB_MARGIN - 5, y: WORLD_H / 2, r: SUN_RADIUS, gm: 1000 },
      grazeR: SUN_RADIUS * GRAZE_FACTOR,
      planets: [],
    };
    const onSunAndOob = { x: -OOB_MARGIN - 5, y: WORLD_H / 2, vx: 0, vy: 0, owner: 1, life: 5 };
    assert.equal(classifyProjectile(onSunAndOob, oobSunSys, [], 0).reason, 'sun');

    // 2. Preview vs live hit parity when a shot hits an enemy turret while overlapping its planet
    const dualState = createGameState({
      seed: 15,
      planetConfigs: [
        { id: 0, baseR: 50, Rx: 220, Ry: 0, period: 80, phi: Math.PI, spin: 0, color: '#fff', glow: '#fff' },
        { id: 1, baseR: 50, Rx: 120, Ry: 0, period: 120, phi: 0, spin: 0, color: '#fff', glow: '#fff' },
      ],
    });
    dualState.phase = 'playing';
    const shooter = dualState.turrets[0];
    const enemy = dualState.turrets[1];
    // Place enemy on the far side of planet 1, aim just grazing into enemy + planet overlap zone
    enemy.anchorAngle = Math.PI;
    enemy.anchorR = lutRadius(enemy.planet, enemy.anchorAngle);
    updateBodies(dualState);
    // Point directly toward a point inside enemy hit radius that is also inside planet 1 terrain
    const intoEnemyPlanetX = enemy.x + 8;
    const intoEnemyPlanetY = enemy.y;
    shooter.aim = Math.atan2(intoEnemyPlanetY - shooter.y, intoEnemyPlanetX - shooter.x);
    shooter.power = 1;
    // Use high speed by testing straight shot in low gravity: place planets close so shot crosses overlap
    const closeState = createGameState({
      seed: 15,
      planetConfigs: [
        { id: 0, baseR: 40, Rx: 120, Ry: 0, period: 1e6, phi: Math.PI, spin: 0, color: '#fff', glow: '#fff' },
        { id: 1, baseR: 40, Rx: 20, Ry: 0, period: 1e6, phi: 0, spin: 0, color: '#fff', glow: '#fff' },
      ],
    });
    closeState.sun.gm = 0;
    closeState.planets[0].gm = 0;
    closeState.planets[1].gm = 0;
    closeState.phase = 'playing';
    const sShooter = closeState.turrets[0];
    const sEnemy = closeState.turrets[1];
    sShooter.anchorAngle = 0;
    sShooter.anchorR = lutRadius(sShooter.planet, 0);
    sEnemy.anchorAngle = Math.PI; // faces left toward shooter, so turret hitbox covers terrain edge
    sEnemy.anchorR = lutRadius(sEnemy.planet, Math.PI);
    updateBodies(closeState);
    sShooter.aim = 0;
    sShooter.power = 1;

    const pview = computeTrajectoryPreview(sShooter, sEnemy, closeState.system, closeState.simTime, 120, 1);
    assert.equal(pview.endReason, 'turret');

    let liveOutcome = null;
    fireTurret(closeState, sShooter);
    for (let i = 0; i < 120; i++) {
      stepWorld(closeState, DT, {
        onScore: () => { liveOutcome = 'turret'; },
        onGameOver: () => { liveOutcome = 'turret'; },
      });
      if (liveOutcome) break;
      if (closeState.projectiles.length === 0) {
        liveOutcome = 'non-turret';
        break;
      }
    }
    assert.equal(liveOutcome, 'turret');
    assert.equal(pview.endReason, 'turret');
  });

  it('matches live stepWorld endReason, stepsSimulated, and boosted state for turret, planet, sun, and oob', () => {
    const scenarios = [
      {
        label: 'turret',
        customState() {
          const st = createGameState({
            seed: 31,
            planetConfigs: [
              { id: 0, baseR: 45, Rx: 220, Ry: 140, period: 70, phi: -Math.PI * 0.75, spin: 0.08, color: '#fff', glow: '#fff' },
              { id: 1, baseR: 45, Rx: 220, Ry: 140, period: 90, phi: -Math.PI * 0.25, spin: -0.06, color: '#fff', glow: '#fff' },
            ],
          });
          st.sun.gm = 0;
          st.planets[0].gm = 0;
          st.planets[1].gm = 0;
          st.turrets[0].anchorAngle = 0;
          st.turrets[0].anchorR = lutRadius(st.planets[0], 0);
          st.turrets[1].anchorAngle = Math.PI;
          st.turrets[1].anchorR = lutRadius(st.planets[1], Math.PI);
          updateBodies(st);
          st.turrets[0].aim = Math.atan2(st.turrets[1].y - st.turrets[0].y, st.turrets[1].x - st.turrets[0].x);
          st.turrets[0].power = 1;
          return st;
        },
        expectedReason: 'turret',
      },
      {
        label: 'sun-grazed oob',
        customState() {
          const st = createGameState({ seed: 31 });
          st.sun.gm = 0;
          st.planets[0].gm = 0;
          st.planets[1].gm = 0;
          const shooter = st.turrets[0];
          const targetY = st.sun.y + st.sun.r + PROJ_R + 10; // inside grazeR (89.1 > 82), outside sun (72)
          shooter.anchorAngle = Math.PI;
          shooter.anchorR = lutRadius(shooter.planet, Math.PI);
          updateBodies(st);
          shooter.aim = Math.atan2(targetY - shooter.y, st.sun.x - shooter.x);
          shooter.power = 1;
          return st;
        },
        expectedReason: 'oob',
        expectedBoosted: true,
      },
      {
        label: 'planet',
        customState() {
          const st = createGameState({ seed: 505 });
          st.turrets[0].aim = Math.atan2(st.turrets[0].planet.y - st.turrets[0].y, st.turrets[0].planet.x - st.turrets[0].x);
          st.turrets[0].power = 0.2;
          return st;
        },
        expectedReason: 'planet',
      },
      {
        label: 'sun',
        customState() {
          const st = createGameState({ seed: 505 });
          st.turrets[0].aim = Math.atan2(st.sun.y - st.turrets[0].y, st.sun.x - st.turrets[0].x);
          st.turrets[0].power = 1;
          return st;
        },
        expectedReason: 'sun',
      },
      {
        label: 'oob',
        customState() {
          const st = createGameState({ seed: 202604 });
          st.turrets[0].aim = -Math.PI * 0.62;
          st.turrets[0].power = 1;
          return st;
        },
        expectedReason: 'oob',
      },
    ];

    for (const sc of scenarios) {
      const state = sc.customState();
      state.phase = 'playing';
      const shooter = state.turrets[0];
      const enemy = state.turrets[1];

      const preview = computeTrajectoryPreview(shooter, enemy, state.system, state.simTime, 1200, 1);
      assert.equal(preview.endReason, sc.expectedReason, `${sc.label} preview endReason`);

      const proj = fireTurret(state, shooter);
      assert.ok(proj);

      let liveReason = null;
      let liveSteps = 0;
      const hooks = {
        onScore: () => { liveReason = 'turret'; },
        onGameOver: () => { liveReason = 'turret'; },
      };

      for (let i = 0; i < 1200; i++) {
        stepWorld(state, DT, hooks);
        liveSteps++;
        if (liveReason) break;
        if (state.projectiles.length === 0) {
          liveReason = state.fx.some((f) => f.type === 'vaporize') ? 'sun' : (proj.spawnClipped ? 'planet' : null);
          if (!liveReason) {
            // Re-run classification on the last integrated state to distinguish planet vs oob
            const lastOutcome = classifyProjectile(proj, state.system, state.turrets, state.simTime);
            liveReason = lastOutcome.reason;
          }
          break;
        }
      }

      assert.equal(liveReason, preview.endReason, `${sc.label} live vs preview reason`);
      assert.equal(proj.boosted, preview.boosted, `${sc.label} live vs preview boosted`);
      if (sc.expectedBoosted !== undefined) {
        assert.equal(preview.boosted, sc.expectedBoosted, `${sc.label} expected boosted`);
      }
      if (preview.stepsSimulated > 0) {
        assert.equal(liveSteps, preview.stepsSimulated, `${sc.label} live vs preview steps`);
      } else {
        // Barrel clip destroys projectile on step 1
        assert.equal(liveSteps, 1);
      }
    }
  });

  it('prevents swept tunneling across sun, grazeR, turrets, and planet terrain', () => {
    const state = createGameState({ seed: 77 });
    updateBodies(state);
    const { system, turrets, sun, planets, grazeR } = state;

    // 1. Swept sun tunnel prevention (both endpoints outside sun, segment passes through center)
    const sunStart = sun.x - sun.r - 120;
    const sunEnd = sun.x + sun.r + 120;
    assert.equal(segmentIntersectsCircle(sunStart, sun.y, sunEnd, sun.y, sun.x, sun.y, sun.r + PROJ_R), true);
    const sunTunnelProj = { prevX: sunStart, prevY: sun.y, x: sunEnd, y: sun.y, owner: 1, life: 5 };
    assert.equal(classifyProjectile(sunTunnelProj, system, turrets, 0).reason, 'sun');

    // Preview swept sun tunnel with ultra-high velocity in 1 step
    const fastGrazeSys = { sun: { ...sun, gm: 0 }, grazeR, planets: [] };
    // Verify grazeR swept tunnel via integrateProjectile (misses sun core, crosses graze ring)
    const grazeY = sun.y + sun.r + PROJ_R + 8; // inside grazeR (89.1 > 80) but outside sun collision (72)
    assert.ok(grazeY - sun.y < grazeR && grazeY - sun.y > sun.r + PROJ_R);
    const grazeSpeed = (grazeR * 4) / DT; // travels 4*grazeR in a single DT step
    const grazeTunnelProj = {
      x: sun.x - grazeR * 2,
      y: grazeY,
      vx: grazeSpeed,
      vy: 0,
      owner: 1,
      life: 10,
      inGraze: false,
      enteredGraze: false,
      boosted: false,
      trail: [],
    };
    integrateProjectile(grazeTunnelProj, fastGrazeSys, DT, DT);
    assert.ok(grazeTunnelProj.x > sun.x + grazeR);
    assert.equal(grazeTunnelProj.inGraze, false);
    assert.equal(grazeTunnelProj.enteredGraze, true);
    assert.equal(grazeTunnelProj.boosted, true);

    // 2. Swept turret tunnel prevention
    const t2 = turrets[1];
    const tOut = t2.anchorAngle + t2.planet.rot;
    const tCenterX = t2.x + Math.cos(tOut) * 15;
    const tCenterY = t2.y + Math.sin(tOut) * 15;
    const turretTunnelProj = {
      prevX: tCenterX - 200,
      prevY: tCenterY,
      x: tCenterX + 200,
      y: tCenterY,
      owner: 1,
      life: 5,
    };
    const turretOutcome = classifyProjectile(turretTunnelProj, system, turrets, 0);
    assert.equal(turretOutcome.reason, 'turret');
    assert.equal(turretOutcome.hitTurret, t2);

    // 3. Swept planet terrain tunnel prevention (endpoints well outside maxR on opposite sides)
    const p0 = planets[0];
    const farSpan = p0.maxR + 150;
    assert.equal(segmentHitsPlanet(p0, p0.x - farSpan, p0.y, p0.x + farSpan, p0.y, 0, PROJ_R, sun), true);
    const terrainTunnelProj = {
      prevX: p0.x - farSpan,
      prevY: p0.y,
      x: p0.x + farSpan,
      y: p0.y,
      owner: 1,
      life: 5,
    };
    assert.equal(classifyProjectile(terrainTunnelProj, system, turrets, 0).reason, 'planet');

    // Also verify computeTrajectoryPreview catches swept turret/planet/sun/grazeR via velocity tunneling
    // High orbital speed along +x (phi = -pi/2 -> pos at (sun.x, sun.y - 250), vx = +Rx*w)
    const rocketPlanet = {
      ...planets[0],
      Rx: 1,
      Ry: 250,
      w: 50000,
      phi: -Math.PI / 2,
      spin: 0,
      gm: 0,
      baseR: 40,
      maxR: 40,
      lut: new Float32Array(LUT_N).fill(40),
    };
    assert.ok(planetVelAt(rocketPlanet, 0).vx > 40000);
    const rocketSys = { sun: { ...sun, gm: 0 }, grazeR, planets: [rocketPlanet] };
    const shooterT = { id: 1, planet: rocketPlanet, x: sun.x - 400, y: sun.y, aim: 0, power: 0 };
    const enemyT = { id: 2, x: sun.x, y: sun.y }; // directly in flight path at x=sun.x
    const previewTurretTunnel = computeTrajectoryPreview(shooterT, enemyT, rocketSys, 0, 5, 1);
    assert.equal(previewTurretTunnel.endReason, 'turret');
    assert.equal(previewTurretTunnel.stepsSimulated, 1);

    // Same rocket aimed through sun (no enemy) -> catches sun in 1 step
    const previewSunTunnel = computeTrajectoryPreview(shooterT, null, rocketSys, 0, 5, 1);
    assert.equal(previewSunTunnel.endReason, 'sun');
    assert.equal(previewSunTunnel.stepsSimulated, 1);

    // Same rocket aimed through grazeR (missing sun core) -> catches swept graze boost in 1 step
    const shooterG = { id: 1, planet: rocketPlanet, x: sun.x - 400, y: grazeY, aim: 0, power: 0 };
    const previewGrazeTunnel = computeTrajectoryPreview(shooterG, null, rocketSys, 0, 5, 1);
    assert.equal(previewGrazeTunnel.boosted, true);

    // Rocket aimed straight through a stationary target planet in 1 step -> catches terrain
    const targetPlanet = {
      id: 2,
      baseR: 50,
      maxR: 50,
      lut: new Float32Array(LUT_N).fill(50),
      Rx: 0,
      Ry: 0,
      w: 0,
      phi: 0,
      spin: 0,
      gm: 0,
    };
    const planetTunnelSys = { sun: { x: 900, y: 450, r: 20, gm: 0 }, grazeR: 25, planets: [rocketPlanet, targetPlanet] };
    const shooterP = { id: 1, planet: rocketPlanet, x: 500, y: 450, aim: 0, power: 0 };
    const previewPlanetTunnel = computeTrajectoryPreview(shooterP, null, planetTunnelSys, 0, 5, 1);
    assert.equal(previewPlanetTunnel.endReason, 'planet');
    assert.equal(previewPlanetTunnel.stepsSimulated, 1);
  });

  it('catches barrel-spawn [turret, spawn] terrain clipping even when spawn tip clears terrain', () => {
    // Smooth planet of radius 66; turret on top (angle -pi/2 -> (planet.x, planet.y - 66)).
    // Aim slightly downward (-0.12 rad below horizontal tangent -> +0.12 rad) so the barrel
    // passes underground through the planet surface before the spawn tip emerges back into open air.
    const smoothLut = new Float32Array(LUT_N).fill(66);
    const sys = createSolarSystem(1, [
      { id: 0, baseR: 66, Rx: 280, Ry: 0, period: 70, phi: 0, spin: 0, color: '#fff', glow: '#fff' },
      { id: 1, baseR: 72, Rx: 470, Ry: 0, period: 112, phi: Math.PI, spin: 0, color: '#fff', glow: '#fff' },
    ]);
    sys.planets[0].lut = smoothLut;
    sys.planets[0].maxR = 66;

    const turret = createTurret(1, sys.planets[0], -Math.PI / 2, 0.12, '#fff');
    const c = planetPosAt(sys.planets[0], 0, sys.sun);
    sys.planets[0].x = c.x;
    sys.planets[0].y = c.y;
    turret.x = c.x;
    turret.y = c.y - 66;

    const sx = turret.x + Math.cos(turret.aim) * BARREL_LEN;
    const sy = turret.y + Math.sin(turret.aim) * BARREL_LEN;
    // Verify spawn tip itself is strictly OUTSIDE planet + PROJ_R (would pass naive point check!)
    assert.equal(hitsPlanet(sys.planets[0], sx, sy, 0, PROJ_R, sys.sun), false);

    // Barrel segment [turret, spawn] MUST detect terrain intersection
    const hit = barrelHitsPlanet(turret, sx, sy, sys, 0);
    assert.ok(hit !== null);

    // Preview terminates immediately at step 0 as 'planet'
    const preview = computeTrajectoryPreview(turret, null, sys, 0);
    assert.equal(preview.endReason, 'planet');
    assert.equal(preview.stepsSimulated, 0);
    assert.equal(preview.points.length, 0);

    // Live createProjectile + classifyProjectile also detects spawnClipped as 'planet'
    const proj = createProjectile(turret, sys, 0);
    assert.equal(proj.spawnClipped, true);
    assert.deepEqual(classifyProjectile(proj, sys, [turret], 0), { reason: 'planet' });

    // Outward shot from same turret clears barrel cleanly
    turret.aim = -Math.PI / 2;
    const clearSx = turret.x + Math.cos(turret.aim) * BARREL_LEN;
    const clearSy = turret.y + Math.sin(turret.aim) * BARREL_LEN;
    assert.equal(barrelHitsPlanet(turret, clearSx, clearSy, sys, 0), null);
    assert.equal(createProjectile(turret, sys, 0).spawnClipped, false);
  });

  it('applies identical rotational surface launch velocity (ω_spin × r) in createProjectile and preview', () => {
    const state = createGameState({
      seed: 19,
      planetConfigs: [
        { id: 0, baseR: 66, Rx: 280, Ry: 175, period: 70, phi: 0.4, spin: 2.5, color: '#fff', glow: '#fff' },
        { id: 1, baseR: 72, Rx: 470, Ry: 345, period: 112, phi: Math.PI, spin: -2.0, color: '#fff', glow: '#fff' },
      ],
    });
    state.simTime = 4.25;
    state.phase = 'playing';
    updateBodies(state);

    for (const turret of state.turrets) {
      // Aim straight outward along surface normal so shot flies cleanly into space
      const out = turret.anchorAngle + turret.planet.rot;
      turret.aim = out;
      turret.power = 0.65;

      // Numerical derivative of turretPosAt must match orbital + rotational surface launch offset
      const h = 1e-5;
      const before = turretPosAt(turret, state.simTime - h, state.sun);
      const after = turretPosAt(turret, state.simTime + h, state.sun);
      const turretVelX = (after.x - before.x) / (2 * h);
      const turretVelY = (after.y - before.y) / (2 * h);

      const speed = MIN_SPEED + turret.power * (MAX_SPEED - MIN_SPEED);
      const proj = createProjectile(turret, state.system, state.simTime);
      assert.ok(Math.abs(proj.vx - (Math.cos(out) * speed + turretVelX)) < 1e-5);
      assert.ok(Math.abs(proj.vy - (Math.sin(out) * speed + turretVelY)) < 1e-5);
    }

    // Step-for-step parity between preview and live stepWorld under rapid planet spin + orbit
    const shooter = state.turrets[0];
    const enemy = state.turrets[1];
    const preview = computeTrajectoryPreview(shooter, enemy, state.system, state.simTime, 120, 1);
    assert.ok(preview.points.length > 20);

    fireTurret(state, shooter);
    const pointByStep = new Map(preview.points.map((pt) => [pt.step, pt]));
    for (let i = 0; i < preview.stepsSimulated; i++) {
      stepWorld(state, DT);
      const pt = pointByStep.get(i);
      if (pt) {
        assert.equal(state.projectiles.length, 1);
        assert.ok(Math.abs(state.projectiles[0].x - pt.x) < 1e-9);
        assert.ok(Math.abs(state.projectiles[0].y - pt.y) < 1e-9);
      }
    }
  });
});
