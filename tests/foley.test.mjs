import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Foley } from '../public/shared/foley.js'

test('a missing recording always leaves the original cue available', async () => {
  const bank = new Foley({}, {})
  assert.equal(await bank.ready, false)
  assert.equal(bank.play('fire'), false)
})

test('a volley rotates takes and leaves match signals alone, then stops on mute', () => {
  let stopped = 0
  const starts = []
  const node = () => ({ connect() {}, disconnect() {} })
  const ctx = {
    state: 'running', currentTime: 1,
    createGain: () => ({ ...node(), gain: {} }),
    createBufferSource: () => ({
      ...node(), playbackRate: {},
      start(time, offset) { starts.push(offset) },
      stop() { stopped++ },
    }),
  }
  const bank = new Foley(ctx, {})
  bank.buffer = {}
  assert.equal(bank.play('fire'), true)
  assert.equal(bank.play('fire'), false)
  ctx.currentTime += .20
  assert.equal(bank.play('fire'), true)
  assert.notEqual(starts[0], starts[1])
  assert.equal(bank.play('roundWin'), false)
  assert.equal(bank.play('toString'), false)
  bank.stop()
  assert.equal(stopped, 2)
  assert.equal(bank.active.size, 0)
  ctx.state = 'suspended'
  assert.equal(bank.play('satLaser'), false)
})
