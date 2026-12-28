/* ==========================================================================
 * Orbital Artillery — Procedural Web Audio SFX + Adaptive Space Synth Bed
 * ==========================================================================
 *
 * Zero-dependency Web Audio engine providing:
 *   • Tactile weapon launches, sun-graze swells, orbital loop harmonics,
 *     satellite lasers, comet shatters, shield parries, craters, and flares
 *   • Optional adaptive interstellar synth pad that breathes and intensifies
 *     dynamically during Solar Flares, Sudden Death, and low-HP clutches
 *   • Safe no-op in headless/Node test runtimes
 * ========================================================================== */

import { Foley } from './foley.js';

export function createAudioEngine(win = globalThis) {
  let ctx = null;
  let foley = null;
  let muted = false;
  let musicEnabled = true;
  let noiseBuf = null;
  let lastTickAt = 0;

  // Ambient adaptive synth nodes
  let musicNodes = null;

  try {
    muted = win.localStorage?.getItem('oa-muted') === '1';
    musicEnabled = win.localStorage?.getItem('oa-music') !== '0';
  } catch {}

  function ensureContext() {
    if (muted) return null;
    if (ctx) {
      if (ctx.state === 'suspended') {
        try { ctx.resume(); } catch {}
      }
      return ctx;
    }
    const Ctor = win.AudioContext || win.webkitAudioContext;
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      foley = new Foley(ctx, ctx.destination);
      noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
      const data = noiseBuf.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
      if (musicEnabled) startMusicBed(ctx);
      return ctx;
    } catch {
      return null;
    }
  }

  function startMusicBed(c) {
    if (musicNodes || !c || muted || !musicEnabled) return;
    try {
      const master = c.createGain();
      master.gain.setValueAtTime(0.0001, c.currentTime);
      master.gain.linearRampToValueAtTime(0.055, c.currentTime + 2.2);

      const filter = c.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(420, c.currentTime);
      filter.Q.setValueAtTime(1.4, c.currentTime);

      // Slow breathing LFO modulating filter cutoff
      const lfo = c.createOscillator();
      const lfoGain = c.createGain();
      lfo.type = 'sine';
      lfo.frequency.setValueAtTime(0.11, c.currentTime);
      lfoGain.gain.setValueAtTime(140, c.currentTime);
      lfo.connect(lfoGain);
      lfoGain.connect(filter.frequency);
      lfo.start();

      // Warm Dm9 cosmic drone voices
      const freqs = [73.42, 110.0, 174.61, 220.0, 329.63];
      const oscs = freqs.map((f, idx) => {
        const o = c.createOscillator();
        const g = c.createGain();
        o.type = idx < 2 ? 'triangle' : 'sine';
        o.frequency.setValueAtTime(f, c.currentTime);
        o.detune.setValueAtTime((idx - 2) * 4.5, c.currentTime);
        g.gain.setValueAtTime(idx < 2 ? 0.34 : 0.16, c.currentTime);
        o.connect(g);
        g.connect(filter);
        o.start();
        return o;
      });

      filter.connect(master);
      master.connect(c.destination);
      musicNodes = { master, filter, lfo, oscs };
    } catch {
      musicNodes = null;
    }
  }

  function stopMusicBed() {
    if (!musicNodes) return;
    try {
      const { master, lfo, oscs } = musicNodes;
      if (ctx) {
        master.gain.cancelScheduledValues(ctx.currentTime);
        master.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.15);
      }
      setTimeout(() => {
        try { lfo.stop(); } catch {}
        for (const o of oscs) { try { o.stop(); } catch {} }
      }, 450);
    } catch {}
    musicNodes = null;
  }

  function updateMusicTension(tension = 0) {
    if (!musicNodes || !ctx) return;
    const t = Math.max(0, Math.min(1, tension));
    try {
      musicNodes.filter.frequency.setTargetAtTime(400 + t * 950, ctx.currentTime, 0.35);
      musicNodes.master.gain.setTargetAtTime(0.048 + t * 0.036, ctx.currentTime, 0.35);
    } catch {}
  }

  function unlock() {
    const c = ensureContext();
    if (c && musicEnabled && !musicNodes) startMusicBed(c);
  }

  function setMuted(next) {
    muted = !!next;
    try { win.localStorage?.setItem('oa-muted', muted ? '1' : '0'); } catch {}
    if (muted) { foley?.stop(); stopMusicBed(); }
    else if (musicEnabled && ctx) startMusicBed(ctx);
    return muted;
  }

  function isMuted() {
    return muted;
  }

  function setMusicEnabled(next) {
    musicEnabled = !!next;
    try { win.localStorage?.setItem('oa-music', musicEnabled ? '1' : '0'); } catch {}
    if (!musicEnabled) stopMusicBed();
    else if (!muted) {
      const c = ensureContext();
      if (c) startMusicBed(c);
    }
    return musicEnabled;
  }

  function isMusicEnabled() {
    return musicEnabled;
  }

  function noiseBurst(c, startTime, duration, freqStart, freqEnd, gainPeak, q = 1.2) {
    if (!noiseBuf) return;
    const src = c.createBufferSource();
    src.buffer = noiseBuf;
    const filter = c.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.setValueAtTime(q, startTime);
    filter.frequency.setValueAtTime(freqStart, startTime);
    filter.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), startTime + duration);
    const gain = c.createGain();
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(gainPeak, startTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(c.destination);
    src.start(startTime);
    src.stop(startTime + duration + 0.02);
  }

  function tone(c, type, fStart, fEnd, duration, gainPeak, delay = 0) {
    const t0 = c.currentTime + delay;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(25, fStart), t0);
    osc.frequency.exponentialRampToValueAtTime(Math.max(25, fEnd), t0 + duration);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(gainPeak, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  function fire(weaponId = 0, power = 0.5) {
    const c = ensureContext();
    if (!c) return;
    const t0 = c.currentTime;
    const pScale = 0.8 + power * 0.45;
    // Breech snap precedes the main report.
    noiseBurst(c, t0, 0.036, 3900, 920, 0.16, 1.1);
    tone(c, 'triangle', 760, 91, 0.094, 0.15, 0.013);
    // A heavy slug drops the report. Lighter ordnance keeps its bright note.
    foley.play('fire', .6 + .4 * power, 0, weaponId === 2 ? .84 : weaponId === 0 ? .98 : 1.15);
    if (weaponId === 2) {
      tone(c, 'sawtooth', 140 * pScale, 36, 0.28, 0.22);
      noiseBurst(c, t0, 0.22, 650, 120, 0.20, 0.8);
    } else if (weaponId === 3) {
      tone(c, 'triangle', 420 * pScale, 150, 0.22, 0.16);
      tone(c, 'sine', 680, 320, 0.18, 0.10, 0.02);
    } else if (weaponId === 4) {
      tone(c, 'sine', 340 * pScale, 760, 0.18, 0.14);
      tone(c, 'triangle', 520, 980, 0.14, 0.10, 0.03);
    } else if (weaponId === 1) {
      tone(c, 'square', 310 * pScale, 110, 0.14, 0.12);
      noiseBurst(c, t0, 0.12, 1400, 320, 0.12, 1.4);
    } else {
      tone(c, 'triangle', 260 * pScale, 68, 0.18, 0.18);
      noiseBurst(c, t0, 0.14, 1100, 240, 0.14, 1.1);
    }
  }

  function graze() {
    const c = ensureContext();
    if (!c) return;
    foley.play('graze');
    const t0 = c.currentTime;
    tone(c, 'sawtooth', 260, 780, 0.36, 0.12, 0);
    tone(c, 'sine', 390, 1170, 0.38, 0.12, 0.02);
    noiseBurst(c, t0, 0.28, 800, 3400, 0.10, 2.2);
  }

  function orbitBoost(tier = 1) {
    const c = ensureContext();
    if (!c) return;
    if (tier >= 2) {
      // Glorious 360° Kepler Orbit chord!
      [587.33, 880, 1174.66, 1760].forEach((f, i) => {
        tone(c, 'sine', f, f * 1.03, 0.36, 0.11, i * 0.045);
      });
    } else {
      tone(c, 'sine', 440, 660, 0.20, 0.10, 0);
      tone(c, 'triangle', 660, 880, 0.22, 0.09, 0.05);
    }
  }

  function satDeploy() {
    const c = ensureContext();
    if (!c) return;
    foley.play('satDeploy');
    tone(c, 'sine', 520, 1040, 0.16, 0.12, 0);
    tone(c, 'triangle', 780, 1560, 0.18, 0.10, 0.06);
  }

  function satLaser() {
    const c = ensureContext();
    if (!c) return;
    foley.play('satLaser');
    tone(c, 'sawtooth', 1600, 420, 0.11, 0.09);
  }

  function cometShatter() {
    const c = ensureContext();
    if (!c) return;
    foley.play('crater', .78, 0, 1.25);
    [987.77, 1318.51, 1567.98, 2093].forEach((f, i) => {
      tone(c, 'sine', f, f * 0.96, 0.24, 0.10, i * 0.035);
    });
    noiseBurst(c, c.currentTime, 0.22, 3200, 1200, 0.11, 2.5);
  }

  function lockIn() {
    const c = ensureContext();
    if (!c) return;
    foley.play('lockIn');
    tone(c, 'sine', 640, 960, 0.10, 0.10);
  }

  function emote() {
    const c = ensureContext();
    if (!c) return;
    tone(c, 'sine', 740, 987, 0.09, 0.07, 0);
    tone(c, 'sine', 987, 1174, 0.11, 0.06, 0.05);
  }

  function split() {
    const c = ensureContext();
    if (!c) return;
    foley.play('split');
    tone(c, 'sine', 520, 920, 0.08, 0.12, 0);
    tone(c, 'sine', 660, 1180, 0.09, 0.11, 0.04);
    tone(c, 'sine', 820, 1420, 0.10, 0.10, 0.08);
  }

  function retro() {
    const c = ensureContext();
    if (!c) return;
    noiseBurst(c, c.currentTime, 0.14, 2400, 500, 0.13, 1.8);
    tone(c, 'triangle', 480, 180, 0.12, 0.11);
  }

  function airburst() {
    const c = ensureContext();
    if (!c) return;
    foley.play('airburst');
    tone(c, 'sawtooth', 200, 48, 0.24, 0.20);
    noiseBurst(c, c.currentTime, 0.26, 900, 110, 0.22, 0.9);
  }

  function wellDeploy() {
    const c = ensureContext();
    if (!c) return;
    tone(c, 'sine', 340, 58, 0.45, 0.20);
    tone(c, 'triangle', 680, 116, 0.35, 0.10, 0.02);
  }

  function impact(intensity = 0.6, onTurret = false) {
    const c = ensureContext();
    if (!c) return;
    const t0 = c.currentTime;
    const vol = Math.min(0.28, 0.10 + intensity * 0.16);
    const rate = (onTurret ? 1.11 : .98) - .21 * intensity;
    const hit = foley.play(onTurret ? 'direct' : 'crater', .38 + intensity * .76, 0, rate);
    noiseBurst(c, t0, 0.26 + intensity * 0.18, onTurret ? 1200 : 410, 75, hit ? vol * .72 : vol, 0.8);
    tone(c, 'sine', onTurret ? 180 : 120, 32, 0.28, vol * 1.1);
    if (onTurret) {
      tone(c, 'sine', 1430, 1380, 0.41, vol * 0.55, 0.011);
      tone(c, 'sine', 2190, 2140, 0.23, vol * 0.29, 0.019);
    } else {
      // Displaced soil lands after the crater opens.
      noiseBurst(c, t0 + 0.083, 0.19, 670, 145, vol * 0.38, 0.65);
    }
  }

  function shieldUp() {
    const c = ensureContext();
    if (!c) return;
    foley.play('shieldUp');
    tone(c, 'sine', 380, 760, 0.14, 0.12);
  }

  function parry() {
    const c = ensureContext();
    if (!c) return;
    tone(c, 'triangle', 980, 1840, 0.14, 0.16, 0);
    tone(c, 'sine', 1470, 2200, 0.22, 0.14, 0.03);
  }

  function vaporize() {
    const c = ensureContext();
    if (!c) return;
    foley.play('vaporize');
    noiseBurst(c, c.currentTime, 0.22, 3200, 900, 0.10, 2.5);
  }

  function pickup() {
    const c = ensureContext();
    if (!c) return;
    tone(c, 'sine', 523.25, 659.25, 0.11, 0.13, 0);
    tone(c, 'sine', 659.25, 1046.5, 0.18, 0.13, 0.07);
  }

  function flareWarn() {
    const c = ensureContext();
    if (!c) return;
    tone(c, 'sawtooth', 180, 240, 0.24, 0.09, 0);
    tone(c, 'sawtooth', 180, 240, 0.24, 0.09, 0.35);
  }

  function flareBoom() {
    const c = ensureContext();
    if (!c) return;
    tone(c, 'sawtooth', 160, 40, 0.65, 0.22);
    noiseBurst(c, c.currentTime, 0.65, 1200, 140, 0.18, 1.0);
  }

  function roundWin(isMatchWin = false) {
    const c = ensureContext();
    if (!c) return;
    const notes = isMatchWin ? [523.25, 659.25, 783.99, 1046.5] : [440, 554.37, 659.25];
    notes.forEach((f, idx) => tone(c, 'triangle', f, f * 1.005, 0.28, 0.14, idx * 0.09));
  }

  function tick() {
    const c = ensureContext();
    if (!c) return;
    const now = performance.now ? performance.now() : Date.now();
    if (now - lastTickAt < 45) return;
    lastTickAt = now;
    tone(c, 'sine', 960, 720, 0.025, 0.03);
  }

  return {
    unlock,
    setMuted,
    isMuted,
    setMusicEnabled,
    isMusicEnabled,
    updateMusicTension,
    fire,
    graze,
    orbitBoost,
    satDeploy,
    satLaser,
    cometShatter,
    lockIn,
    emote,
    split,
    retro,
    airburst,
    wellDeploy,
    impact,
    shieldUp,
    parry,
    vaporize,
    pickup,
    flareWarn,
    flareBoom,
    roundWin,
    tick,
  };
}
