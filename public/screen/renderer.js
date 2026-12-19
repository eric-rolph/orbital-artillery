/* ==========================================================================
 * Orbital Artillery — Canvas 2D Renderer (Sunlit Hard-Sci-Fi Arcade)
 * ==========================================================================
 *
 * High-FPS Canvas 2D renderer using offscreen texture baking & additive glow
 * sprites (zero per-frame shadowBlur):
 *   • Pre-baked cosmic nebula backdrop + twinkling multi-tier starfield
 *   • Directional planet orbit wakes & rotated Path2D hologram future ghosts
 *   • Procedural planet textures (biomes, craters, ridges) + real-time
 *     heliocentric day/night terminator & sunlit atmospheric rim
 *   • Boiling star / Binary Twin Suns / Black Hole accretion + reactive flares
 *   • Articulated terrain-hugging turrets with recoil, diegetic HP/energy arcs,
 *     and Pulse Deflector shields
 *   • Tapered additive plasma ribbon trails, bow-shock boosts, singularity wells,
 *     supply pods, multi-layered particles, and screen shake
 * ========================================================================== */

import {
  BARREL_LEN,
  FLARE_CHARGE_MAX,
  LUT_N,
  PREVIEW_PING_STEPS,
  PREVIEW_STEPS,
  PREVIEW_STRIDE,
  PREVIEW_TACTICAL_STEPS,
  PROJ_R,
  WEAPONS,
  WORLD_H,
  WORLD_W,
  computeTrajectoryPreview,
  hasCard,
  planetPosAt,
  sunBodiesAt,
} from './physics.js';

/** Generate twinkling, color-tinted background stars in logical world coords. */
export function createStars(count = 240, rng = Math.random) {
  const palette = ['#dbe6ff', '#fff4d6', '#b7d4ff', '#ffe2c4', '#ffffff'];
  const stars = [];
  for (let i = 0; i < count; i++) {
    stars.push({
      x: rng() * WORLD_W,
      y: rng() * WORLD_H,
      r: rng() * 1.55 + 0.35,
      a: rng() * 0.55 + 0.2,
      phase: rng() * Math.PI * 2,
      speed: 0.6 + rng() * 1.8,
      color: palette[Math.floor(rng() * palette.length)],
      depth: 0.2 + rng() * 0.8,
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
  const doc = canvas.ownerDocument || win.document;
  const view = { scale: 1, ox: 0, oy: 0 };
  const stars = createStars();
  const planetPaths = new WeakMap();
  const planetCanvases = new WeakMap();

  let nebulaCanvas = null;
  let glowSprites = null;

  function makeOffscreen(w, h) {
    const c = doc.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  function ensureGlowSprites() {
    if (glowSprites) return glowSprites;
    const colors = {
      white: [255, 255, 255],
      gold: [255, 209, 102],
      orange: [255, 142, 83],
      coral: [255, 107, 107],
      cyan: [77, 208, 255],
      violet: [185, 140, 255],
      mint: [52, 211, 153],
    };
    glowSprites = {};
    for (const [name, [r, g, b]] of Object.entries(colors)) {
      const c = makeOffscreen(128, 128);
      const gctx = c.getContext('2d');
      const grad = gctx.createRadialGradient(64, 64, 2, 64, 64, 64);
      grad.addColorStop(0, `rgba(${r},${g},${b},1)`);
      grad.addColorStop(0.22, `rgba(${r},${g},${b},0.55)`);
      grad.addColorStop(0.55, `rgba(${r},${g},${b},0.16)`);
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      gctx.fillStyle = grad;
      gctx.fillRect(0, 0, 128, 128);
      glowSprites[name] = c;
    }
    return glowSprites;
  }

  function drawGlow(spriteKey, x, y, radius, alpha = 1) {
    const sprites = ensureGlowSprites();
    const img = sprites[spriteKey] || sprites.white;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = alpha;
    ctx.drawImage(img, x - radius, y - radius, radius * 2, radius * 2);
    ctx.restore();
  }

  function ensureNebulaBackdrop() {
    if (nebulaCanvas) return nebulaCanvas;
    const c = makeOffscreen(WORLD_W, WORLD_H);
    const nctx = c.getContext('2d');

    // Deep cosmic gradient
    const bg = nctx.createRadialGradient(WORLD_W * 0.5, WORLD_H * 0.48, 80, WORLD_W * 0.5, WORLD_H * 0.5, WORLD_W * 0.72);
    bg.addColorStop(0, '#0f1b38');
    bg.addColorStop(0.45, '#070b1a');
    bg.addColorStop(1, '#020308');
    nctx.fillStyle = bg;
    nctx.fillRect(0, 0, WORLD_W, WORLD_H);

    // Subtle volumetric cosmic dust clouds
    const clouds = [
      { x: WORLD_W * 0.22, y: WORLD_H * 0.24, r: 420, c0: 'rgba(64,112,210,0.14)' },
      { x: WORLD_W * 0.78, y: WORLD_H * 0.76, r: 460, c0: 'rgba(180,92,70,0.11)' },
      { x: WORLD_W * 0.76, y: WORLD_H * 0.22, r: 340, c0: 'rgba(98,66,180,0.10)' },
      { x: WORLD_W * 0.28, y: WORLD_H * 0.80, r: 380, c0: 'rgba(42,155,175,0.09)' },
      { x: WORLD_W * 0.50, y: WORLD_H * 0.50, r: 300, c0: 'rgba(255,170,80,0.08)' },
    ];
    for (const cl of clouds) {
      const g = nctx.createRadialGradient(cl.x, cl.y, 10, cl.x, cl.y, cl.r);
      g.addColorStop(0, cl.c0);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      nctx.fillStyle = g;
      nctx.fillRect(0, 0, WORLD_W, WORLD_H);
    }

    nebulaCanvas = c;
    return c;
  }

  function getPlanetPath(planet) {
    let path = planetPaths.get(planet);
    if (!path || planet.dirtyTexture) {
      path = buildPlanetPath(planet);
      planetPaths.set(planet, path);
    }
    return path;
  }

  function bakePlanetTexture(planet) {
    const pad = 16;
    const size = Math.ceil((planet.baseR * 1.35 + pad) * 2);
    const half = size / 2;
    const c = makeOffscreen(size, size);
    const pctx = c.getContext('2d');
    const path = buildPlanetPath(planet);
    planetPaths.set(planet, path);

    pctx.save();
    pctx.translate(half, half);
    pctx.clip(path);

    // Rich biome base gradient
    const isCobalt = planet.biome !== 'rust';
    const baseGrad = pctx.createRadialGradient(-planet.baseR * 0.15, -planet.baseR * 0.15, 6, 0, 0, planet.baseR * 1.2);
    if (isCobalt) {
      baseGrad.addColorStop(0, '#96b7ff');
      baseGrad.addColorStop(0.42, '#4e73dc');
      baseGrad.addColorStop(0.85, '#273a88');
      baseGrad.addColorStop(1, '#162152');
    } else {
      baseGrad.addColorStop(0, '#ffd09c');
      baseGrad.addColorStop(0.42, '#e67d47');
      baseGrad.addColorStop(0.85, '#8c3c1e');
      baseGrad.addColorStop(1, '#4c1e12');
    }
    pctx.fillStyle = baseGrad;
    pctx.fill(path);

    // Sculpted inner elevation bands following terrain contours
    for (const scale of [0.84, 0.64, 0.42]) {
      pctx.save();
      pctx.scale(scale, scale);
      pctx.strokeStyle = isCobalt ? 'rgba(180,210,255,0.13)' : 'rgba(255,220,175,0.13)';
      pctx.lineWidth = 1.8;
      pctx.stroke(path);
      pctx.restore();
    }

    // Geological blotches / tectonic basins
    for (const b of planet.blotches || []) {
      const bg = pctx.createRadialGradient(b.x, b.y, 1, b.x, b.y, b.r);
      bg.addColorStop(0, isCobalt ? 'rgba(16,28,74,0.45)' : 'rgba(72,22,12,0.45)');
      bg.addColorStop(1, 'rgba(0,0,0,0)');
      pctx.fillStyle = bg;
      pctx.beginPath();
      pctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      pctx.fill();
    }

    // Impact craters with bright rim & dark pit
    for (const cr of planet.craters || []) {
      pctx.fillStyle = 'rgba(0,0,0,0.34)';
      pctx.beginPath();
      pctx.arc(cr.x, cr.y, cr.r, 0, Math.PI * 2);
      pctx.fill();
      pctx.strokeStyle = isCobalt ? 'rgba(195,225,255,0.28)' : 'rgba(255,224,185,0.28)';
      pctx.lineWidth = 1.4;
      pctx.beginPath();
      pctx.arc(cr.x, cr.y, cr.r, 0, Math.PI * 2);
      pctx.stroke();
    }

    // Crisp rocky crust rim bevel
    pctx.strokeStyle = isCobalt ? 'rgba(195,220,255,0.38)' : 'rgba(255,215,175,0.38)';
    pctx.lineWidth = 3;
    pctx.stroke(path);
    pctx.restore();

    planet.dirtyTexture = false;
    planetCanvases.set(planet, { canvas: c, half });
    return { canvas: c, half };
  }

  function getPlanetTexture(planet) {
    let entry = planetCanvases.get(planet);
    if (!entry || planet.dirtyTexture) {
      entry = bakePlanetTexture(planet);
    }
    return entry;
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

  function drawSun(state) {
    const { sun, grazeR, simTime, projectiles, system, sunCharge, flarePhase, flareTimer, flareRadius } = state;
    const pulse = 1 + 0.045 * Math.sin(simTime * 2.2);
    const suns = sunBodiesAt(system, simTime);
    const anyInGraze = projectiles.some((p) => p.inGraze || p.boosted);

    // Outer additive atmospheric bloom
    if (system.isBlackHole) {
      drawGlow('violet', sun.x, sun.y, grazeR * 1.45 * pulse, 0.45);
      drawGlow('gold', sun.x, sun.y, sun.r * 2.2, 0.35);
    } else {
      for (const s of suns) {
        drawGlow('orange', s.x, s.y, s.r * 3.1 * pulse, 0.42);
        drawGlow('gold', s.x, s.y, s.r * 1.85 * pulse, 0.55);
      }
    }

    // Binary star plasma bridge
    if (system.isBinary && suns.length === 2) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = 'rgba(255,190,90,0.45)';
      ctx.lineWidth = 10 + 4 * Math.sin(simTime * 4);
      ctx.beginPath();
      ctx.moveTo(suns[0].x, suns[0].y);
      ctx.lineTo(suns[1].x, suns[1].y);
      ctx.stroke();
      ctx.restore();
    }

    // Graze Ring + Solar Instability Charge Arc
    ctx.save();
    ctx.strokeStyle = anyInGraze ? 'rgba(255,232,128,0.65)' : 'rgba(255,214,102,0.24)';
    ctx.lineWidth = anyInGraze ? 2.2 : 1.5;
    ctx.setLineDash([4, 9]);
    ctx.lineDashOffset = -simTime * 18;
    ctx.beginPath();
    ctx.arc(sun.x, sun.y, grazeR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Solar charge segments around graze ring
    if (sunCharge > 0 || flarePhase === 'telegraph') {
      const chargeRatio = flarePhase === 'telegraph' ? 1 : Math.min(1, sunCharge / FLARE_CHARGE_MAX);
      ctx.strokeStyle = flarePhase === 'telegraph'
        ? `rgba(255,95,70,${0.55 + 0.45 * Math.sin(simTime * 16)})`
        : 'rgba(255,178,70,0.65)';
      ctx.lineWidth = flarePhase === 'telegraph' ? 4 : 2.5;
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, grazeR + 5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * chargeRatio);
      ctx.stroke();
    }

    if (flarePhase === 'telegraph') {
      const warnR = grazeR + 12 + Math.sin(simTime * 18) * 4;
      ctx.strokeStyle = 'rgba(255,110,64,0.45)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, warnR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = 'rgba(255,175,110,0.85)';
      ctx.font = '700 12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`SOLAR FLARE IN ${flareTimer.toFixed(1)}s — SEEK NIGHT SHADOW`, sun.x, sun.y - grazeR - 18);
    }

    if (flarePhase === 'sweeping') {
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = 'rgba(255,165,70,0.72)';
      ctx.lineWidth = 14;
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, flareRadius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,248,210,0.85)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, flareRadius, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    // Reactive solar flare tendrils reaching toward projectiles inside grazeR
    for (const p of projectiles) {
      if (!p.inGraze) continue;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = 'rgba(255,215,110,0.65)';
      ctx.lineWidth = 2.5;
      const midX = (sun.x + p.x) * 0.5 + Math.sin(simTime * 22 + p.id) * 14;
      const midY = (sun.y + p.y) * 0.5 + Math.cos(simTime * 22 + p.id) * 14;
      ctx.beginPath();
      ctx.moveTo(sun.x, sun.y);
      ctx.quadraticCurveTo(midX, midY, p.x, p.y);
      ctx.stroke();
      ctx.restore();
    }

    // Render star cores
    if (system.isBlackHole) {
      // Event Horizon accretion disk + dark singularity
      ctx.save();
      ctx.translate(sun.x, sun.y);
      ctx.rotate(simTime * 0.55);
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < 3; i++) {
        ctx.rotate(Math.PI / 3);
        ctx.strokeStyle = i === 0 ? 'rgba(255,195,95,0.55)' : 'rgba(175,130,255,0.42)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.ellipse(0, 0, sun.r * 1.9, sun.r * 0.85, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();

      ctx.save();
      ctx.fillStyle = '#030208';
      ctx.strokeStyle = '#ffd166';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, sun.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      return;
    }

    for (const s of suns) {
      ctx.save();
      // Animated solar prominence loops around limb
      for (let i = 0; i < 4; i++) {
        const a = simTime * 0.32 + (i * Math.PI) / 2;
        const a2 = a + 0.38;
        const x1 = s.x + Math.cos(a) * (s.r * 0.94);
        const y1 = s.y + Math.sin(a) * (s.r * 0.94);
        const x2 = s.x + Math.cos(a2) * (s.r * 0.94);
        const y2 = s.y + Math.sin(a2) * (s.r * 0.94);
        const cx = s.x + Math.cos((a + a2) * 0.5) * (s.r * (1.28 + 0.1 * Math.sin(simTime * 3 + i)));
        const cy = s.y + Math.sin((a + a2) * 0.5) * (s.r * (1.28 + 0.1 * Math.sin(simTime * 3 + i)));
        ctx.strokeStyle = 'rgba(255,152,62,0.55)';
        ctx.lineWidth = 2.8;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.quadraticCurveTo(cx, cy, x2, y2);
        ctx.stroke();
      }

      // Photosphere core
      const g = ctx.createRadialGradient(
        s.x - s.r * 0.18,
        s.y - s.r * 0.18,
        s.r * 0.08,
        s.x,
        s.y,
        s.r,
      );
      g.addColorStop(0, '#fffdf2');
      g.addColorStop(0.55, '#ffd76a');
      g.addColorStop(0.88, '#ff9438');
      g.addColorStop(1, '#e6581c');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.fill();

      // Subtle convective plasma cells rotating inside star
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.clip();
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < 6; i++) {
        const ang = simTime * (i % 2 === 0 ? 0.5 : -0.35) + i * 1.1;
        const dist = s.r * (0.25 + (i % 3) * 0.2);
        const px = s.x + Math.cos(ang) * dist;
        const py = s.y + Math.sin(ang) * dist;
        ctx.fillStyle = 'rgba(255,245,190,0.12)';
        ctx.beginPath();
        ctx.arc(px, py, s.r * 0.28, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  function drawOrbitTracksAndWakes(state) {
    const { sun, planets, simTime } = state;

    // Subtle full ellipse tracks
    ctx.save();
    ctx.strokeStyle = 'rgba(180,205,255,0.08)';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 12]);
    for (const p of planets) {
      ctx.beginPath();
      ctx.ellipse(sun.x, sun.y, p.Rx, p.Ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    // Directional fading comet-wake behind each planet
    for (const p of planets) {
      const wakeSpan = p.period * 0.16;
      const steps = 22;
      ctx.save();
      for (let i = 0; i < steps; i++) {
        const t0 = simTime - (i / steps) * wakeSpan;
        const t1 = simTime - ((i + 1) / steps) * wakeSpan;
        const c0 = planetPosAt(p, t0, sun);
        const c1 = planetPosAt(p, t1, sun);
        const alpha = (1 - i / steps) * 0.34;
        ctx.strokeStyle = p.biome === 'rust'
          ? `rgba(255,157,92,${alpha})`
          : `rgba(107,140,255,${alpha})`;
        ctx.lineWidth = (1 - i / steps) * 3.5 + 0.5;
        ctx.beginPath();
        ctx.moveTo(c0.x, c0.y);
        ctx.lineTo(c1.x, c1.y);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  function drawPlanet(p, sun, flarePhase) {
    const path = getPlanetPath(p);
    const tex = getPlanetTexture(p);
    const sunAngle = Math.atan2(sun.y - p.y, sun.x - p.x);

    // Subtle atmospheric glow sprite behind planet
    drawGlow(p.biome === 'rust' ? 'orange' : 'cyan', p.x, p.y, p.maxR * 1.65, 0.24);

    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rot);

    // Draw pre-baked procedural terrain canvas
    ctx.drawImage(tex.canvas, -tex.half, -tex.half);

    // Clip dynamic heliocentric lighting inside the exact lumpy terrain silhouette!
    ctx.clip(path);
    const localSun = sunAngle - p.rot;
    const lx = Math.cos(localSun);
    const ly = Math.sin(localSun);
    const term = ctx.createLinearGradient(
      lx * p.maxR,
      ly * p.maxR,
      -lx * p.maxR,
      -ly * p.maxR,
    );
    term.addColorStop(0, 'rgba(255,244,210,0.26)');
    term.addColorStop(0.38, 'rgba(0,0,0,0)');
    term.addColorStop(0.74, 'rgba(2,5,18,0.58)');
    term.addColorStop(1, 'rgba(1,2,10,0.84)');
    ctx.fillStyle = term;
    ctx.fillRect(-p.maxR - 4, -p.maxR - 4, (p.maxR + 4) * 2, (p.maxR + 4) * 2);

    // Sunlit atmospheric limb arc
    ctx.strokeStyle = p.biome === 'rust' ? 'rgba(255,205,150,0.62)' : 'rgba(155,210,255,0.62)';
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.arc(0, 0, p.baseR * 0.96, localSun - 1.15, localSun + 1.15);
    ctx.stroke();

    // During a Solar Flare warning, highlight the safe eclipsed night-side arc!
    if (flarePhase === 'telegraph' || flarePhase === 'sweeping') {
      ctx.strokeStyle = 'rgba(124,232,255,0.75)';
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(0, 0, p.baseR * 0.92, localSun + Math.PI - 1.1, localSun + Math.PI + 1.1);
      ctx.stroke();
    }

    ctx.restore();
  }

  function drawMoons(moons, sun) {
    if (!moons || moons.length === 0) return;
    for (const m of moons) {
      const sunAngle = Math.atan2(sun.y - m.y, sun.x - m.x);
      ctx.save();
      ctx.translate(m.x, m.y);
      ctx.rotate(sunAngle);
      const g = ctx.createLinearGradient(m.r, 0, -m.r, 0);
      g.addColorStop(0, '#eef4ff');
      g.addColorStop(0.45, m.color || '#9bb0d8');
      g.addColorStop(1, '#141b2e');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, m.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawWells(wells, simTime) {
    for (const w of wells) {
      const k = Math.min(1, w.life / Math.min(1, w.maxLife));
      drawGlow('violet', w.x, w.y, 78, 0.55 * k);
      ctx.save();
      ctx.translate(w.x, w.y);
      ctx.rotate(simTime * 2.8);
      for (let i = 0; i < 3; i++) {
        const rr = 18 + i * 16;
        ctx.strokeStyle = `rgba(185,140,255,${(0.65 - i * 0.16) * k})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, rr, i * 1.4, i * 1.4 + Math.PI * 1.35);
        ctx.stroke();
      }
      ctx.fillStyle = '#070312';
      ctx.beginPath();
      ctx.arc(0, 0, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#e4d4ff';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawPods(pods, simTime) {
    for (const pod of pods) {
      const isRepair = pod.kind === 'repair';
      const color = isRepair ? '#34d399' : '#7cc4ff';
      drawGlow(isRepair ? 'mint' : 'cyan', pod.x, pod.y, 34, 0.45);
      ctx.save();
      ctx.translate(pod.x, pod.y);
      ctx.rotate(simTime * 1.6);
      ctx.strokeStyle = color;
      ctx.fillStyle = 'rgba(10,18,34,0.85)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, -pod.r);
      ctx.lineTo(pod.r, 0);
      ctx.lineTo(0, pod.r);
      ctx.lineTo(-pod.r, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Inner icon
      ctx.rotate(-simTime * 1.6);
      ctx.fillStyle = color;
      ctx.font = '800 12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(isRepair ? '+' : '⚡', 0, 1);
      ctx.restore();
    }
  }

  function drawTurret(t, ruleset, simTime) {
    const owner = t.color;
    const weapon = WEAPONS[t.weapon || 0] || WEAPONS[0];
    const recoilShift = (t.recoil || 0) * 10;

    // Subtle team glow behind turret
    drawGlow(t.id === 1 ? 'coral' : 'cyan', t.x, t.y, t.flash > 0 ? 58 : 34, t.flash > 0 ? 0.7 : 0.25);

    // 1) Diegetic status arcs (only clutter-free thin arcs right around the turret)
    if (ruleset === 'duel') {
      const ringR = 27;
      // HP arc (left/top half or full ring)
      const hpFrac = Math.max(0, Math.min(1, t.hp / (t.maxHp || 100)));
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.lineWidth = 3.5;
      ctx.arc(t.x, t.y, ringR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.beginPath();
      ctx.strokeStyle = hpFrac > 0.5 ? '#34d399' : hpFrac > 0.25 ? '#ffd166' : '#ff5a5f';
      ctx.lineWidth = 3.5;
      ctx.arc(t.x, t.y, ringR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * hpFrac);
      ctx.stroke();

      // Power thin inner arc
      ctx.beginPath();
      ctx.strokeStyle = owner;
      ctx.globalAlpha = 0.7;
      ctx.lineWidth = 2;
      ctx.arc(t.x, t.y, ringR - 5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * t.power);
      ctx.stroke();
      ctx.globalAlpha = 1;
    } else {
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

    // 2) Surface-aligned armored chassis base
    ctx.save();
    ctx.translate(t.x, t.y);
    ctx.rotate((t.normalAngle || 0) + Math.PI / 2 + (t.slopeAngle || 0) * 0.5);
    // Stabilizer feet
    ctx.fillStyle = '#1b243b';
    ctx.strokeStyle = owner;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(-17, -6, 34, 12, 5);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // 3) Articulated Gun Barrel with recoil & power-lit vents
    ctx.save();
    ctx.translate(t.x, t.y);
    ctx.rotate(t.aim);

    const bx = -recoilShift;
    // Barrel shadow body
    ctx.fillStyle = '#162036';
    ctx.strokeStyle = owner;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.roundRect(bx + 4, -5.5, BARREL_LEN - 6, 11, 3);
    ctx.fill();
    ctx.stroke();

    // Power-reactive energy coil strip inside barrel
    const coilW = Math.max(4, (BARREL_LEN - 18) * t.power);
    ctx.fillStyle = ruleset === 'duel' ? weapon.color : '#ffffff';
    ctx.globalAlpha = 0.35 + 0.65 * t.power;
    ctx.fillRect(bx + 9, -2, coilW, 4);
    ctx.globalAlpha = 1;

    // Bright muzzle collar
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(bx + BARREL_LEN - 7, -6, 7, 12);
    ctx.restore();

    // 4) Armored Dome + Glowing Energy Core
    ctx.save();
    ctx.fillStyle = t.flash > 0 ? '#ffffff' : '#1b2640';
    ctx.strokeStyle = owner;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.arc(t.x, t.y, 13.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = owner;
    ctx.beginPath();
    ctx.arc(t.x, t.y, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 5) Active Pulse Deflector Shield Barrier
    if (t.shieldTimer > 0) {
      drawGlow('cyan', t.x, t.y, 52, 0.35);
      ctx.save();
      ctx.strokeStyle = `rgba(124,232,255,${0.6 + 0.4 * Math.sin(simTime * 28)})`;
      ctx.lineWidth = 3;
      ctx.setLineDash([7, 5]);
      ctx.lineDashOffset = simTime * 40;
      ctx.beginPath();
      ctx.arc(t.x, t.y, 38, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawProjectile(p) {
    const weapon = WEAPONS[p.weapon || 0] || WEAPONS[0];
    const baseColor = p.boosted
      ? '#ffd166'
      : (p.weapon > 0 ? weapon.color : (p.owner === 1 ? '#ff6b6b' : '#4dd0ff'));
    const glowKey = p.boosted
      ? 'gold'
      : (p.weapon === 1 ? 'violet' : p.weapon === 2 ? 'orange' : p.weapon === 3 ? 'violet' : (p.owner === 1 ? 'coral' : 'cyan'));

    // Continuous tapered ribbon trail
    if (p.trail && p.trail.length > 1) {
      const n = p.trail.length;
      const halfW = p.boosted ? 6.5 : 4.2;

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 1; i < n; i++) {
        const a = p.trail[i - 1];
        const b = p.trail[i];
        const k = i / n;
        ctx.strokeStyle = baseColor;
        ctx.globalAlpha = k * (p.boosted ? 0.85 : 0.55);
        ctx.lineWidth = Math.max(0.8, k * halfW * 1.4);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();

        // White-hot inner core filament
        if (k > 0.35) {
          ctx.strokeStyle = '#ffffff';
          ctx.globalAlpha = k * (p.boosted ? 0.75 : 0.38);
          ctx.lineWidth = Math.max(0.5, k * halfW * 0.45);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // Additive head glow
    drawGlow(glowKey, p.x, p.y, p.boosted ? 34 : 20, p.boosted ? 0.9 : 0.65);

    // Supersonic bow-shock cone for boosted sun-graze shots
    if (p.boosted) {
      const ang = Math.atan2(p.vy, p.vx);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(ang);
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = 'rgba(255,245,190,0.85)';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(0, 0, PROJ_R * 2.1, -0.95, 0.95);
      ctx.stroke();
      ctx.restore();
    }

    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(p.x, p.y, PROJ_R * (p.boosted ? 1.25 : 1), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawTrajectoryPreview(state, turret) {
    const enemy = state.turrets[turret.id === 1 ? 1 : 0];
    const weaponId = state.ruleset === 'duel' ? (turret.weapon || 0) : 0;

    // 1) Faint previous-shot memory ghost so players can walk shots in!
    if (turret.lastShotPoints && turret.lastShotPoints.length > 1) {
      ctx.save();
      ctx.strokeStyle = turret.color;
      ctx.globalAlpha = 0.16;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([3, 7]);
      ctx.beginPath();
      for (let i = 0; i < turret.lastShotPoints.length; i++) {
        const pt = turret.lastShotPoints[i];
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.stroke();
      ctx.restore();
    }

    // 2) Active time-true tactical arc
    let steps = state.ruleset === 'duel' ? PREVIEW_TACTICAL_STEPS : PREVIEW_STEPS;
    if (state.ruleset === 'duel') {
      if (turret.pinging) steps = PREVIEW_PING_STEPS;
      else if (hasCard(turret, 'velocity')) steps = Math.round(steps * 1.45);
    }

    const preview = computeTrajectoryPreview(
      turret,
      enemy,
      state.system,
      state.simTime,
      steps,
      PREVIEW_STRIDE,
      state.wells,
      weaponId,
    );

    for (const pt of preview.points) {
      ctx.fillStyle = pt.boosted ? '#ffd166' : turret.color;
      ctx.globalAlpha = (pt.boosted ? 0.9 : 0.55) * (1 - pt.step / steps);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.boosted ? 3.5 : 2.6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Crisp termination reticle diamond
    if (preview.endReason !== 'max-steps' && preview.finalPos) {
      const { x, y } = preview.finalPos;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(Math.PI / 4);
      ctx.strokeStyle = preview.endReason === 'turret'
        ? '#ffd166'
        : preview.endReason === 'sun'
          ? '#ff6b6b'
          : turret.color;
      ctx.globalAlpha = 0.8;
      ctx.lineWidth = 1.8;
      ctx.strokeRect(-5, -5, 10, 10);
      ctx.restore();
    }
  }

  function render(state, renderOpts = {}) {
    const {
      sun,
      planets,
      moons,
      turrets,
      projectiles,
      wells,
      pods,
      fx,
      particles,
      rings,
      popups,
      simTime,
      phase,
      countdown,
      shake,
      flarePhase,
      ruleset,
    } = state;

    const localPlayerId = renderOpts.localPlayerId || 0; // 0 = show all (couch/spectator), 1/2 = show only local preview

    // 1) Clear backing store
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#020308';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // 2) World space + damped spring screen shake
    const sx = shake > 0.2 ? (Math.random() - 0.5) * shake * 2 : 0;
    const sy = shake > 0.2 ? (Math.random() - 0.5) * shake * 2 : 0;
    ctx.setTransform(view.scale, 0, 0, view.scale, view.ox + sx * view.scale, view.oy + sy * view.scale);

    // Pre-baked deep cosmic nebula
    ctx.drawImage(ensureNebulaBackdrop(), 0, 0);

    // Twinkling multi-tier stars
    for (const s of stars) {
      const tw = 0.68 + 0.32 * Math.sin(simTime * s.speed + s.phase);
      ctx.globalAlpha = s.a * tw;
      ctx.fillStyle = s.color;
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    drawOrbitTracksAndWakes(state);
    drawSun(state);
    drawWells(wells || [], simTime);
    drawPods(pods || [], simTime);

    // Holographic 1.5s future planet outlines using actual rotated silhouette
    ctx.save();
    ctx.setLineDash([5, 7]);
    ctx.lineWidth = 1.6;
    for (const p of planets) {
      const c = planetPosAt(p, simTime + 1.5, sun);
      const path = getPlanetPath(p);
      ctx.save();
      ctx.translate(c.x, c.y);
      ctx.rotate(p.spin * (simTime + 1.5));
      ctx.strokeStyle = p.color;
      ctx.globalAlpha = 0.22;
      ctx.stroke(path);
      ctx.restore();
    }
    ctx.restore();
    ctx.globalAlpha = 1;

    drawMoons(moons, sun);
    for (const p of planets) drawPlanet(p, sun, flarePhase);

    if (phase === 'playing' || phase === 'countdown') {
      for (const t of turrets) {
        if (!t.connected) continue;
        if (t.isBot && localPlayerId > 0) continue; // hide bot's cheat line from human
        if (localPlayerId > 0 && t.id !== localPlayerId) continue; // prevent online screen-peeking
        drawTrajectoryPreview(state, t);
      }
    }

    for (const t of turrets) drawTurret(t, ruleset, simTime);
    for (const p of projectiles) drawProjectile(p);

    // Shockwave rings
    for (const r of rings || []) {
      const k = 1 - r.life / r.maxLife;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = (1 - k) * 0.85;
      ctx.strokeStyle = r.color;
      ctx.lineWidth = Math.max(1, r.lineWidth * (1 - k * 0.6));
      ctx.beginPath();
      ctx.arc(r.x, r.y, 8 + k * r.maxR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Spark & debris particles
    if (particles && particles.length > 0) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const pt of particles) {
        const k = pt.life / pt.maxLife;
        ctx.globalAlpha = Math.min(1, k * 1.15);
        ctx.fillStyle = pt.color;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, Math.max(0.7, pt.size * k), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Legacy vaporize effects
    for (const f of fx) {
      const k = f.life / f.maxLife;
      ctx.globalAlpha = k * 0.9;
      ctx.fillStyle = '#fff2c4';
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r + (1 - k) * 26, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Floating damage / Solar Boost popups
    for (const pop of popups || []) {
      const k = Math.min(1, (pop.life / pop.maxLife) * 1.4);
      ctx.save();
      ctx.globalAlpha = k;
      ctx.font = '800 15px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.lineWidth = 4;
      ctx.strokeStyle = 'rgba(2,4,12,0.85)';
      ctx.strokeText(pop.text, pop.x, pop.y);
      ctx.fillStyle = pop.color;
      ctx.fillText(pop.text, pop.x, pop.y);
      ctx.restore();
    }

    // Countdown overlay
    if (phase === 'countdown' && countdown > 0) {
      const n = Math.ceil(countdown);
      ctx.save();
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = '#e8eefc';
      ctx.font = '800 150px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(n), WORLD_W / 2, WORLD_H / 2);
      ctx.restore();
    }
  }

  return { view, resize, render };
}
