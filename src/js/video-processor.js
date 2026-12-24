import { runWorker } from './run-worker.js'

export function probeVideo(file, options) {
  return runWorker('video', { action: 'probe', file }, options)
}

export function processVideo({ file, width, height, duration, fps, mask, mode, signal, onProgress }) {
  return runWorker('video', { action: 'edit', file, width, height, duration, fps, mask, mode }, { signal, onProgress })
}
