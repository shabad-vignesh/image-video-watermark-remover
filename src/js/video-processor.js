import { runWorker } from './run-worker.js'

export function probeVideo(file, options) {
  return runWorker('video', { action: 'probe', file }, options)
}

export function processVideo({ file, width, height, duration, fps, mask, mode, maskOptions = {}, signal, onProgress }) {
  return runWorker('video', { action: 'edit', file, width, height, duration, fps, mask, mode, maskOptions }, { signal, onProgress })
}

export function enhanceVideo({ file, targetWidth, targetHeight, mode = 'smart', bitrateKbps, denoise = false, sharpen = false, deblock = false, signal, onProgress }) {
  return runWorker('video', { action: 'enhance', file, targetWidth, targetHeight, mode, bitrateKbps, denoise, sharpen, deblock }, { signal, onProgress })
}
