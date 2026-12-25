import assert from 'node:assert/strict'
import test from 'node:test'
import { Selection } from '../src/js/selection.js'

// Drive the public API and DOM events without a browser bitmap. Real canvas
// painting and media processing are exercised separately in browser tests.
globalThis.requestAnimationFrame = () => 1
globalThis.cancelAnimationFrame = () => {}
globalThis.ResizeObserver = class { observe() {} disconnect() {} }

class Canvas extends EventTarget {
  style = {}
  view = { left: 20, top: 40, width: 500, height: 250 }
  setAttribute() {}
  getBoundingClientRect() { return this.view }
  focus() {}
  setPointerCapture(id) { this.capture = id }
  hasPointerCapture(id) { return this.capture === id }
  releasePointerCapture() { this.capture = null }

  pointer(kind, x, y, extra = {}) {
    this.dispatchEvent(Object.assign(new Event('pointer' + kind), {
      pointerId: 1, button: 0, clientX: x + this.view.left, clientY: y + this.view.top, ...extra,
    }))
  }

  drag(x, y, toX, toY) {
    this.pointer('down', x, y)
    this.pointer('move', toX, toY)
    this.pointer('up', toX, toY)
  }

  key(key, mods = {}) {
    this.dispatchEvent(Object.assign(new Event('keydown'), { key, ...mods }))
  }
}

function setup(t, options = {}) {
  const canvas = new Canvas()
  const sel = new Selection(canvas, { width: 1000, height: 500, ...options })
  t.after(() => sel.destroy())
  return { canvas, sel }
}

for (const [width, height] of [[512, 512], [1024, 1024], [720, 1280], [1280, 720], [1080, 1920], [1920, 1080], [2048, 2048]]) {
  test(`all corner masks and resizing at ${width} × ${height}`, t => {
    const { sel } = setup(t, { width, height })
    const inset = Math.round(Math.min(width, height) * 0.02)
    for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
      sel.preset(corner)
      const [r] = sel.mask
      assert.equal(r.type, 'rect')
      assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.w <= 1 && r.y + r.h <= 1)
      assert.equal(Math.round(r.w * width), sel.bounds.width)
      assert.equal(Math.round(r.h * height), sel.bounds.height)
      sel.resize(75, 27)
      assert.deepEqual(sel.bounds, {
        x: corner.endsWith('left') ? inset : width - inset - 75,
        y: corner.startsWith('top') ? inset : height - inset - 27,
        width: 75, height: 27,
      })
    }
  })
}

test('reverse drag, zoom, move and stretch stay in source pixels', t => {
  const { canvas, sel } = setup(t)
  canvas.drag(125, 100, 25, 10)
  assert.deepEqual(sel.bounds, { x: 50, y: 20, width: 200, height: 180 })
  canvas.view.width = 1000
  canvas.view.height = 500
  canvas.drag(125, 100, -25, 600)
  assert.deepEqual(sel.bounds, { x: 0, y: 320, width: 200, height: 180 })
  canvas.drag(200, 320, 960, 400)
  assert.deepEqual(sel.bounds, { x: 0, y: 400, width: 960, height: 100 })
  canvas.drag(0, 500, 1000, 100)
  assert.deepEqual(sel.bounds, { x: 959, y: 400, width: 1, height: 1 })
  sel.resize(9999, 9999)
  assert.deepEqual(sel.bounds, { x: 0, y: 0, width: 1000, height: 500 })
})

test('brush radius, dot, clipping and undoable combined mask', t => {
  let edits = 0, changes = 0
  const { canvas, sel } = setup(t, { onEdit: () => edits++, onChange: () => changes++ })
  sel.preset('bottom-right')
  sel.setTool('brush')
  sel.setBrushSize(20)
  canvas.drag(50, 25, 50, 25)
  canvas.drag(250, 125, 520, -20)
  assert.equal(edits, 3)
  assert.equal(changes, 3)
  const mask = sel.mask
  assert.deepEqual(mask.slice(1), [
    { type: 'brush', points: [{ x: 0.1, y: 0.1 }], radius: 0.02 },
    { type: 'brush', points: [{ x: 0.5, y: 0.5 }, { x: 1, y: 0 }], radius: 0.02 },
  ])
  sel.undo()
  assert.deepEqual(sel.mask, mask.slice(0, 2))
  sel.redo()
  assert.deepEqual(sel.mask, mask)
  sel.reset()
  assert.deepEqual(sel.mask, [])
  sel.undo()
  assert.deepEqual(sel.mask, mask)
  sel.preset('top-left')
  assert.equal(sel.canRedo, false)
  assert.deepEqual(sel.mask.slice(1), mask.slice(1))
})

test('cancel, interrupted touches, empty clicks and teardown never commit a partial edit', () => {
  let edits = 0
  const canvas = new Canvas()
  const sel = new Selection(canvas, { width: 1000, height: 500, onEdit: () => edits++ })
  canvas.drag(50, 25, 50, 25)
  assert.equal(edits, 0)
  canvas.pointer('down', 25, 25)
  canvas.pointer('move', 40, 80)
  canvas.key('Escape')
  assert.equal(canvas.capture, null)
  canvas.pointer('down', 25, 25)
  canvas.pointer('up', 400, 200, { pointerId: 2 })
  assert.equal(canvas.capture, 1)
  canvas.pointer('cancel', 100, 80)
  assert.equal(sel.canUndo, false)
  sel.destroy()
  canvas.drag(10, 10, 100, 100)
  assert.equal(sel.bounds, null)
  assert.equal(canvas.width, 0)
})

test('keyboard-only create, move, resize, remove and restore', t => {
  const { canvas, sel } = setup(t)
  canvas.key('Enter')
  const start = sel.bounds
  canvas.key('ArrowLeft', { shiftKey: true })
  canvas.key('ArrowUp')
  canvas.key('ArrowRight', { altKey: true })
  assert.deepEqual(sel.bounds, { ...start, x: start.x - 11, y: start.y - 1, width: start.width + 1 })
  canvas.key('Delete')
  assert.equal(sel.bounds, null)
  canvas.key('z', { ctrlKey: true })
  assert.ok(sel.bounds)
  canvas.key('Z', { metaKey: true, shiftKey: true })
  assert.equal(sel.bounds, null)
})

test('holding Space paints a single keyboard stroke, Escape cancels', t => {
  const { canvas, sel } = setup(t)
  sel.setTool('brush')
  canvas.key(' ')
  canvas.key('ArrowRight', { shiftKey: true })
  canvas.key('ArrowDown')
  canvas.dispatchEvent(Object.assign(new Event('keyup'), { key: ' ' }))
  assert.deepEqual(sel.mask[0].points, [
    { x: 0.5, y: 0.5 }, { x: 0.51, y: 0.5 }, { x: 0.51, y: 0.502 },
  ])
  canvas.key(' ')
  canvas.key('Escape')
  assert.equal(sel.mask.length, 1)
  sel.undo()
  assert.equal(sel.mask.length, 0)
})

test('supports lasso, magnetic, eraser, auto snap, and bitmap mask history', t => {
  let snapped = null
  const { canvas, sel } = setup(t, { onSnapRequest: box => { snapped = box } })
  sel.setTool('auto')
  canvas.drag(40, 40, 120, 90)
  assert.ok(snapped && snapped.w > 0 && snapped.h > 0)

  const bitmap = { type: 'bitmap', x: 0.1, y: 0.1, w: 0.2, h: 0.2, width: 10, height: 10, data: new Uint8Array(100).fill(255), coverage: 0.42 }
  sel.setBitmapMask(bitmap)
  assert.equal(sel.hasShapeMask, true)
  assert.equal(sel.coverage, 0.42)

  sel.setTool('eraser')
  canvas.drag(75, 45, 95, 55)
  assert.equal(sel.mask.some(s => s.type === 'erase'), true)

  sel.setTool('lasso')
  canvas.pointer('down', 100, 100)
  canvas.pointer('move', 160, 100)
  canvas.pointer('move', 130, 150)
  canvas.pointer('up', 100, 100)
  assert.equal(sel.mask.some(s => s.type === 'lasso'), true)

  sel.undo()
  assert.equal(sel.mask.some(s => s.type === 'lasso'), false)
  sel.undo()
  assert.equal(sel.mask.some(s => s.type === 'erase'), false)
})
