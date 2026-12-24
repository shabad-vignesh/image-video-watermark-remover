const clamp = (v, max, min = 0) => Math.min(max, Math.max(min, v))
const VIOLET = '#7855ff'
const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
const empty = () => ({ rect: null, strokes: [] })

// Rectangles use integer source pixels, including the exclusive right and bottom
// edges. Pointer positions, brush strokes and the public mask are normalized.
function sameBox(a, b) {
  return a === b || (a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)
}

function hitTest(point, box, view, tolerance) {
  if (!box) return 'new'
  const x = point.x * view.width - box.x
  const y = point.y * view.height - box.y
  if (x < -tolerance || x > box.width + tolerance || y < -tolerance || y > box.height + tolerance) return 'new'
  // Keep the center draggable even on a thumbnail or a small touch target.
  const near = (p, size) => Math.min(p, size - p) <= Math.min(tolerance, size / 4)
  const vertical = near(y, box.height) ? (y < box.height / 2 ? 'n' : 's') : ''
  const horizontal = near(x, box.width) ? (x < box.width / 2 ? 'w' : 'e') : ''
  return vertical + horizontal || 'move'
}

function drawBox(ctx, { x, y, width, height }, handles) {
  ctx.strokeStyle = VIOLET
  ctx.lineWidth = 2.5
  ctx.strokeRect(x, y, width, height)
  ctx.strokeStyle = 'white'
  ctx.lineWidth = 1
  ctx.strokeRect(x, y, width, height)
  if (!handles) return
  ctx.strokeStyle = VIOLET
  ctx.fillStyle = 'white'
  for (const u of [0, 0.5, 1]) {
    for (const v of [0, 0.5, 1]) {
      if ((u === 0.5 && (v === 0.5 || width < 32)) || (v === 0.5 && height < 32)) continue
      ctx.beginPath()
      ctx.arc(x + width * u, y + height * v, 4, 0, 2 * Math.PI)
      ctx.fill()
      ctx.stroke()
    }
  }
}

function drawBrush(ctx, { points, radius }, { width, height }) {
  ctx.beginPath()
  if (points.length === 1) {
    ctx.arc(points[0].x * width, points[0].y * height, radius * Math.min(width, height), 0, 2 * Math.PI)
    ctx.fill()
  } else {
    ctx.lineWidth = 2 * radius * Math.min(width, height)
    for (const p of points) ctx.lineTo(p.x * width, p.y * height)
    ctx.stroke()
  }
}

export class Selection {
  #state = empty()
  #past = []
  #future = []
  #drag = null
  #tool = 'rect'
  #diameter = 40
  #cursor = null
  #frame = 0
  #events = new AbortController()
  #resizeObserver

  constructor(canvas, { width, height, onChange = () => {}, onEdit = () => {} }) {
    this.canvas = canvas
    this.width = width
    this.height = height
    this.#diameter = Math.min(this.#diameter, width, height)
    this.onChange = onChange
    this.onEdit = onEdit
    canvas.style.touchAction = 'none'
    canvas.style.cursor = 'crosshair'
    canvas.tabIndex = 0
    canvas.setAttribute('role', 'application')
    canvas.setAttribute('aria-label', 'Selection mask')
    this.#describe()
    const listen = (name, callback) => canvas.addEventListener(name, callback, { signal: this.#events.signal })
    listen('pointerdown', e => this.#start(e))
    listen('pointermove', e => this.#move(e))
    listen('pointerup', e => {
      if (e.pointerId !== this.#drag?.id) return
      this.#move(e)
      this.#finish(true)
      if (e.pointerType === 'touch') this.#cursor = null
    })
    for (const name of ['pointercancel', 'lostpointercapture']) {
      listen(name, e => { if (e.pointerId === this.#drag?.id) this.#finish(false) })
    }
    listen('pointerleave', () => {
      if (this.#drag?.id !== null) this.#cursor = null
      this.#schedule()
    })
    listen('keydown', e => this.#key(e))
    listen('keyup', e => {
      if (e.key === ' ' && this.#drag?.id === null) this.#finish(true)
    })
    listen('blur', () => {
      if (this.#drag?.id === null) this.#finish(true)
      this.#cursor = null
      this.#schedule()
    })
    this.#resizeObserver = new ResizeObserver(() => this.#schedule())
    this.#resizeObserver.observe(canvas)
    this.#schedule()
  }

  get canUndo() { return this.#past.length > 0 }
  get canRedo() { return this.#future.length > 0 }
  get bounds() { return this.#state.rect && { ...this.#state.rect } }
  get mask() {
    const { rect, strokes } = this.#state
    if (!rect) return [...strokes]
    return [{
      type: 'rect', x: rect.x / this.width, y: rect.y / this.height,
      w: rect.width / this.width, h: rect.height / this.height,
    }, ...strokes]
  }

  setTool(tool) {
    if (!['rect', 'brush'].includes(tool)) return
    this.#finish(false)
    this.#tool = tool
    this.canvas.style.cursor = 'crosshair'
    this.#cursor = null
    this.#describe()
    this.#schedule()
  }

  setBrushSize(diameter) {
    if (!Number.isFinite(+diameter)) return
    this.#diameter = clamp(+diameter, Math.min(this.width, this.height), 1)
    this.#schedule()
  }

  preset(corner) {
    if (!/^(top|bottom)-(left|right)$/.test(corner)) return
    const short = Math.min(this.width, this.height)
    const width = Math.max(1, Math.round(short * 0.24))
    const height = Math.max(1, Math.round(short * 0.10))
    const inset = Math.round(short * 0.02)
    const x = corner.endsWith('left') ? inset : this.width - inset - width
    const y = corner.startsWith('top') ? inset : this.height - inset - height
    this.#commit({ ...this.#state, rect: { x, y, width, height } })
  }

  resize(widthPx, heightPx) {
    const r = this.#state.rect
    if (!r || !Number.isFinite(+widthPx) || !Number.isFinite(+heightPx)) return
    const width = clamp(Math.round(widthPx), this.width, 1)
    const height = clamp(Math.round(heightPx), this.height, 1)
    // Grow toward the center so a resized corner preset keeps its edge inset.
    const x = clamp(r.x * 2 + r.width > this.width ? r.x + r.width - width : r.x, this.width - width)
    const y = clamp(r.y * 2 + r.height > this.height ? r.y + r.height - height : r.y, this.height - height)
    this.#commit({ ...this.#state, rect: { x, y, width, height } })
  }

  undo() { this.#restore(this.#past, this.#future) }
  redo() { this.#restore(this.#future, this.#past) }
  reset() { this.#commit(empty()) }

  destroy() {
    this.#events.abort()
    this.#resizeObserver.disconnect()
    this.#finish(false)
    cancelAnimationFrame(this.#frame)
    this.#past = []
    this.#future = []
    this.#state = empty()
    this.canvas.width = this.canvas.height = 0
  }

  #restore(from, to) {
    this.#finish(false)
    if (!from.length) return
    this.onEdit()
    to.push(this.#state)
    this.#changed(from.pop())
  }

  // A stroke's points are only mutated during its drag. Committed states share
  // completed strokes, so undo never copies pixels or entire pointer paths.
  #commit(state, editing = false) {
    this.#finish(false)
    const { rect, strokes } = this.#state
    if (sameBox(rect, state.rect) && (strokes === state.strokes || (!strokes.length && !state.strokes.length))) return
    if (!editing) this.onEdit()
    this.#past.push(this.#state)
    if (this.#past.length > 60) this.#past.shift()
    this.#future = []
    this.#changed(state)
  }

  #changed(state) {
    this.#state = state
    this.#describe()
    this.#schedule()
    this.onChange()
  }

  #describe() {
    if (this.#tool === 'brush') {
      this.canvas.setAttribute('aria-description', 'Use arrows to move the brush, Shift for ten pixels. Hold Space to paint. Escape cancels a stroke.')
      return
    }
    const r = this.#state.rect
    const status = r ? `Rectangle at ${r.x}, ${r.y}, ${r.width} by ${r.height} pixels.` : 'Press Enter to create a rectangle.'
    this.canvas.setAttribute('aria-description', status +
      ' Use arrows to move, Alt and arrows to resize, Shift for ten pixels, Delete to remove the rectangle. Escape cancels a drag.')
  }

  #key(e) {
    const r = this.#state.rect
    const key = e.key
    if ((e.ctrlKey || e.metaKey) && key.toLowerCase() === 'z') {
      if (e.shiftKey) this.redo()
      else this.undo()
    } else if (key === 'Escape') this.#finish(false)
    else if (this.#tool === 'brush' && (key === ' ' || Object.hasOwn(arrows, key))) {
      this.#brushKey(key, e.shiftKey ? 10 : 1)
    } else if (key === 'Enter' && !r) this.preset('bottom-right')
    else if (r && (key === 'Delete' || key === 'Backspace')) this.#commit({ ...this.#state, rect: null })
    else if (r && Object.hasOwn(arrows, key)) {
      const [dx, dy] = arrows[key].map(d => d * (e.shiftKey ? 10 : 1))
      if (e.altKey) this.resize(r.width + dx, r.height + dy)
      else this.#commit({ ...this.#state, rect: this.#translate(r, dx, dy) })
    } else return
    e.preventDefault()
  }

  #brushKey(key, step) {
    // A null pointer ID represents one keyboard stroke, held until Space is
    // released. Pointer and keyboard strokes share history and rendering.
    if (this.#drag && this.#drag.id !== null) return
    const p = this.#cursor ?? { x: 0.5, y: 0.5 }
    if (key === ' ') {
      if (this.#drag) return
      this.#cursor = p
      this.#drag = { id: null, handle: 'brush', state: this.#newStroke(p), edited: false }
    } else {
      const [dx, dy] = arrows[key]
      const point = { x: clamp(p.x + dx * step / this.width, 1), y: clamp(p.y + dy * step / this.height, 1) }
      if (this.#drag && (point.x !== p.x || point.y !== p.y)) {
        if (!this.#drag.edited) { this.onEdit(); this.#drag.edited = true }
        this.#drag.state.strokes.at(-1).points.push(point)
      }
      this.#cursor = point
    }
    this.#schedule()
  }

  #translate(r, dx, dy) {
    return { ...r, x: clamp(r.x + dx, this.width - r.width), y: clamp(r.y + dy, this.height - r.height) }
  }

  #viewBox(rect, view) {
    if (!rect) return null
    const sx = view.width / this.width
    const sy = view.height / this.height
    return { x: rect.x * sx, y: rect.y * sy, width: rect.width * sx, height: rect.height * sy }
  }

  #locate(e) {
    const view = this.canvas.getBoundingClientRect()
    const point = { x: clamp((e.clientX - view.left) / view.width, 1), y: clamp((e.clientY - view.top) / view.height, 1) }
    const box = this.#viewBox(this.#state.rect, view)
    const handle = this.#tool === 'brush' ? 'brush' : hitTest(point, box, view, e.pointerType === 'touch' ? 15 : 8)
    return { point, handle }
  }

  #newStroke(point) {
    const radius = this.#diameter / (2 * Math.min(this.width, this.height))
    return { ...this.#state, strokes: [...this.#state.strokes, { type: 'brush', points: [point], radius }] }
  }

  #start(e) {
    if (e.button !== 0 || e.isPrimary === false || this.#drag) return
    e.preventDefault()
    this.canvas.focus({ preventScroll: true })
    const { point, handle } = this.#locate(e)
    this.canvas.setPointerCapture(e.pointerId)
    const state = handle === 'brush' ? this.#newStroke(point) : { ...this.#state }
    this.#cursor = point
    this.#drag = { id: e.pointerId, start: point, handle, state, edited: false }
    this.#schedule()
  }

  #move(e) {
    const drag = this.#drag
    if (drag && drag.id !== e.pointerId) return
    const { point, handle } = this.#locate(e)
    this.#cursor = point
    if (!drag) {
      this.canvas.style.cursor = ['new', 'brush'].includes(handle) ? 'crosshair' : handle === 'move' ? 'move' : handle + '-resize'
      if (handle === 'brush') this.#schedule()
      return
    }
    if (drag.handle === 'brush') {
      const points = drag.state.strokes.at(-1).points
      const prev = points.at(-1)
      if (point.x !== prev.x || point.y !== prev.y) {
        if (!drag.edited) { this.onEdit(); drag.edited = true }
        points.push(point)
      }
    } else {
      const nextRect = this.#dragBox(drag, point)
      if (!sameBox(nextRect, drag.state.rect)) {
        if (!drag.edited) { this.onEdit(); drag.edited = true }
        drag.state.rect = nextRect
      }
    }
    this.#schedule()
  }

  #dragBox({ start, handle }, point) {
    const r = this.#state.rect
    const dx = Math.round((point.x - start.x) * this.width)
    const dy = Math.round((point.y - start.y) * this.height)
    if (handle === 'new') {
      const x = Math.round(start.x * this.width)
      const y = Math.round(start.y * this.height)
      const endX = Math.round(point.x * this.width)
      const endY = Math.round(point.y * this.height)
      if (x === endX || y === endY) return r
      return { x: Math.min(x, endX), y: Math.min(y, endY), width: Math.abs(endX - x), height: Math.abs(endY - y) }
    }
    if (handle === 'move') return this.#translate(r, dx, dy)
    const right = r.x + r.width
    const bottom = r.y + r.height
    const x = handle.includes('w') ? clamp(r.x + dx, right - 1) : r.x
    const y = handle.includes('n') ? clamp(r.y + dy, bottom - 1) : r.y
    const width = handle.includes('e') ? clamp(r.width + dx, this.width - x, 1) : right - x
    const height = handle.includes('s') ? clamp(r.height + dy, this.height - y, 1) : bottom - y
    return { x, y, width, height }
  }

  #finish(commit) {
    if (!this.#drag) return
    const { id, state, edited } = this.#drag
    this.#drag = null
    if (id !== null && this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id)
    if (commit) this.#commit(state, edited)
    this.#schedule()
  }

  #schedule() {
    if (this.#frame) return
    this.#frame = requestAnimationFrame(() => { this.#frame = 0; this.#paint() })
  }

  #paint() {
    const canvas = this.canvas
    const view = canvas.getBoundingClientRect()
    if (!view.width || !view.height) return
    // Bound the overlay bitmap even when deeply zoomed. Mask coordinates retain
    // full source precision regardless of this preview resolution.
    const scale = Math.min(devicePixelRatio, 2, 3072 / Math.max(view.width, view.height))
    const w = Math.max(1, Math.round(view.width * scale))
    const h = Math.max(1, Math.round(view.height * scale))
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    const ctx = canvas.getContext('2d')
    ctx.setTransform(w / view.width, 0, 0, h / view.height, 0, 0)
    ctx.clearRect(0, 0, view.width, view.height)
    const { rect, strokes } = this.#drag?.state ?? this.#state
    const box = this.#viewBox(rect, view)
    ctx.fillStyle = ctx.strokeStyle = VIOLET
    ctx.lineCap = ctx.lineJoin = 'round'
    if (box) ctx.fillRect(box.x, box.y, box.width, box.height)
    for (const stroke of strokes) drawBrush(ctx, stroke, view)
    // Apply opacity once, including where several mask strokes overlap.
    ctx.globalCompositeOperation = 'destination-in'
    ctx.fillStyle = 'rgba(0,0,0,.43)'
    ctx.fillRect(0, 0, view.width, view.height)
    ctx.globalCompositeOperation = 'source-over'
    if (box) drawBox(ctx, box, this.#tool === 'rect')
    if (this.#tool === 'brush' && this.#cursor) {
      ctx.beginPath()
      ctx.arc(this.#cursor.x * view.width, this.#cursor.y * view.height, this.#diameter * view.width / (2 * this.width), 0, 2 * Math.PI)
      ctx.strokeStyle = '#25184d'
      ctx.lineWidth = 2.5
      ctx.stroke()
      ctx.strokeStyle = 'white'
      ctx.lineWidth = 1.5
      ctx.stroke()
    }
  }
}
