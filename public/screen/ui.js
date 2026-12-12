/* ==========================================================================
 * Orbital Artillery — Screen Lobby, HUD & Banner DOM Controller
 * ==========================================================================
 *
 * Encapsulates all DOM lookups and mutations for the desktop Screen:
 *   • Room code display, join host, QR canvas generation, sessionStorage
 *   • Lobby player slot indicators & connection status dots
 *   • Scoreboard sync & timed overlay banners
 * ========================================================================== */

export function createScreenUI(doc = document, win = window) {
  const lobbyEl = doc.getElementById('lobby');
  const hudEl = doc.getElementById('hud');
  const hudCodeEl = doc.getElementById('hud-code');
  const bannerEl = doc.getElementById('banner');
  const bannerMsgEl = doc.getElementById('banner-msg');

  let bannerCallback = null;
  const lastScores = [-1, -1];

  function showRoomReady(code) {
    try { win.sessionStorage.setItem('oa-room', code); } catch {}
    doc.getElementById('room-code').textContent = code;
    doc.getElementById('hud-code-val').textContent = code;
    doc.getElementById('join-host').textContent = win.location.host;

    const joinUrl = `${win.location.origin}/controller.html?code=${code}`;
    const qrEl = doc.getElementById('qr');
    if (win.QRCode && typeof win.QRCode.toCanvas === 'function') {
      const c = doc.createElement('canvas');
      win.QRCode.toCanvas(c, joinUrl, { width: 176, margin: 1 }, (err) => {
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

  function updateLobby(network) {
    for (let id = 1; id <= 2; id++) {
      const slot = doc.getElementById('slot-' + id);
      if (!slot) continue;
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

  function syncScores(turrets) {
    for (let i = 0; i < 2; i++) {
      if (turrets[i].score !== lastScores[i]) {
        lastScores[i] = turrets[i].score;
        doc.getElementById('score-' + (i + 1)).textContent = turrets[i].score;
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
