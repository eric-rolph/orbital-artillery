/* ==========================================================================
 * Orbital Artillery — Canvas 2D Renderer
 * ==========================================================================
 *
 * Renders the logical 1600x900 solar system scaled/letterboxed into any
 * viewport: starfield, orbit tracks, molten sun + graze ring, 1.5s ghost
 * planet outlines, rotated lumpy planets (cached Path2D), time-true trajectory
 * previews, turrets, projectiles, vaporization flashes, and countdown.
 * ========================================================================== */

import {
  BARREL_LEN,
  LUT_N,
  PREVIEW_STEPS,
  PREVIEW_STRIDE,
  PROJ_R,
  WORLD_H,
  WORLD_W,
  computeTrajectoryPreview,
  planetPosAt,
} from './physics.js';

/** Generate background star positions in logical world coordinates. */
export function createStars(count = 220, rng = Math.random) {
  const stars = [];
  for (let i = 0; i < count; i++) {
    stars.push({
      x: rng() * WORLD_W,
      y: rng() * WORLD_H,
      r: rng() * 1.6 + 0.3,
      a: rng() * 0.6 + 0.2,
    });
  }
  return stars;
}

/** Build a cached local-coordinate Path2D silhouette for a planet's terrain LUT. */
export function buildPlanetPath(planet) {
  const path = new Path2D();
  for (let i = 0; i < LUT_N; i++) {
    const th = (i / LUT_N) * Math.PI * 2;
    const px = Math.cos(th) * planet.lut[i];
    const py = Math.sin(th) * planet.lut[i];
    if (i === 0) path.moveTo(px, py);
    else path.lineTo(px, py);
  }
  path.closePath();
  return path;
}

export function createRenderer(canvas, win = window) {
  const ctx = canvas.getContext('2d');
  const view = { scale: 1, ox: 0, oy: 0 };
  const stars = createStars();
  const planetPaths = new WeakMap();

  function getPlanetPath(planet) {
    let path = planetPaths.get(planet);
    if (!path) {
      path = buildPlanetPath(planet);
      planetPaths.set(planet, path);
    }
    return path;
  }

  function resize() {
    const dpr = win.devicePixelRatio || 1;
    const cw = canvas.clientWidth || win.innerWidth;
    const ch = canvas.clientHeight || win.innerHeight;
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
    const s = Math.min(canvas.width / WORLD_W, canvas.height / WORLD_H);
    view.scale = s;
    view.ox = (canvas.width - WORLD_W * s) / 2;
    view.oy = (canvas.height - WORLD_H * s) / 2;
  }

  function drawSun(sun, grazeR, simTime) {
    const pulse = 1 + 0.05 * Math.sin(simTime * 2.1);
    ctx.save();
    const cg = ctx.createRadialGradient(sun.x, sun.y, sun.r * 0.4, sun.x, sun.y, sun.r * 2.3 * pulse);
    cg.addColorStop(0, 'rgba(255,214,102,0.85)');
    cg.addColorStop(0.35, 'rgba(255,160,70,0.35)');
    cg.addColorStop(1, 'rgba(255,120,40,0)');
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.arc(sun.x, sun.y, sun.r * 2.3 * pulse, 0, Math.PI * 2);
    ctx.fill();

    // Graze ring — the double-points skill check, taught by drawing it.
    ctx.setLineDash([3, 9]);
    ctx.strokeStyle = 'rgba(255,214,102,0.28)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(sun.x, sun.y, grazeR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Core.
    const g = ctx.createRadialGradient(
      sun.x - sun.r * 0.25,
      sun.y - sun.r * 0.25,
      sun.r * 0.1,
      sun.x,
      sun.y,
      sun.r,
    );
    g.addColorStop(0, '#fffbe8');
    g.addColorStop(0.5, '#ffcf5c');
    g.addColorStop(1, '#ff8a3c');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(sun.x, sun.y, sun.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawPlanet(p) {
    const path = getPlanetPath(p);
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rot);
    ctx.shadowColor = p.glow;
    ctx.shadowBlur = 50;
    const g = ctx.createRadialGradient(-p.baseR * 0.3, -p.baseR * 0.3, p.baseR * 0.1, 0, 0, p.maxR);
    g.addColorStop(0, '#ffffff');
    g.addColorStop(0.25, p.color);
    g.addColorStop(1, p.glow);
    ctx.fillStyle = g;
    ctx.fill(path);
    ctx.shadowBlur = 0;

    // Surface blotches, clipped to the silhouette, make rotation legible.
    ctx.clip(path);
    ctx.globalAlpha = 0.22;
    ctx.fillStyle = '#000';
    for (const b of p.blotches) {
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  function drawTurret(t) {
    const owner = t.color;
    ctx.save();
    if (t.flash > 0) {
      ctx.shadowColor = '#fff';
      ctx.shadowBlur = 40 * (t.flash / 0.8);
    }
    ctx.fillStyle = owner;
    ctx.beginPath();
    ctx.arc(t.x, t.y, 15, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Barrel pointing along the current aim.
    ctx.save();
    ctx.translate(t.x, t.y);
    ctx.rotate(t.aim);
    ctx.fillStyle = owner;
    ctx.fillRect(0, -5, BARREL_LEN, 10);
    ctx.fillStyle = '#fff';
    ctx.fillRect(BARREL_LEN - 6, -5, 6, 10);
    ctx.restore();

    // Power ring under the turret.
    const ringR = 26;
    ctx.beginPath();
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.lineWidth = 4;
    ctx.arc(t.x, t.y, ringR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.strokeStyle = owner;
    ctx.lineWidth = 4;
    ctx.arc(t.x, t.y, ringR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * t.power);
    ctx.stroke();
  }

  function drawProjectile(p) {
    const tint = p.boosted ? '#ffd166' : (p.owner === 1 ? '#ff6b6b' : '#4dd0ff');
    for (let i = 0; i < p.trail.length; i++) {
      const pt = p.trail[i];
      const a = i / p.trail.length;
      ctx.globalAlpha = a * (p.boosted ? 0.75 : 0.5);
      ctx.fillStyle = tint;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, PROJ_R * a * (p.boosted ? 1.4 : 1), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    ctx.save();
    ctx.shadowColor = tint;
    ctx.shadowBlur = p.boosted ? 30 : 18;
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(p.x, p.y, PROJ_R * (p.boosted ? 1.25 : 1), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawTrajectoryPreview(state, turret) {
    const enemy = state.turrets[turret.id === 1 ? 1 : 0];
    const preview = computeTrajectoryPreview(
      turret,
      enemy,
      state.system,
      state.simTime,
      PREVIEW_STEPS,
      PREVIEW_STRIDE,
    );
    for (const pt of preview.points) {
      ctx.fillStyle = pt.boosted ? '#ffd166' : turret.color;
      ctx.globalAlpha = (pt.boosted ? 0.8 : 0.5) * (1 - pt.step / PREVIEW_STEPS);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.boosted ? 3.6 : 3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  function render(state) {
    const { sun, grazeR, planets, turrets, projectiles, fx, simTime, phase, countdown } = state;

    // 1) Clear the whole backing store (device pixels).
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#03040a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // 2) Switch into world space for everything else.
    ctx.setTransform(view.scale, 0, 0, view.scale, view.ox, view.oy);

    // Subtle world vignette so the play area reads against the letterbox bars.
    const grad = ctx.createRadialGradient(
      WORLD_W / 2,
      WORLD_H * 0.3,
      100,
      WORLD_W / 2,
      WORLD_H / 2,
      WORLD_W * 0.75,
    );
    grad.addColorStop(0, 'rgba(30,44,80,0.55)');
    grad.addColorStop(1, 'rgba(3,4,10,0.9)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, WORLD_W, WORLD_H);

    // Stars.
    for (const s of stars) {
      ctx.globalAlpha = s.a;
      ctx.fillStyle = '#cdd8ff';
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Orbit rings.
    ctx.save();
    ctx.strokeStyle = 'rgba(205,216,255,0.09)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 10]);
    for (const p of planets) {
      ctx.beginPath();
      ctx.ellipse(sun.x, sun.y, p.Rx, p.Ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    drawSun(sun, grazeR, simTime);

    // Ghost outlines: where each planet will be in 1.5s.
    ctx.save();
    ctx.setLineDash([5, 7]);
    ctx.lineWidth = 2;
    for (const p of planets) {
      const c = planetPosAt(p, simTime + 1.5, sun);
      ctx.strokeStyle = p.glow;
      ctx.globalAlpha = 0.22;
      ctx.beginPath();
      ctx.arc(c.x, c.y, p.baseR, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
    ctx.globalAlpha = 1;

    for (const p of planets) drawPlanet(p);

    if (phase === 'playing' || phase === 'countdown') {
      for (const t of turrets) if (t.connected) drawTrajectoryPreview(state, t);
    }

    for (const t of turrets) drawTurret(t);
    for (const p of projectiles) drawProjectile(p);

    // Render-only effects (sun vaporization flashes).
    for (const f of fx) {
      const k = f.life / f.maxLife;
      ctx.globalAlpha = k * 0.9;
      ctx.fillStyle = '#fff2c4';
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r + (1 - k) * 26, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Countdown number.
    if (phase === 'countdown' && countdown > 0) {
      const n = Math.ceil(countdown);
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = '#e8eefc';
      ctx.font = '800 160px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(n), WORLD_W / 2, WORLD_H / 2);
      ctx.globalAlpha = 1;
    }
  }

  return { view, resize, render };
}
