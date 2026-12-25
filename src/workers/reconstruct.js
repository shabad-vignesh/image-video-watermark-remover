// Content-aware background reconstruction primitives for ClearFrame AI.
// All algorithms run locally in the browser using OpenCV.js and typed arrays:
// - Scene complexity & sensor-grain analysis around the free-form mask
// - Reverse alpha-blending recovery for uniform semi-transparent neutral marks
// - Criminisi priority-ordered exemplar patch synthesis (isophote + confidence)
// - Discrete Poisson blending (SOR solver with Dirichlet boundary conditions)
// - Deterministic noise/grain matching (prevents plastic fills on low-light scenes)
// - Dense optical-flow (Farneback) motion-aware video background recovery

const clampByte = v => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v))

// Smoothly interpolate unmasked surrounding pixels into the mask (harmonic /
// Laplace fill) to estimate the local underlying background color for
// semi-transparent mark detection and reverse alpha-blending.
function estimateHarmonicBackground(rgba, frameW, frameH, plan, iterations = 36) {
  const { width: w, height: h, pixels } = plan
  const cropped = frameW === w && frameH === h
  const ox = cropped ? 0 : plan.x
  const oy = cropped ? 0 : plan.y
  const len = w * h
  const br = new Float32Array(len)
  const bg = new Float32Array(len)
  const bb = new Float32Array(len)
  const maskIdx = []
  let ringR = 0, ringG = 0, ringB = 0, ringCnt = 0

  for (let py = 0; py < h; py++) {
    const rOff = py * w
    const sOff = ((oy + py) * frameW + ox) * 4
    for (let px = 0; px < w; px++) {
      const i = rOff + px
      const s = sOff + px * 4
      if (pixels[i]) {
        maskIdx.push(i)
      } else {
        br[i] = rgba[s]; bg[i] = rgba[s + 1]; bb[i] = rgba[s + 2]
        ringR += rgba[s]; ringG += rgba[s + 1]; ringB += rgba[s + 2]; ringCnt++
      }
    }
  }
  if (!ringCnt || !maskIdx.length) return null
  const mr = ringR / ringCnt, mg = ringG / ringCnt, mb = ringB / ringCnt
  for (let k = 0; k < maskIdx.length; k++) {
    const i = maskIdx[k]
    br[i] = mr; bg[i] = mg; bb[i] = mb
  }
  for (let it = 0; it < iterations; it++) {
    for (let k = 0; k < maskIdx.length; k++) {
      const i = maskIdx[k]
      const px = i % w
      const py = (i - px) / w
      let sr = 0, sg = 0, sb = 0, n = 0
      if (px > 0) { sr += br[i - 1]; sg += bg[i - 1]; sb += bb[i - 1]; n++ }
      if (px + 1 < w) { sr += br[i + 1]; sg += bg[i + 1]; sb += bb[i + 1]; n++ }
      if (py > 0) { sr += br[i - w]; sg += bg[i - w]; sb += bb[i - w]; n++ }
      if (py + 1 < h) { sr += br[i + w]; sg += bg[i + w]; sb += bb[i + w]; n++ }
      if (n) { br[i] = sr / n; bg[i] = sg / n; bb[i] = sb / n }
    }
  }
  return { br, bg, bb }
}

// Calibrate a constant automated export-overlay opacity (alpha) across multiple
// video frames. Because video pipelines composite the same fixed corner mark
// onto every rendered frame — F_t(p) = alpha*M + (1-alpha)*B_t(p) — estimating
// alpha from the temporal median across frames produces flicker-free, rock-solid
// recovery even when individual frames pass over mixed dark/bright objects.
export function calibrateOverlayAlpha(frames, frameW, frameH, plan) {
  if (!Array.isArray(frames) || frames.length < 2) return null
  const { width: w, height: h, pixels } = plan
  const dist = computeMaskDistance(pixels, w, h)
  let maxDist = 0
  for (let i = 0; i < pixels.length; i++) if (pixels[i] && dist[i] > maxDist) maxDist = dist[i]
  if (maxDist < 3) return null

  const minCore = Math.min(4.0, maxDist * 0.45)
  const samples = []
  let brightVotes = 0, darkVotes = 0
  const step = Math.max(1, Math.floor(frames.length / 8))

  for (let fi = 0; fi < frames.length; fi += step) {
    const rgba = frames[fi]
    if (!rgba) continue
    const bg = estimateHarmonicBackground(rgba, frameW, frameH, plan, 24)
    if (!bg) continue
    let inR = 0, inG = 0, inB = 0, bgR = 0, bgG = 0, bgB = 0, n = 0
    for (let py = 0; py < h; py++) {
      const rOff = py * w
      const sOff = ((plan.y + py) * frameW + plan.x) * 4
      for (let px = 0; px < w; px++) {
        const i = rOff + px
        if (!pixels[i] || dist[i] < minCore) continue
        const s = sOff + px * 4
        inR += rgba[s]; inG += rgba[s + 1]; inB += rgba[s + 2]
        bgR += bg.br[i]; bgG += bg.bg[i]; bgB += bg.bb[i]
        n++
      }
    }
    if (n < 16) continue
    inR /= n; inG /= n; inB /= n
    bgR /= n; bgG /= n; bgB /= n
    const inL = 0.299 * inR + 0.587 * inG + 0.114 * inB
    const bgL = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB
    const diff = inL - bgL
    if (Math.abs(diff) < 12) continue
    const isBright = diff > 0
    const denomL = isBright ? 255 - bgL : bgL
    if (denomL < 24) continue
    const chAs = []
    for (const [iv, bv] of [[inR, bgR], [inG, bgG], [inB, bgB]]) {
      const d = isBright ? 255 - bv : bv
      if (d >= 20) chAs.push((isBright ? iv - bv : bv - iv) / d)
    }
    if (chAs.length >= 2 && (Math.max(...chAs) - Math.min(...chAs) > 0.16)) continue
    const aMed = (isBright ? inL - bgL : bgL - inL) / denomL
    if (aMed < 0.08 || aMed > 0.90) continue
    samples.push(aMed)
    if (isBright) brightVotes++
    else darkVotes++
  }

  if (samples.length < 2) return null
  if (brightVotes > 0 && darkVotes > 0) return null
  samples.sort((a, b) => a - b)
  const median = samples[samples.length >> 1]
  // Require tight frame-to-frame agreement (IQR <= 0.18) confirming a fixed overlay.
  const iqr = samples[Math.floor(samples.length * 0.75)] - samples[Math.floor(samples.length * 0.25)]
  if (iqr > 0.18) return null
  return { alpha: Number(median.toFixed(3)), isBright: brightVotes > darkVotes, framesUsed: samples.length }
}

// Recover real underlying background pixels from a uniform semi-transparent
// neutral watermark (such as the visible translucent white Gemini four-pointed
// star) via inverse alpha compositing: I = (C - a*M) / (1 - a).
// Returns { applied: false } safely for opaque marks, colored marks, or clipped
// regions so exemplar patch synthesis handles them instead.
export function recoverSemiTransparentMark(rgba, frameW, frameH, plan, calibrated = null) {
  const { width: w, height: h, pixels } = plan
  const cropped = frameW === w && frameH === h
  const ox = cropped ? 0 : plan.x
  const oy = cropped ? 0 : plan.y

  const dist = computeMaskDistance(pixels, w, h)
  const coreIdx = []
  let maxDist = 0
  for (let i = 0; i < pixels.length; i++) {
    if (!pixels[i]) continue
    if (dist[i] > maxDist) maxDist = dist[i]
    if (dist[i] >= 2.0) coreIdx.push(i)
  }
  // Too small / thin for reliable core opacity estimation.
  if (coreIdx.length < 36 || maxDist < 3) return { applied: false, reason: 'too-small' }

  const bg = estimateHarmonicBackground(rgba, frameW, frameH, plan, 32)
  if (!bg) return { applied: false, reason: 'no-bg' }

  // Compare core interior vs harmonic background mean.
  let inR = 0, inG = 0, inB = 0, bgR = 0, bgG = 0, bgB = 0
  let hiClip = 0, loClip = 0
  for (let k = 0; k < coreIdx.length; k++) {
    const i = coreIdx[k]
    const px = i % w
    const py = (i - px) / w
    const s = ((oy + py) * frameW + (ox + px)) * 4
    const r = rgba[s], g = rgba[s + 1], b = rgba[s + 2]
    inR += r; inG += g; inB += b
    bgR += bg.br[i]; bgG += bg.bg[i]; bgB += bg.bb[i]
    if (r >= 253 && g >= 253 && b >= 253) hiClip++
    if (r <= 2 && g <= 2 && b <= 2) loClip++
  }
  const n = coreIdx.length
  inR /= n; inG /= n; inB /= n
  bgR /= n; bgG /= n; bgB /= n

  const inL = 0.299 * inR + 0.587 * inG + 0.114 * inB
  const bgL = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB
  const diff = inL - bgL
  if (Math.abs(diff) < 16) return { applied: false, reason: 'low-contrast' }

  const hasCal = calibrated && Number.isFinite(calibrated.alpha) && calibrated.alpha >= 0.08 && calibrated.alpha <= 0.92
  const isBright = hasCal ? !!calibrated.isBright : diff > 0
  const M = isBright ? 255 : 0
  // Reject clipped opaque marks where original background bits are destroyed.
  if (isBright ? hiClip / n > 0.22 : loClip / n > 0.22) {
    return { applied: false, reason: 'clipped' }
  }

  let alpha
  if (hasCal) {
    // Use clip-wide calibrated overlay opacity for flicker-free video frames.
    alpha = calibrated.alpha
  } else {
    // Estimate per-channel opacity from core pixels; a neutral white/black
    // watermark must produce closely matching alpha across R, G, and B.
    const denomR = isBright ? 255 - bgR : bgR
    const denomG = isBright ? 255 - bgG : bgG
    const denomB = isBright ? 255 - bgB : bgB
    if (Math.min(denomR, denomG, denomB) < 28) return { applied: false, reason: 'no-headroom' }

    const aR = (isBright ? inR - bgR : bgR - inR) / denomR
    const aG = (isBright ? inG - bgG : bgG - inG) / denomG
    const aB = (isBright ? inB - bgB : bgB - inB) / denomB
    const aSpread = Math.max(aR, aG, aB) - Math.min(aR, aG, aB)
    if (aSpread > 0.14) return { applied: false, reason: 'colored-mark' }

    // Robust median alpha over well-interior core pixels (avoiding antialiased rim).
    const coreAs = []
    const minCoreDist = Math.min(4.0, maxDist * 0.45)
    for (let k = 0; k < coreIdx.length; k++) {
      const i = coreIdx[k]
      if (dist[i] < minCoreDist) continue
      const px = i % w
      const py = (i - px) / w
      const s = ((oy + py) * frameW + (ox + px)) * 4
      const cL = 0.299 * rgba[s] + 0.587 * rgba[s + 1] + 0.114 * rgba[s + 2]
      const bL = 0.299 * bg.br[i] + 0.587 * bg.bg[i] + 0.114 * bg.bb[i]
      const den = isBright ? 255 - bL : bL
      if (den < 24) continue
      coreAs.push((isBright ? cL - bL : bL - cL) / den)
    }
    if (coreAs.length < 16) return { applied: false, reason: 'thin-core' }
    coreAs.sort((a, b) => a - b)
    alpha = coreAs[coreAs.length >> 1]
    // Only invert safely when remaining signal (1 - alpha) preserves real detail.
    if (alpha < 0.08 || alpha > 0.92) return { applied: false, reason: 'alpha-out-of-range' }

    // Check uniformity: the inner core should have consistent opacity, not a
    // multi-toned logo or solid object with bright/dark regions.
    const q25 = coreAs[coreAs.length >> 2]
    const q75 = coreAs[(coreAs.length * 3) >> 2]
    if (q75 - q25 > 0.26) return { applied: false, reason: 'non-uniform' }
  }

  // Compute surrounding ring luminance variance to validate recovered texture.
  let outSum = 0, outSq = 0, outCnt = 0
  for (let py = 0; py < h; py++) {
    const rOff = py * w
    const sOff = ((oy + py) * frameW + ox) * 4
    for (let px = 0; px < w; px++) {
      if (pixels[rOff + px]) continue
      const s = sOff + px * 4
      const l = 0.299 * rgba[s] + 0.587 * rgba[s + 1] + 0.114 * rgba[s + 2]
      outSum += l; outSq += l * l; outCnt++
    }
  }
  const outMean = outCnt ? outSum / outCnt : bgL
  const outStd = outCnt ? Math.sqrt(Math.max(0, outSq / outCnt - outMean * outMean)) : 12

  // Recover into a scratch buffer first so we can verify quality and abort
  // cleanly with zero mutation if the result looks implausible.
  const recovered = new Uint8Array(w * h * 3)
  const isRecovered = new Uint8Array(w * h)
  let recSum = 0, recSq = 0, recCnt = 0
  let oobCount = 0

  for (let py = 0; py < h; py++) {
    const rOff = py * w
    const sOff = ((oy + py) * frameW + ox) * 4
    for (let px = 0; px < w; px++) {
      const i = rOff + px
      if (!pixels[i]) continue
      const s = sOff + px * 4
      const r = rgba[s], g = rgba[s + 1], b = rgba[s + 2]
      const cL = 0.299 * r + 0.587 * g + 0.114 * b
      const bL = 0.299 * bg.br[i] + 0.587 * bg.bg[i] + 0.114 * bg.bb[i]
      const den = isBright ? 255 - bL : bL

      // Guard the outer border rim / expansion ring: skip un-marked background
      // pixels and taper anti-aliased edge pixels smoothly so dark pebbles
      // never get inverted into a black outline halo.
      let aLoc = alpha
      if (dist[i] <= 2.8 && den >= 20) {
        const rawLoc = (isBright ? cL - bL : bL - cL) / den
        if (rawLoc <= Math.max(0.06, alpha * 0.28)) {
          continue
        }
        if (rawLoc < alpha * 0.85) {
          aLoc = Math.max(0, Math.min(alpha, rawLoc * 0.85))
        }
      }

      const inv = 1 / Math.max(0.08, 1 - aLoc)
      const nr = (r - aLoc * M) * inv
      const ng = (g - aLoc * M) * inv
      const nb = (b - aLoc * M) * inv
      // Track pixels driven sharply out of gamut (e.g. dark shadow/edge pixels
      // crushed to pitch black when alpha is over-estimated on mixed scenes).
      if (nr < -10 || nr > 265 || ng < -10 || ng > 265 || nb < -10 || nb > 265) oobCount++
      const cr = clampByte(nr), cg = clampByte(ng), cb = clampByte(nb)
      recovered[i * 3] = cr
      recovered[i * 3 + 1] = cg
      recovered[i * 3 + 2] = cb
      isRecovered[i] = 1
      const rl = 0.299 * cr + 0.587 * cg + 0.114 * cb
      recSum += rl; recSq += rl * rl; recCnt++
    }
  }

  // Abort cleanly whenever >3% of pixels crush out of gamut (prevents black
  // silhouette tips on mixed dark-object + bright-floor backgrounds).
  if (!recCnt || oobCount / recCnt > 0.03) return { applied: false, reason: 'oob' }
  const recMean = recSum / recCnt
  const recStd = Math.sqrt(Math.max(0, recSq / recCnt - recMean * recMean))
  // Reject if recovered interior luminance drifts far from surround or explodes with noise.
  if (Math.abs(recMean - outMean) > Math.max(22, outStd * 1.6)) {
    return { applied: false, reason: 'mean-drift' }
  }
  if (recStd > Math.max(38, outStd * 2.4)) {
    return { applied: false, reason: 'noise-explosion' }
  }

  // Write recovered RGB directly back into masked pixels only.
  for (let py = 0; py < h; py++) {
    const rOff = py * w
    const sOff = ((oy + py) * frameW + ox) * 4
    for (let px = 0; px < w; px++) {
      const i = rOff + px
      if (!isRecovered[i]) continue
      const s = sOff + px * 4
      rgba[s] = recovered[i * 3]
      rgba[s + 1] = recovered[i * 3 + 1]
      rgba[s + 2] = recovered[i * 3 + 2]
    }
  }

  // Gently soften any 1-px H.264/compression ringing contour right on the
  // outermost recovered border rim while leaving interior texture untouched.
  if (alpha < 0.65) {
    const rimSnap = new Uint8Array(w * h * 3)
    for (let py = 0; py < h; py++) {
      const rOff = py * w
      const sOff = ((oy + py) * frameW + ox) * 4
      for (let px = 0; px < w; px++) {
        const i = rOff + px
        const s = sOff + px * 4
        rimSnap[i * 3] = rgba[s]; rimSnap[i * 3 + 1] = rgba[s + 1]; rimSnap[i * 3 + 2] = rgba[s + 2]
      }
    }
    for (let py = 1; py < h - 1; py++) {
      const rOff = py * w
      const sOff = ((oy + py) * frameW + ox) * 4
      for (let px = 1; px < w - 1; px++) {
        const i = rOff + px
        if (!pixels[i] || dist[i] > 1.5) continue
        // Only heal pixels sitting right at the border where ringing occurs.
        let sr = 0, sg = 0, sb = 0, cnt = 0
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue
            const ni = (py + dy) * w + (px + dx)
            if (dist[ni] > 0 && dist[ni] <= 1.5) continue
            sr += rimSnap[ni * 3]; sg += rimSnap[ni * 3 + 1]; sb += rimSnap[ni * 3 + 2]; cnt++
          }
        }
        if (cnt >= 3) {
          const s = sOff + px * 4
          const ar = sr / cnt, ag = sg / cnt, ab = sb / cnt
          const curL = 0.299 * rimSnap[i * 3] + 0.587 * rimSnap[i * 3 + 1] + 0.114 * rimSnap[i * 3 + 2]
          const avgL = 0.299 * ar + 0.587 * ag + 0.114 * ab
          if (Math.abs(curL - avgL) > 10) {
            const blend = 0.62
            rgba[s] = clampByte(rimSnap[i * 3] * (1 - blend) + ar * blend)
            rgba[s + 1] = clampByte(rimSnap[i * 3 + 1] * (1 - blend) + ag * blend)
            rgba[s + 2] = clampByte(rimSnap[i * 3 + 2] * (1 - blend) + ab * blend)
          }
        }
      }
    }
  }

  // For high-opacity marks (alpha > 0.65), 8-bit rounding amplifies noise by 1/(1-alpha).
  // Gently calm only the strongest quantization spikes inside the recovered core
  // using a 3x3 median/blend while keeping real texture intact.
  if (alpha > 0.65) {
    const kStrength = Math.min(0.45, (alpha - 0.62) * 1.35)
    const snap = new Uint8Array(w * h * 3)
    for (let py = 0; py < h; py++) {
      const rOff = py * w
      const sOff = ((oy + py) * frameW + ox) * 4
      for (let px = 0; px < w; px++) {
        const i = rOff + px
        const s = sOff + px * 4
        snap[i * 3] = rgba[s]; snap[i * 3 + 1] = rgba[s + 1]; snap[i * 3 + 2] = rgba[s + 2]
      }
    }
    for (let py = 1; py < h - 1; py++) {
      const rOff = py * w
      const sOff = ((oy + py) * frameW + ox) * 4
      for (let px = 1; px < w - 1; px++) {
        const i = rOff + px
        if (!isRecovered[i] || dist[i] < 1.5) continue
        let sr = 0, sg = 0, sb = 0
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const ni = ((py + dy) * w + (px + dx)) * 3
            sr += snap[ni]; sg += snap[ni + 1]; sb += snap[ni + 2]
          }
        }
        const s = sOff + px * 4
        rgba[s] = clampByte(snap[i * 3] * (1 - kStrength) + (sr / 9) * kStrength)
        rgba[s + 1] = clampByte(snap[i * 3 + 1] * (1 - kStrength) + (sg / 9) * kStrength)
        rgba[s + 2] = clampByte(snap[i * 3 + 2] * (1 - kStrength) + (sb / 9) * kStrength)
      }
    }
  }

  return { applied: true, alpha: Number(alpha.toFixed(3)), isBright, recoveredPixels: recCnt }
}

// Deterministic fast hash noise in [-1, 1] so grain is repeatable & non-flickering.
function hashNoise(x, y, seed = 0) {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 2147483647)
  n = (n ^ (n >>> 13)) >>> 0
  n = Math.imul(n, 1274126177) >>> 0
  return ((n ^ (n >>> 16)) >>> 0) / 2147483647.5 - 1
}

// Compute city-block / Chamfer distance from every masked pixel to the nearest
// known (unmasked) pixel inside the ROI.
export function computeMaskDistance(pixels, w, h) {
  const INF = 1e6
  const dist = new Float32Array(w * h)
  for (let i = 0; i < w * h; i++) dist[i] = pixels[i] ? INF : 0
  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      let d = dist[row + x]
      if (!d) continue
      if (x > 0) d = Math.min(d, dist[row + x - 1] + 1)
      if (y > 0) d = Math.min(d, dist[row - w + x] + 1)
      if (x > 0 && y > 0) d = Math.min(d, dist[row - w + x - 1] + 1.414)
      if (x + 1 < w && y > 0) d = Math.min(d, dist[row - w + x + 1] + 1.414)
      dist[row + x] = d
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    const row = y * w
    for (let x = w - 1; x >= 0; x--) {
      let d = dist[row + x]
      if (!d) continue
      if (x + 1 < w) d = Math.min(d, dist[row + x + 1] + 1)
      if (y + 1 < h) d = Math.min(d, dist[row + w + x] + 1)
      if (x + 1 < w && y + 1 < h) d = Math.min(d, dist[row + w + x + 1] + 1.414)
      if (x > 0 && y + 1 < h) d = Math.min(d, dist[row + w + x - 1] + 1.414)
      dist[row + x] = d
    }
  }
  return dist
}

// Analyze unmasked surrounding pixels to select the best reconstruction strategy.
export function analyzeSurround(rgba, frameW, frameH, plan) {
  const { x, y, width: w, height: h, pixels } = plan
  const cropped = frameW === w && frameH === h
  const ox = cropped ? 0 : x
  const oy = cropped ? 0 : y

  let lumSum = 0, gradSum = 0, gradSq = 0, lapAbsSum = 0, gxSum = 0, gySum = 0, count = 0
  const luma = new Float32Array(w * h)
  for (let py = 0; py < h; py++) {
    const rOff = (oy + py) * frameW + ox
    const pOff = py * w
    for (let px = 0; px < w; px++) {
      const idx = (rOff + px) * 4
      luma[pOff + px] = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2]
    }
  }

  for (let py = 1; py < h - 1; py++) {
    const pOff = py * w
    for (let px = 1; px < w - 1; px++) {
      if (pixels[pOff + px]) continue
      if (pixels[pOff + px - 1] || pixels[pOff + px + 1] || pixels[pOff - w + px] || pixels[pOff + w + px]) continue
      const c = luma[pOff + px]
      const gx = luma[pOff + px + 1] - luma[pOff + px - 1]
      const gy = luma[pOff + w + px] - luma[pOff - w + px]
      const g = Math.hypot(gx, gy) * 0.5
      const lap = Math.abs(4 * c - luma[pOff + px - 1] - luma[pOff + px + 1] - luma[pOff - w + px] - luma[pOff + w + px])
      lumSum += c
      gradSum += g
      gradSq += g * g
      gxSum += Math.abs(gx)
      gySum += Math.abs(gy)
      lapAbsSum += lap
      count++
    }
  }

  if (!count) {
    return { kind: 'smooth', luminance: 128, gradMean: 0, gradStd: 0, noiseSigma: 0, anisotropy: 0 }
  }
  const luminance = lumSum / count
  const gradMean = gradSum / count
  const gradStd = Math.sqrt(Math.max(0, gradSq / count - gradMean * gradMean))
  // Immerkaer-style quick estimate of high-frequency grain/noise sigma.
  const noiseSigma = Math.min(18, (lapAbsSum / count) * 0.22)
  const anisotropy = (gxSum + gySum) > 0 ? Math.abs(gxSum - gySum) / (gxSum + gySum) : 0

  let kind = 'smooth'
  if (gradMean >= 14 && (anisotropy >= 0.18 || gradStd >= 11)) {
    kind = 'structured'
  } else if (gradMean >= 8 || gradStd >= 6.5 || noiseSigma >= 3.2) {
    kind = 'textured'
  } else if (gradMean >= 2.2) {
    kind = 'gradient'
  }

  return {
    kind,
    luminance: Number(luminance.toFixed(1)),
    gradMean: Number(gradMean.toFixed(2)),
    gradStd: Number(gradStd.toFixed(2)),
    noiseSigma: Number(noiseSigma.toFixed(2)),
    anisotropy: Number(anisotropy.toFixed(2)),
  }
}

// Criminisi priority-ordered multi-pixel exemplar patch synthesis.
// Scores fill-front pixels by Confidence(p) × Data(p) (isophote strength
// perpendicular to the mask boundary) so real edges, pebbles, foliage, and
// horizon lines propagate across the hole instead of collapsing into a
// symmetric "+" medial-axis crosshair seam. Stamps whole coherent patches
// directly without blending them back into a blurry Telea/NS base.
export function exemplarPatchFill(rgba, frameW, frameH, plan, {
  patchRadius = 4,
  maxCandidates = 320,
  blendStrength = 1.0,
  maxMaskedPixels = 250_000,
} = {}) {
  const { width: w, height: h, pixels } = plan
  const cropped = frameW === w && frameH === h
  const ox = cropped ? 0 : plan.x
  const oy = cropped ? 0 : plan.y

  let maskedCount = 0
  for (let i = 0; i < pixels.length; i++) if (pixels[i]) maskedCount++
  if (!maskedCount || maskedCount > maxMaskedPixels) return 0

  // Adapt patch radius slightly larger for huge manual masks to stay responsive.
  const r = maskedCount > 45_000 ? Math.max(patchRadius, 5) : patchRadius
  if (w < r * 2 + 3 || h < r * 2 + 3) return 0

  // Track filled state (1 = original or synthesized, 0 = unfilled) and confidence.
  const len = w * h
  const origKnown = new Uint8Array(len)
  const filled = new Uint8Array(len)
  const conf = new Float32Array(len)
  for (let i = 0; i < len; i++) {
    if (!pixels[i]) {
      origKnown[i] = 1
      filled[i] = 1
      conf[i] = 1.0
    }
  }

  // Collect dense well-distributed candidate patch centers strictly inside original known pixels.
  // Also measure surround luminance range & std: on sharp multi-region junctions
  // (e.g. dark clothing + bright white floor + skin tone), stamping texture patches
  // from one region across another creates ugly blocky patchwork, whereas smooth
  // Telea/NS + Poisson blending keeps clean region edges.
  const lumaSamples = []
  let lSum = 0, lSq = 0, lCnt = 0
  for (let py = 0; py < h; py++) {
    const sOff = ((oy + py) * frameW + ox) * 4
    const pOff = py * w
    for (let px = 0; px < w; px++) {
      if (!origKnown[pOff + px]) continue
      const s = sOff + px * 4
      const l = 0.299 * rgba[s] + 0.587 * rgba[s + 1] + 0.114 * rgba[s + 2]
      lSum += l; lSq += l * l; lCnt++
      if (((px + py) & 3) === 0) lumaSamples.push(l)
    }
  }
  if (lumaSamples.length >= 20 && lCnt >= 40) {
    lumaSamples.sort((a, b) => a - b)
    const p05 = lumaSamples[Math.floor(lumaSamples.length * 0.05)]
    const p95 = lumaSamples[Math.floor(lumaSamples.length * 0.95)]
    const lMean = lSum / lCnt
    const lStd = Math.sqrt(Math.max(0, lSq / lCnt - lMean * lMean))
    // True multi-region boundary (e.g. white floor 220 vs dark saree 30 → range > 135, std > 45).
    if ((p95 - p05) > 135 && lStd > 45) return 0
  }

  const area = w * h
  const step = Math.max(2, Math.ceil(Math.sqrt(area / 1800)))
  const rawCands = []
  for (let py = r; py < h - r; py += step) {
    for (let px = r; px < w - r; px += step) {
      let ok = true
      for (let dy = -r; dy <= r && ok; dy++) {
        const rOff = (py + dy) * w
        for (let dx = -r; dx <= r; dx++) {
          if (!origKnown[rOff + px + dx]) { ok = false; break }
        }
      }
      if (ok) rawCands.push([px, py])
    }
  }
  if (rawCands.length < 4) return 0

  const stride = Math.max(1, Math.ceil(rawCands.length / maxCandidates))
  const candidates = []
  for (let i = 0; i < rawCands.length; i += stride) candidates.push(rawCands[i])

  // Copy RGB + grayscale luma working buffers.
  const rgb = new Float32Array(len * 3)
  const luma = new Float32Array(len)
  for (let py = 0; py < h; py++) {
    const srcRow = ((oy + py) * frameW + ox) * 4
    const pRow = py * w
    for (let px = 0; px < w; px++) {
      const i = pRow + px
      const s = srcRow + px * 4
      const rv = rgba[s], gv = rgba[s + 1], bv = rgba[s + 2]
      rgb[i * 3] = rv
      rgb[i * 3 + 1] = gv
      rgb[i * 3 + 2] = bv
      luma[i] = 0.299 * rv + 0.587 * gv + 0.114 * bv
    }
  }

  const cap = (r * 2 + 1) ** 2
  const kDx = new Int8Array(cap)
  const kDy = new Int8Array(cap)
  const kRgb = new Float32Array(cap * 3)

  const maxIters = Math.min(1800, maskedCount + 64)
  let updated = 0
  let totalScore = 0, scoredSteps = 0

  // Deterministic tie-breaker breaks symmetry on flat/uniform borders so
  // repeated runs are identical without creating axis-aligned cross seams.
  const jitter = idx => {
    let n = Math.imul(idx + 1, 374761393)
    n = (n ^ (n >>> 13)) >>> 0
    return (Math.imul(n, 1274126177) >>> 0) / 4294967296
  }

  // Helper: check if an unfilled pixel lies on the current fill front.
  const isFront = (px, py) => {
    const i = py * w + px
    if (filled[i]) return false
    return (px > 0 && filled[i - 1]) ||
           (px + 1 < w && filled[i + 1]) ||
           (py > 0 && filled[i - w]) ||
           (py + 1 < h && filled[i + w])
  }

  for (let iter = 0; iter < maxIters; iter++) {
    let bestIdx = -1
    let bestPriority = -1
    let bestConf = 0

    // Scan current fill front and evaluate Criminisi priority P(p) = C(p) * D(p).
    for (let py = 1; py < h - 1; py++) {
      const rOff = py * w
      for (let px = 1; px < w - 1; px++) {
        if (!isFront(px, py)) continue
        const i = rOff + px

        // Confidence term C(p): fraction of weighted known pixels in patch.
        let cSum = 0, cCnt = 0
        let gx = 0, gy = 0, gMax = 0
        let nx = 0, ny = 0
        const y0 = Math.max(0, py - r), y1 = Math.min(h - 1, py + r)
        const x0 = Math.max(0, px - r), x1 = Math.min(w - 1, px + r)
        for (let ty = y0; ty <= y1; ty++) {
          const tRow = ty * w
          for (let tx = x0; tx <= x1; tx++) {
            const ti = tRow + tx
            cSum += conf[ti]
            cCnt++
            if (filled[ti] && tx > 0 && tx + 1 < w && ty > 0 && ty + 1 < h) {
              if (filled[ti - 1] && filled[ti + 1] && filled[ti - w] && filled[ti + w]) {
                const ix = (luma[ti + 1] - luma[ti - 1]) * 0.5
                const iy = (luma[ti + w] - luma[ti - w]) * 0.5
                const mag = Math.hypot(ix, iy)
                if (mag > gMax) { gMax = mag; gx = ix; gy = iy }
              }
            }
          }
        }
        // Approximate outward fill-front normal from immediate filled neighbors.
        if (filled[i + 1]) nx -= 1
        if (filled[i - 1]) nx += 1
        if (filled[i + w]) ny -= 1
        if (filled[i - w]) ny += 1
        const nLen = Math.hypot(nx, ny) || 1
        nx /= nLen; ny /= nLen

        // Isophote direction perpendicular to gradient: (-gy, gx).
        const dataTerm = Math.max(0.08, Math.abs(-gy * nx + gx * ny) / 64)
        const confTerm = cSum / Math.max(1, cCnt)
        // Small deterministic jitter prevents ties from forming axis-aligned seams.
        const priority = confTerm * (0.28 + dataTerm) + jitter(i) * 0.0025
        if (priority > bestPriority) {
          bestPriority = priority
          bestIdx = i
          bestConf = confTerm
        }
      }
    }

    // Fallback for any border pixel on the outer 1-px frame edge.
    if (bestIdx < 0) {
      for (let i = 0; i < len; i++) {
        if (!filled[i]) { bestIdx = i; bestConf = 0.25; break }
      }
    }
    if (bestIdx < 0) break

    const px = bestIdx % w
    const py = (bestIdx - px) / w

    // Collect already-filled pixels within patch centered at (px, py).
    let kCount = 0
    for (let dy = -r; dy <= r; dy++) {
      const ty = py + dy
      if (ty < 0 || ty >= h) continue
      const rowOff = ty * w
      for (let dx = -r; dx <= r; dx++) {
        const tx = px + dx
        if (tx < 0 || tx >= w || !filled[rowOff + tx]) continue
        const ti = (rowOff + tx) * 3
        kDx[kCount] = dx
        kDy[kCount] = dy
        kRgb[kCount * 3] = rgb[ti]
        kRgb[kCount * 3 + 1] = rgb[ti + 1]
        kRgb[kCount * 3 + 2] = rgb[ti + 2]
        kCount++
      }
    }

    let bestCand = null
    let bestScore = Infinity
    if (kCount >= 1) {
      // Subsample comparisons slightly for very large patches while preserving accuracy.
      const sStep = kCount > 45 ? 2 : 1
      candLoop: for (let ci = 0; ci < candidates.length; ci++) {
        const cx = candidates[ci][0]
        const cy = candidates[ci][1]
        // Avoid copying from right next to the target when filling an interior texture
        // so edges don't echo immediately adjacent pixels.
        const distSq = (cx - px) * (cx - px) + (cy - py) * (cy - py)
        const penalty = distSq < (r + 1) * (r + 1) ? 1.15 : 1.0
        const cutoff = bestScore * (kCount / sStep) / penalty
        let sum = 0
        let sCnt = 0
        for (let s = 0; s < kCount; s += sStep) {
          const sx = cx + kDx[s]
          const sy = cy + kDy[s]
          const si = (sy * w + sx) * 3
          const dr = kRgb[s * 3] - rgb[si]
          const dg = kRgb[s * 3 + 1] - rgb[si + 1]
          const db = kRgb[s * 3 + 2] - rgb[si + 2]
          sum += dr * dr + dg * dg + db * db
          sCnt++
          if (sum >= cutoff) continue candLoop
        }
        const mean = (sum / Math.max(1, sCnt)) * penalty
        if (mean < bestScore) {
          bestScore = mean
          bestCand = candidates[ci]
        }
      }
    } else {
      bestCand = candidates[0]
    }

    if (!bestCand) break
    // Safety guard on sharp multi-region boundaries (e.g. dark clothing + floor + skin):
    // if the best candidate patch matches poorly (huge SSD), skip stamping so smooth
    // Telea/NS + Poisson fills don't get polluted by blocky mismatched color patches.
    if (Number.isFinite(bestScore)) {
      totalScore += bestScore
      scoredSteps++
      if (bestScore > 2800 && scoredSteps >= 3 && (totalScore / scoredSteps) > 1900) {
        return 0
      }
    }
    const [bx, by] = bestCand
    const inv = 1 - blendStrength

    // Stamp the ENTIRE patch into all currently unfilled pixels inside (px±r, py±r).
    let stampedHere = 0
    for (let dy = -r; dy <= r; dy++) {
      const ty = py + dy
      if (ty < 0 || ty >= h) continue
      const rowOff = ty * w
      const sy = by + dy
      for (let dx = -r; dx <= r; dx++) {
        const tx = px + dx
        if (tx < 0 || tx >= w) continue
        const ti = rowOff + tx
        if (filled[ti]) continue
        const sx = bx + dx
        const si = (sy * w + sx) * 3
        const di = ti * 3
        const nr = blendStrength >= 0.999 ? rgb[si] : rgb[di] * inv + rgb[si] * blendStrength
        const ng = blendStrength >= 0.999 ? rgb[si + 1] : rgb[di + 1] * inv + rgb[si + 1] * blendStrength
        const nb = blendStrength >= 0.999 ? rgb[si + 2] : rgb[di + 2] * inv + rgb[si + 2] * blendStrength
        rgb[di] = nr
        rgb[di + 1] = ng
        rgb[di + 2] = nb
        luma[ti] = 0.299 * nr + 0.587 * ng + 0.114 * nb
        filled[ti] = 1
        conf[ti] = Math.max(0.05, bestConf)
        stampedHere++
        updated++
      }
    }
    if (!stampedHere) {
      filled[bestIdx] = 1
      conf[bestIdx] = Math.max(0.05, bestConf)
    }
  }
  // Final coherence check: reject patch fill entirely if average mismatch was extreme
  // so Telea+NS + Poisson blending remains clean on multi-color edges.
  if (scoredSteps >= 3 && (totalScore / scoredSteps) > 3600) {
    return 0
  }

  for (let py = 0; py < h; py++) {
    const pOff = py * w
    const dstRow = ((oy + py) * frameW + ox) * 4
    for (let px = 0; px < w; px++) {
      if (!pixels[pOff + px]) continue
      const si = (pOff + px) * 3
      const di = dstRow + px * 4
      rgba[di] = clampByte(rgb[si])
      rgba[di + 1] = clampByte(rgb[si + 1])
      rgba[di + 2] = clampByte(rgb[si + 2])
    }
  }
  return updated
}

// Discrete 2D Poisson image blending (Pérez et al. 2003) using Successive
// Over-Relaxation (SOR). Solves Δf = Δg strictly inside the free-form mask
// with Dirichlet boundary conditions anchored to the real surrounding pixels,
// seamlessly matching colors, lighting, shadows, and smooth gradients.
export function poissonBlend(rgba, frameW, frameH, plan, { iterations = 55, omega = 1.65 } = {}) {
  const { width: w, height: h, pixels } = plan
  const cropped = frameW === w && frameH === h
  const ox = cropped ? 0 : plan.x
  const oy = cropped ? 0 : plan.y

  const maskIndices = []
  for (let i = 0; i < pixels.length; i++) if (pixels[i]) maskIndices.push(i)
  if (!maskIndices.length || maskIndices.length > 350_000) return

  const len = w * h
  const rArr = new Float32Array(len)
  const gArr = new Float32Array(len)
  const bArr = new Float32Array(len)
  const rhsR = new Float32Array(len)
  const rhsG = new Float32Array(len)
  const rhsB = new Float32Array(len)

  for (let py = 0; py < h; py++) {
    const rowOff = py * w
    const srcOff = ((oy + py) * frameW + ox) * 4
    for (let px = 0; px < w; px++) {
      const i = rowOff + px
      const s = srcOff + px * 4
      rArr[i] = rgba[s]
      gArr[i] = rgba[s + 1]
      bArr[i] = rgba[s + 2]
    }
  }

  // Compute guidance Laplacian Δg from the reconstructed interior field.
  for (const i of maskIndices) {
    const px = i % w
    const py = (i - px) / w
    let lr = 0, lg = 0, lb = 0, n = 0
    if (px > 0) { lr += rArr[i] - rArr[i - 1]; lg += gArr[i] - gArr[i - 1]; lb += bArr[i] - bArr[i - 1]; n++ }
    if (px + 1 < w) { lr += rArr[i] - rArr[i + 1]; lg += gArr[i] - gArr[i + 1]; lb += bArr[i] - bArr[i + 1]; n++ }
    if (py > 0) { lr += rArr[i] - rArr[i - w]; lg += gArr[i] - gArr[i - w]; lb += bArr[i] - bArr[i - w]; n++ }
    if (py + 1 < h) { lr += rArr[i] - rArr[i + w]; lg += gArr[i] - gArr[i + w]; lb += bArr[i] - bArr[i + w]; n++ }
    rhsR[i] = lr
    rhsG[i] = lg
    rhsB[i] = lb
  }

  // Solve 4-neighbor Poisson equation inside mask only (known pixels stay fixed).
  const oneMinusOmega = 1 - omega
  for (let it = 0; it < iterations; it++) {
    for (let k = 0; k < maskIndices.length; k++) {
      const i = maskIndices[k]
      const px = i % w
      const py = (i - px) / w
      let sr = rhsR[i], sg = rhsG[i], sb = rhsB[i], n = 0
      if (px > 0) { sr += rArr[i - 1]; sg += gArr[i - 1]; sb += bArr[i - 1]; n++ }
      if (px + 1 < w) { sr += rArr[i + 1]; sg += gArr[i + 1]; sb += bArr[i + 1]; n++ }
      if (py > 0) { sr += rArr[i - w]; sg += gArr[i - w]; sb += bArr[i - w]; n++ }
      if (py + 1 < h) { sr += rArr[i + w]; sg += gArr[i + w]; sb += bArr[i + w]; n++ }
      if (!n) continue
      rArr[i] = oneMinusOmega * rArr[i] + (omega * sr) / n
      gArr[i] = oneMinusOmega * gArr[i] + (omega * sg) / n
      bArr[i] = oneMinusOmega * bArr[i] + (omega * sb) / n
    }
  }

  for (const i of maskIndices) {
    const px = i % w
    const py = (i - px) / w
    const di = ((oy + py) * frameW + (ox + px)) * 4
    rgba[di] = clampByte(rArr[i])
    rgba[di + 1] = clampByte(gArr[i])
    rgba[di + 2] = clampByte(bArr[i])
  }
}

// Re-inject subtle sensor noise/grain matching the real surrounding background
// so reconstructed low-light / film-grain regions don't look overly smooth.
export function matchBackgroundGrain(rgba, frameW, frameH, plan, noiseSigma, seed = 0) {
  if (!Number.isFinite(noiseSigma) || noiseSigma < 0.8) return
  const amp = Math.min(8, noiseSigma * 0.65)
  const { width: w, height: h, pixels } = plan
  const cropped = frameW === w && frameH === h
  const ox = cropped ? 0 : plan.x
  const oy = cropped ? 0 : plan.y
  for (let py = 0; py < h; py++) {
    const pOff = py * w
    const dstRow = ((oy + py) * frameW + ox) * 4
    for (let px = 0; px < w; px++) {
      if (!pixels[pOff + px]) continue
      const g = hashNoise(ox + px, oy + py, seed) * amp
      const di = dstRow + px * 4
      rgba[di] = clampByte(rgba[di] + g)
      rgba[di + 1] = clampByte(rgba[di + 1] + g)
      rgba[di + 2] = clampByte(rgba[di + 2] + g)
    }
  }
}

// Motion-aware optical-flow background recovery for videos (High Quality mode).
// Uses OpenCV Farneback dense optical flow on the unmasked surrounding region
// to recover real background pixels revealed in an adjacent frame, rejecting
// occluded/inconsistent candidates to prevent ghosting.
export function opticalFlowRecover(cv, currentRgba, neighborRgba, frameW, frameH, plan) {
  if (!cv?.calcOpticalFlowFarneback || !neighborRgba) return 0
  const { x, y, width: w, height: h, pixels } = plan
  if (w < 16 || h < 16 || x + w > frameW || y + h > frameH) return 0

  const mats = []
  try {
    const curMat = new cv.Mat(h, w, cv.CV_8UC4)
    const nbrMat = new cv.Mat(h, w, cv.CV_8UC4)
    const curGray = new cv.Mat()
    const nbrGray = new cv.Mat()
    const flow = new cv.Mat()
    mats.push(curMat, nbrMat, curGray, nbrGray, flow)

    for (let py = 0; py < h; py++) {
      const srcOff = ((y + py) * frameW + x) * 4
      const dstOff = py * w * 4
      curMat.data.set(currentRgba.subarray(srcOff, srcOff + w * 4), dstOff)
      nbrMat.data.set(neighborRgba.subarray(srcOff, srcOff + w * 4), dstOff)
    }

    cv.cvtColor(curMat, curGray, cv.COLOR_RGBA2GRAY)
    cv.cvtColor(nbrMat, nbrGray, cv.COLOR_RGBA2GRAY)

    // Dense optical flow from current → neighbor on the ROI.
    cv.calcOpticalFlowFarneback(curGray, nbrGray, flow, 0.5, 4, 21, 3, 7, 1.5, 0)

    // Estimate dominant background motion vector from known (unmasked) pixels only.
    const dxs = []
    const dys = []
    const fdata = flow.data32F
    for (let py = 2; py < h - 2; py += 2) {
      const rOff = py * w
      for (let px = 2; px < w - 2; px += 2) {
        if (pixels[rOff + px]) continue
        if (pixels[rOff + px - 1] || pixels[rOff + px + 1] || pixels[rOff - w + px] || pixels[rOff + w + px]) continue
        const fi = (rOff + px) * 2
        const fx = fdata[fi]
        const fy = fdata[fi + 1]
        if (Number.isFinite(fx) && Number.isFinite(fy) && Math.abs(fx) < w * 0.6 && Math.abs(fy) < h * 0.6) {
          dxs.push(fx)
          dys.push(fy)
        }
      }
    }
    if (dxs.length < 16) return 0
    dxs.sort((a, b) => a - b)
    dys.sort((a, b) => a - b)
    let medX = dxs[dxs.length >> 1]
    let medY = dys[dys.length >> 1]

    // Measure photometric error at the flow estimate; if Farneback under-converged
    // (common on very smooth clouds or large frame-to-frame jumps), refine via
    // coarse-to-fine unmasked-ring block matching.
    const ringError = (ox, oy) => {
      let err = 0, cnt = 0
      const rx = Math.round(ox), ry = Math.round(oy)
      for (let py = 0; py < h; py += 3) {
        const rOff = py * w
        for (let px = 0; px < w; px += 3) {
          if (pixels[rOff + px]) continue
          const nx = px + rx, ny = py + ry
          if (nx < 0 || ny < 0 || nx >= w || ny >= h || pixels[ny * w + nx]) continue
          const ci = (rOff + px) * 4, ni = (ny * w + nx) * 4
          err += Math.abs(curMat.data[ci] - nbrMat.data[ni]) +
            Math.abs(curMat.data[ci + 1] - nbrMat.data[ni + 1]) +
            Math.abs(curMat.data[ci + 2] - nbrMat.data[ni + 2])
          cnt += 3
        }
      }
      return cnt >= 30 ? err / cnt : Infinity
    }

    let bestErr = Math.hypot(medX, medY) >= 1.0 ? ringError(medX, medY) : Infinity
    const zeroErr = ringError(0, 0)
    if (bestErr > 8 || Math.hypot(medX, medY) < 1.0) {
      const maxShift = Math.min(24, Math.floor(Math.min(w, h) * 0.32))
      // Coarse search (step 3) then local fine search (step 1).
      let cx = 0, cy = 0, cErr = zeroErr
      for (let dy = -maxShift; dy <= maxShift; dy += 3) {
        for (let dx = -maxShift; dx <= maxShift; dx += 3) {
          if (!dx && !dy) continue
          const e = ringError(dx, dy)
          if (e < cErr - 0.5) { cErr = e; cx = dx; cy = dy }
        }
      }
      let fx = cx, fy = cy, fErr = cErr
      for (let dy = cy - 2; dy <= cy + 2; dy++) {
        for (let dx = cx - 2; dx <= cx + 2; dx++) {
          if (!dx && !dy) continue
          const e = ringError(dx, dy)
          if (e < fErr) { fErr = e; fx = dx; fy = dy }
        }
      }
      if (fErr < bestErr && fErr < zeroErr * 0.72) {
        medX = fx; medY = fy; bestErr = fErr
      }
    }

    if (Math.hypot(medX, medY) < 1.0 || bestErr > 22) return 0

    // Recover real unmasked background pixels from the motion-shifted neighbor frame!
    let recovered = 0
    for (let py = 0; py < h; py++) {
      const rOff = py * w
      for (let px = 0; px < w; px++) {
        if (!pixels[rOff + px]) continue
        const nx = Math.round(px + medX)
        const ny = Math.round(py + medY)
        if (nx < 0 || ny < 0 || nx >= w || ny >= h || pixels[ny * w + nx]) continue
        const ni = ((y + ny) * frameW + (x + nx)) * 4
        const ci = ((y + py) * frameW + (x + px)) * 4
        const wRec = 0.90
        currentRgba[ci] = clampByte(currentRgba[ci] * (1 - wRec) + neighborRgba[ni] * wRec)
        currentRgba[ci + 1] = clampByte(currentRgba[ci + 1] * (1 - wRec) + neighborRgba[ni + 1] * wRec)
        currentRgba[ci + 2] = clampByte(currentRgba[ci + 2] * (1 - wRec) + neighborRgba[ni + 2] * wRec)
        recovered++
      }
    }
    return recovered
  } catch {
    return 0
  } finally {
    for (const m of mats) m.delete()
  }
}
