/* ==========================================================================
 * Orbital Artillery — Screen Lobby, HUD & Banner DOM Controller
 * ========================================================================== */

import { UPGRADE_CARDS } from './physics.js';

export function createScreenUI(doc = document, win = window) {
  const lobbyEl = doc.getElementById('lobby');
  const hudEl = doc.getElementById('hud');
  const hudCodeEl = doc.getElementById('hud-code');
  const bannerEl = doc.getElementById('banner');
  const bannerMsgEl = doc.getElementById('banner-msg');
  const draftOverlayEl = doc.getElementById('draft-overlay');
  const draftTitleEl = doc.getElementById('draft-title');
  const draftSubEl = doc.getElementById('draft-sub');
  const draftGridEl = doc.getElementById('draft-grid');

  let bannerCallback = null;
  const lastScores = [-1, -1];
  const lastHp = [-1, -1];
  let lastDraftKey = '';

  function showRoomReady(code) {
    try { win.sessionStorage.setItem('oa-room', code); } catch {}
    doc.getElementById('room-code').textContent = code;
    doc.getElementById('hud-code-val').textContent = code;
    doc.getElementById('join-host').textContent = win.location.host;

    const joinUrl = `${win.location.origin}/controller.html?code=${code}`;
    const qrEl = doc.getElementById('qr');
    if (win.QRCode && typeof win.QRCode.toCanvas === 'function') {
      const c = doc.createElement('canvas');
      win.QRCode.toCanvas(c, joinUrl, { width: 164, margin: 1 }, (err) => {
        if (err) {
          qrEl.classList.add('empty');
          return;
        }
        qrEl.innerHTML = '';
        qrEl.appendChild(c);
        qrEl.classList.remove('empty');
      });
    } else {
      qrEl.classList.add('empty');
    }
  }

  function markPlayerConnection(playerId, up) {
    const el = doc.getElementById('conn-' + playerId);
    if (el) el.style.color = up ? (playerId === 1 ? '#ff6b6b' : '#4dd0ff') : '#55607a';
  }

  function updateLobby(network, localFlags = {}) {
    for (let id = 1; id <= 2; id++) {
      const slot = doc.getElementById('slot-' + id);
      if (!slot) continue;
      if (id === 1 && localFlags.p1Keyboard && !network.isPlayerReady(1)) {
        slot.dataset.state = 'ready';
        slot.querySelector('.status').textContent = 'keyboard ready ✔';
        continue;
      }
      if (id === 2 && localFlags.p2Bot && !network.isPlayerReady(2)) {
        slot.dataset.state = 'ready';
        slot.querySelector('.status').textContent = 'AI bot ready ✔';
        continue;
      }
      const { state, status } = network.getSlotState(id);
      slot.dataset.state = state;
      slot.querySelector('.status').textContent = status;
    }
  }

  function enterMatchView() {
    lobbyEl.classList.add('hidden');
    hudEl.classList.add('show');
    hudCodeEl.classList.add('show');
  }

  function showLobby() {
    lobbyEl.classList.remove('hidden');
  }

  function showBanner(state, text, color, seconds, cb) {
    bannerMsgEl.textContent = text;
    bannerMsgEl.style.color = color || '#fff';
    bannerEl.classList.add('show');
    state.bannerTimer = seconds;
    bannerCallback = cb || null;
  }

  function hideBanner(state) {
    bannerEl.classList.remove('show');
    if (state) state.bannerTimer = 0;
    const cb = bannerCallback;
    bannerCallback = null;
    if (cb) cb();
  }

  function syncScores(turrets, state, onPickDraft) {
    for (let i = 0; i < 2; i++) {
      const t = turrets[i];
      if (t.score !== lastScores[i]) {
        lastScores[i] = t.score;
        doc.getElementById('score-' + (i + 1)).textContent = t.score;
      }
      const hpEl = doc.getElementById('hp-' + (i + 1));
      if (hpEl) {
        const pct = Math.max(0, Math.round((t.hp / (t.maxHp || 100)) * 100));
        if (pct !== lastHp[i]) {
          lastHp[i] = pct;
          hpEl.style.width = `${pct}%`;
          hpEl.classList.toggle('low', pct <= 30);
        }
      }
      const cardsEl = doc.getElementById('cards-' + (i + 1));
      if (cardsEl) {
        const key = (t.cards || []).join(',');
        if (cardsEl.dataset.key !== key) {
          cardsEl.dataset.key = key;
          cardsEl.innerHTML = '';
          for (const cid of t.cards || []) {
            const def = UPGRADE_CARDS.find((c) => c.id === cid);
            if (!def) continue;
            const chip = doc.createElement('span');
            chip.className = 'card-chip';
            chip.textContent = def.badge;
            cardsEl.appendChild(chip);
          }
        }
      }
    }

    if (draftOverlayEl && state) {
      if (state.phase === 'draft') {
        const key = `${state.roundNumber}:${state.draftLoserId}:${state.draftChoices.map((c) => c.id).join(',')}`;
        if (key !== lastDraftKey) {
          lastDraftKey = key;
          if (draftTitleEl) draftTitleEl.textContent = `PLAYER ${state.draftLoserId} — PICK UPGRADE`;
          if (draftGridEl) {
            draftGridEl.innerHTML = '';
            state.draftChoices.forEach((card, idx) => {
              const btn = doc.createElement('button');
              btn.className = 'draft-card';
              btn.innerHTML = `
                <div style="font-size:0.7rem; font-weight:800; color:#ffd166;">${card.badge} · [${idx + 1}]</div>
                <div style="font-weight:800; font-size:1rem; margin:4px 0;">${card.name}</div>
                <div style="font-size:0.8rem; opacity:0.75;">${card.desc}</div>
              `;
              btn.addEventListener('click', () => onPickDraft?.(state.draftLoserId, card.id));
              draftGridEl.appendChild(btn);
            });
          }
        }
        if (draftSubEl) {
          draftSubEl.textContent = `Tap on Player ${state.draftLoserId}'s phone or press 1-3 (${Math.max(0, Math.ceil(state.draftTimer))}s)`;
        }
        draftOverlayEl.classList.add('show');
      } else {
        lastDraftKey = '';
        draftOverlayEl.classList.remove('show');
      }
    }
  }

  return {
    showRoomReady,
    markPlayerConnection,
    updateLobby,
    enterMatchView,
    showLobby,
    showBanner,
    hideBanner,
    syncScores,
  };
}
