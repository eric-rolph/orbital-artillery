// Short stereo effects from the original Signal Arcade sessions. Times are
// seconds in the decoded recording. Each cue has gain, retrigger gap and takes.
const cuts = {
  "fire": [0.235,0.058,[[0.07,0.462229],[0.602229,0.48],[1.152229,0.48],[1.702229,0.48]]],
  "satLaser": [0.128,0.075,[[2.252229,0.11],[2.432229,0.11],[2.612229,0.11]]],
  "lockIn": [0.091,0.13,[[2.792229,0.1],[2.962229,0.1],[3.132229,0.1]]],
  "split": [0.138,0.09,[[3.302229,0.166729],[3.538958,0.140063],[3.749021,0.18]]],
  "shieldUp": [0.145,0.12,[[3.999021,0.14],[4.209021,0.14],[4.419021,0.14]]],
  "graze": [0.15,0.115,[[4.629021,0.102271],[4.801292,0.0955],[4.966792,0.102292]]],
  "satDeploy": [0.124,0.125,[[5.139083,0.182104],[5.391188,0.204271]]],
  "airburst": [0.181,0.125,[[5.665458,0.56],[6.295458,0.56],[6.925458,0.56]]],
  "crater": [0.187,0.09,[[7.555458,0.66],[8.285458,0.66],[9.015458,0.66]]],
  "direct": [0.147,0.08,[[9.745458,0.48],[10.295458,0.402833],[10.768292,0.412896]]],
  "vaporize": [0.145,0.15,[[11.251188,0.68],[12.001188,0.68]]]
}

export class Foley {
  constructor(ctx, output) {
    this.ctx = ctx
    this.output = output
    this.active = new Set()
    this.turn = new Map()
    this.last = new Map()
    this.ready = this.load()
  }

  async load() {
    if (!this.ctx.decodeAudioData) return false
    try {
      const res = await fetch(new URL('./foley-2cd236f049.mp3', import.meta.url))
      if (!res.ok) return false
      const buffer = await this.ctx.decodeAudioData(await res.arrayBuffer())
      if (buffer.numberOfChannels !== 2 || buffer.duration < 12.7192) return false
      this.buffer = buffer
      return true
    } catch {
      // Recorded detail is optional. Keep the game's original sound intact.
      return false
    }
  }

  play(id, amount = 1, pan = 0, rate = 1) {
    const ctx = this.ctx
    if (!this.buffer || ctx.state !== 'running' || this.active.size >= 6 ||
        !(amount > 0) || !Object.hasOwn(cuts, id)) return false
    const [level, gap, takes] = cuts[id]
    const now = ctx.currentTime
    if (now - this.last.get(id) < gap) return false

    // Never feed audio choices back into the game's random stream.
    const index = this.turn.get(id) || 0
    const [start, length] = takes[index]
    let src, gain, position
    const release = () => {
      this.active.delete(src)
      src?.disconnect()
      gain?.disconnect()
      position?.disconnect()
    }
    try {
      src = ctx.createBufferSource()
      src.buffer = this.buffer
      src.playbackRate.value = Math.max(0.72, Math.min(1.35, rate))
      gain = ctx.createGain()
      gain.gain.value = level * Math.min(amount, 1.5)
      src.connect(gain)
      if (pan && ctx.createStereoPanner) {
        position = ctx.createStereoPanner()
        position.pan.value = Math.max(-1, Math.min(1, pan))
        gain.connect(position)
      }
      ;(position || gain).connect(this.output)
      src.onended = release
      this.active.add(src)
      src.start(now, start, length)
      this.turn.set(id, (index + 1) % takes.length)
      this.last.set(id, now)
      return true
    } catch {
      release()
      return false
    }
  }

  stop() {
    for (const src of this.active) {
      try { src.stop() } catch {}
      src.onended?.()
    }
    this.last.clear()
  }
}
