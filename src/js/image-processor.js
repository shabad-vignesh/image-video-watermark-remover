import { runWorker } from './run-worker.js'

export function processImage({
  source, width, height, mask, format = 'image/png', quality = 0.95, mode = 'smart', maskOptions = {}, signal, onProgress,
}) {
  return runWorker('image', { action: 'edit', source, width, height, mask, format, quality, mode, maskOptions }, { signal, onProgress })
}

export function enhanceImage({
  source, width, height, targetWidth, targetHeight, format = 'image/png', quality = 0.95, mode = 'smart', denoise = false, sharpen = false, deblock = false, signal, onProgress,
}) {
  return runWorker('image', { action: 'enhance', source, width, height, targetWidth, targetHeight, format, quality, mode, denoise, sharpen, deblock }, { signal, onProgress })
}
