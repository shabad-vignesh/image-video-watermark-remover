// Local OpenCV.js + typed-array image enhancement and upscaling engine.
// Supports:
// - Fast Mode: Bicubic interpolation (cv.INTER_CUBIC)
// - Smart Mode: Lanczos-4 interpolation (cv.INTER_LANCZOS4) + optional subtle
//   compression deblocking, edge-preserving denoise, and luma-only adaptive sharpening
// - AI Ultra Mode: honestly falls back to Lanczos-4 + multi-pass edge-preserving
//   enhancement when no local ONNX / Real-ESRGAN model is bundled on device.

const clampByte = v => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v))

// Subtle 8×8 macroblock-boundary smoothing targeting JPEG/H.264 compression blocks
// while preserving genuine textured edges (skips boundaries with high jump > 22).
export function deblockLuma(rgba, width, height, strength = 0.35) {
  if (width < 16 || height < 16) return
  const out = new Uint8Array(rgba)
  for (let y = 0; y < height; y++) {
    for (let x = 8; x < width - 1; x += 8) {
      const iL = (y * width + x - 1) * 4
      const iR = (y * width + x) * 4
      const diffY = Math.abs(
        (0.299 * rgba[iR] + 0.587 * rgba[iR + 1] + 0.114 * rgba[iR + 2]) -
        (0.299 * rgba[iL] + 0.587 * rgba[iL + 1] + 0.114 * rgba[iL + 2])
      )
      if (diffY < 1.5 || diffY > 22) continue
      const w = strength * (1 - diffY / 26)
      for (let c = 0; c < 3; c++) {
        const avg = (rgba[iL + c] + rgba[iR + c]) * 0.5
        out[iL + c] = clampByte(rgba[iL + c] * (1 - w) + avg * w)
        out[iR + c] = clampByte(rgba[iR + c] * (1 - w) + avg * w)
      }
    }
  }
  for (let y = 8; y < height - 1; y += 8) {
    for (let x = 0; x < width; x++) {
      const iT = ((y - 1) * width + x) * 4
      const iB = (y * width + x) * 4
      const diffY = Math.abs(
        (0.299 * rgba[iB] + 0.587 * rgba[iB + 1] + 0.114 * rgba[iB + 2]) -
        (0.299 * rgba[iT] + 0.587 * rgba[iT + 1] + 0.114 * rgba[iT + 2])
      )
      if (diffY < 1.5 || diffY > 22) continue
      const w = strength * (1 - diffY / 26)
      for (let c = 0; c < 3; c++) {
        const avg = (rgba[iT + c] + rgba[iB + c]) * 0.5
        out[iT + c] = clampByte(rgba[iT + c] * (1 - w) + avg * w)
        out[iB + c] = clampByte(rgba[iB + c] * (1 - w) + avg * w)
      }
    }
  }
  rgba.set(out)
}

// Luma-only adaptive unsharp masking with strict halo clamping so natural colors,
// flat skies, and sensor noise remain untouched while edges gain clean micro-detail.
export function adaptiveSharpen(cv, rgba, width, height, amount = 0.42, maxDelta = 16) {
  const mats = []
  try {
    const src = new cv.Mat(height, width, cv.CV_8UC4)
    const rgb = new cv.Mat()
    const ycrcb = new cv.Mat()
    const channels = new cv.MatVector()
    const blurredY = new cv.Mat()
    mats.push(src, rgb, ycrcb, channels, blurredY)

    src.data.set(rgba)
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB)
    cv.cvtColor(rgb, ycrcb, cv.COLOR_RGB2YCrCb)
    cv.split(ycrcb, channels)
    const yCh = channels.get(0)
    mats.push(yCh)

    cv.GaussianBlur(yCh, blurredY, new cv.Size(5, 5), 1.1)
    const yData = yCh.data
    const bData = blurredY.data
    const len = width * height

    // Modulate sharpening by local contrast (skip ultra-flat noise regions).
    for (let i = 0; i < len; i++) {
      const detail = yData[i] - bData[i]
      const absD = Math.abs(detail)
      if (absD < 2.2) continue
      const edgeWeight = absD > 18 ? 1 : (absD - 2.2) / 15.8
      const delta = Math.max(-maxDelta, Math.min(maxDelta, detail * amount * edgeWeight))
      yData[i] = clampByte(yData[i] + delta)
    }

    channels.set(0, yCh)
    cv.merge(channels, ycrcb)
    cv.cvtColor(ycrcb, rgb, cv.COLOR_YCrCb2RGB)

    const outRgb = rgb.data
    for (let i = 0, p = 0, q = 0; i < len; i++, p += 4, q += 3) {
      rgba[p] = outRgb[q]
      rgba[p + 1] = outRgb[q + 1]
      rgba[p + 2] = outRgb[q + 2]
    }
  } finally {
    for (const m of mats) m.delete()
  }
}

// Lightweight edge-preserving bilateral denoise (RGB only, preserves alpha).
function bilateralDenoise(cv, rgba, width, height, sigmaColor = 18, sigmaSpace = 5) {
  const mats = []
  try {
    const src = new cv.Mat(height, width, cv.CV_8UC4)
    const rgb = new cv.Mat()
    const clean = new cv.Mat()
    mats.push(src, rgb, clean)

    src.data.set(rgba)
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB)
    cv.bilateralFilter(rgb, clean, 5, sigmaColor, sigmaSpace)

    const out = clean.data
    const len = width * height
    for (let i = 0, p = 0, q = 0; i < len; i++, p += 4, q += 3) {
      rgba[p] = out[q]
      rgba[p + 1] = out[q + 1]
      rgba[p + 2] = out[q + 2]
    }
  } finally {
    for (const m of mats) m.delete()
  }
}

// Upscale & enhance an RGBA frame using OpenCV.js. Returns a new Uint8Array
// of size dstW * dstH * 4 (or the modified buffer if dimensions are unchanged).
export function enhanceAndScale(cv, rgba, srcW, srcH, dstW, dstH, {
  mode = 'smart',
  denoise = false,
  sharpen = false,
  deblock = false,
} = {}) {
  const work = new Uint8Array(rgba)
  // Step 1: Remove compression blocks and noise BEFORE upscaling so artifacts
  // are never magnified.
  if (deblock) deblockLuma(work, srcW, srcH, mode === 'fast' ? 0.25 : 0.38)
  if (denoise) bilateralDenoise(cv, work, srcW, srcH, mode === 'ai-ultra' ? 22 : 16, 5)

  let out = work
  if (dstW !== srcW || dstH !== srcH) {
    const mats = []
    try {
      const src = new cv.Mat(srcH, srcW, cv.CV_8UC4)
      const dst = new cv.Mat()
      mats.push(src, dst)
      src.data.set(work)
      const interp = mode === 'fast' ? cv.INTER_CUBIC : cv.INTER_LANCZOS4
      cv.resize(src, dst, new cv.Size(dstW, dstH), 0, 0, interp)
      out = new Uint8Array(dst.data)
    } finally {
      for (const m of mats) m.delete()
    }
  }

  // Step 2: Subtle luma-only adaptive sharpening AFTER scaling to preserve crispness.
  if (sharpen) {
    const amount = mode === 'ai-ultra' ? 0.50 : mode === 'smart' ? 0.38 : 0.28
    adaptiveSharpen(cv, out, dstW, dstH, amount, 16)
  }
  return out
}
