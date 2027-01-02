# 🛰️ Orbital Artillery — Kepler's Duel

A two-player artillery duel in the browser, fought between two planets circling a star. Gravity bends every shot. Aim wide, curve around the sun and hit harder.

**[Play in your browser](https://orbital-artillery.ericrolph.workers.dev/)**, or jump [straight into a duel with the AI](https://orbital-artillery.ericrolph.workers.dev/play.html?mode=solo). There is nothing to install and no account.

[![License: MIT](https://img.shields.io/badge/license-MIT-34d399)](LICENSE)
[![WebRTC P2P](https://img.shields.io/badge/WebRTC-Peer--to--Peer-38bdf8)](public/screen.js)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20Durable%20Objects-f97316)](worker.js)

[![Two planets orbiting a star during an Orbital Artillery duel with a 2x Solar Boost shot](docs/gameplay.jpg)](https://orbital-artillery.ericrolph.workers.dev/play.html?mode=solo)

## Ways to play

| Mode | What happens |
| --- | --- |
| [Solo vs AI bot](https://orbital-artillery.ericrolph.workers.dev/play.html?mode=solo) | Play at once against **Cadet**, **Kepler** or **Nemesis** |
| [Online 1v1](https://orbital-artillery.ericrolph.workers.dev/play.html?mode=host) | Send a friend the invite link and warm up against a bot until they join. Extra friends join as live spectators |
| [Quick Match](https://orbital-artillery.ericrolph.workers.dev/play.html?mode=quickmatch) | Warm up against a bot until the next online player is paired with you |
| [Couch party](https://orbital-artillery.ericrolph.workers.dev/screen.html) | Open the game on a TV and scan the QR code. Two phones become gamepads, each with its own solar radar and vibration |
| [Shared keyboard](https://orbital-artillery.ericrolph.workers.dev/play.html?mode=local2p) | Two players on one keyboard |

Every mode can use real-time play or **WeGo turns**. In WeGo, both players get 7 seconds to plan, then both shots launch together. You can still use shields and in-flight abilities while they fly.

## Controls

For solo and online play:

| Action | Mouse and keyboard | Touch |
| --- | --- | --- |
| Aim | Move the mouse. Hold `Shift` for fine aim | Drag on the arena |
| Power | Move the mouse farther away, turn the wheel, or use `W` / `S` | Drag farther, or use the PWR slider |
| Fire | Click or `Space` | Lift your finger, or tap FIRE |
| Trigger a shot in flight | Fire again, or `R` | Tap FIRE |
| Shield | Right-click, `E` or `F` | SHIELD |
| See farther along your shot | Hold `Q` | Hold SCAN |
| Crawl around your planet | `A` / `D` or `←` / `→` | ◀ / ▶ |
| Choose a weapon | `1` to `5` | Tap its name |

Once you set the power with the wheel, keys or slider, the mouse only aims until you reload the page.

<details>
<summary>Shared keyboard controls</summary>

| Action | Player 1 | Player 2 |
| --- | --- | --- |
| Aim | `Q` / `E`, or the mouse | `,` / `.` |
| Power | `W` / `S` | `↑` / `↓` |
| Fire | `Space` | `Enter` |
| Shield | `F` | `/` |
| Crawl | `A` / `D` | `←` / `→` |
| Weapon | `1` to `5` | `6` to `0` |

Player 1's `E` also raises the shield.

</details>

## Win the duel

Each player starts a round with 100 HP and 3 energy. Shots cost energy, which refills over time. The round ends when someone reaches zero HP, and the first player to **3 points** wins the match.

A round is worth 1 point. Finish it with a sun-grazing shot or a full orbit and it is worth 2, or 3 at the Event Horizon. After 75 seconds gravity starts to climb, so shots bend harder and harder.

The match ends with each player's stats and medals, such as **Iron Dome** for a parried shot. Online, both players have to vote for a rematch. On wider screens you can also send a quick **NICE!**, **CURVE!** or **GG!**

### Curve your shots

| Do this | Get this |
| --- | --- |
| **Sun graze:** enter the glowing ring around the star and come out alive | 2× damage, or 3× at the Event Horizon |
| **Slingshot:** curve 180° around the star | 25% more damage |
| **Kepler orbit:** curve a full 360° | 2.1× damage and 1 energy back |
| Shatter a passing comet | 30 HP and full energy |
| Hit a supply pod | 25 HP, or full energy |

Every third graze sets off a **solar flare**. Crawl into the dark shadow behind your planet before the wave arrives, or raise your shield as it hits, and you take no damage.

### Pick a weapon

Every weapon does something extra if you trigger it in flight.

| Weapon | Trigger it in flight to | Energy |
| --- | --- | --- |
| `1` **PLASMA** | Brake and drop out of its arc (**Retro-Drop**). Use `R`, because Fire launches another shot | 1 |
| `2` **CLUSTER** | Split into three comets | 1.5 |
| `3` **SEISMIC** | Burst in the air. Left alone, it carves a crater that lasts for the round | 2 |
| `4` **ANOMALY** | Leave a short-lived gravity well | 2 |
| `5` **ORBITER** | Become an armed satellite that fires at your opponent when the sun isn't in the way | 2.5 |

### Draft an upgrade

After each round the loser picks one of three Solar Tech cards and keeps it for the rest of the match. If nobody picks within 14 seconds, the first card is taken.

<details>
<summary>All 12 cards</summary>

| Card | Effect |
| --- | --- |
| Ricochet Core | Shots bounce off the arena border once and deal 25% more damage after it |
| Solar Siphon | A sun graze restores 22 HP and 1.2 energy |
| Twin Salvo | Every shot launches a smaller twin behind it |
| Seismic Payload | 35% larger blasts and 1.7× larger craters |
| Mirror Parry | Your shield sends shots back at 1.4× speed |
| Overclock Core | 1 more maximum energy and 45% faster recharge |
| Magnetic Warhead | Shots home in gently when close to the enemy turret |
| Thruster Treads | 1.8× crawl speed, faster fuel and 25 more maximum HP |
| Rail Barrel | 22% faster shots and a 45% longer aiming line |
| Kepler Master | Slingshots and full orbits deal more damage, and slingshots also return 1 energy |
| Satellite Uplink | Orbiter satellites fire two more bolts and charge faster |
| Nova Shells | Direct hits drain 1.2 enemy energy |

</details>

### Choose an arena

| Arena | What is different |
| --- | --- |
| **Kepler's Duel** | Two planets on 30- and 48-second orbits around one star |
| **Binary Twins** | Two suns circle each other, joined by a stream of plasma |
| **Trojan Belt** | Three moons drift through the orbits as moving cover |
| **Event Horizon** | A black hole bends shots harder and triples grazes |

Outside couch party you can also add a rule (online, the host chooses): **Hyper Orbits** (faster planets), **Ricochet** (shots bounce once), **Gravity Lens** (a tiny star with a stronger pull), **Shattered** (bigger craters) or **Solar Storm** (frequent flares). Couch party has a **1-Hit Sudden Death** mode instead.

## Online play and your data

The game connects the two browsers directly when it can, so your opponent's device can see your IP address, and yours can see theirs. If no direct link opens within 3.5 seconds, a Cloudflare Worker relays the match.

There are no accounts or names. The Worker stores the room code and mode, when each room and player slot was last joined, and whether the slot is connected. The pages load Cloudflare Web Analytics.

## For developers

The game is plain JavaScript with no build step. It draws its planets, stars and black hole in code and synthesizes its sound effects and adaptive soundtrack with Web Audio. You need [Node.js](https://nodejs.org/) with npm. The automated checks use version 24.

```bash
npm install
npm test           # physics, game state, networking and Worker tests
npm run dev        # http://127.0.0.1:8787
```

### How it fits together

- **The host runs the match.** Its browser, or the TV, steps the physics 120 times a second and sends snapshots to the other player, phones and spectators.
- **Guests feel no wait when aiming.** Their own aim and power update locally before the host answers.
- **The Worker introduces them.** `worker.js` handles room codes, Quick Match (`/api/quickmatch`) and WebRTC signaling. Each room is a SQLite Durable Object, which also carries the relay.

| Part | Where |
| --- | --- |
| Solo, online and shared-keyboard page | `public/play.html`, `public/play.js` |
| TV screen | `public/screen.html`, `public/screen.js` |
| Phone gamepad | `public/controller.html`, `public/controller.js` |
| Physics, rules, drawing and host networking | `public/screen/` |
| Sound and guest networking | `public/shared/` |
| Rooms, matchmaking and relay | `worker.js` |
| Tests | `tests/` |

Useful addresses while testing: `/play.html?code=XXXX` joins a room, `&turn=wego` starts in WeGo, and `&relay=1` makes a guest skip the direct link.

### Deploy

Pushing to `main` runs `.github/workflows/deploy.yml`. It syntax-checks the JavaScript, runs `npm test` and deploys with Wrangler. In your own copy, add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as repository secrets. To deploy by hand, run `npm run deploy`.

### Optional Cloudflare TURN credentials

Some strict and mobile networks block direct links, and those matches use the relay. A TURN server lets more of them stay on WebRTC. To use Cloudflare's, set these secrets on the Worker, which serves short-lived credentials from `/api/ice`:

- `CF_TURN_TOKEN_ID`
- `CF_TURN_API_TOKEN`

For another TURN server, set `TURN_URLS`, `TURN_USERNAME` and `TURN_CREDENTIAL`. The Worker sends those three values to every player's browser, so use credentials meant for that.

## License

MIT. See [LICENSE](LICENSE). The bundled QR code library is [qrcode](https://github.com/soldair/node-qrcode) 1.5.1.
