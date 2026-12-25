import assert from 'node:assert/strict'
import test from 'node:test'
import cvReady from '@techstark/opencv-js'
import {
  estimateOutputBytes,
  imageTargetDimensions,
  needsEnhancement,
  recommendBitrateKbps,
  recommendedVideoPreset,
  upscaleMemoryWarning,
  videoTargetDimensions,
} from '../src/js/upscale.js'
import { enhanceAndScale } from '../src/workers/enhance.js'

const cv = await cvReady

test('videoTargetDimensions preserves aspect ratio for portrait and landscape 720p → 1080p/1440p/4K', () => {
  // Portrait 720×1280
  assert.deepEqual(
    ['1080p', '1440p', '2160p'].map(p => {
      const r = videoTargetDimensions(720, 1280, p)
      return [r.width, r.height]
    }),
    [[1080, 1920], [1440, 2560], [2160, 3840]],
  )
  // Landscape 1280×720
  assert.deepEqual(
    ['720p', '1080p', '1440p', '2160p'].map(p => {
      const r = videoTargetDimensions(1280, 720, p)
      return [r.width, r.height]
    }),
    [[1280, 720], [1920, 1080], [2560, 1440], [3840, 2160]],
  )
  // Recommend 1080p for standard 720p uploads
  assert.equal(recommendedVideoPreset(720, 1280), '1080p')
  assert.equal(recommendedVideoPreset(1280, 720), '1080p')
  assert.equal(recommendedVideoPreset(1920, 1080), 'original')
})

test('imageTargetDimensions handles 1.5x–4x, custom aspect lock, and browser safety cap', () => {
  assert.deepEqual(
    ['original', '1.5x', '2x', '3x', '4x'].map(p => {
      const r = imageTargetDimensions(800, 600, p)
      return [r.width, r.height]
    }),
    [[800, 600], [1200, 900], [1600, 1200], [2400, 1800], [3200, 2400]],
  )
  const custom = imageTargetDimensions(1000, 500, 'custom', { width: 1500, height: 100, lockAspect: true, editedHeight: false })
  assert.equal(custom.width, 1500)
  assert.equal(custom.height, 750)
  const capped = imageTargetDimensions(4000, 3000, '4x')
  assert.equal(capped.capped, true)
  assert.ok(capped.width * capped.height <= 36_000_000)
})

test('bitrate recommendation, size estimate, memory warning, and no-op detection', () => {
  assert.ok(recommendBitrateKbps(3840, 2160, 30) > recommendBitrateKbps(1920, 1080, 30))
  assert.ok(estimateOutputBytes({ width: 1920, height: 1080, duration: 10, bitrateKbps: 8000, isVideo: true }) > 9_000_000)
  assert.ok(upscaleMemoryWarning(3840, 2160, true).length > 0)
  assert.equal(needsEnhancement({ srcWidth: 1280, srcHeight: 720, dstWidth: 1280, dstHeight: 720, denoise: false, sharpen: false, deblock: false }), false)
  assert.equal(needsEnhancement({ srcWidth: 1280, srcHeight: 720, dstWidth: 1920, dstHeight: 1080, denoise: false, sharpen: false, deblock: false }), true)
})

test('OpenCV enhanceAndScale supports fast bicubic, smart Lanczos4 + denoise + sharpen + deblock, preserving alpha', () => {
  const sw = 120, sh = 80
  const rgba = new Uint8Array(sw * sh * 4)
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const i = (y * sw + x) * 4
      const stripe = (x % 16 < 8) ? 160 : 75
      rgba[i] = stripe
      rgba[i + 1] = Math.round(60 + (y / sh) * 120)
      rgba[i + 2] = 140
      rgba[i + 3] = x < 10 ? 128 : 255
    }
  }
  const fastOut = enhanceAndScale(cv, rgba, sw, sh, 240, 160, { mode: 'fast' })
  assert.equal(fastOut.length, 240 * 160 * 4)
  const smartOut = enhanceAndScale(cv, rgba, sw, sh, 240, 160, {
    mode: 'smart', denoise: true, sharpen: true, deblock: true,
  })
  assert.equal(smartOut.length, 240 * 160 * 4)
  // Alpha channel preserved on semi-transparent left edge.
  assert.ok(smartOut[3] >= 120 && smartOut[3] <= 136)
  // Opaque pixel stays opaque.
  assert.equal(smartOut[(80 * 240 + 120) * 4 + 3], 255)
})
