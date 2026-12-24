// The local OpenCV build embeds WASM and exposes its initialization promise
// through the UMD wrapper. One worker owns one runtime for the job's lifetime.
export async function loadCV(url) {
  try {
    if (new URL(url).origin !== self.location.origin) throw new Error()
    const module = await import(/* @vite-ignore */ url)
    const cv = await (module.default || globalThis.cv)
    if (typeof cv?.inpaint !== 'function') throw new Error()
    return cv
  } catch {
    throw new Error('Could not load OpenCV. Reload the page, check your connection and try a browser with WebAssembly enabled.')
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
    return { left, top, right, bottom }
  }
  if (shape?.type !== 'brush' || !Number.isFinite(shape.radius) || shape.radius <= 0 ||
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
  return { left, top, right, bottom, points, radius }
}

// A round brush is the set of pixel centers within radius of a path segment.
// Include isolated clicks and interpolation between sparse pointer events.
function paintStroke({ x, y, width, height, pixels }, { points, radius }) {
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
          pixels[(row - y) * width + col - x] = 255
        }
      }
    }
    a = b
  }
}

// Keep the same binary mask for all frames of a clip. Only the bounded
// selection and its context enter the WASM heap, even on large originals.
export function createMask(width, height, mask, mode = 'quality') {
  if (!Array.isArray(mask) || !mask.length) throw new Error(invalid)
  const areas = mask.map(shape => bounds(shape, width, height))
  // Quality mode keeps a wider patch of real neighboring pixels. This gives
  // Navier-Stokes/Telea more texture information and produces softer corners.
  const margin = mode === 'quality' ? 24 : 12
  let x = width, y = height, right = 0, bottom = 0
  for (const area of areas) {
    x = Math.min(x, area.left - margin)
    y = Math.min(y, area.top - margin)
    right = Math.max(right, area.right + margin)
    bottom = Math.max(bottom, area.bottom + margin)
  }
  x = Math.max(0, x)
  y = Math.max(0, y)
  const w = Math.min(width, right) - x
  const h = Math.min(height, bottom) - y
  const pixels = new Uint8Array(w * h)
  const plan = { x, y, width: w, height: h, pixels }
  for (const area of areas) {
    if (area.points) {
      paintStroke(plan, area)
    } else {
      for (let row = area.top; row < area.bottom; row++) {
        const offset = (row - y) * w - x
        pixels.fill(255, offset + area.left, offset + area.right)
      }
    }
  }
  if (!pixels.includes(0) || !pixels.includes(255)) throw new Error(invalid)
  return plan
}

// Accept a full RGBA frame or only the ROI. Never write through to pixels
// outside the binary mask. Inpaint alpha separately for transparent images.
export function inpaint(cv, rgba, width, height, plan, mode = 'quality') {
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
  const radius = mode === 'fast' ? 3 : 8
  const algorithm = mode === 'fast' ? cv.INPAINT_TELEA : cv.INPAINT_NS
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
    cv.inpaint(rgb, stencil, result, radius, algorithm)

    let alphaResult
    if (transparent) {
      const alpha = allocate(cv.CV_8UC1)
      alphaResult = allocate(cv.CV_8UC1)
      const channel = alpha.data
      for (let row = 0, i = 0; row < h; row++) {
        let p = ((row + y) * width + x) * 4 + 3
        for (let col = 0; col < w; col++, p += 4) channel[i++] = rgba[p]
      }
      cv.inpaint(alpha, stencil, alphaResult, radius, algorithm)
    }

    // Reacquire views after allocations and inpaint calls. WASM memory can
    // grow and detach previous typed-array views mid-operation.
    const output = result.data, opacity = alphaResult?.data
    const feather = mode === 'quality' ? 2 : 0
    for (let row = 0, i = 0; row < h; row++) {
      let p = ((row + y) * width + x) * 4
      for (let col = 0; col < w; col++, p += 4, i++) {
        if (!pixels[i]) continue
        let red = output[i * 3]
        let green = output[i * 3 + 1]
        let blue = output[i * 3 + 2]
        let alpha = opacity?.[i]

        if (feather) {
          let sourceRed = 0, sourceGreen = 0, sourceBlue = 0, sourceAlpha = 0
          let count = 0
          for (let dy = -feather; dy <= feather && !count; dy++) {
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
            sourceRed /= count
            sourceGreen /= count
            sourceBlue /= count
            // A narrow one-to-two-pixel blend removes hard boundaries without
            // altering the center of the repaired region.
            const blend = 0.18
            red = Math.round(red * (1 - blend) + sourceRed * blend)
            green = Math.round(green * (1 - blend) + sourceGreen * blend)
            blue = Math.round(blue * (1 - blend) + sourceBlue * blend)
            if (opacity) alpha = Math.round(alpha * (1 - blend) + (sourceAlpha / count) * blend)
          }
        }
        rgba[p] = red
        rgba[p + 1] = green
        rgba[p + 2] = blue
        if (opacity) rgba[p + 3] = alpha
      }
    }

    if (mode === 'quality') restoreLocalTexture(rgba, width, height, plan)
  } catch (error) {
    if (error instanceof RangeError || /memory|oom/i.test(String(error))) {
      throw new Error('The browser ran out of memory. Select a smaller region or try a smaller file.')
    }
    throw new Error('OpenCV could not repair this selection. Leave a wider border of unselected pixels.')
  } finally {
    for (const mat of mats) mat.delete()
  }
}

// Copy small, locally matching texture patches rather than allowing broad
// smooth fills to erase repeated texture. The pass only changes masked pixels
// and searches known pixels in and around the repair region.
export function restoreLocalTexture(rgba, width, height, plan) {
  const { x, y, width: w, height: h, pixels } = plan
  if (!rgba || rgba.length !== width * height * 4) throw new Error(invalid)
  const maskedPixels = pixels.reduce((count, value) => count + (value ? 1 : 0), 0)
  if (maskedPixels > 1_000_000) return

  const result = new Uint8Array(rgba)
  const radius = 3
  const step = 4
  let candidates = []
  for (let cy = y; cy < y + h; cy += step) {
    for (let cx = x; cx < x + w; cx += step) {
      const px = cx - x, py = cy - y
      if (px >= 0 && py >= 0 && px < w && py < h && pixels[py * w + px] === 0) {
        candidates.push([cx, cy])
      }
    }
  }
  if (candidates.length > 512) {
    const stride = Math.ceil(candidates.length / 512)
    candidates = candidates.filter((_, index) => index % stride === 0).slice(0, 512)
  }
  if (!candidates.length) return

  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) {
      const px = col - x, py = row - y
      if (!pixels[py * w + px]) continue

      let best = null
      let bestScore = Infinity
      for (const [cx, cy] of candidates) {
        let score = 0
        let samples = 0
        for (let dy = -radius; dy <= radius && score < bestScore; dy++) {
          for (let dx = -radius; dx <= radius && score < bestScore; dx++) {
            const tx = col + dx, ty = row + dy
            const sx = cx + dx, sy = cy + dy
            if (tx < x || ty < y || tx >= x + w || ty >= y + h ||
                sx < 0 || sy < 0 || sx >= width || sy >= height) continue
            const targetKnown = pixels[(ty - y) * w + tx - x] === 0
            const sourceKnown = sx >= x && sy >= y && sx < x + w && sy < y + h &&
              pixels[(sy - y) * w + sx - x] === 0
            if (!targetKnown || !sourceKnown) continue
            const ti = (ty * width + tx) * 4
            const si = (sy * width + sx) * 4
            const dr = result[ti] - result[si]
            const dg = result[ti + 1] - result[si + 1]
            const db = result[ti + 2] - result[si + 2]
            score += dr * dr + dg * dg + db * db
            samples++
          }
        }
        if (samples >= 4 && score / samples < bestScore) {
          bestScore = score / samples
          best = [cx, cy]
        }
      }
      if (best) {
        const si = (best[1] * width + best[0]) * 4
        const di = (row * width + col) * 4
        rgba[di] = result[si]
        rgba[di + 1] = result[si + 1]
        rgba[di + 2] = result[si + 2]
      }
    }
  }
}

// Stabilize only masked pixels across a short frame window. This removes
// frame-to-frame shimmer without blending the entire image or background.
export function stabilizeMaskFrames(frames, width, height, plan, strength = 0.22) {
  if (!Array.isArray(frames) && !(frames instanceof Uint8Array)) return
  const frameCount = frames instanceof Uint8Array ? 1 : frames.length
  if (frameCount < 3) return
  for (let i = 1; i < frameCount - 1; i++) {
    const previous = frames[i - 1]
    const current = frames[i]
    const next = frames[i + 1]
    if (!previous || !current || !next) continue
    for (let row = plan.y; row < plan.y + plan.height; row++) {
      for (let col = plan.x; col < plan.x + plan.width; col++) {
        const px = col - plan.x, py = row - plan.y
        if (plan.pixels[py * plan.width + px] === 0) continue
        const offset = (row * width + col) * 4
        for (let channel = 0; channel < 3; channel++) {
          const median = [previous[offset + channel], current[offset + channel], next[offset + channel]]
            .sort((a, b) => a - b)[1]
          current[offset + channel] = Math.round(
            current[offset + channel] * (1 - strength) + median * strength
          )
        }
      }
    }
  }
}
