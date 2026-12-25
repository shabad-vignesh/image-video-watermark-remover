import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import cvReady from '@techstark/opencv-js'
import sharp from 'sharp'
import { detectGeminiLogo } from '../src/workers/gemini-detect.js'

const cv = await cvReady

function geminiPath(cx, cy, r, curve = 'quad') {
  if (curve === 'cubic') {
    const k = r * 0.22
    return `M${cx},${cy - r} C${cx},${cy - k} ${cx + k},${cy} ${cx + r},${cy} C${cx + k},${cy} ${cx},${cy + k} ${cx},${cy + r} C${cx},${cy + k} ${cx - k},${cy} ${cx - r},${cy} C${cx - k},${cy} ${cx},${cy - k} ${cx},${cy - r} Z`
  }
  return `M${cx},${cy - r} Q${cx},${cy} ${cx + r},${cy} Q${cx},${cy} ${cx},${cy + r} Q${cx},${cy} ${cx - r},${cy} Q${cx},${cy} ${cx},${cy - r} Z`
}

function fivePointStar(cx, cy, ro, ri) {
  const pts = []
  for (let i = 0; i < 10; i++) {
    const a = (i * Math.PI) / 5 - Math.PI / 2
    const r = i % 2 === 0 ? ro : ri
    pts.push(`${(cx + Math.cos(a) * r).toFixed(1)},${(cy + Math.sin(a) * r).toFixed(1)}`)
  }
  return `M${pts.join(' L')} Z`
}

async function render(w, h, { bg = 'dark', shift = 0, svgBody = '' } = {}) {
  const raw = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      if (bg === 'light') {
        raw[i] = Math.round(205 + (x / w) * 30)
        raw[i + 1] = Math.round(212 + (y / h) * 24)
        raw[i + 2] = Math.round(224 + ((x + y) / (w + h)) * 18)
      } else if (bg === 'changing') {
        const wv = Math.sin((x + shift * 73) * 0.032) * Math.cos((y + shift * 41) * 0.028)
        raw[i] = Math.round(52 + wv * 44 + ((shift * 29) % 38))
        raw[i + 1] = Math.round(68 - wv * 32 + ((shift * 19) % 30))
        raw[i + 2] = Math.round(108 + wv * 46)
      } else {
        raw[i] = Math.round(24 + (x / w) * 65)
        raw[i + 1] = Math.round(38 + (y / h) * 65)
        raw[i + 2] = Math.round(74 + ((x + y) / (w + heightSafe(h))) * 45)
      }
      raw[i + 3] = 255
    }
  }
  if (!svgBody) return raw
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${svgBody}</svg>`)
  const { data } = await sharp(raw, { raw: { width: w, height: h, channels: 4 } })
    .composite([{ input: svg }]).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
}
const heightSafe = h => Math.max(1, h)

test('detects Gemini four-pointed star across resolutions, aspect ratios, sizes, polarity, and transparency', async () => {
  const cases = [
    { name: 'landscape BR opaque', w: 960, h: 540, bg: 'dark', svg: `<path d="${geminiPath(910, 490, 24)}" fill="#fff"/>` },
    { name: 'landscape BR cubic variant', w: 960, h: 540, bg: 'dark', svg: `<path d="${geminiPath(910, 490, 26, 'cubic')}" fill="#fff"/>` },
    { name: 'landscape BR 30% semi-transparent', w: 960, h: 540, bg: 'dark', svg: `<path d="${geminiPath(910, 490, 26)}" fill="#fff" fill-opacity="0.30"/>` },
    { name: 'landscape BR dark on light 45%', w: 960, h: 540, bg: 'light', svg: `<path d="${geminiPath(910, 490, 26)}" fill="#111827" fill-opacity="0.45"/>` },
    { name: 'portrait BR', w: 540, h: 960, bg: 'dark', svg: `<path d="${geminiPath(490, 910, 26)}" fill="#fff" fill-opacity="0.85"/>` },
    { name: 'square BR', w: 640, h: 640, bg: 'dark', svg: `<path d="${geminiPath(590, 590, 26)}" fill="#fff" fill-opacity="0.90"/>` },
    { name: 'small star', w: 960, h: 540, bg: 'dark', svg: `<path d="${geminiPath(924, 504, 15)}" fill="#fff" fill-opacity="0.95"/>` },
    { name: 'large star', w: 960, h: 540, bg: 'dark', svg: `<path d="${geminiPath(892, 472, 38)}" fill="#fff" fill-opacity="0.85"/>` },
  ]
  for (const c of cases) {
    const rgba = await render(c.w, c.h, { bg: c.bg, svgBody: c.svg })
    const res = detectGeminiLogo(cv, [rgba], c.w, c.h, { kind: 'image' })
    console.log(`POS ${c.name}: detected=${res.detected} corner=${res.corner} conf=${res.confidence} cov=${res.mask?.coverage} ms=${res.elapsedMs}`, res.metrics || '')
    assert.equal(res.detected, true, `Missed Gemini logo in ${c.name}: ${JSON.stringify(res)}`)
    assert.equal(res.corner, 'bottom-right')
    assert.equal(res.mask?.type, 'bitmap')
    assert.ok(res.mask.coverage < 0.62, `Expected free-form non-rectangular star mask in ${c.name}, got ${res.mask.coverage}`)
  }
})

test('detects Gemini star on real coast.webp photo and ignores clean coast.webp', async () => {
  const buf = readFileSync('public/assets/coast.webp')
  const { data: cleanBuf, info } = await sharp(buf).resize(960, 640).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const cleanRgba = new Uint8Array(cleanBuf.buffer.slice(cleanBuf.byteOffset, cleanBuf.byteOffset + cleanBuf.byteLength))

  const neg = detectGeminiLogo(cv, [cleanRgba], info.width, info.height, { kind: 'image' })
  console.log(`COAST clean: detected=${neg.detected} ms=${neg.elapsedMs}`)
  assert.equal(neg.detected, false, `False positive on clean coast.webp: ${JSON.stringify(neg)}`)

  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${info.width}" height="${info.height}"><path d="${geminiPath(info.width - 52, info.height - 52, 26)}" fill="#fff" fill-opacity="0.72"/></svg>`)
  const { data: markedBuf } = await sharp(cleanRgba, { raw: { width: info.width, height: info.height, channels: 4 } })
    .composite([{ input: svg }]).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const markedRgba = new Uint8Array(markedBuf.buffer.slice(markedBuf.byteOffset, markedBuf.byteOffset + markedBuf.byteLength))
  const pos = detectGeminiLogo(cv, [markedRgba], info.width, info.height, { kind: 'image' })
  console.log(`COAST + Gemini: detected=${pos.detected} corner=${pos.corner} conf=${pos.confidence} cov=${pos.mask?.coverage} ms=${pos.elapsedMs}`)
  assert.equal(pos.detected, true, `Missed Gemini star on coast.webp: ${JSON.stringify(pos)}`)
  assert.equal(pos.corner, 'bottom-right')
})

test('rejects all non-Gemini distractors (text, badges, diamond, 5-star, circle, ring, plus, subtitle)', async () => {
  const w = 960, h = 540
  const distractors = [
    ['SAMPLE text logo', `<text x="860" y="502" font-family="Arial,sans-serif" font-weight="900" font-size="34" text-anchor="middle" fill="#fff">SAMPLE</text>`],
    ['WATERMARK badge', `<rect x="790" y="470" width="142" height="44" rx="10" fill="#fff"/><text x="861" y="500" font-family="Arial,sans-serif" font-weight="bold" font-size="22" text-anchor="middle" fill="#111">BRAND</text>`],
    ['straight diamond', `<path d="M910,466 L934,490 L910,514 L886,490 Z" fill="#fff"/>`],
    ['5-pointed star', `<path d="${fivePointStar(910, 490, 26, 10)}" fill="#fff"/>`],
    ['solid circle', `<circle cx="910" cy="490" r="24" fill="#fff"/>`],
    ['hollow ring', `<circle cx="910" cy="490" r="22" fill="none" stroke="#fff" stroke-width="6"/>`],
    ['plus sign cross', `<path d="M901,466 H919 V481 H934 V499 H919 V514 H901 V499 H886 V481 H901 Z" fill="#fff"/>`],
    ['centered subtitle', `<text x="480" y="502" font-family="Arial,sans-serif" font-weight="bold" font-size="30" text-anchor="middle" fill="#fff">Subtitle text here</text>`],
    ['empty clean bg', ''],
  ]
  for (const [name, svg] of distractors) {
    const rgba = await render(w, h, { bg: 'dark', svgBody: svg })
    const res = detectGeminiLogo(cv, [rgba], w, h, { kind: 'image' })
    console.log(`NEG ${name}: detected=${res.detected} conf=${res.confidence} ms=${res.elapsedMs}`)
    assert.equal(res.detected, false, `False positive on ${name}: ${JSON.stringify(res)}`)
  }
})

test('multi-frame video detects fixed Gemini star on changing backgrounds and rejects moving stars', async () => {
  const w = 640, h = 360
  const fixedFrames = []
  const movingFrames = []
  const cleanFrames = []
  for (let i = 0; i < 5; i++) {
    fixedFrames.push(await render(w, h, { bg: 'changing', shift: i, svgBody: `<path d="${geminiPath(596, 316, 20)}" fill="#fff" fill-opacity="0.88"/>` }))
    movingFrames.push(await render(w, h, { bg: 'changing', shift: i, svgBody: `<path d="${geminiPath(500 + i * 24, 300, 20)}" fill="#fff" fill-opacity="0.88"/>` }))
    cleanFrames.push(await render(w, h, { bg: 'changing', shift: i }))
  }

  const fixedRes = detectGeminiLogo(cv, fixedFrames, w, h, { kind: 'video' })
  console.log(`VIDEO Gemini fixed: detected=${fixedRes.detected} corner=${fixedRes.corner} conf=${fixedRes.confidence} cov=${fixedRes.mask?.coverage} ms=${fixedRes.elapsedMs}`)
  assert.equal(fixedRes.detected, true, `Failed video Gemini detection: ${JSON.stringify(fixedRes)}`)
  assert.equal(fixedRes.corner, 'bottom-right')

  const movingRes = detectGeminiLogo(cv, movingFrames, w, h, { kind: 'video' })
  console.log(`VIDEO Gemini moving: detected=${movingRes.detected} ms=${movingRes.elapsedMs}`)
  assert.equal(movingRes.detected, false, `Should reject moving star: ${JSON.stringify(movingRes)}`)

  const cleanRes = detectGeminiLogo(cv, cleanFrames, w, h, { kind: 'video' })
  console.log(`VIDEO clean: detected=${cleanRes.detected} ms=${cleanRes.elapsedMs}`)
  assert.equal(cleanRes.detected, false, `Should reject clean video: ${JSON.stringify(cleanRes)}`)
})

test('handles official circular-arc Gemini curve, JPEG compression, low alpha, BR priority, and rejects rotated X-star', async () => {
  // 1. Official circular-arc cubic Bézier Gemini sparkle scaled into bottom-right of real coast.webp JPEG (q=82).
  const buf = readFileSync('public/assets/coast.webp')
  const { data: base, info } = await sharp(buf).resize(1280, 720).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const arcGemini = (cx, cy, r) => {
    const k = r * 0.5523
    return `M${cx},${cy - r} C${cx},${cy - r + k} ${cx + r - k},${cy} ${cx + r},${cy} C${cx + r - k},${cy} ${cx},${cy + r - k} ${cx},${cy + r} C${cx},${cy + r - k} ${cx - r + k},${cy} ${cx - r},${cy} C${cx - r + k},${cy} ${cx},${cy - r + k} ${cx},${cy - r} Z`
  }
  const markedJpeg = await sharp(base, { raw: { width: info.width, height: info.height, channels: 4 } })
    .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${info.width}" height="${info.height}"><path d="${arcGemini(info.width - 52, info.height - 52, 24)}" fill="#fff" fill-opacity="0.45"/></svg>`) }])
    .jpeg({ quality: 82 }).toBuffer()
  const { data: decJpeg } = await sharp(markedJpeg).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const jpgRes = detectGeminiLogo(cv, [new Uint8Array(decJpeg.buffer.slice(decJpeg.byteOffset, decJpeg.byteOffset + decJpeg.byteLength))], info.width, info.height, { kind: 'image' })
  console.log(`JPEG real photo + 45% arc Gemini: detected=${jpgRes.detected} corner=${jpgRes.corner} conf=${jpgRes.confidence} cov=${jpgRes.mask?.coverage} ms=${jpgRes.elapsedMs}`)
  assert.equal(jpgRes.detected, true, `Failed JPEG real photo Gemini detection: ${JSON.stringify(jpgRes)}`)
  assert.equal(jpgRes.corner, 'bottom-right')

  // 2. Prioritizes bottom-right Gemini star when top-left also has a Gemini star & text.
  const dualRgba = await render(960, 540, {
    bg: 'dark',
    svgBody: `<path d="${geminiPath(910, 490, 24)}" fill="#fff"/><path d="${geminiPath(50, 50, 26)}" fill="#fff"/>`,
  })
  const dualRes = detectGeminiLogo(cv, [dualRgba], 960, 540, { kind: 'image' })
  assert.equal(dualRes.detected, true)
  assert.equal(dualRes.corner, 'bottom-right')

  // 3. Rejects 45-degree rotated X-star (not upright Gemini mark).
  const rotRgba = await render(960, 540, {
    bg: 'dark',
    svgBody: `<g transform="rotate(45 910 490)"><path d="${geminiPath(910, 490, 24)}" fill="#fff"/></g>`,
  })
  const rotRes = detectGeminiLogo(cv, [rotRgba], 960, 540, { kind: 'image' })
  console.log(`NEG rotated 45° X-star: detected=${rotRes.detected} ms=${rotRes.elapsedMs}`)
  assert.equal(rotRes.detected, false, `False positive on 45° rotated X-star: ${JSON.stringify(rotRes)}`)

  // 4. Detects small 18px-radius Gemini mark on 1280×720 high-res canvas.
  const smallHi = await render(1280, 720, {
    bg: 'dark',
    svgBody: `<path d="${geminiPath(1228, 668, 18)}" fill="#fff" fill-opacity="0.70"/>`,
  })
  const smallHiRes = detectGeminiLogo(cv, [smallHi], 1280, 720, { kind: 'image' })
  console.log(`POS 1280×720 small 18px Gemini: detected=${smallHiRes.detected} conf=${smallHiRes.confidence} cov=${smallHiRes.mask?.coverage} ms=${smallHiRes.elapsedMs}`)
  assert.equal(smallHiRes.detected, true, `Missed small 1280×720 Gemini star: ${JSON.stringify(smallHiRes)}`)
  assert.equal(smallHiRes.corner, 'bottom-right')
})
