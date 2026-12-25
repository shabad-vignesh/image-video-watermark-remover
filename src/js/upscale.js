// Resolution calculation, bitrate estimation, capability detection, and
// memory warnings for post-removal image and video upscaling.

export const IMAGE_MAX_SIDE = 8192
export const IMAGE_MAX_PIXELS = 36_000_000
export const VIDEO_MAX_LONG_SIDE = 4096

const even = n => Math.max(2, Math.round(n / 2) * 2)

export const VIDEO_PRESETS = [
  { id: 'original', label: 'Original resolution', shortSide: null },
  { id: '720p', label: '720p HD', shortSide: 720 },
  { id: '1080p', label: '1080p Full HD', shortSide: 1080 },
  { id: '1440p', label: '1440p QHD', shortSide: 1440 },
  { id: '2160p', label: '2160p 4K Ultra HD', shortSide: 2160 },
]

export const IMAGE_PRESETS = [
  { id: 'original', label: 'Original resolution', scale: 1 },
  { id: '1.5x', label: '1.5× upscale', scale: 1.5 },
  { id: '2x', label: '2× upscale', scale: 2 },
  { id: '3x', label: '3× upscale', scale: 3 },
  { id: '4x', label: '4× upscale', scale: 4 },
  { id: 'custom', label: 'Custom resolution', scale: null },
]

export function recommendedVideoPreset(width, height) {
  const short = Math.min(width, height)
  // Recommend 1080p for standard 720p uploads (landscape or portrait).
  if (short >= 700 && short <= 740) return '1080p'
  return 'original'
}

// Compute aspect-ratio-preserving video target dimensions from shorter side.
// Example: portrait 720×1280 → 1080×1920, 1440×2560, 2160×3840.
// Landscape 1280×720 → 1920×1080, 2560×1440, 3840×2160.
export function videoTargetDimensions(width, height, preset = 'original') {
  const found = VIDEO_PRESETS.find(p => p.id === preset)
  if (!found || !found.shortSide || !width || !height) {
    return { width, height, scale: 1, preset: 'original', capped: false }
  }
  const short = Math.min(width, height)
  const scale = found.shortSide / short
  let w = even(width * scale)
  let h = even(height * scale)
  let capped = false
  if (Math.max(w, h) > VIDEO_MAX_LONG_SIDE) {
    const capScale = VIDEO_MAX_LONG_SIDE / Math.max(w, h)
    w = even(w * capScale)
    h = even(h * capScale)
    capped = true
  }
  return {
    width: w,
    height: h,
    scale: Number((Math.min(w, h) / short).toFixed(2)),
    preset: found.id,
    capped,
  }
}

export function imageTargetDimensions(width, height, preset = 'original', custom = null) {
  if (!width || !height) return { width, height, scale: 1, preset: 'original', capped: false }
  let w = width
  let h = height
  if (preset === 'custom' && custom) {
    const cw = Math.round(Number(custom.width))
    const ch = Math.round(Number(custom.height))
    if (Number.isFinite(cw) && cw >= 1) w = cw
    if (Number.isFinite(ch) && ch >= 1) h = ch
    if (custom.lockAspect !== false && Number.isFinite(cw) && cw >= 1 && !custom.editedHeight) {
      h = Math.max(1, Math.round((cw / width) * height))
    } else if (custom.lockAspect !== false && Number.isFinite(ch) && ch >= 1 && custom.editedHeight) {
      w = Math.max(1, Math.round((ch / height) * width))
    }
  } else {
    const found = IMAGE_PRESETS.find(p => p.id === preset)
    if (found?.scale && found.scale !== 1) {
      w = Math.max(1, Math.round(width * found.scale))
      h = Math.max(1, Math.round(height * found.scale))
    }
  }
  let capped = false
  if (Math.max(w, h) > IMAGE_MAX_SIDE) {
    const s = IMAGE_MAX_SIDE / Math.max(w, h)
    w = Math.max(1, Math.floor(w * s))
    h = Math.max(1, Math.floor(h * s))
    capped = true
  }
  if (w * h > IMAGE_MAX_PIXELS) {
    const s = Math.sqrt(IMAGE_MAX_PIXELS / (w * h))
    w = Math.max(1, Math.floor(w * s))
    h = Math.max(1, Math.floor(h * s))
    capped = true
  }
  return {
    width: w,
    height: h,
    scale: Number((Math.sqrt((w * h) / (width * height))).toFixed(2)),
    preset,
    capped,
  }
}

export function recommendBitrateKbps(width, height, fps = 30) {
  const pixels = width * height
  const fpsFactor = fps > 45 ? 1.35 : fps > 28 ? 1.0 : 0.85
  let base
  if (pixels >= 3840 * 2160 * 0.85) base = 28000
  else if (pixels >= 2560 * 1440 * 0.85) base = 16000
  else if (pixels >= 1920 * 1080 * 0.85) base = 8500
  else if (pixels >= 1280 * 720 * 0.85) base = 4500
  else base = 2500
  return Math.round((base * fpsFactor) / 500) * 500
}

export function estimateOutputBytes({ width, height, duration = 0, bitrateKbps = 8000, format = 'image/png', quality = 0.95, isVideo = false, sharpen = false, denoise = false }) {
  if (isVideo) {
    const audioKbps = 128
    return Math.round(((bitrateKbps + audioKbps) * 1000 / 8) * Math.max(0.1, duration))
  }
  const pixels = Math.max(1, width * height)
  const detailFactor = (sharpen ? 1.15 : 1.0) * (denoise ? 0.86 : 1.0)
  if (format === 'image/png') return Math.round(pixels * 1.85 * detailFactor)
  if (format === 'image/webp') return Math.round(pixels * (0.08 + quality * 0.28) * detailFactor)
  return Math.round(pixels * (0.10 + quality * 0.42) * detailFactor)
}

export function formatBitrate(kbps) {
  if (!Number.isFinite(kbps) || kbps <= 0) return ''
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${Math.round(kbps)} kbps`
}

export function upscaleMemoryWarning(width, height, isVideo = false) {
  const pixels = width * height
  const memGB = globalThis.navigator?.deviceMemory || 4
  if (isVideo) {
    if (pixels >= 3840 * 2160 * 0.85 && memGB <= 4) {
      return '4K video upscaling uses significant memory and CPU time in the browser. Close other tabs or consider 1080p/1440p.'
    }
    if (pixels >= 2560 * 1440 * 0.85 && memGB <= 2) {
      return '1440p/4K video export may strain low-memory devices. Keep the tab open and close other tabs.'
    }
    if (pixels >= 3840 * 2160 * 0.85) {
      return '4K video export runs locally in WebAssembly and may take longer on large clips.'
    }
  } else {
    if (pixels > 20_000_000 && memGB <= 4) {
      return 'Large image upscaling (>20 MP) may strain browser memory. Close other tabs if export slows down.'
    }
  }
  return ''
}

export async function detectUpscaleCapabilities() {
  let webgpu = false
  try {
    if (typeof navigator !== 'undefined' && navigator.gpu?.requestAdapter) {
      const adapter = await navigator.gpu.requestAdapter()
      webgpu = !!adapter
    }
  } catch {
    webgpu = false
  }
  return {
    webgpu,
    aiModelLoaded: false,
    // Honest disclosure: no bundled multi-tens-of-MB Real-ESRGAN ONNX weights are shipped.
    aiNotice: webgpu
      ? 'WebGPU detected, but no local Real-ESRGAN/ONNX model is bundled. AI Ultra Mode uses OpenCV Lanczos4 + adaptive edge-preserving enhancement (conventional, not AI super-resolution).'
      : 'No WebGPU / local Real-ESRGAN model available. AI Ultra Mode falls back to OpenCV Lanczos4 + adaptive edge-preserving enhancement (conventional, not AI super-resolution).',
  }
}

export function needsEnhancement({ srcWidth, srcHeight, dstWidth, dstHeight, denoise, sharpen, deblock }) {
  return dstWidth !== srcWidth || dstHeight !== srcHeight || !!denoise || !!sharpen || !!deblock
}
