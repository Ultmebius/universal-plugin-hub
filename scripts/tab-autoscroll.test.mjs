import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client/src/ui/scroll.js', import.meta.url), 'utf8')

function setup() {
  const frames = new Map()
  let now = 0, id = 0, position = 500, captured = null
  const window = new EventTarget()
  const document = new EventTarget()
  document.documentElement = { dataset: {} }
  const bar = Object.assign(new EventTarget(), {
    scrollWidth: 2000, clientWidth: 400, parentElement: {},
    setPointerCapture(pointer) { captured = pointer },
    hasPointerCapture(pointer) { return pointer === captured },
    releasePointerCapture() { captured = null },
  })
  // Chromium can round each individual scrollLeft write to a whole pixel.
  Object.defineProperty(bar, 'scrollLeft', { get: () => position, set: x => { position = Math.round(x) } })
  const ctx = vm.createContext({
    window, document, AbortController, bar, performance: { now: () => now },
    requestAnimationFrame(fn) { frames.set(++id, fn); return id },
    cancelAnimationFrame(key) { frames.delete(key) },
  })
  vm.runInContext(source, ctx)
  const binding = ctx.bindTabAutoScroll(bar)
  const send = (type, dx = 0, props = {}, target = bar) => {
    const event = Object.assign(new Event(type, { cancelable: true }), {
      pointerType: 'mouse', button: 1, buttons: 4, pointerId: 3, clientX: 200 + dx, clientY: 30, ...props,
    })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }
  const advance = (ms, hz = 100) => {
    const start = now
    for (let i = 1; i <= Math.round(ms * hz / 1000); i++) {
      now = start + i * 1000 / hz
      for (const [key, fn] of [...frames]) { frames.delete(key); fn(now) }
    }
    return position
  }
  return { bar, root: document.documentElement, frames, send, advance, dispose: binding.dispose, window, document, ctx, get captured() { return captured } }
}

test('middle hold uses horizontal distance, preserves fractional movement and stops on return or release', () => {
  const { send, advance, frames, bar, root, ctx } = setup()
  ctx.smoothScrollTabsTo(bar, 1000)
  assert.equal(send('pointerdown'), true)
  assert.equal(root.dataset.cpmPan, 'horizontal')
  send('pointermove', 15, { clientY: 300 })
  assert.equal(root.dataset.cpmPan, 'horizontal')
  assert.equal(advance(500), 500)
  send('pointermove', 20)
  assert.equal(root.dataset.cpmPan, 'east')
  const slow = advance(500, 144) - 500
  assert.ok(slow >= 10 && slow <= 16)
  send('pointermove', 40)
  const fast = advance(500, 144) - 500 - slow
  assert.ok(fast > 4 * slow && fast < 6 * slow)
  send('pointermove', 0)
  assert.equal(root.dataset.cpmPan, 'horizontal')
  assert.equal(advance(200), 500 + slow + fast)
  send('pointermove', -100)
  assert.equal(root.dataset.cpmPan, 'west')
  assert.ok(advance(200) < 500)
  send('pointerup')
  assert.equal(root.dataset.cpmPan, undefined)
  assert.equal(frames.size, 0)
})

test('rate is consistent across displays and reversing at the edge has no backlog', () => {
  for (const hz of [60, 144]) {
    const { root, send, advance, frames, dispose } = setup()
    send('pointerdown')
    send('pointermove', 100)
    const delta = advance(500, hz) - 500
    assert.ok(delta > 440 && delta < 515, String(delta))
    assert.equal(advance(1500, hz), 1600)
    assert.equal(frames.size, 0)
    send('pointermove', -100)
    assert.ok(advance(50, hz) < 1600)
    dispose()
    assert.equal(root.dataset.cpmPan, undefined)
    assert.equal(frames.size, 0)
  }
})

test('ignore other buttons and fitting tabs, cancel cleanly when interrupted', () => {
  const h = setup()
  const { bar, root, send, frames, window, document } = h
  assert.equal(send('pointerdown', 0, { button: 0 }), false)
  bar.clientWidth = bar.scrollWidth
  assert.equal(send('pointerdown'), false)
  bar.clientWidth = 400
  for (const interrupt of [
    ['pointercancel'], ['lostpointercapture'], ['pointermove', 120, { buttons: 0 }],
    ['blur', 0, {}, window], ['visibilitychange', 0, {}, document], ['wheel', 0, {}, window],
    ['keydown', 0, { key: 'Escape' }, window],
  ]) {
    send('pointerdown')
    send('pointermove', 100)
    send('pointerup', 0, { pointerId: 9 })
    assert.equal(frames.size, 1)
    send(...interrupt)
    assert.equal(root.dataset.cpmPan, undefined)
    assert.equal(frames.size, 0)
    assert.equal(h.captured, null)
  }
})

test('a second button stops scrolling but keeps the final release off the tabs', () => {
  const h = setup()
  h.send('pointerdown')
  h.send('pointermove', 80)
  h.send('pointermove', 80, { button: 0, buttons: 5 })
  assert.equal(h.frames.size, 0)
  assert.equal(h.captured, 3, 'browser implicitly releases capture after the last button')
  assert.equal(h.advance(200), 500)
})

test('losing overflow while scrolling ends the gesture and clears capture', () => {
  const h = setup()
  h.send('pointerdown')
  h.send('pointermove', 80)
  h.bar.clientWidth = h.bar.scrollWidth
  h.advance(50)
  assert.equal(h.captured, null)
  assert.equal(h.frames.size, 0)
})
