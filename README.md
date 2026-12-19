# 🛰️ Orbital Artillery — Kepler's Duel

[![License: MIT](https://img.shields.io/badge/license-MIT-34d399)](LICENSE)
[![WebRTC P2P](https://img.shields.io/badge/WebRTC-Peer--to--Peer-38bdf8)](public/screen.js)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20Durable%20Objects-f97316)](worker.js)

A **multiplayer & solo 2D orbital physics artillery duel** — play **Online 1v1** with an invite link, auto-pair via **Quick Match**, warm up **Solo vs AI**, share a keyboard, or host a **Couch Party** with phones as smart haptic radar gamepads.

```mermaid
flowchart LR
    P1["Online Host / TV Screen<br/>Authoritative 120Hz Physics"] <-->|"WebRTC DataChannel (or DO WS Relay)"| P2["Online Guest / Phone Gamepad<br/>0ms Local Prediction + Private Radar"]
    P1 -.->|"Signaling, /api/ice TURN, Fallback Relay"| CF["Cloudflare Worker +<br/>SQLite Durable Object"]
    P2 -.->|"Signaling, /api/ice TURN, Fallback Relay"| CF
```

## Gameplay & Mechanics

- **Living Clockwork Solar Systems (4 Arenas):**
  - **Kepler's Duel** — Fast elliptical clockwork (`30s / 48s` orbits) around a boiling star.
  - **Binary Twins** — Twin counter-orbiting stars with a plasma bridge creating figure-8 slingshots.
  - **Trojan Belt** — Three crescent-lit shepherd moons weaving moving gravitational cover across orbital lanes.
  - **Event Horizon** — Black hole core with relativistic accretion rings & **`3×` Abyssal Sun-Graze**.
- **Sun-Graze Bounty & Solar Flares:** Thread a shot inside the dashed corona ring (`grazeR`) and out alive to supercharge it (`2×–3×` damage + white-hot bow shock). Three grazes trigger a **Coronal Solar Flare** — crawl onto the sunlit night-side shadow of your planet for cover!
- **4 Weapons with Active Mid-Flight 2nd-Tap Abilities:**
  - `1` **PLASMA** — Fast standard shell (`Ability` / `R`: Retro-Drop brake to pull sharply into orbit).
  - `2` **CLUSTER** — Tap `FIRE` mid-flight to split into 3 diverging comets.
  - `3` **SEISMIC** — Heavy shell that physically **carves craters** into the planet terrain LUT (`Float32Array`), or tap `FIRE` mid-flight for an Airburst shockwave.
  - `4` **ANOMALY** — Tap `FIRE` mid-flight to anchor a temporary **Singularity Gravity Well** that bends all incoming and outgoing arcs.
- **Planet Crawling & Pulse Parry Shield:** Walk along hills and craters (`A/D` or `< >`) using regenerating fuel, and time your **Pulse Shield** (`E` / `Right-Click`) to deflect incoming fire.
- **Between-Round Upgrade Draft:** After each round in Duel mode, the round loser drafts **1 of 3 Solar Tech cards** (*Ricochet Core*, *Solar Siphon*, *Twin Salvo*, *Seismic Payload*, *Mirror Parry*, *Overclock Core*, *Magnetic Warhead*, *Thruster Treads*, *Rail Barrel*).
- **Sunlit Canvas 2D Engine + Procedural Web Audio:** Pre-baked cosmic nebula, dynamic heliocentric day/night terminators aligned to the sun vector, additive plasma bloom ribbons (zero per-frame `shadowBlur`), screen shake, hitstop, slow-mo kill-cam cues, and zero-dependency Web Audio SFX.

## Ways to Play

| Mode | URL | How it works |
| --- | --- | --- |
| **Online 1v1 (Invite Link)** | `/play.html?mode=host` | Host warms up vs AI Bot while sharing a link (`/play.html?code=XXXX`). Extra friends join as live Spectators. |
| **Quick Match** | `/play.html?mode=quickmatch` | `/api/quickmatch` pairs the next two online players into a room while warming up vs AI. |
| **Solo vs AI Bot** | `/play.html?mode=solo` | Instant 1-player duel against 3 AI difficulty tiers (`Cadet`, `Kepler`, `Nemesis`). |
| **Couch Party (TV + Phones)** | `/screen.html` + `/controller.html` | Big-screen TV lobby with QR code + smart haptic phone controllers featuring embedded private solar radar, or 1 Phone + 1 Keyboard. |
| **2P Shared Keyboard** | `/play.html?mode=local2p` | Two players on one keyboard (`WASD + Space` vs `Arrows + Enter`). |

## Files

| File | Role |
| --- | --- |
| `worker.js` | Cloudflare Worker + `RoomDurableObject`: signaling, `couch`/`online` room modes, spectator slots, bidirectional WebSocket relay fallback, `/api/ice` STUN/TURN endpoint, and `/api/quickmatch` FIFO queue. |
| `public/screen/physics.js` | Pure deterministic solar system simulation, 4 arena maps, mutators, 4 weapons, crater LUT deformation, gravity wells, and time-true trajectory preview. |
| `public/screen/state.js` | Pure match rules (`duel` & `classic`), HP/energy/crawl/shield combat, mid-flight abilities, upgrade draft, Bot AI, and Host↔Guest snapshot/event sync. |
| `public/screen/renderer.js` | Pre-baked Canvas 2D renderer with dynamic heliocentric planet lighting, additive glow sprites, tapered plasma ribbons, and particle system. |
| `public/shared/audio.js` | Zero-dependency procedural Web Audio synthesizer. |
| `public/shared/guest-net.js` | Online Guest / Spectator WebRTC answerer + automatic DO WebSocket relay fallback client. |
| `public/screen/network.js` | Multi-peer WebRTC offerer mesh + bidirectional relay for Couch Screen & Online Host. |
| `public/play.html` / `play.js` | Unified arena for Online 1v1, Quick Match, Solo vs AI, and Local 2P. |
| `public/screen.html` / `screen.js` / `screen/ui.js` | Couch Party TV screen + lobby + HUD. |
| `public/controller.html` / `controller.js` | Smart haptic phone gamepad with embedded private radar, fine-aim nudges, crawl, weapons, shield, and phone draft picker. |
| `public/index.html` | Mode launcher over a live ambient solar system duel. |

## Develop

```bash
npm install
npm test           # runs Node unit tests across physics, state, networking, and worker DO
npm run dev        # wrangler dev on http://127.0.0.1:8787
```

### Optional Cloudflare TURN Credentials
For direct WebRTC traversal across strict symmetric/cellular NATs (in addition to the automatic Durable Object WebSocket relay fallback), configure Cloudflare Calls TURN secrets in your Worker environment:
- `CF_TURN_TOKEN_ID`
- `CF_TURN_API_TOKEN`

## Deploy

Pushing to `main` triggers `.github/workflows/deploy.yml`, which syntax-checks all JS modules, runs `npm test`, and deploys via `wrangler deploy`. Manual deploy: `npm run deploy`.
