import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import cvReady from '@techstark/opencv-js'
import sharp from 'sharp'
import { aspectRatioLabel, boxIoU, detectLogo } from '../src/workers/detect.js'

const cv = await cvReady

async function renderScene(width, height, {
  bg = 'gradient',
  shift = 0,
  logo = null,
  secondLogo = null,
  subtitle = false,
} = {}) {
  const raw = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      if (bg === 'gradient') {
        raw[i] = Math.round(28 + (x / width) * 90)
        raw[i + 1] = Math.round(48 + (y / height) * 85)
        raw[i + 2] = Math.round(92 + ((x + y) / (width + height)) * 60)
      } else if (bg === 'light') {
        raw[i] = Math.round(195 + (x / width) * 35)
        raw[i + 1] = Math.round(205 + (y / height) * 30)
        raw[i + 2] = Math.round(218 + ((x + y) / (width + height)) * 22)
      } else if (bg === 'changing') {
        const wave = Math.sin((x + shift * 73) * 0.032) * Math.cos((y + shift * 41) * 0.028)
        raw[i] = Math.round(70 + wave * 48 + ((shift * 37) % 50))
        raw[i + 1] = Math.round(85 - wave * 40 + ((shift * 23) % 45))
        raw[i + 2] = Math.round(120 + wave * 55)
      } else if (bg === 'texture') {
        const n = ((x * 37 + y * 91 + x * y) & 63) - 32
        raw[i] = Math.max(0, Math.min(255, 110 + n))
        raw[i + 1] = Math.max(0, Math.min(255, 118 + n))
        raw[i + 2] = Math.max(0, Math.min(255, 126 + n))
      }
      raw[i + 3] = 255
    }
  }

  const overlays = []
  const addLogoSvg = l => {
    if (!l) return
    const { x, y, w, h, opacity = 1, fill = '#ffffff', type = 'text', text = 'LOGO' } = l
    if (type === 'sparkle') {
      const cx = x + w / 2, cy = y + h / 2, ro = Math.min(w, h) * 0.45, ri = ro * 0.28
      const d = `M${cx},${cy - ro} L${cx + ri},${cy - ri} L${cx + ro},${cy} L${cx + ri},${cy + ri} L${cx},${cy + ro} L${cx - ri},${cy + ri} L${cx - ro},${cy} L${cx - ri},${cy - ri} Z`
      overlays.push(`<path d="${d}" fill="${fill}" fill-opacity="${opacity}"/>`)
    } else if (type === 'badge') {
      overlays.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${Math.round(h * 0.2)}" fill="${fill}" fill-opacity="${opacity}"/>`)
      overlays.push(`<text x="${x + w / 2}" y="${y + h * 0.64}" font-family="Arial,sans-serif" font-weight="bold" font-size="${Math.round(h * 0.52)}" text-anchor="middle" fill="#182238" fill-opacity="${opacity}">${text}</text>`)
    } else {
      overlays.push(`<text x="${x + w / 2}" y="${y + h * 0.78}" font-family="Arial,sans-serif" font-weight="900" font-size="${Math.round(h * 0.9)}" text-anchor="middle" fill="${fill}" fill-opacity="${opacity}">${text}</text>`)
    }
  }
  addLogoSvg(logo)
  addLogoSvg(secondLogo)
  if (subtitle) {
    const sw = Math.round(width * 0.58)
    const sh = Math.round(height * 0.065)
    const sx = Math.round((width - sw) / 2)
    const sy = Math.round(height * 0.87)
    overlays.push(`<text x="${width / 2}" y="${sy + sh * 0.72}" font-family="Arial,sans-serif" font-weight="bold" font-size="${Math.round(sh * 0.8)}" text-anchor="middle" fill="#ffffff">This is a centered subtitle line</text>`)
  }

  let img = sharp(raw, { raw: { width, height, channels: 4 } })
  if (overlays.length) {
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${overlays.join('')}</svg>`)
    img = img.composite([{ input: svg, top: 0, left: 0 }])
  }
  const { data } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
}

function normRect(x, y, w, h, width, height) {
  return { x: x / width, y: y / height, w: w / width, h: h / height }
}

test('aspectRatioLabel reports standard and custom ratios cleanly', () => {
  assert.equal(aspectRatioLabel(1920, 1080), '16:9')
  assert.equal(aspectRatioLabel(1080, 1920), '9:16')
  assert.equal(aspectRatioLabel(1024, 1024), '1:1')
  assert.equal(aspectRatioLabel(1536, 1024), '3:2')
})

test('detects visible and semi-transparent logos across landscape, portrait, square, and sizes', async () => {
  const cases = [
    { name: 'landscape bottom-right opaque', w: 960, h: 540, corner: 'bottom-right', logo: { x: 810, y: 472, w: 120, h: 42, opacity: 1.0, type: 'text', text: 'SAMPLE' } },
    { name: 'portrait bottom-right badge', w: 540, h: 960, corner: 'bottom-right', logo: { x: 390, y: 892, w: 126, h: 42, opacity: 0.9, type: 'badge', text: 'DEMO' } },
    { name: 'square bottom-right sparkle', w: 640, h: 640, corner: 'bottom-right', logo: { x: 562, y: 562, w: 54, h: 54, opacity: 0.8, type: 'sparkle' } },
    { name: 'semi-transparent 35% white', w: 800, h: 450, corner: 'bottom-right', logo: { x: 660, y: 390, w: 112, h: 38, opacity: 0.35, type: 'text', text: 'MARK' } },
    { name: 'semi-transparent dark on light', w: 800, h: 450, bg: 'light', corner: 'bottom-right', logo: { x: 660, y: 390, w: 112, h: 38, opacity: 0.45, fill: '#111827', type: 'text', text: 'MARK' } },
    { name: 'small corner logo', w: 960, h: 540, corner: 'bottom-right', logo: { x: 882, y: 492, w: 58, h: 28, opacity: 0.95, type: 'text', text: 'AI' } },
    { name: 'large corner logo', w: 960, h: 540, corner: 'bottom-right', logo: { x: 700, y: 420, w: 230, h: 86, opacity: 0.9, type: 'badge', text: 'BRAND' } },
    { name: 'top-left corner logo', w: 960, h: 540, corner: 'top-left', logo: { x: 26, y: 24, w: 128, h: 42, opacity: 0.95, type: 'text', text: 'SAMPLE' } },
  ]

  let passed = 0
  for (const c of cases) {
    const rgba = await renderScene(c.w, c.h, { bg: c.bg || 'gradient', logo: c.logo })
    const res = detectLogo(cv, [rgba], c.w, c.h, { kind: 'image' })
    const truth = normRect(c.logo.x, c.logo.y, c.logo.w, c.logo.h, c.w, c.h)
    const iou = res.box ? boxIoU(res.box, truth) : 0
    console.log(`DETECT ${c.name}: detected=${res.detected} corner=${res.corner} conf=${res.confidence} iou=${iou.toFixed(2)} method=${res.method} ms=${res.elapsedMs}`)
    assert.equal(res.detected, true, `Expected detection for ${c.name}: ${JSON.stringify(res)}`)
    assert.equal(res.corner, c.corner, `Wrong corner for ${c.name}: ${JSON.stringify(res)}`)
    assert.ok(iou >= 0.35, `Low IoU (${iou.toFixed(2)}) for ${c.name}: ${JSON.stringify(res)}`)
    passed++
  }
  assert.equal(passed, cases.length)
})

test('prioritizes bottom-right corner when multiple corners have logos', async () => {
  const w = 960, h = 540
  const rgba = await renderScene(w, h, {
    logo: { x: 810, y: 472, w: 120, h: 42, opacity: 0.9, type: 'text', text: 'DEMO' },
    secondLogo: { x: 28, y: 24, w: 120, h: 42, opacity: 0.9, type: 'text', text: 'DEMO' },
  })
  const res = detectLogo(cv, [rgba], w, h, { kind: 'image' })
  assert.equal(res.detected, true)
  assert.equal(res.corner, 'bottom-right')
})

test('rejects clean images, natural texture, and centered subtitles (zero false positives)', async () => {
  const cleanGradient = await renderScene(800, 450, { bg: 'gradient' })
  const cleanTexture = await renderScene(800, 450, { bg: 'texture' })
  const subtitleScene = await renderScene(960, 540, { bg: 'gradient', subtitle: true })

  for (const [name, rgba, w, h] of [
    ['clean gradient', cleanGradient, 800, 450],
    ['clean texture', cleanTexture, 800, 450],
    ['centered subtitle', subtitleScene, 960, 540],
  ]) {
    const res = detectLogo(cv, [rgba], w, h, { kind: 'image' })
    console.log(`NEG ${name}: detected=${res.detected} conf=${res.confidence} ms=${res.elapsedMs}`)
    assert.equal(res.detected, false, `False positive on ${name}: ${JSON.stringify(res)}`)
  }
})

test('detects real coast.webp practice SAMPLE mark and ignores unmarked coast.webp', async () => {
  const buf = readFileSync('public/assets/coast.webp')
  const { data: cleanBuf, info } = await sharp(buf).resize(960, 640).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const cleanRgba = new Uint8Array(cleanBuf.buffer.slice(cleanBuf.byteOffset, cleanBuf.byteOffset + cleanBuf.byteLength))
  const neg = detectLogo(cv, [cleanRgba], info.width, info.height, { kind: 'image' })
  console.log(`COAST clean: detected=${neg.detected} corner=${neg.corner} conf=${neg.confidence} ms=${neg.elapsedMs}`)
  assert.equal(neg.detected, false, `False positive on clean coast.webp: ${JSON.stringify(neg)}`)

  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${info.width}" height="${info.height}"><text x="${Math.round(info.height * 0.14)}" y="${Math.round(info.height * 0.085)}" font-family="sans-serif" font-weight="bold" font-size="31" text-anchor="middle" fill="white">SAMPLE</text></svg>`)
  const { data: markedBuf } = await sharp(cleanRgba, { raw: { width: info.width, height: info.height, channels: 4 } })
    .composite([{ input: svg, top: 0, left: 0 }]).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const markedRgba = new Uint8Array(markedBuf.buffer.slice(markedBuf.byteOffset, markedBuf.byteOffset + markedBuf.byteLength))
  const pos = detectLogo(cv, [markedRgba], info.width, info.height, { kind: 'image' })
  console.log(`COAST marked: detected=${pos.detected} corner=${pos.corner} conf=${pos.confidence} method=${pos.method} ms=${pos.elapsedMs}`)
  assert.equal(pos.detected, true, `Failed to detect SAMPLE on coast.webp: ${JSON.stringify(pos)}`)
  assert.equal(pos.corner, 'top-left')
})

test('multi-frame video detection finds fixed logo on changing backgrounds and rejects moving marks', async () => {
  const w = 640, h = 360
  const fixedLogo = { x: 520, y: 304, w: 96, h: 34, opacity: 0.9, type: 'text', text: 'SAMPLE' }
  const fixedFrames = []
  const movingFrames = []
  const cleanFrames = []
  for (let i = 0; i < 5; i++) {
    fixedFrames.push(await renderScene(w, h, { bg: 'changing', shift: i, logo: fixedLogo }))
    movingFrames.push(await renderScene(w, h, {
      bg: 'changing', shift: i,
      logo: { ...fixedLogo, x: 420 + i * 32, y: 270 + ((i % 2) * 32) },
    }))
    cleanFrames.push(await renderScene(w, h, { bg: 'changing', shift: i }))
  }

  const fixedRes = detectLogo(cv, fixedFrames, w, h, { kind: 'video' })
  console.log(`VIDEO fixed: detected=${fixedRes.detected} corner=${fixedRes.corner} conf=${fixedRes.confidence} method=${fixedRes.method} ms=${fixedRes.elapsedMs}`)
  assert.equal(fixedRes.detected, true, `Expected fixed video detection: ${JSON.stringify(fixedRes)}`)
  assert.equal(fixedRes.corner, 'bottom-right')

  const movingRes = detectLogo(cv, movingFrames, w, h, { kind: 'video' })
  console.log(`VIDEO moving: detected=${movingRes.detected} corner=${movingRes.corner} conf=${movingRes.confidence} ms=${movingRes.elapsedMs}`)
  assert.equal(movingRes.detected, false, `Should reject moving logo: ${JSON.stringify(movingRes)}`)

  const cleanRes = detectLogo(cv, cleanFrames, w, h, { kind: 'video' })
  console.log(`VIDEO clean: detected=${cleanRes.detected} corner=${cleanRes.corner} conf=${cleanRes.confidence} ms=${cleanRes.elapsedMs}`)
  assert.equal(cleanRes.detected, false, `Should reject clean changing video: ${JSON.stringify(cleanRes)}`)
})
