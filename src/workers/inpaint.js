import { analyzeSurround, calibrateOverlayAlpha, exemplarPatchFill, matchBackgroundGrain, opticalFlowRecover, poissonBlend, recoverSemiTransparentMark } from './reconstruct.js'

export { analyzeSurround, calibrateOverlayAlpha, exemplarPatchFill, matchBackgroundGrain, opticalFlowRecover, poissonBlend, recoverSemiTransparentMark }

// Normalize mode names while keeping legacy 'quality' working seamlessly.
function normalizeMode(mode) {
  if (mode === 'fast') return 'fast'
  if (mode === 'high') return 'high'
  return 'smart'
}

// The local OpenCV build embeds WASM and exposes its initialization promise
// through the UMD wrapper. One worker owns one runtime for the job's lifetime.
export async function loadCV(url) {
  let blobUrl
  try {
    const parsed = new URL(url)
    if (parsed.origin !== self.location.origin) throw new Error('Untrusted OpenCV origin.')
    const cacheName = typeof __ENGINE_CACHE_KEY__ !== 'undefined' ? `clearframe-engines-${__ENGINE_CACHE_KEY__}` : null
    if (cacheName && typeof caches !== 'undefined') {
      try {
        const cache = await caches.open(cacheName)
        let response = await cache.match(url)
        if (!response) {
          response = await fetch(url, { mode: 'same-origin', cache: 'force-cache' })
          if (response.ok) await cache.put(url, response.clone())
        }
        if (response.ok) {
          const code = await response.text()
          blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
        }
      } catch {
        blobUrl = null
      }
    }
    const module = await import(/* @vite-ignore */ (blobUrl || url))
    const cv = await (module.default || globalThis.cv)
    if (typeof cv?.inpaint !== 'function') throw new Error('OpenCV inpaint export missing.')
    return cv
  } catch (error) {
    const detail = error?.message ? ` (${error.message})` : ''
    throw new Error(`Could not load OpenCV. Reload the page, check your connection and try a browser with WebAssembly enabled.${detail}`)
  } finally {
    if (blobUrl) URL.revokeObjectURL(blobUrl)
  }
}

const invalid = 'Select a visible area to repair and leave some nearby pixels unselected.'
const unit = n => Number.isFinite(n) && n >= 0 && n <= 1
const clamp = (value, max) => Math.max(0, Math.min(value, max))

// Bound each operation in source coordinates. Keeping the mask in this
// coordinate system prevents stretching on portraits or zoomed previews.
function bounds(shape, width, height) {
  if (shape?.type === 'rect') {
    const { x, y, w, h } = shape
    if (![x, y, w, h].every(unit) || w <= 0 || h <= 0) throw new Error(invalid)
    const left = Math.round(x * width)
    const top = Math.round(y * height)
    const right = Math.min(width, Math.round((x + w) * width))
    const bottom = Math.min(height, Math.round((y + h) * height))
    if (left >= right || top >= bottom) throw new Error(invalid)
    return { kind: 'rect', left, top, right, bottom }
  }
  if (shape?.type === 'bitmap') {
    const { x, y, w, h, width: mw, height: mh, data } = shape
    if (![x, y, w, h].every(unit) || w <= 0 || h <= 0 || !mw || !mh || !data?.length || data.length !== mw * mh) {
      throw new Error(invalid)
    }
    const left = Math.round(x * width)
    const top = Math.round(y * height)
    const right = Math.min(width, Math.max(left + 1, Math.round((x + w) * width)))
    const bottom = Math.min(height, Math.max(top + 1, Math.round((y + h) * height)))
    return { kind: 'bitmap', left, top, right, bottom, mw, mh, data }
  }
  if (shape?.type === 'lasso') {
    if (!Array.isArray(shape.points) || shape.points.length < 3) throw new Error(invalid)
    let left = width, top = height, right = 0, bottom = 0
    const points = shape.points.map(point => {
      if (!unit(point?.x) || !unit(point?.y)) throw new Error(invalid)
      const x = point.x * width
      const y = point.y * height
      left = Math.min(left, Math.floor(x))
      top = Math.min(top, Math.floor(y))
      right = Math.max(right, Math.ceil(x))
      bottom = Math.max(bottom, Math.ceil(y))
      return { x, y }
    })
    left = clamp(left, width - 1)
    top = clamp(top, height - 1)
    right = clamp(right, width)
    bottom = clamp(bottom, height)
    if (left >= right || top >= bottom) throw new Error(invalid)
    return { kind: 'lasso', left, top, right, bottom, points }
  }
  if ((shape?.type !== 'brush' && shape?.type !== 'erase') || !Number.isFinite(shape.radius) || shape.radius <= 0 ||
      !Array.isArray(shape.points) || !shape.points.length) throw new Error(invalid)
  const radius = Math.max(0.75, shape.radius * Math.min(width, height))
  let left = width, top = height, right = 0, bottom = 0
  const points = shape.points.map(point => {
    if (!unit(point?.x) || !unit(point?.y)) throw new Error(invalid)
    const x = point.x * width
    const y = point.y * height
    left = Math.min(left, Math.floor(x - radius))
    top = Math.min(top, Math.floor(y - radius))
    right = Math.max(right, Math.ceil(x + radius))
    bottom = Math.max(bottom, Math.ceil(y + radius))
    return { x, y }
  })
  return { kind: shape.type, left, top, right, bottom, points, radius }
}

// A round brush or eraser is the set of pixel centers within radius of a path segment.
function paintStroke({ x, y, width, height, pixels }, { points, radius }, value = 255) {
  let a = points[0]
  for (const b of points) {
    const dx = b.x - a.x, dy = b.y - a.y
    const length2 = dx * dx + dy * dy
    const left = Math.max(x, Math.floor(Math.min(a.x, b.x) - radius))
    const right = Math.min(x + width, Math.ceil(Math.max(a.x, b.x) + radius))
    const top = Math.max(y, Math.floor(Math.min(a.y, b.y) - radius))
    const bottom = Math.min(y + height, Math.ceil(Math.max(a.y, b.y) + radius))
    for (let row = top; row < bottom; row++) {
      const v = row + 0.5 - a.y
      for (let col = left; col < right; col++) {
        const u = col + 0.5 - a.x
        const t = length2 ? clamp((u * dx + v * dy) / length2, 1) : 0
        if ((u - t * dx) ** 2 + (v - t * dy) ** 2 <= radius ** 2) {
          pixels[(row - y) * width + col - x] = value
        }
      }
    }
    a = b
  }
}

function paintBitmap({ x, y, width, height, pixels }, area) {
  const bw = area.right - area.left
  const bh = area.bottom - area.top
  for (let row = Math.max(y, area.top); row < Math.min(y + height, area.bottom); row++) {
    const sy = Math.min(area.mh - 1, Math.floor(((row - area.top + 0.5) / bh) * area.mh))
    const srcRow = sy * area.mw
    const dstRow = (row - y) * width - x
    for (let col = Math.max(x, area.left); col < Math.min(x + width, area.right); col++) {
      const sx = Math.min(area.mw - 1, Math.floor(((col - area.left + 0.5) / bw) * area.mw))
      if (area.data[srcRow + sx]) pixels[dstRow + col] = 255
    }
  }
}

function paintLasso({ x, y, width, height, pixels }, { left, top, right, bottom, points }) {
  const n = points.length
  const yStart = Math.max(y, top)
  const yEnd = Math.min(y + height, bottom)
  const xMin = Math.max(x, left)
  const xMax = Math.min(x + width, right)
  const xs = []
  for (let row = yStart; row < yEnd; row++) {
    const py = row + 0.5
    xs.length = 0
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const a = points[i], b = points[j]
      if ((a.y > py) !== (b.y > py)) {
        xs.push(a.x + ((py - a.y) * (b.x - a.x)) / (b.y - a.y))
      }
    }
    xs.sort((a, b) => a - b)
    const dstRow = (row - y) * width - x
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(xMin, Math.ceil(xs[k] - 0.5))
      const c1 = Math.min(xMax, Math.floor(xs[k + 1] + 0.5))
      if (c0 < c1) pixels.fill(255, dstRow + c0, dstRow + c1)
    }
  }
}

function morphBinary(pixels, w, h, radius, dilate) {
  if (radius <= 0) return pixels
  const out = new Uint8Array(pixels.length)
  const r2 = radius * radius
  for (let y = 0; y < h; y++) {
    const rowOff = y * w
    for (let x = 0; x < w; x++) {
      const cur = pixels[rowOff + x]
      if (dilate ? cur : !cur) {
        out[rowOff + x] = cur
        continue
      }
      let hit = false
      for (let dy = -radius; dy <= radius && !hit; dy++) {
        const ny = y + dy
        if (ny < 0 || ny >= h) continue
        const nOff = ny * w
        for (let dx = -radius; dx <= radius; dx++) {
          if (dx * dx + dy * dy > r2) continue
          const nx = x + dx
          if (nx < 0 || nx >= w) continue
          if (dilate ? pixels[nOff + nx] : !pixels[nOff + nx]) { hit = true; break }
        }
      }
      out[rowOff + x] = dilate ? (hit ? 255 : 0) : (hit ? 0 : 255)
    }
  }
  return out
}

// Keep the same binary mask for all frames of a clip. Only the bounded
// selection and its context enter the WASM heap, even on large originals.
export function createMask(width, height, mask, mode = 'quality', options = {}) {
  if (!Array.isArray(mask) || !mask.length) throw new Error(invalid)
  const allAreas = mask.map(shape => bounds(shape, width, height))
  const additive = allAreas.filter(a => a.kind !== 'erase')
  if (!additive.length) throw new Error(invalid)
  const modeName = normalizeMode(mode)
  const expansion = Math.max(-4, Math.min(12, Math.round(Number(options.expansion) || 0)))
  const smoothing = Math.max(0, Math.min(5, Math.round(Number(options.smoothing) || 0)))
  const extraMargin = Math.max(0, expansion) + smoothing * 2
  // Keep a generous ring of real neighboring pixels so patch matching, Poisson
  // blending, and optical flow have rich texture & lighting context.
  const margin = (modeName === 'high' ? 34 : modeName === 'smart' ? 24 : 12) + extraMargin
  let x = width, y = height, right = 0, bottom = 0
  for (const area of additive) {
    x = Math.min(x, area.left - margin)
    y = Math.min(y, area.top - margin)
    right = Math.max(right, area.right + margin)
    bottom = Math.max(bottom, area.bottom + margin)
  }
  x = Math.max(0, x)
  y = Math.max(0, y)
  const w = Math.min(width, right) - x
  const h = Math.min(height, bottom) - y
  let pixels = new Uint8Array(w * h)
  const plan = { x, y, width: w, height: h, pixels }
  for (const area of allAreas) {
    if (area.kind === 'brush') {
      paintStroke(plan, area, 255)
    } else if (area.kind === 'erase') {
      paintStroke(plan, area, 0)
    } else if (area.kind === 'bitmap') {
      paintBitmap(plan, area)
    } else if (area.kind === 'lasso') {
      paintLasso(plan, area)
    } else {
      for (let row = area.top; row < area.bottom; row++) {
        const offset = (row - y) * w - x
        pixels.fill(255, offset + area.left, offset + area.right)
      }
    }
  }
  if (smoothing > 0) {
    const r = Math.min(2, Math.ceil(smoothing / 2))
    pixels = morphBinary(morphBinary(pixels, w, h, r, true), w, h, r, false)
  }
  if (expansion !== 0) {
    pixels = morphBinary(pixels, w, h, Math.min(12, Math.abs(expansion)), expansion > 0)
  }
  plan.pixels = pixels
  if (!pixels.includes(0) || !pixels.includes(255)) throw new Error(invalid)
  return plan
}

// Accept a full RGBA frame or only the ROI. Never write through to pixels
// outside the binary mask. Inpaint alpha separately for transparent images.
export function inpaint(cv, rgba, width, height, plan, mode = 'smart', options = {}) {
  const modeName = normalizeMode(mode)
  const { width: w, height: h, pixels } = plan
  const cropped = width === w && height === h
  const x = cropped ? 0 : plan.x, y = cropped ? 0 : plan.y
  if (rgba.length !== width * height * 4 || x + w > width || y + h > height) throw new Error(invalid)
  const mats = []
  function allocate(channels) {
    const mat = new cv.Mat(h, w, channels)
    mats.push(mat)
    return mat
  }
  const surround = modeName === 'fast' ? { kind: 'smooth', noiseSigma: 0 } : analyzeSurround(rgba, width, height, plan)
  const radius = modeName === 'fast' ? 3 : modeName === 'high' ? 9 : 7
  const primaryAlg = modeName === 'fast'
    ? cv.INPAINT_TELEA
    : (surround.kind === 'structured' ? cv.INPAINT_TELEA : cv.INPAINT_NS)
  const localPlan = cropped ? { ...plan, x: 0, y: 0 } : plan
  let alphaRecovered = false
  if (modeName !== 'fast') {
    // First attempt exact reverse alpha-blending for uniform semi-transparent
    // neutral marks (e.g. translucent white Gemini four-pointed stars). When
    // successful, this recovers the genuine underlying texture without guessing.
    const rec = recoverSemiTransparentMark(rgba, width, height, localPlan, options.calibratedOverlay || null)
    if (rec?.applied) {
      alphaRecovered = true
      return
    }
  }

  try {
    const stencil = allocate(cv.CV_8UC1)
    const rgb = allocate(cv.CV_8UC3)
    const result = allocate(cv.CV_8UC3)
    stencil.data.set(pixels)
    const colors = rgb.data
    let transparent = false
    for (let row = 0, i = 0; row < h; row++) {
      let p = ((row + y) * width + x) * 4
      for (let col = 0; col < w; col++, p += 4) {
        colors[i++] = rgba[p]
        colors[i++] = rgba[p + 1]
        colors[i++] = rgba[p + 2]
        if (rgba[p + 3] !== 255) transparent = true
      }
    }
    cv.inpaint(rgb, stencil, result, radius, primaryAlg)

    // For complex/textured/structured scenes in Smart & High modes, blend both
    // Navier-Stokes (smooth gradients/isophotes) and Telea (crisp structures).
    let secondaryResult = null
    if (modeName !== 'fast' && (surround.kind === 'textured' || surround.kind === 'structured')) {
      secondaryResult = allocate(cv.CV_8UC3)
      const secAlg = primaryAlg === cv.INPAINT_TELEA ? cv.INPAINT_NS : cv.INPAINT_TELEA
      cv.inpaint(rgb, stencil, secondaryResult, radius, secAlg)
    }

    let alphaResult
    if (transparent) {
      const alpha = allocate(cv.CV_8UC1)
      alphaResult = allocate(cv.CV_8UC1)
      const channel = alpha.data
      for (let row = 0, i = 0; row < h; row++) {
        let p = ((row + y) * width + x) * 4 + 3
        for (let col = 0; col < w; col++, p += 4) channel[i++] = rgba[p]
      }
      cv.inpaint(alpha, stencil, alphaResult, radius, primaryAlg)
    }

    // Reacquire views after allocations and inpaint calls. WASM memory can
    // grow and detach previous typed-array views mid-operation.
    const output = result.data, secOut = secondaryResult?.data, opacity = alphaResult?.data
    const mixSec = surround.kind === 'structured' ? 0.35 : 0.45
    const mixPri = 1 - mixSec
    for (let row = 0, i = 0; row < h; row++) {
      let p = ((row + y) * width + x) * 4
      for (let col = 0; col < w; col++, p += 4, i++) {
        if (!pixels[i]) continue
        if (secOut) {
          rgba[p] = Math.round(output[i * 3] * mixPri + secOut[i * 3] * mixSec)
          rgba[p + 1] = Math.round(output[i * 3 + 1] * mixPri + secOut[i * 3 + 1] * mixSec)
          rgba[p + 2] = Math.round(output[i * 3 + 2] * mixPri + secOut[i * 3 + 2] * mixSec)
        } else {
          rgba[p] = output[i * 3]
          rgba[p + 1] = output[i * 3 + 1]
          rgba[p + 2] = output[i * 3 + 2]
        }
        if (opacity) rgba[p + 3] = opacity[i]
      }
    }

    if (modeName !== 'fast' && !alphaRecovered) {
      let patchCount = 0
      if (surround.kind === 'textured' || surround.kind === 'structured') {
        patchCount = exemplarPatchFill(rgba, width, height, localPlan, {
          patchRadius: modeName === 'high' ? 4 : 3,
          maxCandidates: modeName === 'high' ? 480 : 300,
          blendStrength: 1.0,
        })
      }
      // Subtle local border texture refinement only when patch synthesis did not run.
      if (!patchCount) restoreLocalTexture(rgba, width, height, localPlan)

      // Discrete Poisson blending anchors color, lighting, shadow, and gradient
      // continuity seamlessly to real surrounding pixels while preserving high-
      // frequency texture gradients from the stamped exemplar patches.
      if (surround.kind !== 'smooth') {
        poissonBlend(rgba, width, height, localPlan, {
          iterations: modeName === 'high' ? 60 : 36,
          omega: 1.65,
        })
      }

      // Match background sensor grain only when patch synthesis didn't already
      // copy real textured/grainy patches from the surround.
      if (!patchCount && surround.noiseSigma >= 1.2) {
        matchBackgroundGrain(rgba, width, height, localPlan, surround.noiseSigma, options.frameIndex || 0)
      }
    }

    const featherOpt = Number.isFinite(options.feather)
      ? Math.max(0, Math.min(10, Math.round(options.feather)))
      : (modeName === 'fast' ? 0 : 1)
    if (featherOpt > 0) {
      const feather = featherOpt
      for (let row = 0, i = 0; row < h; row++) {
        let p = ((row + y) * width + x) * 4
        for (let col = 0; col < w; col++, p += 4, i++) {
          if (!pixels[i]) continue
          let sourceRed = 0, sourceGreen = 0, sourceBlue = 0, sourceAlpha = 0
          let count = 0
          for (let dy = -feather; dy <= feather; dy++) {
            for (let dx = -feather; dx <= feather; dx++) {
              const cx = col + dx, cy = row + dy
              if (cx < 0 || cy < 0 || cx >= w || cy >= h || pixels[cy * w + cx] !== 0) continue
              const source = ((cy + y) * width + cx + x) * 4
              sourceRed += rgba[source]
              sourceGreen += rgba[source + 1]
              sourceBlue += rgba[source + 2]
              if (opacity) sourceAlpha += rgba[source + 3]
              count++
            }
          }
          if (count) {
            // A narrow one-to-two-pixel blend removes hard boundaries without
            // altering the center of the repaired region.
            const blend = 0.22
            rgba[p] = Math.round(rgba[p] * (1 - blend) + (sourceRed / count) * blend)
            rgba[p + 1] = Math.round(rgba[p + 1] * (1 - blend) + (sourceGreen / count) * blend)
            rgba[p + 2] = Math.round(rgba[p + 2] * (1 - blend) + (sourceBlue / count) * blend)
            if (opacity) rgba[p + 3] = Math.round(rgba[p + 3] * (1 - blend) + (sourceAlpha / count) * blend)
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof RangeError || /memory|oom/i.test(String(error))) {
      throw new Error('The browser ran out of memory. Select a smaller region or try a smaller file.')
    }
    const detail = error?.message && error.message !== invalid ? ` (${error.message})` : ''
    throw new Error(`OpenCV could not repair this selection. Leave a wider border of unselected pixels.${detail}`)
  } finally {
    for (const mat of mats) mat.delete()
  }
}

// Blend matching local texture patches into masked border pixels only when a
// genuinely close match exists. Smooth fills stay untouched when no close patch
// matches, avoiding hard seams on gradients. Only masked pixels are modified.
export function restoreLocalTexture(rgba, width, height, plan) {
  const { x, y, width: w, height: h, pixels } = plan
  if (!rgba || rgba.length !== width * height * 4) throw new Error(invalid)
  let maskedPixels = 0
  for (let i = 0; i < pixels.length; i++) {
    if (pixels[i]) maskedPixels++
  }
  if (maskedPixels > 1_000_000) return

  // Read from known pixels only. None of these are modified by this pass.
  const radius = 3
  const step = Math.max(4, Math.ceil(Math.sqrt(w * h / 1024)))
  const candidates = []
  let known = 0
  for (let cy = y; cy < y + h; cy += step) {
    for (let cx = x; cx < x + w; cx += step) {
      if (!pixels[(cy - y) * w + cx - x]) known++
    }
  }
  // Keep the candidate list bounded even when two tiny brush strokes
  // produce a bounding box spanning a large source image.
  const stride = Math.max(1, Math.ceil(known / 256))
  let index = 0
  for (let cy = y; cy < y + h; cy += step) {
    for (let cx = x; cx < x + w; cx += step) {
      if (!pixels[(cy - y) * w + cx - x] && index++ % stride === 0) candidates.push([cx, cy])
    }
  }
  if (!candidates.length) return

  // Require a close per-pixel RGB squared error (mean <= ~36/channel^2, i.e. <= ~6/channel).
  const maxPatchError = 120
  const maxBlend = 0.6
  const sampleCapacity = (radius * 2 + 1) ** 2
  const sampleDx = new Int8Array(sampleCapacity)
  const sampleDy = new Int8Array(sampleCapacity)
  const sampleColors = new Uint8Array(sampleCapacity * 3)
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) {
      const px = col - x, py = row - y
      if (!pixels[py * w + px]) continue

      let sampleCount = 0
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const tx = col + dx, ty = row + dy
          if (tx < x || ty < y || tx >= x + w || ty >= y + h ||
              pixels[(ty - y) * w + tx - x] !== 0) continue
          const ti = (ty * width + tx) * 4
          sampleDx[sampleCount] = dx
          sampleDy[sampleCount] = dy
          sampleColors[sampleCount * 3] = rgba[ti]
          sampleColors[sampleCount * 3 + 1] = rgba[ti + 1]
          sampleColors[sampleCount * 3 + 2] = rgba[ti + 2]
          sampleCount++
        }
      }
      if (sampleCount < 4) continue

      let best = null
      let bestScore = maxPatchError
      candidate: for (const [cx, cy] of candidates) {
        if (bestScore === 0) break
        let score = 0
        let samples = 0
        const cutoff = bestScore * sampleCount
        for (let sample = 0; sample < sampleCount; sample++) {
          const sx = cx + sampleDx[sample], sy = cy + sampleDy[sample]
          if (sx < x || sy < y || sx >= x + w || sy >= y + h ||
              pixels[(sy - y) * w + sx - x] !== 0) continue
          const si = (sy * width + sx) * 4
          const dr = sampleColors[sample * 3] - rgba[si]
          const dg = sampleColors[sample * 3 + 1] - rgba[si + 1]
          const db = sampleColors[sample * 3 + 2] - rgba[si + 2]
          score += dr * dr + dg * dg + db * db
          if (score >= cutoff) continue candidate
          samples++
        }
        if (samples >= 4) {
          const mean = score / samples
          if (mean < bestScore) {
            bestScore = mean
            best = [cx, cy]
          }
        }
      }
      if (best) {
        const si = (best[1] * width + best[0]) * 4
        const di = (row * width + col) * 4
        const weight = maxBlend * (1 - bestScore / maxPatchError)
        const inv = 1 - weight
        rgba[di] = Math.round(rgba[di] * inv + rgba[si] * weight)
        rgba[di + 1] = Math.round(rgba[di + 1] * inv + rgba[si + 1] * weight)
        rgba[di + 2] = Math.round(rgba[di + 2] * inv + rgba[si + 2] * weight)
      }
    }
  }
}

// Extract only the masked RGB pixels into a compact buffer so temporal
// stabilization can read unmodified neighbor frames without copying full frames.
export function extractMaskedRGB(frame, width, plan) {
  const { x, y, width: w, height: h, pixels } = plan
  let count = 0
  for (let i = 0; i < pixels.length; i++) if (pixels[i]) count++
  const out = new Uint8Array(count * 3)
  let k = 0
  for (let py = 0; py < h; py++) {
    const rowOff = (y + py) * width + x
    const maskOff = py * w
    for (let px = 0; px < w; px++) {
      if (!pixels[maskOff + px]) continue
      const off = (rowOff + px) * 4
      out[k++] = frame[off]
      out[k++] = frame[off + 1]
      out[k++] = frame[off + 2]
    }
  }
  return out
}

// Stabilize only masked pixels using a symmetric 3-frame median blend.
// Reads unmodified snapshots for previous/next frames so in-place writes never
// skew subsequent frames. Optional boundary snapshots enable seamless cross-batch
// stabilization in video.worker.js.
export function stabilizeMaskFrames(frames, width, height, plan, strength = 0.22, { prevOriginal = null, nextOriginal = null } = {}) {
  if (!Array.isArray(frames) || !frames.length) return
  const frameCount = frames.length
  const totalWithBounds = frameCount + (prevOriginal ? 1 : 0) + (nextOriginal ? 1 : 0)
  if (totalWithBounds < 3) return

  const { x, y, width: w, height: h, pixels } = plan
  const snapshots = frames.map(frame => frame ? extractMaskedRGB(frame, width, plan) : null)

  for (let i = 0; i < frameCount; i++) {
    const current = frames[i]
    const prev = i > 0 ? snapshots[i - 1] : prevOriginal
    const cur = snapshots[i]
    const next = i < frameCount - 1 ? snapshots[i + 1] : nextOriginal
    if (!current || !prev || !cur || !next) continue

    let k = 0
    for (let py = 0; py < h; py++) {
      const rowOff = (y + py) * width + x
      const maskOff = py * w
      for (let px = 0; px < w; px++) {
        if (!pixels[maskOff + px]) continue
        const off = (rowOff + px) * 4
        for (let channel = 0; channel < 3; channel++, k++) {
          const a = prev[k], b = cur[k], c = next[k]
          const median = a + b + c - Math.min(a, b, c) - Math.max(a, b, c)
          current[off + channel] = Math.round(b * (1 - strength) + median * strength)
        }
      }
    }
  }
}
