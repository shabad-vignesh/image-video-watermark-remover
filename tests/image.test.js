import assert from 'node:assert/strict'
import test from 'node:test'
import cvReady from '@techstark/opencv-js'
import sharp from 'sharp'
import { LIMITS, validateDimensions, validateFile } from '../src/js/file-validator.js'
import { createMask, inpaint, stabilizeMaskFrames } from '../src/workers/inpaint.js'
import { preserveMetadata } from '../src/workers/image-metadata.js'

const cv = await cvReady
const solid = (alpha = 1) => sharp({ create: {
  width: 307, height: 223, channels: alpha === 1 ? 3 : 4, background: { r: 30, g: 60, b: 70, alpha },
} })
const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/">Synthetic test attribution</x:xmpmeta>'

test('file validator rejects empty, oversized, disguised and invalid types', async () => {
  await assert.rejects(validateFile(new File([], 'empty.jpg'), 'image'), /empty/)
  await assert.rejects(validateFile({ size: LIMITS.image.maxBytes + 1 }, 'image'), /exceeds/)
  await assert.rejects(validateFile(new File(['<svg onload="alert()"></svg>'], 'spoof.png'), 'image'), /damaged/)
  await assert.rejects(validateFile(new File(['bad'], 'unknown'), 'video'), /Unsupported/)
  const png = await solid().png().toBuffer()
  await assert.rejects(validateFile(new File([png], 'renamed.jpg'), 'image'), /damaged/)
  png.writeUInt32BE(10_000_000, 16)
  await assert.rejects(validateFile(new File([png], 'too-large.png'), 'image'), /smaller/)
})

test('image and video limits reject invalid dimensions and durations', () => {
  validateDimensions(2048, 2048, 'image')
  validateDimensions(2048, 2048, 'video', LIMITS.video.maxDuration)
  assert.throws(() => validateDimensions(1920, 1080, 'video', 0), /duration/)
  assert.throws(() => validateDimensions(1920, 1080, 'video', Infinity), /duration/)
  assert.throws(() => validateDimensions(1920, 1080, 'video', LIMITS.video.maxDuration + 1), /Trim/)
  assert.throws(() => validateDimensions(LIMITS.image.maxSide + 1, 50, 'image'), /smaller/)
  assert.throws(() => validateDimensions(0, 200, 'image'), /dimensions/)
})

for (const format of ['jpeg', 'webp', 'png']) {
  test(`${format} accepts mixed-case extensions, keeps XMP and decodes after export`, async () => {
    const type = 'image/' + format
    const bytes = await solid().withXmp(xmp).toFormat(format).toBuffer()
    const file = new File([bytes], 'Test.' + format.toUpperCase(), { type })
    assert.equal(await validateFile(file, 'image'), type)
    for (const alpha of format === 'webp' ? [1, 0.5] : [1]) {
      const output = new Blob([await solid(alpha).toFormat(format).toBuffer()], { type })
      const result = await preserveMetadata(file, output, 307, 223)
      const image = sharp(Buffer.from(await result.arrayBuffer()))
      const info = await image.metadata()
      assert.equal(info.xmpAsString, xmp)
      assert.deepEqual([info.width, info.height], [307, 223])
      assert.equal(info.hasAlpha, alpha !== 1)
      assert.ok((await image.raw().toBuffer()).length > 0)
    }
  })
}

test('a format conversion does not copy incompatible container metadata', async () => {
  const source = new Blob([await solid().withXmp(xmp).jpeg().toBuffer()], { type: 'image/jpeg' })
  const png = new Blob([await solid().png().toBuffer()], { type: 'image/png' })
  assert.equal(await preserveMetadata(source, png, 307, 223), png)
})

test('a normalized brush follows a continuous rounded path and clips to the image', () => {
  const plan = createMask(120, 60, [
    { type: 'brush', radius: 0.05, points: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }] },
    { type: 'brush', radius: 0.05, points: [{ x: 0, y: 0 }] },
  ])
  assert.equal(plan.pixels[0], 255)
  assert.equal(plan.width, 120)
  assert.equal(plan.pixels[2 * 120 + 2], 0)
  for (let x = 0; x < 120; x++) {
    assert.equal(plan.pixels[30 * 120 + x], 255)
    assert.equal(plan.pixels[26 * 120 + x], 0)
  }
})

test('empty, invalid and entire-frame masks cannot be processed', () => {
  for (const mask of [
    [], [{ type: 'brush', points: [], radius: 0.2 }],
    [{ type: 'rect', x: 0, y: 0, w: 1, h: 1 }],
    [{ type: 'rect', x: Number.NaN, y: 0.5, w: 0.5, h: 0.5 }],
    [{ type: 'rect', x: 0, y: 0, w: 0, h: 0.5 }],
  ]) assert.throws(() => createMask(100, 100, mask), /Select/)
})

test('real OpenCV restores pixels and transparency at four corners without affecting other pixels', () => {
  const width = 101, height = 97, side = 16
  for (const mode of ['fast', 'quality']) {
    for (const x of [0, width - side]) {
      for (const y of [0, height - side]) {
        const mask = [{ type: 'rect', x: x / width, y: y / height, w: side / width, h: side / height }]
        const plan = createMask(width, height, mask)
        const rgba = new Uint8Array(width * height * 4).fill(110)
        for (let row = y; row < y + side; row++) {
          const offset = (row * width + x) * 4
          rgba.fill(255, offset, offset + side * 4)
        }
        inpaint(cv, rgba, width, height, plan, mode)
        for (let i = 0; i < width * height; i++) {
          const col = i % width, row = Math.floor(i / width)
          const inside = col >= x && col < x + side && row >= y && row < y + side
          for (let c = 0; c < 4; c++) {
            const diff = Math.abs(rgba[i * 4 + c] - 110)
            assert.ok(diff <= (inside && mode === 'fast' ? 12 : 0))
          }
        }
      }
    }
  }
})

test('quality texture pass changes only the masked region and temporal stabilization dampens shimmer', () => {
  const width = 64, height = 48
  const mask = [{ type: 'rect', x: 20 / width, y: 16 / height, w: 24 / width, h: 16 / height }]
  const plan = createMask(width, height, mask, 'quality')
  const rgba = new Uint8Array(width * height * 4)
  const before = new Uint8Array(rgba)
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const i = (row * width + col) * 4
      rgba[i] = rgba[i + 1] = rgba[i + 2] = ((col * 37 + row * 61) % 256)
      rgba[i + 3] = 255
    }
  }
  before.set(rgba)
  inpaint(cv, rgba, width, height, plan, 'quality')
  for (let i = 0; i < width * height; i++) {
    const col = i % width, row = Math.floor(i / width)
    if (col >= 20 && col < 44 && row >= 16 && row < 32) continue
    assert.equal(rgba[i * 4], before[i * 4])
    assert.equal(rgba[i * 4 + 1], before[i * 4 + 1])
    assert.equal(rgba[i * 4 + 2], before[i * 4 + 2])
  }

  const frameBytes = width * height * 4
  const frames = [0, 1, 2].map(frame => {
    const copy = new Uint8Array(rgba)
    if (frame !== 1) {
      for (let row = 16; row < 32; row++) {
        for (let col = 20; col < 44; col++) {
          const i = (row * width + col) * 4
          copy[i] = 80 + frame * 60
        }
      }
    }
    return copy
  })
  const frameIndex = (20 * 4 + 16 * width * 4)
  frames[0][frameIndex] = frames[2][frameIndex] = 100
  frames[1][frameIndex] = 200
  frames[1][0] = 42
  stabilizeMaskFrames(frames, width, height, plan)
  assert.equal(frames[1][frameIndex], 178)
  assert.equal(frames[1][0], 42)
  assert.equal(frames[1].length, frameBytes)
})

test('stabilizeMaskFrames is symmetric across 4 frames and supports boundary snapshots', () => {
  const width = 10, height = 10
  const plan = createMask(width, height, [{ type: 'rect', x: 0.4, y: 0.4, w: 0.2, h: 0.2 }], 'quality')
  const frames = [0, 100, 0, 100].map(v => new Uint8Array(width * height * 4).fill(v))
  const idx = (4 * width + 4) * 4
  stabilizeMaskFrames(frames, width, height, plan, 0.5)
  assert.deepEqual(frames.map(f => f[idx]), [0, 50, 50, 100])
})

test('JPEG pre-validation catches oversized headers after 0xFF fill bytes and rejects HEIF brands', async () => {
  const paddedJpeg = new Uint8Array([
    0xff, 0xd8, 0xff, 0xff, 0xc0, 0x00, 0x11, 0x08,
    0x7f, 0xff, 0x7f, 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ])
  await assert.rejects(validateFile(new File([paddedJpeg], 'padded.jpg'), 'image'), /smaller/)
  const heix = new Uint8Array(24)
  heix.set([0, 0, 0, 24, ...Buffer.from('ftypheix')])
  await assert.rejects(validateFile(new File([heix], 'photo.mp4'), 'video'), /damaged/)
})

test('quality mode preserves smooth gradients at mask borders without harsh edge seams', () => {
  const w = 160, h = 120
  const plan = createMask(w, h, [{ type: 'rect', x: 0.3, y: 0.3, w: 0.4, h: 0.4 }], 'quality')
  const gt = new Uint8Array(w * h * 4)
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
    const i = (r * w + c) * 4
    gt[i] = Math.round(r * 255 / h)
    gt[i + 1] = Math.round(c * 255 / w)
    gt[i + 2] = 120
    gt[i + 3] = 255
  }
  const stamped = gt.slice()
  for (let py = 0; py < plan.height; py++) for (let px = 0; px < plan.width; px++) {
    if (!plan.pixels[py * plan.width + px]) continue
    const i = ((plan.y + py) * w + (plan.x + px)) * 4
    stamped[i] = stamped[i + 1] = stamped[i + 2] = 255
  }
  const fast = stamped.slice(), quality = stamped.slice()
  inpaint(cv, fast, w, h, plan, 'fast')
  inpaint(cv, quality, w, h, plan, 'quality')
  const mae = (arr, borderOnly) => {
    let err = 0, n = 0
    for (let py = 0; py < plan.height; py++) for (let px = 0; px < plan.width; px++) {
      if (!plan.pixels[py * plan.width + px]) continue
      if (borderOnly) {
        const edge = plan.pixels[(py - 3) * plan.width + px] === 0 || plan.pixels[(py + 3) * plan.width + px] === 0 ||
          plan.pixels[py * plan.width + px - 3] === 0 || plan.pixels[py * plan.width + px + 3] === 0
        if (!edge) continue
      }
      const i = ((plan.y + py) * w + (plan.x + px)) * 4
      err += Math.abs(arr[i] - gt[i]) + Math.abs(arr[i + 1] - gt[i + 1]) + Math.abs(arr[i + 2] - gt[i + 2])
      n += 3
    }
    return err / n
  }
  assert.ok(mae(quality, true) <= mae(fast, true), `Expected quality border MAE (${mae(quality, true).toFixed(2)}) <= fast (${mae(fast, true).toFixed(2)})`)
  assert.ok(mae(quality, false) <= mae(fast, false), `Expected quality total MAE (${mae(quality, false).toFixed(2)}) <= fast (${mae(fast, false).toFixed(2)})`)
})

test('quality mode keeps every unselected byte intact in a cropped image with a nonzero origin', () => {
  const plan = createMask(160, 160, [{type:'rect', x:40/160, y:36/160, w:0.1, h:0.1}])
  const {width, height, pixels} = plan
  const rgba = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < pixels.length; i++) {
    rgba.set([i % 249, (i * 17) % 253, (i * 31) % 199, 255], 4 * i)
  }
  const before = rgba.slice()
  inpaint(cv, rgba, width, height, plan, 'quality')
  const changed = pixels.reduce((n, mask, i) =>
    n + (!mask && rgba.subarray(4 * i, 4 * i + 4).some((v, c) => v !== before[4 * i + c]) ? 1 : 0), 0)
  assert.equal(changed, 0)
  assert.notDeepEqual(rgba, before)
})
