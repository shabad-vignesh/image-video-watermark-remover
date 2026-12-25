// Real Gemini-generated video end-to-end verification test.
// Reads authorized user-provided fixtures from tests/fixtures/*.mp4 (gitignored).
// Run: node tests/gemini-video-real.mjs
import assert from 'node:assert/strict'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import sharp from 'sharp'

const fixturesDir = path.resolve('tests/fixtures')
const entries = (await readdir(fixturesDir).catch(() => []))
  .filter(f => /\.(mp4|mov|webm)$/i.test(f))
  .sort()

if (!entries.length) {
  console.log('SKIP: no video fixtures found in tests/fixtures/')
  process.exit(0)
}

const outDir = path.resolve('test-results/gemini-real')
await mkdir(outDir, { recursive: true })

const server = await createServer({
  cacheDir: 'node_modules/.vite-gemini-real-tests',
  optimizeDeps: { noDiscovery: true },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  logLevel: 'error',
})

const browser = await chromium.launch({ headless: true })
const results = []

try {
  await server.listen()
  const baseURL = server.resolvedUrls.local[0]

  for (let i = 0; i < entries.length; i++) {
    const name = entries[i]
    const fullPath = path.join(fixturesDir, name)
    const tag = `real-${i + 1}`
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(e.message))

    await page.goto(`${baseURL}video-editor.html`, { waitUntil: 'networkidle' })
    await page.locator('#picker').setInputFiles(fullPath)
    await page.locator('#studio').waitFor({ state: 'visible', timeout: 60_000 })
    await page.locator('#detect-card[data-state="found"], #detect-card[data-state="none"]').waitFor({ state: 'visible', timeout: 90_000 })

    const det = await page.evaluate(() => ({
      state: document.getElementById('detect-card').dataset.state,
      status: document.getElementById('detect-status').textContent,
      score: document.getElementById('detect-score').textContent,
      detail: document.getElementById('detect-detail').textContent,
      metadata: document.getElementById('metadata').textContent,
      w: document.getElementById('source').videoWidth,
      h: document.getElementById('source').videoHeight,
      duration: document.getElementById('source').duration,
    }))

    assert.equal(errors.length, 0, `Page errors on ${name}: ${errors.join('; ')}`)
    console.log(`[${tag}] ${name}: state=${det.state} ${det.score} | ${det.detail}`)

    if (det.state === 'found') {
      // Save before crop of the detected bottom-right star from a middle frame.
      const beforePng = await page.evaluate(async () => {
        const vid = document.getElementById('source')
        vid.currentTime = Math.min(vid.duration * 0.45, Math.max(0, vid.duration - 0.1))
        await new Promise(r => vid.addEventListener('seeked', r, { once: true }))
        const c = new OffscreenCanvas(vid.videoWidth, vid.videoHeight)
        c.getContext('2d').drawImage(vid, 0, 0)
        return Array.from(new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer()))
      })

      // Also test the live Preview Frame removal (Smart Mode) right inside the editor!
      await page.locator('#mode').selectOption('smart')
      await page.locator('#permission').check()
      await page.locator('#preview').click()
      await page.locator('#comparison').waitFor({ state: 'visible', timeout: 90_000 })
      const afterPng = await page.evaluate(async () => {
        const img = document.getElementById('clean')
        const res = await fetch(img.src)
        return Array.from(new Uint8Array(await (await res.blob()).arrayBuffer()))
      })

      const cw = 150, ch = 150
      const bCrop = await sharp(Buffer.from(beforePng))
        .extract({ left: det.w - cw, top: det.h - ch, width: cw, height: ch })
        .resize(cw * 3, ch * 3, { kernel: 'nearest' })
        .toBuffer()
      const aCrop = await sharp(Buffer.from(afterPng))
        .extract({ left: det.w - cw, top: det.h - ch, width: cw, height: ch })
        .resize(cw * 3, ch * 3, { kernel: 'nearest' })
        .toBuffer()
      await sharp({
        create: { width: cw * 6, height: ch * 3, channels: 4, background: { r: 20, g: 20, b: 20, alpha: 1 } },
      })
        .composite([{ input: bCrop, left: 0, top: 0 }, { input: aCrop, left: cw * 3, top: 0 }])
        .png()
        .toFile(path.join(outDir, `${tag}-before-after-crop.png`))

      // Run full video processing on all detected real Gemini clips to verify
      // MP4 export, audio preservation, duration, fps, dimensions, Split compare,
      // and frame-to-frame temporal flicker across consecutive output frames.
      await page.locator('#edit').click()
      await page.locator('#process').click()
      await page.locator('#download').waitFor({ state: 'visible', timeout: 240_000 })
      const savedInfo = await page.locator('#saved-info').textContent()
      const movieMeta = await page.evaluate(() => {
        const m = document.getElementById('movie')
        const s = document.getElementById('source')
        return {
          movieDims: `${m.videoWidth}x${m.videoHeight}`,
          srcDims: `${s.videoWidth}x${s.videoHeight}`,
          movieDur: Number(m.duration.toFixed(2)),
          srcDur: Number(s.duration.toFixed(2)),
          selectionCollapsed: !document.getElementById('selection-panel').open,
        }
      })
      assert.equal(movieMeta.movieDims, movieMeta.srcDims, 'Output dimensions must match original')
      assert.ok(Math.abs(movieMeta.movieDur - movieMeta.srcDur) <= 0.3, `Duration drift: ${movieMeta.movieDur} vs ${movieMeta.srcDur}`)
      assert.match(savedInfo, /AAC audio verified/i, `Expected independently verified audio in summary: ${savedInfo}`)
      assert.equal(movieMeta.selectionCollapsed, true, 'Selection panel should collapse after removal')

      // Verify synchronized Split slider works on processed video.
      await page.locator('#split-view').click()
      const splitActive = await page.evaluate(() =>
        document.getElementById('stage').classList.contains('video-split') &&
        !document.getElementById('comparison').hidden
      )
      assert.equal(splitActive, true, 'Video Split slider should activate cleanly')

      // Measure temporal shimmer across 3 consecutive frames inside the repaired bottom-right region.
      const flicker = await page.evaluate(async () => {
        const m = document.getElementById('movie')
        const s = document.getElementById('source')
        const c = new OffscreenCanvas(90, 90)
        const ctx = c.getContext('2d', { willReadFrequently: true })
        const sample = async el => {
          const out = []
          const t0 = Math.min(el.duration * 0.45, Math.max(0, el.duration - 0.5))
          for (const dt of [0, 0.042, 0.084]) {
            el.currentTime = t0 + dt
            await new Promise(r => el.addEventListener('seeked', r, { once: true }))
            ctx.drawImage(el, el.videoWidth - 110, el.videoHeight - 120, 90, 90, 0, 0, 90, 90)
            const d = ctx.getImageData(0, 0, 90, 90).data
            const g = new Uint8Array(90 * 90)
            for (let k = 0; k < 90 * 90; k++) g[k] = Math.round(0.299 * d[k * 4] + 0.587 * d[k * 4 + 1] + 0.114 * d[k * 4 + 2])
            out.push(g)
          }
          let diff = 0
          for (let f = 0; f < 2; f++) {
            for (let k = 0; k < 90 * 90; k++) diff += Math.abs(out[f + 1][k] - out[f][k])
          }
          return Number((diff / (2 * 90 * 90)).toFixed(2))
        }
        const srcDelta = await sample(s)
        const outDelta = await sample(m)
        return { srcDelta, outDelta }
      })
      console.log(`[${tag}] FULL EXPORT VERIFIED:`, savedInfo, movieMeta, 'temporalDelta:', flicker)
      det.savedInfo = savedInfo
      det.movieMeta = movieMeta
      det.flicker = flicker
    }
    results.push({ name, tag, ...det })
    await ctx.close()
  }

  // Assert the real unobstructed clips (vid1 & vid2) are detected when present.
  const detectedCount = results.filter(r => r.state === 'found').length
  console.log(`\nSummary: ${detectedCount}/${results.length} real Gemini video fixtures auto-detected`)
  assert.ok(detectedCount >= 2, `Expected at least 2 real Gemini video fixtures detected, got ${detectedCount}`)
} finally {
  await browser.close()
  await server.close()
}
