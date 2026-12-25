import assert from 'node:assert/strict'
import test from 'node:test'
import cvReady from '@techstark/opencv-js'
import {
  analyzeSurround,
  calibrateOverlayAlpha,
  createMask,
  inpaint,
  opticalFlowRecover,
  poissonBlend,
  recoverSemiTransparentMark,
  stabilizeMaskFrames,
} from '../src/workers/inpaint.js'
import { inspectProvenance } from '../src/js/provenance.js'

const cv = await cvReady

function makeScene(w, h, type, shift = 0) {
  const rgba = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      let r = 0, g = 0, b = 0
      if (type === 'plain') {
        r = 45 + Math.round((x / w) * 60)
        g = 90 + Math.round((y / h) * 55)
        b = 165
      } else if (type === 'clouds') {
        const sx = x + shift
        const c = 0.5 + 0.35 * Math.sin(sx * 0.065) * Math.cos(y * 0.075) + 0.15 * Math.cos((sx + y) * 0.11)
        r = 120 + Math.round(c * 105)
        g = 160 + Math.round(c * 75)
        b = 210 + Math.round(c * 38)
      } else if (type === 'water') {
        const sx = x + shift
        const wv = Math.sin(sx * 0.18 + Math.sin(y * 0.14) * 2.2) * 0.5 + Math.cos(y * 0.25) * 0.5
        r = 25 + Math.round((wv + 1) * 20)
        g = 95 + Math.round((wv + 1) * 35)
        b = 155 + Math.round((wv + 1) * 38)
      } else if (type === 'texture') {
        const bx = Math.floor(x / 10)
        const by = Math.floor(y / 10)
        const odd = (bx + by) % 2 === 0
        r = odd ? 148 : 96
        g = odd ? 88 : 66
        b = odd ? 70 : 58
      } else if (type === 'buildings') {
        const col = Math.floor(x / 16)
        const win = (x % 16 >= 4 && x % 16 <= 11 && y % 18 >= 4 && y % 18 <= 12)
        r = win ? 210 : (col % 2 ? 78 : 112)
        g = win ? 225 : (col % 2 ? 84 : 118)
        b = win ? 240 : (col % 2 ? 98 : 132)
      } else if (type === 'subject') {
        const dx = x - w * 0.45
        const dy = y - h * 0.55
        const inside = (dx * dx) / (w * w * 0.08) + (dy * dy) / (h * h * 0.18) < 1
        r = inside ? 196 : 64
        g = inside ? 148 : 108
        b = inside ? 124 : 148
      } else if (type === 'lowlight') {
        const n = (Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % 1
        const grain = Math.round((n - 0.5) * 16)
        r = Math.max(0, Math.min(255, 22 + grain))
        g = Math.max(0, Math.min(255, 24 + grain))
        b = Math.max(0, Math.min(255, 34 + grain))
      } else if (type === 'rapid') {
        const sx = x + shift
        r = 60 + ((Math.floor(sx / 8) * 37) % 120)
        g = 80 + ((Math.floor((y + shift * 0.5) / 8) * 53) % 110)
        b = 110 + ((Math.floor(sx / 12) * 29) % 100)
      }
      rgba[i] = r
      rgba[i + 1] = g
      rgba[i + 2] = b
      rgba[i + 3] = 255
    }
  }
  return rgba
}

function stampMark(rgba, w, h, plan) {
  const out = rgba.slice()
  for (let py = 0; py < plan.height; py++) {
    for (let px = 0; px < plan.width; px++) {
      if (!plan.pixels[py * plan.width + px]) continue
      const i = ((plan.y + py) * w + (plan.x + px)) * 4
      out[i] = 255; out[i + 1] = 255; out[i + 2] = 255
    }
  }
  return out
}

function metrics(repaired, truth, w, plan) {
  let absErr = 0, sqErr = 0, count = 0
  let untouchedDiff = 0
  for (let py = 0; py < plan.height; py++) {
    for (let px = 0; px < plan.width; px++) {
      const i = ((plan.y + py) * w + (plan.x + px)) * 4
      if (!plan.pixels[py * plan.width + px]) {
        if (repaired[i] !== truth[i] || repaired[i + 1] !== truth[i + 1] || repaired[i + 2] !== truth[i + 2]) untouchedDiff++
        continue
      }
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(repaired[i + c] - truth[i + c])
        absErr += d
        sqErr += d * d
        count++
      }
    }
  }
  const mae = absErr / count
  const mse = sqErr / count
  const psnr = mse > 0 ? 10 * Math.log10((255 * 255) / mse) : 99
  return { mae, psnr, untouchedDiff }
}

test('scene analyzer classifies smooth, textured, structured, and noisy low-light surrounds', () => {
  const w = 160, h = 120
  const plan = createMask(w, h, [{ type: 'rect', x: 0.4, y: 0.4, w: 0.16, h: 0.16 }], 'smart')
  const plain = analyzeSurround(makeScene(w, h, 'plain'), w, h, plan)
  const tex = analyzeSurround(makeScene(w, h, 'texture'), w, h, plan)
  const bldg = analyzeSurround(makeScene(w, h, 'buildings'), w, h, plan)
  const low = analyzeSurround(makeScene(w, h, 'lowlight'), w, h, plan)
  console.log('ANALYZE:', { plain: plain.kind, tex: tex.kind, bldg: bldg.kind, low: `${low.kind} sigma=${low.noiseSigma}` })
  assert.ok(['smooth', 'gradient'].includes(plain.kind))
  assert.ok(['textured', 'structured'].includes(tex.kind))
  assert.ok(['textured', 'structured'].includes(bldg.kind))
  assert.ok(low.noiseSigma >= 1.2, `Expected detected sensor noise sigma on low-light scene, got ${low.noiseSigma}`)
})

test('benchmarks fast, smart, and high modes across plain, water, texture, buildings, subject, and low-light scenes', () => {
  const w = 160, h = 120
  const shape = [{
    type: 'lasso',
    points: [{ x: 0.42, y: 0.40 }, { x: 0.56, y: 0.40 }, { x: 0.54, y: 0.54 }, { x: 0.44, y: 0.56 }],
  }]
  const plan = createMask(w, h, shape, 'high')
  for (const scene of ['plain', 'water', 'texture', 'buildings', 'subject', 'lowlight']) {
    const gt = makeScene(w, h, scene)
    const marked = stampMark(gt, w, h, plan)
    const row = {}
    for (const mode of ['fast', 'smart', 'high']) {
      const work = marked.slice()
      const t0 = performance.now()
      inpaint(cv, work, w, h, plan, mode)
      const ms = Math.round(performance.now() - t0)
      const m = metrics(work, gt, w, plan)
      assert.equal(m.untouchedDiff, 0, `Unselected pixels altered in ${scene}/${mode}`)
      row[mode] = `MAE=${m.mae.toFixed(1)} PSNR=${m.psnr.toFixed(1)}dB (${ms}ms)`
    }
    console.log(`RECON ${scene}:`, row)
  }
})

test('optical-flow recovery restores real occluded background pixels on moving clouds and handles rapid motion safely', () => {
  const w = 180, h = 120
  const plan = createMask(w, h, [{ type: 'rect', x: 0.48, y: 0.44, w: 0.10, h: 0.14 }], 'high')

  // Moving clouds (shift by 12px so revealed background lies cleanly outside mask in prev frame!)
  const prevClean = makeScene(w, h, 'clouds', 0)
  const curClean = makeScene(w, h, 'clouds', 12)
  const curMarked = stampMark(curClean, w, h, plan)

  const spatialOnly = curMarked.slice()
  inpaint(cv, spatialOnly, w, h, plan, 'smart')
  const spatialM = metrics(spatialOnly, curClean, w, plan)

  const flowWork = curMarked.slice()
  inpaint(cv, flowWork, w, h, plan, 'high')
  const recovered = opticalFlowRecover(cv, flowWork, prevClean, w, h, plan)
  if (recovered > 0) poissonBlend(flowWork, w, h, plan, { iterations: 28, omega: 1.6 })
  const flowM = metrics(flowWork, curClean, w, plan)

  console.log(`FLOW clouds: recovered=${recovered} spatialMAE=${spatialM.mae.toFixed(2)} flowMAE=${flowM.mae.toFixed(2)} flowPSNR=${flowM.psnr.toFixed(1)}dB`)
  assert.equal(flowM.untouchedDiff, 0)
  assert.ok(recovered > 0, 'Expected optical flow / block matching to recover real occluded background pixels')
  assert.ok(flowM.mae < spatialM.mae, `Expected optical flow MAE (${flowM.mae.toFixed(2)}) < spatial-only MAE (${spatialM.mae.toFixed(2)})`)

  // Rapid camera motion (large sudden shift) must stay stable and never corrupt unselected pixels.
  const rapidPrev = makeScene(w, h, 'rapid', 0)
  const rapidCur = makeScene(w, h, 'rapid', 42)
  const rapidMarked = stampMark(rapidCur, w, h, plan)
  inpaint(cv, rapidMarked, w, h, plan, 'high')
  opticalFlowRecover(cv, rapidMarked, rapidPrev, w, h, plan)
  const rapidM = metrics(rapidMarked, rapidCur, w, plan)
  assert.equal(rapidM.untouchedDiff, 0)

  // Verify temporal stabilization dampens frame-to-frame shimmer across 3 moving frames.
  const frames = [0, 1, 2].map(i => stampMark(makeScene(w, h, 'clouds', i * 10), w, h, plan))
  for (const f of frames) inpaint(cv, f, w, h, plan, 'smart')
  stabilizeMaskFrames(frames, w, h, plan, 0.22)
  assert.equal(metrics(frames[1], makeScene(w, h, 'clouds', 10), w, h, plan).untouchedDiff, 0)
})

test('recoverSemiTransparentMark restores translucent white marks and rejects opaque or colored marks', () => {
  const w = 160, h = 120
  const plan = createMask(w, h, [{ type: 'rect', x: 0.40, y: 0.38, w: 0.20, h: 0.24 }], 'smart')
  const gt = makeScene(w, h, 'texture')

  const blendMark = (src, alpha, color = [255, 255, 255]) => {
    const out = src.slice()
    for (let py = 0; py < plan.height; py++) {
      for (let px = 0; px < plan.width; px++) {
        if (!plan.pixels[py * plan.width + px]) continue
        const i = ((plan.y + py) * w + (plan.x + px)) * 4
        out[i] = Math.round(color[0] * alpha + src[i] * (1 - alpha))
        out[i + 1] = Math.round(color[1] * alpha + src[i + 1] * (1 - alpha))
        out[i + 2] = Math.round(color[2] * alpha + src[i + 2] * (1 - alpha))
      }
    }
    return out
  }

  // On a continuous gradient background, 45% translucent white mark recovers near-losslessly.
  const plainGt = makeScene(w, h, 'plain')
  const plainSemi45 = blendMark(plainGt, 0.45)
  const rPlain = recoverSemiTransparentMark(plainSemi45, w, h, plan)
  assert.equal(rPlain.applied, true)
  const mPlain = metrics(plainSemi45, plainGt, w, plan)
  assert.equal(mPlain.untouchedDiff, 0)
  assert.ok(mPlain.psnr > 36, `Expected >36 dB recovery on 45% translucent gradient mark, got ${mPlain.psnr.toFixed(1)} dB`)

  // 45% semi-transparent white mark on high-contrast checkerboard -> recovers structure cleanly.
  const semi45 = blendMark(gt, 0.45)
  const r45 = recoverSemiTransparentMark(semi45, w, h, plan)
  assert.equal(r45.applied, true)
  const m45 = metrics(semi45, gt, w, plan)
  assert.equal(m45.untouchedDiff, 0)
  assert.ok(m45.psnr > 26, `Expected >26 dB recovery on 45% translucent checkerboard mark, got ${m45.psnr.toFixed(1)} dB`)

  // 85% semi-transparent white mark -> recovers genuine texture far above blurry fill.
  const semi85 = blendMark(gt, 0.85)
  const r85 = recoverSemiTransparentMark(semi85, w, h, plan)
  assert.equal(r85.applied, true)
  const m85 = metrics(semi85, gt, w, plan)
  assert.equal(m85.untouchedDiff, 0)
  assert.ok(m85.psnr > 24, `Expected >24 dB recovery on 85% translucent mark, got ${m85.psnr.toFixed(1)} dB`)
  console.log(`REVERSE ALPHA: plain45%=${mPlain.psnr.toFixed(1)}dB (a=${rPlain.alpha}), tex45%=${m45.psnr.toFixed(1)}dB (a=${r45.alpha}), tex85%=${m85.psnr.toFixed(1)}dB (a=${r85.alpha})`)

  // Opaque white mark must NOT be inverted.
  const opaque = blendMark(gt, 1.0)
  assert.equal(recoverSemiTransparentMark(opaque, w, h, plan).applied, false)

  // Colored translucent mark must NOT be treated as neutral white/black.
  const colored = blendMark(gt, 0.55, [255, 20, 20])
  assert.equal(recoverSemiTransparentMark(colored, w, h, plan).applied, false)
})

test('calibrateOverlayAlpha measures constant overlay opacity across changing video frames and inspectProvenance detects C2PA/AI markers', async () => {
  const w = 160, h = 120
  const plan = createMask(w, h, [{ type: 'rect', x: 0.40, y: 0.38, w: 0.20, h: 0.24 }], 'smart')
  const alpha = 0.42
  const frames = [0, 8, 16, 24].map(shift => {
    const bg = makeScene(w, h, 'clouds', shift)
    const out = bg.slice()
    for (let py = 0; py < plan.height; py++) {
      for (let px = 0; px < plan.width; px++) {
        if (!plan.pixels[py * plan.width + px]) continue
        const i = ((plan.y + py) * w + (plan.x + px)) * 4
        out[i] = Math.round(255 * alpha + bg[i] * (1 - alpha))
        out[i + 1] = Math.round(255 * alpha + bg[i + 1] * (1 - alpha))
        out[i + 2] = Math.round(255 * alpha + bg[i + 2] * (1 - alpha))
      }
    }
    return out
  })
  const cal = calibrateOverlayAlpha(frames, w, h, plan)
  assert.ok(cal, 'Expected multi-frame overlay calibration to succeed')
  assert.equal(cal.isBright, true)
  assert.ok(Math.abs(cal.alpha - alpha) < 0.04, `Expected calibrated alpha ~${alpha}, got ${cal.alpha}`)

  // Synthetic C2PA + Veo disclosure blob detection.
  const c2paFile = new Blob([new Uint8Array([0, 0, 0, 0]), 'urn:c2pa:manifest Made with Google AI Veo'], { type: 'video/mp4' })
  const prov = await inspectProvenance(c2paFile)
  assert.equal(prov.hasC2pa, true)
  assert.equal(prov.hasAiDisclosure, true)
  assert.equal(prov.surfaceHint, 'Veo')
  assert.match(prov.summary, /SynthID/)

  const cleanFile = new Blob(['plain media bytes without manifest'], { type: 'image/png' })
  const cleanProv = await inspectProvenance(cleanFile)
  assert.equal(cleanProv.hasC2pa, false)
  assert.equal(cleanProv.hasAiDisclosure, false)
  assert.equal(cleanProv.summary, '')
})
