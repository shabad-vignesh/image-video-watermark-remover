import { runWorker } from './run-worker.js'

export function processImage({
  source, width, height, mask, format = 'image/png', quality = 0.95, mode = 'quality', signal, onProgress,
}) {
  return runWorker('image', { source, width, height, mask, format, quality, mode }, { signal, onProgress })
}
