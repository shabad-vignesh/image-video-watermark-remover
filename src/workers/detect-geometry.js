// Shared resolution-independent geometry helpers for corner ROI & aspect ratios.

const clamp = (v, min, max) => Math.max(min, Math.min(max, v))

export function cornerROI(width, height, corner) {
  const short = Math.min(width, height)
  const w = clamp(Math.max(Math.round(short * 0.38), Math.round(width * 0.29)), Math.round(width * 0.20), Math.round(width * 0.44))
  const h = clamp(Math.round(short * 0.26), Math.round(height * 0.16), Math.round(height * 0.36))
  const x = corner.endsWith('left') ? 0 : width - w
  const y = corner.startsWith('top') ? 0 : height - h
  return { corner, x, y, width: w, height: h }
}

export function aspectRatioLabel(width, height) {
  if (!width || !height) return ''
  const gcd = (a, b) => (b ? gcd(b, a % b) : a)
  const d = gcd(width, height)
  const rw = width / d
  const rh = height / d
  if (rw <= 32 && rh <= 32) return `${rw}:${rh}`
  const ratio = width / height
  const common = [
    [16, 9], [9, 16], [4, 3], [3, 4], [3, 2], [2, 3],
    [1, 1], [4, 5], [5, 4], [21, 9], [9, 21],
  ]
  for (const [cw, ch] of common) {
    if (Math.abs(ratio - cw / ch) / (cw / ch) < 0.03) return `${cw}:${ch}`
  }
  return `${ratio.toFixed(2)}:1`
}
