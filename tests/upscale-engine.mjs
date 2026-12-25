// End-to-end 720p → 1080p, 1440p, and 4K video upscaling test in real Chrome.
// Run with: node tests/upscale-engine.mjs
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { makeVideo } from './video-fixture.mjs'

const server = await createServer({
  cacheDir: 'node_modules/.vite-upscale-tests',
  optimizeDeps: { noDiscovery: true },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  logLevel: 'error',
})
const browser = await chromium.launch({ headless: true })

try {
  await server.listen()
  const origin = server.resolvedUrls.local[0]
  const page = await browser.newPage()
  await page.goto(new URL('robots.txt', origin).href)

  // Real 1280×720 H.264 MP4 with AAC audio (10 frames @ 24fps)
  const fixture = await makeVideo(page, { width: 1280, height: 720, extension: 'mp4', frames: 10, audio: true, fps: 24 })

  for (const [label, targetWidth, targetHeight, mode, bitrateKbps, denoise, sharpen, deblock] of [
    ['1080p Smart', 1920, 1080, 'smart', 8500, true, true, true],
    ['1440p Smart', 2560, 1440, 'smart', 16000, false, true, false],
    ['4K Fast', 3840, 2160, 'fast', 28000, false, false, false],
  ]) {
    const res = await page.evaluate(async ({ bytes, targetWidth, targetHeight, mode, bitrateKbps, denoise, sharpen, deblock }) => {
      const { enhanceVideo, probeVideo } = await import(new URL('src/js/video-processor.js', location.href))
      const file = new File([new Uint8Array(bytes)], 'source-720p.mp4', { type: 'video/mp4' })
      const srcInfo = await probeVideo(file)
      const t0 = performance.now()
      const blob = await enhanceVideo({
        file, targetWidth, targetHeight, mode, bitrateKbps, denoise, sharpen, deblock,
      })
      const ms = Math.round(performance.now() - t0)
      const outInfo = await probeVideo(new File([blob], 'upscaled.mp4', { type: 'video/mp4' }))
      return { srcInfo, outInfo, size: blob.size, type: blob.type, ms }
    }, { bytes: [...fixture], targetWidth, targetHeight, mode, bitrateKbps, denoise, sharpen, deblock })

    assert.equal(res.type, 'video/mp4')
    assert.equal(res.outInfo.width, targetWidth)
    assert.equal(res.outInfo.height, targetHeight)
    assert.equal(res.outInfo.audioCodec, 'aac', `${label} must preserve AAC audio`)
    assert.ok(Math.abs(res.outInfo.duration - res.srcInfo.duration) <= 0.1,
      `${label} duration mismatch: ${res.outInfo.duration} vs ${res.srcInfo.duration}`)
    assert.ok(Math.abs(res.outInfo.fps - res.srcInfo.fps) < 0.05,
      `${label} fps mismatch: ${res.outInfo.fps} vs ${res.srcInfo.fps}`)
    console.log(`PASS 720p → ${label} (${targetWidth}×${targetHeight}) · ${res.ms} ms · ${(res.size / 1024).toFixed(1)} KB · audio=${res.outInfo.audioCodec} · fps=${res.outInfo.fps.toFixed(2)} · dur=${res.outInfo.duration.toFixed(2)}s`)
  }
  console.log('All 720p → 1080p / 1440p / 4K upscaling tests passed.')
} finally {
  await browser.close()
  await server.close()
}
