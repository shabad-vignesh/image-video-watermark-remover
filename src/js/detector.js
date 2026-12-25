import { runWorker } from './run-worker.js'

export function analysisSize(width, height, maxSide = 1280) {
  const scale = Math.min(1, maxSide / Math.max(width, height))
  return {
    width: Math.max(32, Math.round(width * scale)),
    height: Math.max(32, Math.round(height * scale)),
  }
}

export function detectMediaLogo({ frames, width, height, kind = 'image', sensitivity = 0.55, expansion = 1, smoothing = 1, signal, onProgress }) {
  return runWorker('detect', { action: 'detect', frames, width, height, kind, sensitivity, expansion, smoothing }, { signal, onProgress })
}

export function segmentMediaRegion({ frames, width, height, box, sensitivity = 0.55, expansion = 1, smoothing = 1, signal, onProgress }) {
  return runWorker('detect', { action: 'segment', frames, width, height, box, sensitivity, expansion, smoothing }, { signal, onProgress })
}
