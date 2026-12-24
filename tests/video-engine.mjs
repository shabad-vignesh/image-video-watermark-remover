// Run from the project root with "node tests/video-engine.mjs". An isolated
// Vite origin serves the source modules and the same engine assets as the app.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { makeVideo } from './video-fixture.mjs'

const channel = process.env.VIDEO_BROWSER || 'chrome'
const server = await createServer({
  cacheDir: 'node_modules/.vite-video-tests',
  optimizeDeps: { noDiscovery: true },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  logLevel: 'error',
})
const browser = await chromium.launch({ channel })

try {
  await server.listen()
  const origin = server.resolvedUrls.local[0]
  const page = await browser.newPage()
  const suspicious = []
  page.on('request', request => {
    if (!['http:', 'https:'].includes(new URL(request.url()).protocol)) return
    if (request.method() !== 'GET' || !request.url().startsWith(origin)) suspicious.push(request.url())
  })
  await page.goto(new URL('robots.txt', origin).href)
  console.log('Video engine', channel, browser.version())

  for (const [width, height, extension, frames, mode, audio, fps = 10] of [
    [512, 512, 'mp4', 96, 'quality', true, 30000 / 1001], // multiple chunks
    [1024, 1024, 'webm', 4, 'fast', true],
    [720, 1280, 'mov', 4, 'quality', true],
    [1280, 720, 'mp4', 4, 'fast', false],
    [1080, 1920, 'mp4', 4, 'quality', false],
    [1920, 1080, 'mp4', 10, 'fast', true],
    [2048, 2048, 'mp4', 5, 'quality', true],
    [323, 187, 'webm', 4, 'quality', true], // odd dimensions
  ]) {
    const fixture = await makeVideo(page, { width, height, extension, frames, audio, fps })
    const metrics = await page.evaluate(async ({ bytes, extension, mode }) => {
      const { probeVideo, processVideo } = await import(new URL('src/js/video-processor.js', location.href))
      const file = new File([new Uint8Array(bytes)], 'logo.' + extension)
      const metadata = await probeVideo(file)
      const mask = [{ type: 'rect', x: 0.78, y: 0.8, w: 0.16, h: 0.12 }]
      const events = []
      const start = performance.now()
      const result = await processVideo({
        file, ...metadata, mask, mode,
        onProgress: (fraction, message) => events.push({ fraction, message }),
      })
      const elapsed = Math.round(performance.now() - start)
      const output = await probeVideo(new File([result], 'clean.' + result.type.split('/')[1]))
      const url = URL.createObjectURL(result)
      const video = document.createElement('video')
      function wait(event) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for ' + event)), 10_000)
          video.onerror = () => reject(new Error(video.error.message))
          video.addEventListener(event, () => { clearTimeout(timer); resolve() }, { once: true })
        })
      }
      try {
        const loaded = wait('loadeddata')
        video.src = url
        await loaded
        const canvas = new OffscreenCanvas(1, 1)
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        const sample = () => {
          ctx.drawImage(video, -Math.round(output.width * 0.9), -Math.round(output.height * 0.85))
          return [...ctx.getImageData(0, 0, 1, 1).data]
        }
        const firstFrame = wait('seeked')
        video.currentTime = 0.5 / output.fps
        await firstFrame
        const first = sample()
        const sought = wait('seeked')
        video.currentTime = video.duration - 0.5 / output.fps
        await sought
        return {
          metadata, output, first, last: sample(), elapsed, size: result.size,
          finished: events.at(-1).fraction, batches: events.filter(e => e.message.includes('Encoding')).length,
        }
      } finally {
        video.removeAttribute('src')
        video.load()
        URL.revokeObjectURL(url)
      }
    }, { bytes: [...fixture], extension, mode })

    const { output, metadata, first, last, elapsed, size, finished, batches } = metrics
    assert.equal(finished, 1)
    assert.equal(output.width, width)
    assert.equal(output.height, height)
    assert.ok(Math.abs(output.duration - frames / fps) <= 1 / fps, JSON.stringify(metrics))
    assert.ok(Math.abs(output.fps - fps) < 0.01, JSON.stringify(metrics))
    assert.equal(Boolean(metadata.audioCodec), audio)
    assert.equal(output.audioCodec, audio ? (width % 2 ? 'opus' : 'aac') : null)
    assert.equal(output.videoCodec, width % 2 ? 'vp8' : 'h264')
    for (const sample of [first, last]) {
      assert.ok(sample.slice(0, 3).every((value, i) => Math.abs(value - [21, 57, 66][i]) < 30),
        'Expected the white logo to be replaced by teal on the first and last frames. ' + JSON.stringify(metrics))
    }
    if (frames > 90) assert.ok(batches > 1)
    console.log(`PASS ${extension} ${width}×${height} ${mode} · ${frames} frames · ${elapsed} ms · ${size} bytes · ${batches} batches`)
  }

  const cancelFixture = await makeVideo(page, { frames: 66 })
  const recovery = await page.evaluate(async bytes => {
    const { processVideo, probeVideo } = await import(new URL('src/js/video-processor.js', location.href))
    const file = new File([new Uint8Array(bytes)], 'synthetic.mp4')
    const info = await probeVideo(file)
    const controller = new AbortController()
    const mask = [{ type: 'rect', x: 0.78, y: 0.8, w: 0.16, h: 0.12 }]
    const cancelled = await processVideo({
      file, ...info, mask, mode: 'fast', signal: controller.signal,
      onProgress: fraction => { if (fraction > 0) controller.abort() },
    }).then(() => false, error => error.name === 'AbortError')
    const invalidMask = await processVideo({ file, ...info, mask: [] }).then(() => false, () => true)
    const damaged = new File([file.slice(0, 48)], 'damaged.mp4')
    const invalidFile = await probeVideo(damaged).then(() => false, () => true)
    const fresh = await probeVideo(file)
    return { cancelled, invalidMask, invalidFile, recovered: fresh.fps === info.fps }
  }, [...cancelFixture])
  assert.deepEqual(recovery, { cancelled: true, invalidMask: true, invalidFile: true, recovered: true })
  assert.deepEqual(suspicious, [])
  console.log('PASS cancellation, invalid mask, damaged media, recovery and local-only requests')
} finally {
  await browser.close()
  await server.close()
}
