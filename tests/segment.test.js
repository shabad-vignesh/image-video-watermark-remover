import assert from 'node:assert/strict'
import test from 'node:test'
import cvReady from '@techstark/opencv-js'
import sharp from 'sharp'
import { detectLogo } from '../src/workers/detect.js'
import { segmentRegion } from '../src/workers/segment.js'
import { createMask, inpaint } from '../src/workers/inpaint.js'
import { buildEdgeMap } from '../src/js/selection.js'

const cv = await cvReady

async function makeShapeScene(width, height, { shape = 'sparkle', opacity = 1, shift = 0, bg = 'gradient' } = {}) {
  const raw = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      if (bg === 'changing') {
        const wv = Math.sin((x + shift * 67) * 0.036) * Math.cos((y + shift * 43) * 0.032)
        raw[i] = Math.round(70 + wv * 52 + ((shift * 31) % 40))
        raw[i + 1] = Math.round(82 - wv * 40 + ((shift * 19) % 35))
        raw[i + 2] = Math.round(122 + wv * 48)
      } else {
        raw[i] = Math.round(32 + (x / width) * 60)
        raw[i + 1] = Math.round(48 + (y / height) * 70)
        raw[i + 2] = Math.round(92 + ((x + y) / (width + height)) * 45)
      }
      raw[i + 3] = 255
    }
  }
  let svgBody = ''
  if (shape === 'sparkle') {
    const cx = width - 70, cy = height - 62, ro = 34, ri = 9
    svgBody = `<path d="M${cx},${cy - ro} L${cx + ri},${cy - ri} L${cx + ro},${cy} L${cx + ri},${cy + ri} L${cx},${cy + ro} L${cx - ri},${cy + ri} L${cx - ro},${cy} L${cx - ri},${cy - ri} Z" fill="#fff" fill-opacity="${opacity}"/>`
  } else if (shape === 'ring') {
    svgBody = `<circle cx="${width - 70}" cy="${height - 62}" r="28" fill="none" stroke="#fff" stroke-width="8" stroke-opacity="${opacity}"/>`
  } else {
    svgBody = `<text x="${width - 96}" y="${height - 38}" font-family="Arial,sans-serif" font-weight="900" font-size="34" text-anchor="middle" fill="#fff" fill-opacity="${opacity}">SAMPLE</text>`
  }
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${svgBody}</svg>`)
  const { data } = await sharp(raw, { raw: { width, height, channels: 4 } })
    .composite([{ input: svg }]).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
}

test('auto-detection returns a tight pixel-level bitmap mask, not a full rectangle', async () => {
  for (const [name, shape, opacity, maxCoverage] of [
    ['sparkle emblem', 'sparkle', 0.95, 0.72],
    ['hollow ring', 'ring', 0.90, 0.75],
    ['semi-transparent text', 'text', 0.40, 0.75],
  ]) {
    const w = 640, h = 360
    const rgba = await makeShapeScene(w, h, { shape, opacity })
    const res = detectLogo(cv, [rgba], w, h, { kind: 'image', sensitivity: 0.55, expansion: 0, smoothing: 1 })
    assert.equal(res.detected, true, `Expected detection for ${name}`)
    assert.ok(res.mask && res.mask.type === 'bitmap', `Expected bitmap mask for ${name}`)
    console.log(`SEG ${name}: coverage=${(res.mask.coverage * 100).toFixed(1)}% pixels=${res.mask.pixelCount} box=${res.mask.width}x${res.mask.height} ms=${res.elapsedMs}`)
    assert.ok(res.mask.coverage > 0.08 && res.mask.coverage <= maxCoverage,
      `Expected tight non-rectangular mask coverage for ${name}, got ${res.mask.coverage}`)
  }
})

test('multi-frame video segmentation preserves consistent fixed logo shape on changing backgrounds', async () => {
  const w = 640, h = 360
  const frames = []
  for (let i = 0; i < 5; i++) frames.push(await makeShapeScene(w, h, { shape: 'sparkle', opacity: 0.9, shift: i, bg: 'changing' }))
  const res = detectLogo(cv, frames, w, h, { kind: 'video', sensitivity: 0.55, expansion: 1, smoothing: 1 })
  console.log(`SEG video sparkle: detected=${res.detected} coverage=${res.mask?.coverage} consistency=${res.mask?.consistency} ms=${res.elapsedMs}`)
  assert.equal(res.detected, true)
  assert.equal(res.mask?.type, 'bitmap')
  assert.ok(res.mask.coverage < 0.78)
  assert.ok(res.mask.consistency >= 0.7)
})

test('inpaint respects bitmap, lasso, and erase masks without altering unselected background pixels', () => {
  const w = 120, h = 80
  // Create a triangular lasso + an eraser stroke cutting out the center.
  const lasso = {
    type: 'lasso',
    points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.5, y: 0.85 }],
  }
  const erase = {
    type: 'erase',
    radius: 0.08,
    points: [{ x: 0.5, y: 0.35 }],
  }
  const plan = createMask(w, h, [lasso, erase], 'quality', { expansion: 0, smoothing: 0 })
  const rgba = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = (i * 13) % 256
    rgba[i * 4 + 1] = (i * 29) % 256
    rgba[i * 4 + 2] = (i * 7) % 256
    rgba[i * 4 + 3] = 255
  }
  const before = rgba.slice()
  inpaint(cv, rgba, w, h, plan, 'quality', { feather: 3 })

  // Verify the erased center pixel and outside corner pixels are 100% untouched.
  const centerIdx = (Math.round(0.35 * h) * w + Math.round(0.5 * w)) * 4
  assert.deepEqual(rgba.subarray(centerIdx, centerIdx + 4), before.subarray(centerIdx, centerIdx + 4))
  assert.deepEqual(rgba.subarray(0, 4), before.subarray(0, 4))

  // Verify no unselected pixel anywhere in the ROI changed.
  for (let py = 0; py < plan.height; py++) {
    for (let px = 0; px < plan.width; px++) {
      if (plan.pixels[py * plan.width + px]) continue
      const idx = ((plan.y + py) * w + (plan.x + px)) * 4
      assert.deepEqual(rgba.subarray(idx, idx + 4), before.subarray(idx, idx + 4))
    }
  }
})

test('expansion and smoothing refine bitmap masks cleanly', async () => {
  const w = 480, h = 270
  const rgba = await makeShapeScene(w, h, { shape: 'ring', opacity: 0.95 })
  const box = { x: (w - 110) / w, y: (h - 102) / h, w: 80 / w, h: 80 / h }
  const tight = segmentRegion(cv, [rgba], w, h, box, { sensitivity: 0.55, expansion: 0, smoothing: 1 })
  const expanded = segmentRegion(cv, [rgba], w, h, box, { sensitivity: 0.55, expansion: 3, smoothing: 1 })
  assert.ok(tight && expanded)
  assert.ok(expanded.pixelCount > tight.pixelCount,
    `Expected expansion to increase masked pixels (${expanded.pixelCount} > ${tight.pixelCount})`)
})

test('buildEdgeMap detects strong logo edge gradients for Magnetic Lasso snapping', async () => {
  const w = 320, h = 180
  const rgba = await makeShapeScene(w, h, { shape: 'sparkle', opacity: 1 })
  const em = buildEdgeMap(rgba, w, h)
  assert.equal(em.width, w)
  assert.equal(em.height, h)
  let maxCorner = 0
  for (let y = h - 100; y < h; y++) {
    for (let x = w - 120; x < w; x++) {
      if (em.data[y * w + x] > maxCorner) maxCorner = em.data[y * w + x]
    }
  }
  assert.ok(maxCorner > 40, `Expected strong edge signal near sparkle logo, got ${maxCorner}`)
})
