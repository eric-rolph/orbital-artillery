# 🛰️ Orbital Artillery — Kepler's Duel

[![License: MIT](https://img.shields.io/badge/license-MIT-34d399)](LICENSE)
[![WebRTC P2P](https://img.shields.io/badge/WebRTC-Peer--to--Peer-38bdf8)](public/screen.js)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20Durable%20Objects-f97316)](worker.js)

A **multiplayer & solo 2D orbital physics artillery duel** — play **Online 1v1** via invite link, auto-pair in **Quick Match**, battle 3 tiers of **AI Bots**, play **Simultaneous WeGo Turns**, share a keyboard, or host a **Couch Party** with phones as smart haptic radar gamepads.

```mermaid
flowchart LR
    P1["Online Host / TV Screen<br/>Authoritative 120Hz Physics"] <-->|"WebRTC DataChannel (or DO WS Relay)"| P2["Online Guest / Phone Gamepad<br/>0ms Local Prediction + Private Radar"]
    P1 -.->|"Signaling, /api/ice TURN, Fallback Relay"| CF["Cloudflare Worker +<br/>SQLite Durable Object"]
    P2 -.->|"Signaling, /api/ice TURN, Fallback Relay"| CF
```

## Gameplay & Mechanics

- **4 Living Clockwork Solar Systems:**
  - **Kepler's Duel** — Fast elliptical clockwork (`30s / 48s` orbits) around a boiling star.
  - **Binary Twins** — Twin counter-orbiting suns joined by a helical Roche-lobe plasma stream.
  - **Trojan Belt** — Three shepherd moons weaving moving gravitational cover across orbital lanes.
  - **Event Horizon** — Gargantua-style black hole with lensed photon rings & **`3×` Abyssal Graze**.
- **Sun-Graze, 360° Kepler Orbits & Solar Umbra Cover:**
  - Thread a shot inside the corona (`grazeR`) and out alive for **`2×–3×` Solar Boost**.
  - Curve shots **180° (`SLINGSHOT +25%`)** or a full **360° (`KEPLER ORBIT 2.1×` + Energy refund)** around the star!
  - Three grazes trigger a **Coronal Solar Flare** — crawl into the dark physical **umbra shadow cone** cast behind your planet to survive untouched!
  - Periodic icy **Halley Comets** streak across the outer system; shatter one mid-flight for `+30 HP` & full Energy!
- **5 Weapons with Active Mid-Flight 2nd-Tap Abilities:**
  - `1` **PLASMA** — Fast arc (`Ability`/`R`: Retro-Drop orbital brake).
  - `2` **CLUSTER** — Tap `FIRE` mid-flight to split into 3 diverging comets.
  - `3` **SEISMIC** — Carves permanent **glowing magma craters** into `planet.lut`, or tap `FIRE` mid-flight for an Airburst shockwave.
  - `4` **ANOMALY** — Tap `FIRE` mid-flight to anchor a temporary **Singularity Gravity Well**.
  - `5` **ORBITER** — Tap `FIRE` mid-flight to circularize an **armed solar defense satellite** that orbits the sun and fires laser bolts on line-of-sight!
- **Real-Time Chaos OR Simultaneous WeGo Turns:** Play frantic real-time duels or switch to **WeGo Turns** (7s secret planning window -> simultaneous cinematic orbital launch with active mid-flight splits & shield parries).
- **12 ROUNDS-Style Solar Tech Upgrade Cards:** Between rounds, the loser drafts 1 of 3 cards (*Ricochet Core*, *Solar Siphon*, *Twin Salvo*, *Seismic Payload*, *Mirror Parry*, *Overclock Core*, *Magnetic Warhead*, *Thruster Treads*, *Rail Barrel*, *Kepler Master*, *Satellite Uplink*, *Nova Shells*).
- **Procedural Sunlit Graphics & Adaptive Web Audio:** Full-bleed edge-to-edge cosmos, pixel-synthesized fBm planet biomes with glowing night-side magma fissures, physical planetary umbra shadow cones, dual counter-rotating turbulent solar granulation, tapered additive plasma ribbons, cinematic impact camera zoom, procedural SFX + adaptive interstellar synth soundtrack, online comms emotes, match telemetry medals, and mutual online rematch voting.

## Ways to Play

| Mode | URL | How it works |
| --- | --- | --- |
| **Online 1v1 (Invite Link)** | `/play.html?mode=host` | Host warms up vs AI Bot while sharing a link (`/play.html?code=XXXX`). Extra friends join as live Spectators. |
| **Quick Match** | `/play.html?mode=quickmatch` | `/api/quickmatch` pairs the next two online players into a room while warming up vs AI. |
| **Solo vs AI Bot** | `/play.html?mode=solo` | Instant 1-player duel against 3 AI difficulty tiers (`Cadet`, `Kepler`, `Nemesis`). Add `&turn=wego` for WeGo mode. |
| **Couch Party (TV + Phones)** | `/screen.html` + `/controller.html` | Big-screen TV lobby with QR code + smart haptic phone controllers featuring embedded private solar radar, or 1 Phone + 1 Keyboard. |
| **2P Shared Keyboard** | `/play.html?mode=local2p` | Two players on one keyboard (`WASD + Space` vs `Arrows + Enter`). |

## Develop & Test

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

Pushing to `main` triggers `.github/workflows/deploy.yml`, which syntax-checks JS modules, runs `npm test`, and deploys via `wrangler deploy`. Manual deploy: `npm run deploy`.
