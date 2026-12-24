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
    await page.locator('#sample').click()
    await page.locator('#studio').waitFor({ state: 'visible' })
    await page.locator('#preset').selectOption('top-left')
    assert.ok(await page.locator('#mask').isVisible())
    const resetOverflow = await page.locator('#reset').evaluate(el => el.scrollWidth > el.clientWidth)
    assert.equal(resetOverflow, false, `Reset button overflows at ${viewport.width}px`)
    await page.screenshot({ path: `test-results/image-${viewport.width}.png`, fullPage: true })
    await page.locator('#permission').check()
    await page.locator('#process').click()
    await page.locator('#download').waitFor({ state: 'visible', timeout: 180_000 })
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
  await page.locator('#sample').click()
  await page.locator('#studio').waitFor({ state: 'visible', timeout: 60_000 })
  await page.locator('#preset').selectOption('bottom-right')
  await page.locator('#permission').check()
  await page.locator('#preview').click()
  await page.locator('#comparison').waitFor({ state: 'visible', timeout: 60_000 })
  await page.locator('#edit').click()
  await page.locator('#mode').selectOption('fast')
  await page.locator('#process').click()
  await page.locator('#download').waitFor({ state: 'visible', timeout: 180_000 })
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
