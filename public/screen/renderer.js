/* ==========================================================================
 * Orbital Artillery — Canvas 2D Renderer (Sunlit Hard-Sci-Fi Arcade)
 * ==========================================================================
 *
 * Full-bleed high-FPS Canvas 2D renderer using pre-baked procedural offscreen
 * textures and additive glow sprites (zero per-frame shadowBlur):
 *   • Edge-to-edge infinite cosmic nebula + distant spiral galaxy + starfield
 *   • Pixel-synthesized fBm planet textures, glowing night-side magma veins,
 *     live glowing Seismic crater scars, atmospheric rims & real umbra shadow cones
 *   • Dual counter-rotating turbulent solar photosphere / Gargantua black hole
 *     photon-ring lensing / Binary Twins Roche-lobe plasma bridge
 *   • Orbiter defense satellites + scanning beams, Halley comets with ion tails,
 *     Singularity wells, Supply pods, and tapered additive plasma ribbons
 *   • Diegetic aim telemetry badges, WeGo lock rings, comms emote bubbles,
 *     and smooth cinematic camera zoom on boosted/orbital impacts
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

/** Generate twinkling, color-tinted background stars in normalized [0..1] viewport space. */
export function createStars(count = 260, rng = Math.random) {
  const palette = ['#dbe6ff', '#fff4d6', '#b7d4ff', '#ffe2c4', '#ffffff'];
  const stars = [];
  for (let i = 0; i < count; i++) {
    stars.push({
      u: rng(),
      v: rng(),
      x: rng() * WORLD_W,
      y: rng() * WORLD_H,
      r: rng() * 1.55 + 0.35,
      a: rng() * 0.58 + 0.22,
      phase: rng() * Math.PI * 2,
      speed: 0.6 + rng() * 1.8,
      color: palette[Math.floor(rng() * palette.length)],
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

/** Fast deterministic 2D value noise for procedural planet & solar granulation textures. */
function hash2(ix, iy, seed) {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function noise2D(x, y, seed) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, seed);
  const b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed);
  const d = hash2(ix + 1, iy + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm2D(x, y, seed, octaves = 4) {
  let val = 0;
  let amp = 0.5;
  let freq = 1;
  for (let i = 0; i < octaves; i++) {
    val += amp * noise2D(x * freq, y * freq, seed + i * 97);
    freq *= 2.05;
    amp *= 0.5;
  }
  return val;
}

export function createRenderer(canvas, win = window) {
  const ctx = canvas.getContext('2d');
  const doc = canvas.ownerDocument || win.document;
  const view = { scale: 1, ox: 0, oy: 0 };
  const stars = createStars();
  const planetPaths = new WeakMap();
  const planetTextures = new WeakMap();

  let nebulaCanvas = null;
  let sunTextureCanvas = null;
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
      ice: [165, 243, 252],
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
    const w = 960;
    const h = 540;
    const c = makeOffscreen(w, h);
    const nctx = c.getContext('2d');

    // Deep cosmic gradient
    const bg = nctx.createRadialGradient(w * 0.5, h * 0.48, 30, w * 0.5, h * 0.5, w * 0.78);
    bg.addColorStop(0, '#101d3c');
    bg.addColorStop(0.42, '#070c1d');
    bg.addColorStop(1, '#02040a');
    nctx.fillStyle = bg;
    nctx.fillRect(0, 0, w, h);

    // Rich layered cosmic dust clouds
    const clouds = [
      { x: w * 0.18, y: h * 0.22, r: 290, c0: 'rgba(56,115,235,0.18)' },
      { x: w * 0.82, y: h * 0.78, r: 320, c0: 'rgba(195,92,68,0.15)' },
      { x: w * 0.78, y: h * 0.20, r: 240, c0: 'rgba(116,74,210,0.14)' },
      { x: w * 0.24, y: h * 0.82, r: 260, c0: 'rgba(38,168,188,0.13)' },
      { x: w * 0.50, y: h * 0.50, r: 220, c0: 'rgba(255,172,82,0.10)' },
    ];
    for (const cl of clouds) {
      const g = nctx.createRadialGradient(cl.x, cl.y, 8, cl.x, cl.y, cl.r);
      g.addColorStop(0, cl.c0);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      nctx.fillStyle = g;
      nctx.fillRect(0, 0, w, h);
    }

    // Subtle diagonal Milky Way stardust band
    nctx.save();
    nctx.translate(w * 0.5, h * 0.5);
    nctx.rotate(-0.38);
    const mw = nctx.createLinearGradient(0, -140, 0, 140);
    mw.addColorStop(0, 'rgba(100,150,255,0)');
    mw.addColorStop(0.5, 'rgba(120,165,255,0.065)');
    mw.addColorStop(1, 'rgba(100,150,255,0)');
    nctx.fillStyle = mw;
    nctx.fillRect(-w, -140, w * 2, 280);
    nctx.restore();

    // Distant faint spiral galaxy upper-right
    nctx.save();
    nctx.translate(w * 0.82, h * 0.19);
    nctx.rotate(-0.45);
    nctx.scale(1, 0.42);
    const gal = nctx.createRadialGradient(0, 0, 2, 0, 0, 75);
    gal.addColorStop(0, 'rgba(255,244,220,0.34)');
    gal.addColorStop(0.35, 'rgba(145,175,255,0.16)');
    gal.addColorStop(1, 'rgba(0,0,0,0)');
    nctx.fillStyle = gal;
    nctx.beginPath();
    nctx.arc(0, 0, 75, 0, Math.PI * 2);
    nctx.fill();
    nctx.restore();

    nebulaCanvas = c;
    return c;
  }

  /** Pre-bake procedural turbulent solar granulation plasma texture (no polka dots!). */
  function ensureSunTexture() {
    if (sunTextureCanvas) return sunTextureCanvas;
    const size = 160;
    const half = size / 2;
    const c = makeOffscreen(size, size);
    const sctx = c.getContext('2d');
    const img = sctx.createImageData(size, size);
    const data = img.data;

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (x - half) / half;
        const dy = (y - half) / half;
        const r = Math.hypot(dx, dy);
        const idx = (y * size + x) * 4;
        if (r > 1.02) {
          data[idx + 3] = 0;
          continue;
        }
        // Domain-warped convective turbulence
        const wx = dx * 3.8 + fbm2D(dx * 3.2 + 5, dy * 3.2 + 5, 11, 3) * 1.4;
        const wy = dy * 3.8 + fbm2D(dx * 3.2 + 17, dy * 3.2 + 13, 29, 3) * 1.4;
        const n = fbm2D(wx, wy, 71, 4);
        // Limb darkening near edge + incandescent core
        const limb = Math.max(0, 1 - r * r * 0.65);
        const heat = Math.max(0, Math.min(1, n * 0.72 + limb * 0.52));

        data[idx] = Math.round(235 + 20 * heat);
        data[idx + 1] = Math.round(92 + 163 * Math.pow(heat, 1.15));
        data[idx + 2] = Math.round(18 + 215 * Math.pow(heat, 2.7));
        data[idx + 3] = r > 0.96 ? Math.round(255 * Math.max(0, (1.02 - r) / 0.06)) : 255;
      }
    }
    sctx.putImageData(img, 0, 0);
    sunTextureCanvas = c;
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

  /**
   * Pixel-synthesize rich procedural planet crust + glowing night-side magma veins
   * + live glowing Seismic crater scars onto cached offscreen canvases.
   */
  function bakePlanetTexture(planet) {
    const pad = 16;
    const size = Math.ceil((planet.baseR * 1.35 + pad) * 2);
    const half = size / 2;
    const path = buildPlanetPath(planet);
    planetPaths.set(planet, path);

    const dayC = makeOffscreen(size, size);
    const dctx = dayC.getContext('2d');
    const nightC = makeOffscreen(size, size);
    const nctx = nightC.getContext('2d');

    const imgDay = dctx.createImageData(size, size);
    const imgNight = nctx.createImageData(size, size);
    const dd = imgDay.data;
    const nd = imgNight.data;
    const isCobalt = planet.biome !== 'rust';
    const seed = (planet.id + 1) * 4099 + Math.round(planet.lut[0] * 100);

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const lx = x - half;
        const ly = y - half;
        const dist = Math.hypot(lx, ly);
        if (dist > planet.maxR + 3) continue;

        const nx = lx / planet.baseR;
        const ny = ly / planet.baseR;
        const idx = (y * size + x) * 4;

        // Multi-octave continental elevation + tectonic ridge lines
        const warp = fbm2D(nx * 2.1 + 3, ny * 2.1 + 7, seed + 5, 3);
        const elev = fbm2D(nx * 2.6 + warp * 0.9, ny * 2.6 - warp * 0.7, seed, 4);
        const ridge = 1 - Math.abs(fbm2D(nx * 3.8 + 11, ny * 3.8 + 4, seed + 33, 3) * 2 - 1);
        const strata = 0.5 + 0.5 * Math.sin((ny * 5.2 + warp * 2.4) * Math.PI);

        // Subtle spherical shading bias
        const sphere = Math.max(0.25, Math.sqrt(Math.max(0, 1 - Math.min(0.95, (dist / (planet.maxR + 2)) ** 2))));

        let r, g, b;
        if (isCobalt) {
          // Deep indigo basalt oceans -> bright cobalt highland ridges -> silver-ice peaks
          const peak = Math.max(0, elev - 0.55) * 2.2;
          r = (36 + elev * 78 + peak * 90 + ridge * 26) * (0.65 + 0.45 * sphere);
          g = (62 + elev * 108 + peak * 95 + ridge * 32) * (0.65 + 0.45 * sphere);
          b = (128 + elev * 110 + peak * 45 + ridge * 28) * (0.70 + 0.40 * sphere);

          // Glowing volcanic lava fissures on night side along deep tectonic cracks
          if (ridge > 0.87 && elev < 0.56) {
            const glow = (ridge - 0.87) / 0.13;
            nd[idx] = 255;
            nd[idx + 1] = Math.round(120 + 90 * glow);
            nd[idx + 2] = 45;
            nd[idx + 3] = Math.round(glow * 215);
          }
        } else {
          // Rust canyon world: deep iron-oxide canyons -> warm ochre plateaus -> dusty gold dunes
          const band = strata * 0.35 + elev * 0.65;
          r = (118 + band * 128 + ridge * 28) * (0.68 + 0.42 * sphere);
          g = (52 + band * 96 + ridge * 24) * (0.66 + 0.42 * sphere);
          b = (32 + band * 56 + ridge * 16) * (0.65 + 0.40 * sphere);

          // Subtle glowing mineral veins on night side
          if (ridge > 0.89 && elev < 0.54) {
            const glow = (ridge - 0.89) / 0.11;
            nd[idx] = 255;
            nd[idx + 1] = Math.round(180 + 55 * glow);
            nd[idx + 2] = 95;
            nd[idx + 3] = Math.round(glow * 185);
          }
        }

        dd[idx] = Math.min(255, Math.max(0, Math.round(r)));
        dd[idx + 1] = Math.min(255, Math.max(0, Math.round(g)));
        dd[idx + 2] = Math.min(255, Math.max(0, Math.round(b)));
        dd[idx + 3] = 255;
      }
    }

    dctx.putImageData(imgDay, 0, 0);
    nctx.putImageData(imgNight, 0, 0);

    // Clip both canvases cleanly to the exact heightfield Path2D silhouette
    const clippedDay = makeOffscreen(size, size);
    const cdctx = clippedDay.getContext('2d');
    cdctx.save();
    cdctx.translate(half, half);
    cdctx.clip(path);
    cdctx.drawImage(dayC, -half, -half);

    // 3 subtle, realistically 3D-shaded geological craters (NO polka dots!)
    for (const cr of (planet.craters || []).slice(0, 3)) {
      const grad = cdctx.createRadialGradient(
        cr.x - cr.r * 0.28, cr.y - cr.r * 0.28, cr.r * 0.1,
        cr.x, cr.y, cr.r,
      );
      grad.addColorStop(0, 'rgba(0,0,0,0.22)');
      grad.addColorStop(0.75, 'rgba(0,0,0,0.08)');
      grad.addColorStop(1, 'rgba(255,255,255,0.16)');
      cdctx.fillStyle = grad;
      cdctx.beginPath();
      cdctx.arc(cr.x, cr.y, cr.r, 0, Math.PI * 2);
      cdctx.fill();
    }

    // Glowing molten magma scars where live Seismic bombs carved deep into the crust!
    for (const ic of planet.impactCraters || []) {
      const cx = Math.cos(ic.ang) * (ic.r + 2);
      const cy = Math.sin(ic.ang) * (ic.r + 2);
      const scarR = Math.max(8, ic.depth * 1.15);
      const lava = cdctx.createRadialGradient(cx, cy, 1, cx, cy, scarR);
      lava.addColorStop(0, 'rgba(255,235,155,0.95)');
      lava.addColorStop(0.4, 'rgba(255,112,42,0.75)');
      lava.addColorStop(0.75, 'rgba(30,10,6,0.55)');
      lava.addColorStop(1, 'rgba(0,0,0,0)');
      cdctx.fillStyle = lava;
      cdctx.beginPath();
      cdctx.arc(cx, cy, scarR, 0, Math.PI * 2);
      cdctx.fill();
    }

    // Crisp illuminated rocky crust bevel
    cdctx.strokeStyle = isCobalt ? 'rgba(185,220,255,0.42)' : 'rgba(255,220,180,0.42)';
    cdctx.lineWidth = 2.6;
    cdctx.stroke(path);
    cdctx.restore();

    // Clip night emissive map + add glowing magma scars to night emissive too!
    const clippedNight = makeOffscreen(size, size);
    const cnctx = clippedNight.getContext('2d');
    cnctx.save();
    cnctx.translate(half, half);
    cnctx.clip(path);
    cnctx.drawImage(nightC, -half, -half);
    for (const ic of planet.impactCraters || []) {
      const cx = Math.cos(ic.ang) * (ic.r + 2);
      const cy = Math.sin(ic.ang) * (ic.r + 2);
      const scarR = Math.max(10, ic.depth * 1.3);
      const lava = cnctx.createRadialGradient(cx, cy, 1, cx, cy, scarR);
      lava.addColorStop(0, 'rgba(255,230,140,1)');
      lava.addColorStop(0.45, 'rgba(255,95,30,0.8)');
      lava.addColorStop(1, 'rgba(0,0,0,0)');
      cnctx.fillStyle = lava;
      cnctx.beginPath();
      cnctx.arc(cx, cy, scarR, 0, Math.PI * 2);
      cnctx.fill();
    }
    cnctx.restore();

    planet.dirtyTexture = false;
    const entry = { day: clippedDay, night: clippedNight, half };
    planetTextures.set(planet, entry);
    return entry;
  }

  function getPlanetTexture(planet) {
    let entry = planetTextures.get(planet);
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

  function drawFullBleedCosmos(simTime) {
    const cw = canvas.width;
    const ch = canvas.height;
    const neb = ensureNebulaBackdrop();

    // Scale nebula to cover entire viewport edge-to-edge (no dead black letterbox bars!)
    const coverScale = Math.max(cw / neb.width, ch / neb.height);
    const dw = neb.width * coverScale;
    const dh = neb.height * coverScale;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(neb, (cw - dw) * 0.5, (ch - dh) * 0.5, dw, dh);

    // Full-viewport twinkling starfield
    const dpr = win.devicePixelRatio || 1;
    for (const s of stars) {
      const tw = 0.65 + 0.35 * Math.sin(simTime * s.speed + s.phase);
      ctx.globalAlpha = s.a * tw;
      ctx.fillStyle = s.color;
      ctx.beginPath();
      ctx.arc(s.u * cw, s.v * ch, s.r * dpr * 0.72, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  function drawArenaFrame(state) {
    const hasRicochet = state.mutatorId === 'ricochet' || state.turrets.some((t) => hasCard(t, 'ricochet'));
    ctx.save();
    ctx.strokeStyle = hasRicochet ? 'rgba(124,232,255,0.28)' : 'rgba(155,190,255,0.09)';
    ctx.lineWidth = hasRicochet ? 2.5 : 1.5;
    if (hasRicochet) {
      ctx.strokeRect(4, 4, WORLD_W - 8, WORLD_H - 8);
    } else {
      // Subtle holographic corner brackets instead of a heavy box
      const L = 42;
      const m = 10;
      ctx.beginPath();
      ctx.moveTo(m, m + L); ctx.lineTo(m, m); ctx.lineTo(m + L, m);
      ctx.moveTo(WORLD_W - m - L, m); ctx.lineTo(WORLD_W - m, m); ctx.lineTo(WORLD_W - m, m + L);
      ctx.moveTo(m, WORLD_H - m - L); ctx.lineTo(m, WORLD_H - m); ctx.lineTo(m + L, WORLD_H - m);
      ctx.moveTo(WORLD_W - m - L, WORLD_H - m); ctx.lineTo(WORLD_W - m, WORLD_H - m); ctx.lineTo(WORLD_W - m, WORLD_H - m - L);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawSun(state) {
    const { sun, grazeR, simTime, projectiles, system, sunCharge, flarePhase, flareTimer, flareRadius } = state;
    const pulse = 1 + 0.04 * Math.sin(simTime * 2.1);
    const suns = sunBodiesAt(system, simTime);
    const anyInGraze = projectiles.some((p) => p.inGraze || p.boosted);
    const sunTex = ensureSunTexture();

    // Outer volumetric bloom
    if (system.isBlackHole) {
      drawGlow('violet', sun.x, sun.y, grazeR * 1.75 * pulse, 0.52);
      drawGlow('gold', sun.x, sun.y, sun.r * 2.9 * pulse, 0.45);
    } else {
      for (const s of suns) {
        drawGlow('orange', s.x, s.y, s.r * 3.5 * pulse, 0.44);
        drawGlow('gold', s.x, s.y, s.r * 2.05 * pulse, 0.58);
      }
    }

    // Binary star helical Roche-lobe plasma stream
    if (system.isBinary && suns.length === 2) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      const mx = (suns[0].x + suns[1].x) * 0.5;
      const my = (suns[0].y + suns[1].y) * 0.5;
      const perpX = -(suns[1].y - suns[0].y) * 0.35;
      const perpY = (suns[1].x - suns[0].x) * 0.35;
      for (const sign of [-1, 1]) {
        ctx.strokeStyle = sign > 0 ? 'rgba(255,195,95,0.52)' : 'rgba(255,130,60,0.38)';
        ctx.lineWidth = sign > 0 ? 7 : 4;
        ctx.beginPath();
        ctx.moveTo(suns[0].x, suns[0].y);
        ctx.quadraticCurveTo(mx + perpX * sign, my + perpY * sign, suns[1].x, suns[1].y);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Graze Ring + Solar Instability Charge Arc
    ctx.save();
    ctx.strokeStyle = anyInGraze ? 'rgba(255,232,128,0.72)' : 'rgba(255,214,102,0.24)';
    ctx.lineWidth = anyInGraze ? 2.2 : 1.5;
    ctx.setLineDash([4, 9]);
    ctx.lineDashOffset = -simTime * 18;
    ctx.beginPath();
    ctx.arc(sun.x, sun.y, grazeR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    if (sunCharge > 0 || flarePhase === 'telegraph') {
      const chargeRatio = flarePhase === 'telegraph' ? 1 : Math.min(1, sunCharge / FLARE_CHARGE_MAX);
      ctx.strokeStyle = flarePhase === 'telegraph'
        ? `rgba(255,95,70,${0.55 + 0.45 * Math.sin(simTime * 16)})`
        : 'rgba(255,178,70,0.68)';
      ctx.lineWidth = flarePhase === 'telegraph' ? 4 : 2.6;
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, grazeR + 5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * chargeRatio);
      ctx.stroke();
    }

    if (flarePhase === 'telegraph') {
      const warnR = grazeR + 12 + Math.sin(simTime * 18) * 4;
      ctx.strokeStyle = 'rgba(255,110,64,0.5)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, warnR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = 'rgba(255,185,120,0.92)';
      ctx.font = '800 13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`SOLAR FLARE IN ${flareTimer.toFixed(1)}s — HIDE IN PLANET SHADOW CONE`, sun.x, sun.y - grazeR - 18);
    }

    if (flarePhase === 'sweeping') {
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = 'rgba(255,165,70,0.75)';
      ctx.lineWidth = 14;
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, flareRadius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,248,210,0.88)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, flareRadius, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    // Crackling plasma tendrils leaping from star to shots inside graze ring
    for (const p of projectiles) {
      if (!p.inGraze) continue;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = 'rgba(255,220,120,0.78)';
      ctx.lineWidth = 2.6;
      const midX = (sun.x + p.x) * 0.5 + Math.sin(simTime * 26 + p.id) * 14;
      const midY = (sun.y + p.y) * 0.5 + Math.cos(simTime * 26 + p.id) * 14;
      ctx.beginPath();
      ctx.moveTo(sun.x, sun.y);
      ctx.quadraticCurveTo(midX, midY, p.x, p.y);
      ctx.stroke();
      ctx.restore();
    }

    // Event Horizon (Gargantua-style gravitational lensing photon ring!)
    if (system.isBlackHole) {
      ctx.save();
      ctx.translate(sun.x, sun.y);
      ctx.globalCompositeOperation = 'lighter';

      // Gravitationally lensed upper & lower arched photon halos
      for (const tilt of [-0.26, 0.26]) {
        ctx.save();
        ctx.rotate(tilt);
        ctx.strokeStyle = 'rgba(255,188,92,0.58)';
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.ellipse(0, 0, sun.r * 1.55, sun.r * 1.38, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // Swirling relativistic accretion disk
      ctx.save();
      ctx.rotate(-0.24);
      const diskGrad = ctx.createLinearGradient(-sun.r * 2.5, 0, sun.r * 2.5, 0);
      diskGrad.addColorStop(0, 'rgba(165,115,255,0.2)');
      diskGrad.addColorStop(0.28, 'rgba(255,190,95,0.85)');
      diskGrad.addColorStop(0.5, 'rgba(255,248,225,0.95)');
      diskGrad.addColorStop(0.72, 'rgba(255,145,70,0.75)');
      diskGrad.addColorStop(1, 'rgba(155,105,255,0.2)');
      ctx.strokeStyle = diskGrad;
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.ellipse(0, 0, sun.r * 2.4, sun.r * 0.52, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      ctx.restore();

      // Pitch-black singularity + razor photon ring
      ctx.save();
      ctx.fillStyle = '#020106';
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, sun.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#ffe7a0';
      ctx.lineWidth = 2.4;
      ctx.stroke();
      ctx.restore();
      return;
    }

    // Boiling domain-warped photosphere stars
    for (const s of suns) {
      ctx.save();

      // Magnetic solar prominence arches
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < 4; i++) {
        const a = simTime * 0.28 + (i * Math.PI) / 2;
        const a2 = a + 0.42;
        const x1 = s.x + Math.cos(a) * (s.r * 0.94);
        const y1 = s.y + Math.sin(a) * (s.r * 0.94);
        const x2 = s.x + Math.cos(a2) * (s.r * 0.94);
        const y2 = s.y + Math.sin(a2) * (s.r * 0.94);
        const cx = s.x + Math.cos((a + a2) * 0.5) * (s.r * (1.30 + 0.08 * Math.sin(simTime * 2.7 + i)));
        const cy = s.y + Math.sin((a + a2) * 0.5) * (s.r * (1.30 + 0.08 * Math.sin(simTime * 2.7 + i)));
        ctx.strokeStyle = 'rgba(255,156,64,0.52)';
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.quadraticCurveTo(cx, cy, x2, y2);
        ctx.stroke();
      }
      ctx.globalCompositeOperation = 'source-over';

      // Clip dual counter-rotating turbulent granulation textures inside star disc!
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      ctx.clip();

      ctx.save();
      ctx.translate(s.x, s.y);
      ctx.rotate(simTime * 0.09);
      ctx.drawImage(sunTex, -s.r * 1.04, -s.r * 1.04, s.r * 2.08, s.r * 2.08);
      ctx.restore();

      ctx.save();
      ctx.translate(s.x, s.y);
      ctx.rotate(-simTime * 0.065 + 1.2);
      ctx.globalAlpha = 0.48;
      ctx.globalCompositeOperation = 'lighter';
      ctx.drawImage(sunTex, -s.r * 1.04, -s.r * 1.04, s.r * 2.08, s.r * 2.08);
      ctx.restore();

      // Astrophysical limb darkening + subtle hot core glow
      const limb = ctx.createRadialGradient(s.x, s.y, s.r * 0.35, s.x, s.y, s.r);
      limb.addColorStop(0, 'rgba(255,252,230,0.22)');
      limb.addColorStop(0.7, 'rgba(255,160,55,0)');
      limb.addColorStop(1, 'rgba(185,48,12,0.58)');
      ctx.fillStyle = limb;
      ctx.fillRect(s.x - s.r, s.y - s.r, s.r * 2, s.r * 2);

      ctx.restore();
    }
  }

  /** Draw real physical eclipse umbra cones extending away from the sun behind each planet! */
  function drawPlanetaryShadows(state) {
    const { sun, planets, flarePhase } = state;
    const isFlare = flarePhase === 'telegraph' || flarePhase === 'sweeping';
    for (const p of planets) {
      const ang = Math.atan2(p.y - sun.y, p.x - sun.x);
      const len = 340;
      const rNear = p.baseR * 0.96;
      const rFar = p.baseR * 1.22;

      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(ang);
      const grad = ctx.createLinearGradient(0, 0, len, 0);
      grad.addColorStop(0, isFlare ? 'rgba(4,12,30,0.72)' : 'rgba(2,4,12,0.44)');
      grad.addColorStop(0.65, isFlare ? 'rgba(6,16,38,0.34)' : 'rgba(2,4,12,0.14)');
      grad.addColorStop(1, 'rgba(2,4,12,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(0, -rNear);
      ctx.lineTo(len, -rFar);
      ctx.lineTo(len, rFar);
      ctx.lineTo(0, rNear);
      ctx.closePath();
      ctx.fill();

      if (isFlare) {
        ctx.strokeStyle = 'rgba(124,232,255,0.38)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 8]);
        ctx.beginPath();
        ctx.moveTo(0, -rNear); ctx.lineTo(len * 0.72, -rFar * 0.96);
        ctx.moveTo(0, rNear); ctx.lineTo(len * 0.72, rFar * 0.96);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  function drawOrbitTracksAndWakes(state) {
    const { sun, planets, simTime } = state;

    ctx.save();
    ctx.strokeStyle = 'rgba(180,205,255,0.08)';
    ctx.lineWidth = 1.3;
    ctx.setLineDash([4, 12]);
    for (const p of planets) {
      ctx.beginPath();
      ctx.ellipse(sun.x, sun.y, p.Rx, p.Ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    for (const p of planets) {
      const wakeSpan = p.period * 0.16;
      const steps = 22;
      ctx.save();
      for (let i = 0; i < steps; i++) {
        const t0 = simTime - (i / steps) * wakeSpan;
        const t1 = simTime - ((i + 1) / steps) * wakeSpan;
        const c0 = planetPosAt(p, t0, sun);
        const c1 = planetPosAt(p, t1, sun);
        const alpha = (1 - i / steps) * 0.36;
        ctx.strokeStyle = p.biome === 'rust'
          ? `rgba(255,157,92,${alpha})`
          : `rgba(107,140,255,${alpha})`;
        ctx.lineWidth = (1 - i / steps) * 3.5 + 0.6;
        ctx.beginPath();
        ctx.moveTo(c0.x, c0.y);
        ctx.lineTo(c1.x, c1.y);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  function drawPlanet(p, sun, flarePhase, simTime) {
    const path = getPlanetPath(p);
    const tex = getPlanetTexture(p);
    const sunAngle = Math.atan2(sun.y - p.y, sun.x - p.x);

    // Soft planetary atmospheric scatter halo
    drawGlow(p.biome === 'rust' ? 'orange' : 'cyan', p.x, p.y, p.maxR * 1.72, 0.28);

    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rot);

    // 1) Pre-baked procedural fBm terrain crust
    ctx.drawImage(tex.day, -tex.half, -tex.half);

    // 2) Clip dynamic heliocentric lighting & drifting cloud bands to terrain silhouette
    ctx.clip(path);

    // Subtle high-altitude drifting cloud bands rotating slightly faster than crust
    ctx.save();
    ctx.rotate(simTime * (p.biome === 'rust' ? -0.04 : 0.05));
    ctx.strokeStyle = p.biome === 'rust' ? 'rgba(255,220,185,0.11)' : 'rgba(205,232,255,0.14)';
    ctx.lineWidth = 6;
    ctx.lineCap = 'round';
    for (let i = 0; i < 3; i++) {
      const a = i * 2.1 + 0.4;
      ctx.beginPath();
      ctx.arc(0, 0, p.baseR * (0.48 + i * 0.16), a, a + 1.15);
      ctx.stroke();
    }
    ctx.restore();

    // 3) Heliocentric day/night terminator aligned directly to sun vector
    const localSun = sunAngle - p.rot;
    const lx = Math.cos(localSun);
    const ly = Math.sin(localSun);
    const term = ctx.createLinearGradient(
      lx * p.maxR,
      ly * p.maxR,
      -lx * p.maxR,
      -ly * p.maxR,
    );
    term.addColorStop(0, 'rgba(255,244,210,0.28)');
    term.addColorStop(0.36, 'rgba(0,0,0,0)');
    term.addColorStop(0.70, 'rgba(2,6,20,0.62)');
    term.addColorStop(1, 'rgba(1,3,12,0.88)');
    ctx.fillStyle = term;
    ctx.fillRect(-p.maxR - 4, -p.maxR - 4, (p.maxR + 4) * 2, (p.maxR + 4) * 2);

    // 4) Glowing volcanic magma fissures & deep Seismic crater scars!
    // Mask fissures to glow intensely on the dark night hemisphere while staying subtle in daylight!
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, p.maxR + 4, localSun + Math.PI * 0.42, localSun + Math.PI * 1.58);
    ctx.lineTo(0, 0);
    ctx.closePath();
    ctx.clip();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.72;
    ctx.drawImage(tex.night, -tex.half, -tex.half);
    ctx.restore();

    // 5) Crisp sunlit atmospheric Fresnel crescent
    ctx.strokeStyle = p.biome === 'rust' ? 'rgba(255,212,158,0.72)' : 'rgba(155,215,255,0.72)';
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.arc(0, 0, p.baseR * 0.96, localSun - 1.18, localSun + 1.18);
    ctx.stroke();

    if (flarePhase === 'telegraph' || flarePhase === 'sweeping') {
      ctx.strokeStyle = 'rgba(124,232,255,0.82)';
      ctx.lineWidth = 3.6;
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

  function drawSatellites(state) {
    const { satellites, sun, turrets, simTime } = state;
    if (!satellites || satellites.length === 0) return;

    for (const sat of satellites) {
      const color = sat.owner === 1 ? '#ff8b8b' : '#6be0ff';
      const enemy = turrets[sat.owner === 1 ? 1 : 0];

      // Faint circular orbit ring for the active satellite
      ctx.save();
      ctx.strokeStyle = 'rgba(52,211,153,0.18)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 7]);
      ctx.beginPath();
      ctx.arc(sun.x, sun.y, sat.orbitR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      // Subtle scanner beam pointing toward enemy
      if (enemy) {
        const ang = Math.atan2(enemy.y - sat.y, enemy.x - sat.x);
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.strokeStyle = 'rgba(52,211,153,0.18)';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([4, 6]);
        ctx.beginPath();
        ctx.moveTo(sat.x, sat.y);
        ctx.lineTo(sat.x + Math.cos(ang) * 90, sat.y + Math.sin(ang) * 90);
        ctx.stroke();
        ctx.restore();
      }

      drawGlow('mint', sat.x, sat.y, 26, 0.45);
      ctx.save();
      ctx.translate(sat.x, sat.y);
      ctx.rotate(sat.angle + Math.PI / 2);

      // Twin solar-panel wings
      ctx.fillStyle = '#1e3a5f';
      ctx.strokeStyle = '#34d399';
      ctx.lineWidth = 1.4;
      ctx.fillRect(-16, -3.5, 10, 7);
      ctx.strokeRect(-16, -3.5, 10, 7);
      ctx.fillRect(6, -3.5, 10, 7);
      ctx.strokeRect(6, -3.5, 10, 7);

      // Core satellite hull
      ctx.fillStyle = '#0e172a';
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(0, 0, 6.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Blinking telemetry LED
      ctx.fillStyle = Math.sin(simTime * 12 + sat.id) > 0 ? '#34d399' : '#ffffff';
      ctx.beginPath();
      ctx.arc(0, 0, 2.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function drawComets(state) {
    const { comets, sun } = state;
    if (!comets || comets.length === 0) return;
    for (const cm of comets) {
      // Shimmering curved dust tail along trajectory
      if (cm.trail && cm.trail.length > 1) {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        for (let i = 1; i < cm.trail.length; i++) {
          const a = cm.trail[i - 1];
          const b = cm.trail[i];
          const k = i / cm.trail.length;
          ctx.strokeStyle = `rgba(165,243,252,${k * 0.65})`;
          ctx.lineWidth = k * 9;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
        ctx.restore();
      }

      // Secondary straight blue ion tail blown away from the sun!
      const away = Math.atan2(cm.y - sun.y, cm.x - sun.x);
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      const grad = ctx.createLinearGradient(cm.x, cm.y, cm.x + Math.cos(away) * 110, cm.y + Math.sin(away) * 110);
      grad.addColorStop(0, 'rgba(124,225,255,0.65)');
      grad.addColorStop(1, 'rgba(124,225,255,0)');
      ctx.strokeStyle = grad;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(cm.x, cm.y);
      ctx.lineTo(cm.x + Math.cos(away) * 110, cm.y + Math.sin(away) * 110);
      ctx.stroke();
      ctx.restore();

      drawGlow('ice', cm.x, cm.y, 38, 0.72);
      ctx.save();
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(cm.x, cm.y, cm.r * 0.7, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function drawWells(wells, simTime) {
    for (const w of wells) {
      const k = Math.min(1, w.life / Math.min(1, w.maxLife));
      drawGlow('violet', w.x, w.y, 82, 0.58 * k);
      ctx.save();
      ctx.translate(w.x, w.y);
      ctx.rotate(simTime * 2.8);
      for (let i = 0; i < 3; i++) {
        const rr = 18 + i * 16;
        ctx.strokeStyle = `rgba(185,140,255,${(0.68 - i * 0.16) * k})`;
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
      drawGlow(isRepair ? 'mint' : 'cyan', pod.x, pod.y, 34, 0.48);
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

      ctx.rotate(-simTime * 1.6);
      ctx.fillStyle = color;
      ctx.font = '800 12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(isRepair ? '+' : '⚡', 0, 1);
      ctx.restore();
    }
  }

  function drawTurret(t, state) {
    const { ruleset, simTime, turnMode, wegoSubPhase } = state;
    const owner = t.color;
    const weapon = WEAPONS[t.weapon || 0] || WEAPONS[0];
    const recoilShift = (t.recoil || 0) * 10;

    drawGlow(t.id === 1 ? 'coral' : 'cyan', t.x, t.y, t.flash > 0 ? 60 : 36, t.flash > 0 ? 0.75 : 0.26);

    // 1) Diegetic status rings
    if (ruleset === 'duel') {
      const ringR = 27;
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

      ctx.beginPath();
      ctx.strokeStyle = owner;
      ctx.globalAlpha = 0.72;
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
    ctx.fillStyle = '#1b243b';
    ctx.strokeStyle = owner;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(-17, -6, 34, 12, 5);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // 3) Articulated Gun Barrel
    ctx.save();
    ctx.translate(t.x, t.y);
    ctx.rotate(t.aim);
    const bx = -recoilShift;
    ctx.fillStyle = '#162036';
    ctx.strokeStyle = owner;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.roundRect(bx + 4, -5.5, BARREL_LEN - 6, 11, 3);
    ctx.fill();
    ctx.stroke();

    const coilW = Math.max(4, (BARREL_LEN - 18) * t.power);
    ctx.fillStyle = ruleset === 'duel' ? weapon.color : '#ffffff';
    ctx.globalAlpha = 0.35 + 0.65 * t.power;
    ctx.fillRect(bx + 9, -2, coilW, 4);
    ctx.globalAlpha = 1;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(bx + BARREL_LEN - 7, -6, 7, 12);
    ctx.restore();

    // 4) Armored Dome + Energy Core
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

    // 5) WeGo Lock-In ring indicator during planning
    if (turnMode === 'wego' && wegoSubPhase === 'plan' && state.phase === 'playing') {
      ctx.save();
      ctx.font = '800 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = t.lockedIn ? '#34d399' : '#ffd166';
      ctx.fillText(t.lockedIn ? 'LOCKED ✔' : 'AIMING…', t.x, t.y - 36);
      ctx.restore();
    }

    // 6) Active Pulse Deflector Shield
    if (t.shieldTimer > 0) {
      drawGlow('cyan', t.x, t.y, 54, 0.38);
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
    const isHyperOrbit = (p.orbitTier || 0) >= 2;
    const baseColor = isHyperOrbit
      ? '#7ce8ff'
      : p.boosted
        ? '#ffd166'
        : (p.weapon > 0 ? weapon.color : (p.owner === 1 ? '#ff6b6b' : '#4dd0ff'));
    const glowKey = isHyperOrbit
      ? 'ice'
      : p.boosted
        ? 'gold'
        : (p.weapon === 1 ? 'violet' : p.weapon === 2 ? 'orange' : p.weapon === 3 ? 'violet' : p.weapon === 4 ? 'mint' : (p.owner === 1 ? 'coral' : 'cyan'));

    if (p.trail && p.trail.length > 1) {
      const n = p.trail.length;
      const halfW = isHyperOrbit ? 7.5 : p.boosted ? 6.5 : 4.2;

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 1; i < n; i++) {
        const a = p.trail[i - 1];
        const b = p.trail[i];
        const k = i / n;
        ctx.strokeStyle = baseColor;
        ctx.globalAlpha = k * (p.boosted || isHyperOrbit ? 0.88 : 0.56);
        ctx.lineWidth = Math.max(0.8, k * halfW * 1.45);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();

        if (k > 0.35) {
          ctx.strokeStyle = '#ffffff';
          ctx.globalAlpha = k * (p.boosted || isHyperOrbit ? 0.78 : 0.4);
          ctx.lineWidth = Math.max(0.5, k * halfW * 0.45);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    drawGlow(glowKey, p.x, p.y, isHyperOrbit ? 40 : p.boosted ? 34 : 20, isHyperOrbit ? 0.95 : p.boosted ? 0.9 : 0.65);

    if (p.boosted || isHyperOrbit) {
      const ang = Math.atan2(p.vy, p.vx);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(ang);
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = isHyperOrbit ? 'rgba(165,243,252,0.92)' : 'rgba(255,245,190,0.88)';
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.arc(0, 0, PROJ_R * 2.2, -0.95, 0.95);
      ctx.stroke();
      ctx.restore();
    }

    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(p.x, p.y, PROJ_R * (isHyperOrbit ? 1.35 : p.boosted ? 1.25 : 1), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawTrajectoryPreview(state, turret, showTelemetry = false) {
    const enemy = state.turrets[turret.id === 1 ? 1 : 0];
    const weaponId = state.ruleset === 'duel' ? (turret.weapon || 0) : 0;

    // Faint previous-shot memory ghost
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

    let steps = state.ruleset === 'duel' ? PREVIEW_TACTICAL_STEPS : PREVIEW_STEPS;
    if (state.ruleset === 'duel') {
      if (state.turnMode === 'wego' && state.wegoSubPhase === 'plan') steps = 145;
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
      const col = pt.orbitTier >= 2 ? '#7ce8ff' : pt.boosted ? '#ffd166' : turret.color;
      ctx.fillStyle = col;
      ctx.globalAlpha = (pt.boosted || pt.orbitTier >= 2 ? 0.92 : 0.58) * (1 - pt.step / steps);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.boosted || pt.orbitTier >= 2 ? 3.5 : 2.6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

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
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = 1.8;
      ctx.strokeRect(-5, -5, 10, 10);
      ctx.restore();
    }

    // Sleek diegetic telemetry badge beside the aim vector (power % + Graze/Orbit lock)
    if (showTelemetry) {
      const tx = turret.x + Math.cos(turret.aim) * (BARREL_LEN + 26);
      const ty = turret.y + Math.sin(turret.aim) * (BARREL_LEN + 26);
      const pct = Math.round(turret.power * 100);
      const badge = preview.orbitTier >= 2
        ? ' · 360° ORBIT'
        : preview.boosted
          ? ` · ${state.system.grazeMult || 2}× GRAZE`
          : preview.endReason === 'turret'
            ? ' · LOCK'
            : '';

      ctx.save();
      ctx.font = '800 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = 'rgba(2,4,12,0.85)';
      const label = `${pct}%${badge}`;
      ctx.strokeText(label, tx, ty - 10);
      ctx.fillStyle = preview.boosted || preview.orbitTier >= 2 ? '#ffd166' : '#e8eefc';
      ctx.fillText(label, tx, ty - 10);
      ctx.restore();
    }
  }

  function drawEmotes(state) {
    if (!state.emotes || state.emotes.length === 0) return;
    for (const em of state.emotes) {
      const t = state.turrets[em.playerId - 1];
      if (!t) continue;
      const alpha = Math.min(1, em.life * 2);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.font = '800 13px system-ui, sans-serif';
      const w = ctx.measureText(em.text).width + 20;
      const bx = t.x - w / 2;
      const by = t.y - 80;
      ctx.fillStyle = 'rgba(8,14,30,0.9)';
      ctx.strokeStyle = t.color;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.roundRect(bx, by, w, 26, 13);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(em.text, t.x, by + 13);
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
      beams,
      fx,
      particles,
      rings,
      popups,
      simTime,
      phase,
      countdown,
      shake,
      flarePhase,
      cameraZoom,
      cameraFocus,
    } = state;

    const localPlayerId = renderOpts.localPlayerId || 0;
    const showAimTelemetry = !!renderOpts.showAimTelemetry;

    // 1) Full-bleed edge-to-edge infinite cosmos & stars (zero letterbox bars!)
    drawFullBleedCosmos(simTime);

    // 2) World space with cinematic camera zoom + damped spring screen shake
    const zoom = cameraZoom || 1;
    const fxFocus = cameraFocus ? cameraFocus.x : WORLD_W * 0.5;
    const fyFocus = cameraFocus ? cameraFocus.y : WORLD_H * 0.5;
    const sx = shake > 0.2 ? (Math.random() - 0.5) * shake * 2 : 0;
    const sy = shake > 0.2 ? (Math.random() - 0.5) * shake * 2 : 0;

    ctx.save();
    ctx.setTransform(view.scale, 0, 0, view.scale, view.ox + sx * view.scale, view.oy + sy * view.scale);
    if (zoom > 1.001) {
      ctx.translate(WORLD_W * 0.5, WORLD_H * 0.5);
      ctx.scale(zoom, zoom);
      ctx.translate(-WORLD_W * 0.5 - (fxFocus - WORLD_W * 0.5) * 0.35, -WORLD_H * 0.5 - (fyFocus - WORLD_H * 0.5) * 0.35);
    }

    drawArenaFrame(state);
    drawOrbitTracksAndWakes(state);
    drawPlanetaryShadows(state);
    drawSun(state);
    drawWells(wells || [], simTime);
    drawPods(pods || [], simTime);
    drawSatellites(state);
    drawComets(state);

    // Holographic 1.5s future planet outlines
    ctx.save();
    ctx.setLineDash([5, 7]);
    ctx.lineWidth = 1.5;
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
    for (const p of planets) drawPlanet(p, sun, flarePhase, simTime);

    if (phase === 'playing' || phase === 'countdown') {
      for (const t of turrets) {
        if (!t.connected) continue;
        if (t.isBot && localPlayerId > 0) continue;
        if (localPlayerId > 0 && t.id !== localPlayerId) continue;
        drawTrajectoryPreview(state, t, showAimTelemetry && t.id === localPlayerId);
      }
    }

    for (const t of turrets) drawTurret(t, state);
    for (const p of projectiles) drawProjectile(p);

    // Satellite Laser Beams
    for (const b of beams || []) {
      const k = b.life / b.maxLife;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = b.color;
      ctx.globalAlpha = k * 0.9;
      ctx.lineWidth = 5 * k;
      ctx.beginPath();
      ctx.moveTo(b.x1, b.y1);
      ctx.lineTo(b.x2, b.y2);
      ctx.stroke();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.8 * k;
      ctx.stroke();
      ctx.restore();
    }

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

    drawEmotes(state);

    // Floating damage / Solar Boost / Orbit popups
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
      ctx.globalAlpha = 0.88;
      ctx.fillStyle = '#e8eefc';
      ctx.font = '900 150px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(n), WORLD_W / 2, WORLD_H / 2);
      ctx.restore();
    }
    ctx.restore();
  }

  return { view, resize, render };
}
