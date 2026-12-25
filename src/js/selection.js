const clamp = (v, max, min = 0) => Math.min(max, Math.max(min, v))
const VIOLET = '#7855ff'
const CONTOUR = '#5f3bff'
const TOOLS = ['auto', 'lasso', 'magnetic', 'brush', 'eraser', 'rect']
const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
const empty = () => ({ rect: null, bitmaps: [], lassos: [], strokes: [] })

function sameBox(a, b) {
  return a === b || (a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height)
}

function sameState(a, b) {
  return sameBox(a.rect, b.rect) &&
    (a.bitmaps === b.bitmaps || (!a.bitmaps.length && !b.bitmaps.length)) &&
    (a.lassos === b.lassos || (!a.lassos.length && !b.lassos.length)) &&
    (a.strokes === b.strokes || (!a.strokes.length && !b.strokes.length))
}

function hitTest(point, box, view, tolerance) {
  if (!box) return 'new'
  const x = point.x * view.width - box.x
  const y = point.y * view.height - box.y
  if (x < -tolerance || x > box.width + tolerance || y < -tolerance || y > box.height + tolerance) return 'new'
  const near = (p, size) => Math.min(p, size - p) <= Math.min(tolerance, size / 4)
  const vertical = near(y, box.height) ? (y < box.height / 2 ? 'n' : 's') : ''
  const horizontal = near(x, box.width) ? (x < box.width / 2 ? 'w' : 'e') : ''
  return vertical + horizontal || 'move'
}

// Build a compact Sobel edge-magnitude field once per image/video frame so
// Magnetic Lasso can snap pointer coordinates to real edges instantaneously.
export function buildEdgeMap(rgba, width, height) {
  const gray = new Float32Array(width * height)
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2]
  }
  const mag = new Uint8Array(width * height)
  for (let y = 1; y < height - 1; y++) {
    const r0 = (y - 1) * width, r1 = y * width, r2 = (y + 1) * width
    for (let x = 1; x < width - 1; x++) {
      const gx = -gray[r0 + x - 1] + gray[r0 + x + 1] - 2 * gray[r1 + x - 1] + 2 * gray[r1 + x + 1] - gray[r2 + x - 1] + gray[r2 + x + 1]
      const gy = -gray[r0 + x - 1] - 2 * gray[r0 + x] - gray[r0 + x + 1] + gray[r2 + x - 1] + 2 * gray[r2 + x] + gray[r2 + x + 1]
      mag[r1 + x] = Math.min(255, Math.round(Math.hypot(gx, gy) * 0.25))
    }
  }
  return { data: mag, width, height }
}

function snapToEdge(point, edgeMap, radiusPx = 12) {
  if (!edgeMap?.data) return point
  const { data, width, height } = edgeMap
  const cx = Math.round(point.x * (width - 1))
  const cy = Math.round(point.y * (height - 1))
  const r = Math.max(4, Math.min(22, Math.round(radiusPx)))
  let bestScore = 18
  let bx = cx, by = cy
  for (let dy = -r; dy <= r; dy++) {
    const ny = cy + dy
    if (ny < 0 || ny >= height) continue
    const off = ny * width
    for (let dx = -r; dx <= r; dx++) {
      const nx = cx + dx
      if (nx < 0 || nx >= width) continue
      const dist = Math.hypot(dx, dy)
      if (dist > r) continue
      const score = data[off + nx] - dist * 1.4
      if (score > bestScore) {
        bestScore = score
        bx = nx
        by = ny
      }
    }
  }
  return { x: bx / Math.max(1, width - 1), y: by / Math.max(1, height - 1) }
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

function drawBrush(ctx, { type, points, radius }, { width, height }) {
  ctx.save()
  if (type === 'erase') {
    ctx.globalCompositeOperation = 'destination-out'
    ctx.fillStyle = ctx.strokeStyle = 'rgba(0,0,0,1)'
  }
  ctx.beginPath()
  if (points.length === 1) {
    ctx.arc(points[0].x * width, points[0].y * height, radius * Math.min(width, height), 0, 2 * Math.PI)
    ctx.fill()
  } else {
    ctx.lineWidth = 2 * radius * Math.min(width, height)
    for (const p of points) ctx.lineTo(p.x * width, p.y * height)
    ctx.stroke()
  }
  ctx.restore()
}

function drawLasso(ctx, { points }, { width, height }, fill = true) {
  if (!points || points.length < 2) return
  ctx.beginPath()
  ctx.moveTo(points[0].x * width, points[0].y * height)
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x * width, points[i].y * height)
  if (fill && points.length >= 3) {
    ctx.closePath()
    ctx.fill()
  } else {
    ctx.lineWidth = 2
    ctx.stroke()
  }
}

// Rasterize a bitmap shape onto an offscreen canvas with exact crisp silhouette.
function drawBitmap(ctx, bitmap, view, fillColor) {
  if (typeof document === 'undefined') return null
  const { width: mw, height: mh, data, x, y, w, h } = bitmap
  const off = document.createElement('canvas')
  off.width = mw
  off.height = mh
  const octx = off.getContext('2d')
  const img = octx.createImageData(mw, mh)
  const [r, g, b] = fillColor
  const out = img.data
  for (let i = 0, p = 0; i < data.length; i++, p += 4) {
    if (!data[i]) continue
    out[p] = r
    out[p + 1] = g
    out[p + 2] = b
    out[p + 3] = 255
  }
  octx.putImageData(img, 0, 0)
  ctx.drawImage(off, x * view.width, y * view.height, w * view.width, h * view.height)
  return off
}

function drawBitmapContour(ctx, bitmap, view) {
  if (typeof document === 'undefined') return
  const { width: mw, height: mh, data, x, y, w, h } = bitmap
  const off = document.createElement('canvas')
  off.width = mw
  off.height = mh
  const octx = off.getContext('2d')
  const img = octx.createImageData(mw, mh)
  const out = img.data
  for (let py = 0; py < mh; py++) {
    const row = py * mw
    for (let px = 0; px < mw; px++) {
      if (!data[row + px]) continue
      const isEdge =
        px === 0 || px === mw - 1 || py === 0 || py === mh - 1 ||
        !data[row + px - 1] || !data[row + px + 1] ||
        !data[row - mw + px] || !data[row + mw + px]
      if (!isEdge) continue
      const p = (row + px) * 4
      out[p] = 255
      out[p + 1] = 255
      out[p + 2] = 255
      out[p + 3] = 230
    }
  }
  octx.putImageData(img, 0, 0)
  ctx.save()
  ctx.imageSmoothingEnabled = false
  ctx.shadowColor = CONTOUR
  ctx.shadowBlur = 2
  ctx.drawImage(off, x * view.width, y * view.height, w * view.width, h * view.height)
  ctx.restore()
}

export class Selection {
  #state = empty()
  #past = []
  #future = []
  #drag = null
  #tool = 'rect'
  #diameter = 40
  #opacity = 0.48
  #cursor = null
  #edgeMap = null
  #frame = 0
  #events = new AbortController()
  #resizeObserver

  constructor(canvas, { width, height, onChange = () => {}, onEdit = () => {}, onSnapRequest = () => {} }) {
    this.canvas = canvas
    this.width = width
    this.height = height
    this.#diameter = Math.min(this.#diameter, width, height)
    this.onChange = onChange
    this.onEdit = onEdit
    this.onSnapRequest = onSnapRequest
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

  get tool() { return this.#tool }
  get canUndo() { return this.#past.length > 0 }
  get canRedo() { return this.#future.length > 0 }
  get hasShapeMask() { return this.#state.bitmaps.length > 0 || this.#state.lassos.length > 0 }
  get coverage() { return this.#state.bitmaps[0]?.coverage ?? null }
  get bounds() {
    if (this.#state.rect) return { ...this.#state.rect }
    const bm = this.#state.bitmaps[0]
    if (bm) {
      return {
        x: Math.round(bm.x * this.width),
        y: Math.round(bm.y * this.height),
        width: Math.max(1, Math.round(bm.w * this.width)),
        height: Math.max(1, Math.round(bm.h * this.height)),
      }
    }
    const lasso = this.#state.lassos[0]
    if (lasso?.points?.length) {
      let x0 = 1, y0 = 1, x1 = 0, y1 = 0
      for (const p of lasso.points) {
        if (p.x < x0) x0 = p.x
        if (p.x > x1) x1 = p.x
        if (p.y < y0) y0 = p.y
        if (p.y > y1) y1 = p.y
      }
      return {
        x: Math.round(x0 * this.width),
        y: Math.round(y0 * this.height),
        width: Math.max(1, Math.round((x1 - x0) * this.width)),
        height: Math.max(1, Math.round((y1 - y0) * this.height)),
      }
    }
    return null
  }

  get mask() {
    const { rect, bitmaps, lassos, strokes } = this.#state
    const items = []
    if (rect) {
      items.push({
        type: 'rect', x: rect.x / this.width, y: rect.y / this.height,
        w: rect.width / this.width, h: rect.height / this.height,
      })
    }
    items.push(...bitmaps, ...lassos, ...strokes)
    return items
  }

  setTool(tool) {
    if (!TOOLS.includes(tool)) return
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

  setMaskOpacity(opacity) {
    if (!Number.isFinite(+opacity)) return
    this.#opacity = clamp(+opacity, 0.9, 0.1)
    this.#schedule()
  }

  setEdgeMap(edgeMap) {
    this.#edgeMap = edgeMap
  }

  setBitmapMask(bitmap, { replace = true } = {}) {
    if (!bitmap || bitmap.type !== 'bitmap' || !bitmap.data?.length) return
    const next = replace
      ? { rect: null, bitmaps: [bitmap], lassos: [], strokes: [] }
      : { ...this.#state, bitmaps: [...this.#state.bitmaps, bitmap] }
    this.#commit(next)
  }

  setRect(norm) {
    if (!norm || ![norm.x, norm.y, norm.w, norm.h].every(Number.isFinite) || norm.w <= 0 || norm.h <= 0) return
    const x = clamp(Math.round(norm.x * this.width), this.width - 1)
    const y = clamp(Math.round(norm.y * this.height), this.height - 1)
    const width = clamp(Math.round(norm.w * this.width), this.width - x, 1)
    const height = clamp(Math.round(norm.h * this.height), this.height - y, 1)
    this.#commit({ rect: { x, y, width, height }, bitmaps: [], lassos: [], strokes: [] })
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
    this.#edgeMap = null
    this.canvas.width = this.canvas.height = 0
  }

  #restore(from, to) {
    this.#finish(false)
    if (!from.length) return
    this.onEdit()
    to.push(this.#state)
    this.#changed(from.pop())
  }

  #commit(state, editing = false) {
    this.#finish(false)
    if (sameState(this.#state, state)) return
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
    if (this.#tool === 'brush' || this.#tool === 'eraser') {
      const label = this.#tool === 'eraser' ? 'eraser' : 'brush'
      this.canvas.setAttribute('aria-description', `Use arrows to move the ${label}, Shift for ten pixels. Hold Space to paint. Escape cancels a stroke.`)
      return
    }
    if (this.#tool === 'lasso' || this.#tool === 'magnetic') {
      this.canvas.setAttribute('aria-description', 'Drag around the logo shape to create a free-form selection mask. Escape cancels.')
      return
    }
    if (this.#tool === 'auto') {
      this.canvas.setAttribute('aria-description', 'Auto Snap mode. Drag over a logo to snap the mask to its exact contour.')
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
    else if ((this.#tool === 'brush' || this.#tool === 'eraser') && (key === ' ' || Object.hasOwn(arrows, key))) {
      this.#brushKey(key, e.shiftKey ? 10 : 1)
    } else if (key === 'Enter' && !r && this.#tool === 'rect') this.preset('bottom-right')
    else if (r && (key === 'Delete' || key === 'Backspace')) this.#commit({ ...this.#state, rect: null })
    else if (r && Object.hasOwn(arrows, key)) {
      const [dx, dy] = arrows[key].map(d => d * (e.shiftKey ? 10 : 1))
      if (e.altKey) this.resize(r.width + dx, r.height + dy)
      else this.#commit({ ...this.#state, rect: this.#translate(r, dx, dy) })
    } else return
    e.preventDefault()
  }

  #brushKey(key, step) {
    if (this.#drag && this.#drag.id !== null) return
    const p = this.#cursor ?? { x: 0.5, y: 0.5 }
    if (key === ' ') {
      if (this.#drag) return
      const type = this.#tool === 'eraser' ? 'erase' : 'brush'
      this.#cursor = p
      this.#drag = { id: null, handle: type, state: this.#newStroke(p, type), edited: false }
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
    if (this.#tool === 'brush') return { point, handle: 'brush' }
    if (this.#tool === 'eraser') return { point, handle: 'erase' }
    if (this.#tool === 'lasso' || this.#tool === 'magnetic') return { point, handle: this.#tool }
    if (this.#tool === 'auto') return { point, handle: 'auto' }
    const box = this.#viewBox(this.#state.rect, view)
    const handle = hitTest(point, box, view, e.pointerType === 'touch' ? 15 : 8)
    return { point, handle }
  }

  #newStroke(point, type = 'brush') {
    const radius = this.#diameter / (2 * Math.min(this.width, this.height))
    return { ...this.#state, strokes: [...this.#state.strokes, { type, points: [point], radius }] }
  }

  #start(e) {
    if (e.button !== 0 || e.isPrimary === false || this.#drag) return
    e.preventDefault()
    this.canvas.focus({ preventScroll: true })
    const { point, handle } = this.#locate(e)
    this.canvas.setPointerCapture(e.pointerId)
    let state
    let startPoint = point
    if (handle === 'brush' || handle === 'erase') {
      state = this.#newStroke(point, handle)
    } else if (handle === 'lasso' || handle === 'magnetic') {
      startPoint = handle === 'magnetic' ? snapToEdge(point, this.#edgeMap, 12) : point
      state = { ...this.#state, lassos: [...this.#state.lassos, { type: 'lasso', points: [startPoint] }] }
    } else if (handle === 'auto') {
      state = { ...this.#state }
    } else {
      state = { ...this.#state }
    }
    this.#cursor = startPoint
    this.#drag = { id: e.pointerId, start: startPoint, handle, state, hintRect: null, edited: false }
    this.#schedule()
  }

  #move(e) {
    const drag = this.#drag
    if (drag && drag.id !== e.pointerId) return
    const { point, handle } = this.#locate(e)
    this.#cursor = handle === 'magnetic' ? snapToEdge(point, this.#edgeMap, 12) : point
    if (!drag) {
      this.canvas.style.cursor = ['new', 'brush', 'erase', 'lasso', 'magnetic', 'auto'].includes(handle)
        ? 'crosshair' : handle === 'move' ? 'move' : handle + '-resize'
      if (handle === 'brush' || handle === 'erase' || handle === 'magnetic') this.#schedule()
      return
    }
    if (drag.handle === 'brush' || drag.handle === 'erase') {
      const points = drag.state.strokes.at(-1).points
      const prev = points.at(-1)
      if (point.x !== prev.x || point.y !== prev.y) {
        if (!drag.edited) { this.onEdit(); drag.edited = true }
        points.push(point)
      }
    } else if (drag.handle === 'lasso' || drag.handle === 'magnetic') {
      const snapped = drag.handle === 'magnetic' ? snapToEdge(point, this.#edgeMap, 12) : point
      const points = drag.state.lassos.at(-1).points
      const prev = points.at(-1)
      if (Math.hypot((snapped.x - prev.x) * this.width, (snapped.y - prev.y) * this.height) >= 2.5) {
        if (!drag.edited) { this.onEdit(); drag.edited = true }
        points.push(snapped)
      }
    } else if (drag.handle === 'auto') {
      const x = Math.min(drag.start.x, point.x)
      const y = Math.min(drag.start.y, point.y)
      const w = Math.abs(point.x - drag.start.x)
      const h = Math.abs(point.y - drag.start.y)
      if (w * this.width >= 6 && h * this.height >= 6) {
        drag.hintRect = { x, y, w, h }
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
    const { id, handle, state, hintRect, edited } = this.#drag
    this.#drag = null
    if (id !== null && this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id)
    if (commit) {
      if (handle === 'auto') {
        if (hintRect) this.onSnapRequest(hintRect)
      } else if (handle === 'lasso' || handle === 'magnetic') {
        const last = state.lassos.at(-1)
        if (last?.points.length >= 3) this.#commit(state, edited)
      } else {
        this.#commit(state, edited)
      }
    }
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
    const scale = Math.min(devicePixelRatio, 2, 3072 / Math.max(view.width, view.height))
    const w = Math.max(1, Math.round(view.width * scale))
    const h = Math.max(1, Math.round(view.height * scale))
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    const ctx = canvas.getContext('2d')
    ctx.setTransform(w / view.width, 0, 0, h / view.height, 0, 0)
    ctx.clearRect(0, 0, view.width, view.height)

    const { rect, bitmaps, lassos, strokes } = this.#drag?.state ?? this.#state
    const box = this.#viewBox(rect, view)
    ctx.fillStyle = ctx.strokeStyle = VIOLET
    ctx.lineCap = ctx.lineJoin = 'round'

    if (box) ctx.fillRect(box.x, box.y, box.width, box.height)
    for (const bm of bitmaps) drawBitmap(ctx, bm, view, [120, 85, 255])
    for (let i = 0; i < lassos.length; i++) {
      const active = this.#drag && (this.#drag.handle === 'lasso' || this.#drag.handle === 'magnetic') && i === lassos.length - 1
      drawLasso(ctx, lassos[i], view, !active)
    }
    for (const stroke of strokes) drawBrush(ctx, stroke, view)

    // Apply opacity once across all overlapping mask layers.
    ctx.globalCompositeOperation = 'destination-in'
    ctx.fillStyle = `rgba(0,0,0,${this.#opacity})`
    ctx.fillRect(0, 0, view.width, view.height)
    ctx.globalCompositeOperation = 'source-over'

    // Crisp contour outlines on free-form bitmap and lasso masks.
    for (const bm of bitmaps) drawBitmapContour(ctx, bm, view)
    for (let i = 0; i < lassos.length; i++) {
      const active = this.#drag && (this.#drag.handle === 'lasso' || this.#drag.handle === 'magnetic') && i === lassos.length - 1
      ctx.save()
      ctx.strokeStyle = active ? '#fff' : VIOLET
      ctx.lineWidth = active ? 2 : 1.5
      if (active) ctx.setLineDash([5, 4])
      drawLasso(ctx, lassos[i], view, false)
      ctx.restore()
    }
    if (box) drawBox(ctx, box, this.#tool === 'rect')

    // Dashed hint rectangle while dragging in Auto Snap mode.
    if (this.#drag?.handle === 'auto' && this.#drag.hintRect) {
      const hr = this.#drag.hintRect
      ctx.save()
      ctx.strokeStyle = VIOLET
      ctx.fillStyle = 'rgba(120,85,255,0.12)'
      ctx.lineWidth = 2
      ctx.setLineDash([6, 4])
      ctx.fillRect(hr.x * view.width, hr.y * view.height, hr.w * view.width, hr.h * view.height)
      ctx.strokeRect(hr.x * view.width, hr.y * view.height, hr.w * view.width, hr.h * view.height)
      ctx.restore()
    }

    // Live cursor ring for Smart Brush, Eraser, or Magnetic Lasso snap target.
    if ((this.#tool === 'brush' || this.#tool === 'eraser') && this.#cursor) {
      ctx.beginPath()
      ctx.arc(this.#cursor.x * view.width, this.#cursor.y * view.height, this.#diameter * view.width / (2 * this.width), 0, 2 * Math.PI)
      ctx.strokeStyle = this.#tool === 'eraser' ? '#b91c1c' : '#25184d'
      ctx.lineWidth = 2.5
      ctx.stroke()
      ctx.strokeStyle = 'white'
      ctx.lineWidth = 1.5
      ctx.stroke()
    } else if (this.#tool === 'magnetic' && this.#cursor) {
      ctx.beginPath()
      ctx.arc(this.#cursor.x * view.width, this.#cursor.y * view.height, 5, 0, 2 * Math.PI)
      ctx.fillStyle = '#fff'
      ctx.fill()
      ctx.strokeStyle = VIOLET
      ctx.lineWidth = 2
      ctx.stroke()
    }
  }
}
