import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { chromium } from 'playwright'
import AxeBuilder from '@axe-core/playwright'

const port = 4173
const baseURL = `http://127.0.0.1:${port}/`
const server = spawn(process.execPath, [
  'node_modules/vite/bin/vite.js', 'preview',
  '--host', '127.0.0.1',
  '--port', String(port),
  '--strictPort',
], {
  cwd: process.cwd(),
  stdio: ['ignore', 'pipe', 'pipe'],
})

let serverOutput = ''
server.stdout.on('data', chunk => { serverOutput += chunk })
server.stderr.on('data', chunk => { serverOutput += chunk })

async function waitForServer() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(baseURL)
      if (response.ok) return
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`Preview server did not start:\n${serverOutput}`)
}

let browser
try {
  await waitForServer()
  browser = await chromium.launch({ headless: true })
  await mkdir('test-results', { recursive: true })

  for (const viewport of [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    const context = await browser.newContext({ viewport })
    const page = await context.newPage()
    await page.goto(baseURL, { waitUntil: 'networkidle' })
    await page.screenshot({ path: `test-results/home-${viewport.width}.png`, fullPage: true })
    assert.equal(await page.locator('h1').first().textContent(), 'Clean Images.Clean Videos.')

    const homeAxe = await new AxeBuilder({ page }).analyze()
    assert.deepEqual(homeAxe.violations, [], `Homepage accessibility violations at ${viewport.width}px`)

    await page.goto(`${baseURL}image-editor.html`, { waitUntil: 'networkidle' })
    // 1. Negative check: SAMPLE text watermark MUST NOT trigger Gemini auto-selection.
    await page.locator('#sample').click()
    await page.locator('#studio').waitFor({ state: 'visible' })
    await page.locator('#detect-card[data-state="none"]').waitFor({ state: 'visible', timeout: 60_000 })
    assert.equal(await page.locator('#detect-status').textContent(), 'Gemini logo not detected.')
    assert.equal(await page.locator('#width').inputValue(), '', 'Non-Gemini text must leave selection empty')
    assert.ok(await page.locator('#redetect').isVisible())

    // 2. Positive check: authorized coast.webp + Gemini four-pointed concave star.
    const geminiBytes = await page.evaluate(async () => {
      const res = await fetch('/assets/coast.webp')
      const bmp = await createImageBitmap(await res.blob())
      const c = new OffscreenCanvas(bmp.width, bmp.height)
      const ctx = c.getContext('2d')
      ctx.drawImage(bmp, 0, 0)
      bmp.close()
      const cx = c.width - 78, cy = c.height - 78, r = 42
      ctx.fillStyle = 'rgba(255,255,255,0.86)'
      ctx.beginPath()
      ctx.moveTo(cx, cy - r)
      ctx.quadraticCurveTo(cx, cy, cx + r, cy)
      ctx.quadraticCurveTo(cx, cy, cx, cy + r)
      ctx.quadraticCurveTo(cx, cy, cx - r, cy)
      ctx.quadraticCurveTo(cx, cy, cx, cy - r)
      ctx.closePath()
      ctx.fill()
      const blob = await c.convertToBlob({ type: 'image/png' })
      return Array.from(new Uint8Array(await blob.arrayBuffer()))
    })
    await page.locator('#picker').setInputFiles({
      name: 'coast-gemini-authorized.png',
      mimeType: 'image/png',
      buffer: Buffer.from(geminiBytes),
    })
    await page.locator('#detect-card[data-state="found"]').waitFor({ state: 'visible', timeout: 60_000 })
    assert.equal(await page.locator('#detect-status').textContent(), 'Gemini logo detected.')
    assert.match(await page.locator('#detect-score').textContent(), /\d+% confidence/)
    assert.match(await page.locator('#detect-detail').textContent(), /Selection ready\..*tight shape/)
    assert.equal(await page.locator('#auto').getAttribute('aria-pressed'), 'true')
    assert.ok(await page.locator('#adjust').isVisible())
    assert.ok(await page.locator('#redetect').isVisible())
    assert.ok(await page.locator('#mask').isVisible())
    assert.ok(Number(await page.locator('#width').inputValue()) > 0, 'Detected width should be populated automatically')
    assert.equal(await page.locator('#width').isDisabled(), true, 'Auto free-form mask should not be treated as a plain rectangle')
    const resetOverflow = await page.locator('#reset').evaluate(el => el.scrollWidth > el.clientWidth)
    assert.equal(resetOverflow, false, `Reset button overflows at ${viewport.width}px`)
    await page.screenshot({ path: `test-results/image-${viewport.width}.png`, fullPage: true })
    await page.locator('#permission').check()
    await page.locator('#process').click()
    await page.locator('#download').waitFor({ state: 'visible', timeout: 180_000 })
    if (viewport.width === 1440) {
      await page.locator('#export-panel').waitFor({ state: 'visible' })
      await page.locator('#export-res').selectOption('1.5x')
      await page.locator('#enh-sharpen').check()
      await page.locator('#upscale-mode').selectOption('ai-ultra')
      assert.ok(await page.locator('#upscale-note').isVisible(), 'AI Ultra Mode must show honest availability note')
      await page.locator('#upscale-mode').selectOption('smart')
      await page.locator('#enhance').click()
      await page.waitForFunction(() => document.getElementById('saved-info').textContent.includes('2304 × 1536'), null, { timeout: 60_000 })
    }
    await page.screenshot({ path: `test-results/processed-image-${viewport.width}.png`, fullPage: true })

    const editorAxe = await new AxeBuilder({ page }).analyze()
    assert.deepEqual(editorAxe.violations, [], `Image editor accessibility violations at ${viewport.width}px`)

    await page.locator('.theme').click()
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark')

    await context.close()
  }

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  await page.goto(`${baseURL}video-editor.html`, { waitUntil: 'networkidle' })
  // Sample video carries text "SAMPLE", NOT a Gemini star → must NOT auto-select.
  await page.locator('#sample').click()
  await page.locator('#studio').waitFor({ state: 'visible', timeout: 60_000 })
  await page.locator('#detect-card[data-state="none"]').waitFor({ state: 'visible', timeout: 60_000 })
  assert.equal(await page.locator('#detect-status').textContent(), 'Gemini logo not detected.')
  await page.screenshot({ path: 'test-results/video-negative-1440.png', fullPage: true })
  await page.locator('#preset').selectOption('bottom-right')
  await page.locator('#magnetic').click()
  assert.equal(await page.locator('#magnetic').getAttribute('aria-pressed'), 'true')
  await page.locator('#permission').check()
  await page.locator('#preview').click()
  await page.locator('#comparison').waitFor({ state: 'visible', timeout: 60_000 })
  await page.locator('#edit').click()
  await page.locator('#mode').selectOption('fast')
  await page.locator('#process').click()
  await page.locator('#download').waitFor({ state: 'visible', timeout: 180_000 })
  await page.locator('#export-panel').waitFor({ state: 'visible' })
  await page.locator('#export-res').selectOption('1080p')
  assert.match(await page.locator('#export-dims').textContent(), /1920 × 1080/)
  assert.ok(await page.locator('#enhance').isVisible())
  const videoAxe = await new AxeBuilder({ page }).analyze()
  assert.deepEqual(videoAxe.violations, [], 'Video editor accessibility violations')
  await page.screenshot({ path: 'test-results/processed-video-1440.png', fullPage: true })
  for (const path of ['how-it-works.html', 'about.html', 'faq.html', '404.html']) {
    const response = await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded' })
    assert.ok(response?.ok(), `${path} should load successfully`)
  }
  await context.close()

  console.log('Browser smoke tests passed.')
} finally {
  await browser?.close()
  server.kill('SIGTERM')
}
