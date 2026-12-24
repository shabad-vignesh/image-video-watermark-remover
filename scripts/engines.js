import { mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'

// Emit same-origin assets outside the JS dependency graph. Nothing here runs in a browser.
export function prepareAssets() {
  for (const dir of ['public/engines', 'public/licenses', 'public/assets']) mkdirSync(dir, { recursive: true })
  const cv = readFileSync('node_modules/@techstark/opencv-js/dist/opencv.js', 'utf8')
  const patched = cv.replace('}(this, function () {', '}(globalThis, function () {')
  if (patched === cv) throw new Error('Review the OpenCV UMD wrapper after upgrading.')
  writeFileSync('public/engines/opencv.js', '// ClearFrame AI: use globalThis for ES module workers. Apache-2.0, see ../licenses/opencv.txt\n' + patched)
  const path = 'node_modules/@ffmpeg/core/dist/esm/ffmpeg-core'
  copyFileSync(path + '.js', 'public/engines/ffmpeg-core.js')
  const wasm = readFileSync(path + '.wasm')
  const split = Math.ceil(wasm.length / 2)
  if (split > 25 * 1024 ** 2) throw new Error('WASM chunks exceed the Cloudflare Pages file limit.')
  writeFileSync('public/engines/ffmpeg-core.wasm.0', wasm.subarray(0, split))
  writeFileSync('public/engines/ffmpeg-core.wasm.1', wasm.subarray(split))
  copyFileSync('node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2', 'public/assets/inter.woff2')
  for (const [name, file] of Object.entries({
    opencv: 'node_modules/@techstark/opencv-js/LICENSE',
    lucide: 'node_modules/lucide/LICENSE',
    inter: 'node_modules/@fontsource-variable/inter/LICENSE',
    clearframe: 'LICENSE', ffmpeg: 'scripts/GPL-2.0.txt'
  })) copyFileSync(file, `public/licenses/${name}.txt`)
}
