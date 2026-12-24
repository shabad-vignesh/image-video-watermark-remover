// Exercise real Canvas decoding/encoding and the lazy, same-origin WASM worker.
// Run directly with: node tests/image-engine.mjs [chrome|msedge|firefox|webkit]
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, firefox, webkit } from 'playwright'
import { createServer } from 'vite'

const server = process.env.TEST_URL ? null : await createServer({
  cacheDir: 'node_modules/.vite-image-tests',
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
})
await server?.listen()
const base = new URL(process.env.TEST_URL || server.resolvedUrls.local[0])
const channel = process.argv[2] || 'chrome'
const engine = { firefox, webkit }[channel] || chromium
const browser = await engine.launch(engine === chromium ? { channel } : {})
const page = await browser.newPage()
const requests = []
page.on('request', request => requests.push({ method: request.method(), url: request.url() }))
page.on('pageerror', error => console.error(error))
try {
  // A plain document keeps this test independent of unrelated page scripts.
  await page.goto(new URL('robots.txt', base).href)
  const cases = [
    [512, 512, 'png'], [1024, 1024, 'png'], [720, 1280, 'png'], [1280, 720, 'png'],
    [1080, 1920, 'png'], [1920, 1080, 'png'], [2048, 2048, 'png'],
    [512, 512, 'jpg'], [720, 1280, 'jpeg'], [1280, 720, 'webp'],
  ]
  console.log(channel, browser.version())
  for (const [width, height, extension] of cases) {
    const result = await page.evaluate(async ({ width, height, extension }) => {
      const { processImage } = await import(new URL('src/js/image-processor.js', location.href))
      const { validateFile } = await import(new URL('src/js/file-validator.js', location.href))
      const format = 'image/' + (extension === 'jpg' ? 'jpeg' : extension)
      const canvas = new OffscreenCanvas(width, height)
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      ctx.fillStyle = '#145a88'
      ctx.fillRect(0, 0, width, height)
      if (extension === 'png') ctx.clearRect(0, 0, 24, 24)
      const left = width - 96, top = height - 48
      ctx.fillStyle = 'red'
      ctx.fillRect(left, top, 72, 24)
      ctx.fillStyle = 'white'
      ctx.font = 'bold 18px sans-serif'
      ctx.fillText('TEST', left + 6, top + 19)
      const source = new File([await canvas.convertToBlob({ type: format, quality: 0.97 })],
        'synthetic.' + extension, { type: format })
      await validateFile(source, 'image')
      const mask = [{ type: 'rect', x: (left - 12) / width, y: (top - 12) / height, w: 96 / width, h: 48 / height }]
      const progress = []
      const start = performance.now()
      const output = await processImage({
        source, width, height, mask, format, quality: 0.96, onProgress: value => progress.push(value),
      })
      const ms = Math.round(performance.now() - start)
      const decoded = await createImageBitmap(output)
      ctx.clearRect(0, 0, width, height)
      ctx.drawImage(decoded, 0, 0)
      const patch = ctx.getImageData(left, top, 72, 24).data
      let error = 0
      for (let i = 0; i < patch.length; i += 4) {
        error += Math.abs(patch[i] - 20) + Math.abs(patch[i + 1] - 90) + Math.abs(patch[i + 2] - 136)
      }
      const stats = {
        ms, type: output.type, dimensions: [decoded.width, decoded.height],
        channelError: error / (72 * 24 * 3), progress,
        alpha: ctx.getImageData(0, 0, 1, 1).data[3],
        untouched: [...ctx.getImageData(32, 32, 1, 1).data],
      }
      decoded.close()
      return stats
    }, { width, height, extension })
    assert.deepEqual(result.dimensions, [width, height])
    assert.equal(result.type, 'image/' + (extension === 'jpg' ? 'jpeg' : extension))
    assert.ok(result.channelError < 6, JSON.stringify(result))
    assert.equal(result.progress.at(-1), 1)
    if (extension === 'png') {
      assert.equal(result.alpha, 0)
      assert.deepEqual(result.untouched, [20, 90, 136, 255])
    }
    console.log('PASS', width, height, extension, result.ms + ' ms', 'mean error', result.channelError.toFixed(2))
  }

  const failures = await page.evaluate(async () => {
    const { processImage } = await import(new URL('src/js/image-processor.js', location.href))
    const controller = new AbortController()
    const args = { source: new Blob(['BAD']), width: 128, height: 128,
      mask: [{ type: 'brush', radius: 0.15, points: [{ x: 0.25, y: 0.75 }] }] }
    const errors = []
    try {
      await processImage({ ...args, signal: controller.signal, onProgress: () => controller.abort() })
    } catch (error) { errors.push(error.name) }
    for (const config of [args, { ...args, mask: [] }]) {
      try { await processImage(config) } catch (error) { errors.push(error.message) }
    }
    return errors
  })
  assert.equal(failures[0], 'AbortError')
  assert.match(failures[1], /decode/)
  assert.match(failures[2], /Select/)
  assert.deepEqual(requests.filter(r => r.method !== 'GET' || new URL(r.url).origin !== base.origin), [])
  // DevTools may report the termination shortly after the page's promise settles.
  for (let i = 0; i < 40 && page.workers().length; i++) await delay(50)
  assert.equal(page.workers().length, 0)
  console.log('PASS cancellation, corrupt input, invalid mask, worker cleanup, same-origin GET only')
} finally {
  await browser.close()
  await server?.close()
}
