import { loadCV } from './inpaint.js'
import { detectGeminiLogo } from './gemini-detect.js'
import { segmentRegion } from './segment.js'

const progress = (fraction, message) => self.postMessage({ type: 'progress', fraction, message })

async function run({ action = 'detect', frames, width, height, kind, box, sensitivity, expansion, smoothing, assets }) {
  progress(0.1, action === 'segment' ? 'Refining shape mask...' : 'Detecting Gemini logo...')
  const cv = await loadCV(new URL('opencv.js', assets).href)
  const bitmaps = []
  let canvas
  try {
    const rgbaFrames = []
    canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('Canvas unavailable for logo detection.')

    for (const source of frames) {
      if (source instanceof Uint8Array || source instanceof Uint8ClampedArray) {
        rgbaFrames.push(source)
        continue
      }
      const bitmap = await createImageBitmap(source)
      bitmaps.push(bitmap)
      ctx.clearRect(0, 0, width, height)
      ctx.drawImage(bitmap, 0, 0, width, height)
      const data = ctx.getImageData(0, 0, width, height).data
      rgbaFrames.push(new Uint8Array(data.buffer.slice(0)))
      bitmap.close()
    }

    if (action === 'segment') {
      const started = performance.now()
      const mask = segmentRegion(cv, rgbaFrames, width, height, box, {
        sensitivity, expansion, smoothing, marginFrac: 0.12,
      })
      return { mask, elapsedMs: Math.round(performance.now() - started) }
    }

    // Return the un-dilated tight contour so createMask applies the user's
    // Expansion slider exactly once (prevents double-dilation halos).
    return detectGeminiLogo(cv, rgbaFrames, width, height, {
      kind, expansion: 0, onProgress: progress,
    })
  } finally {
    for (const bmp of bitmaps) {
      try { bmp.close() } catch {}
    }
    if (canvas) canvas.width = canvas.height = 0
  }
}

self.onmessage = async ({ data }) => {
  try {
    const value = await run(data)
    progress(1, data.action === 'segment'
      ? (value.mask ? 'Selection ready.' : 'Gemini logo not detected.')
      : (value.detected ? 'Gemini logo detected.' : 'Gemini logo not detected.'))
    self.postMessage({ type: 'result', value })
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error?.message || 'Automatic logo detection failed. You can select the area manually.',
    })
  } finally {
    self.close()
  }
}
