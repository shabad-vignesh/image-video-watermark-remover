// General corner-logo detector kept for shared geometry helpers and regression
// tests (tests/detect.test.js, tests/segment.test.js). Runtime auto-detection
// in detect.worker.js exclusively uses gemini-detect.js.
// Local OpenCV.js automatic corner-logo detector.
// Uses normalized [0..1] coordinates throughout so it works consistently across
// portrait, landscape, square, low-res and high-res images and videos.

import { segmentRegion } from './segment.js'

const CORNERS = ['bottom-right', 'bottom-left', 'top-right', 'top-left']
const MIN_CONFIDENCE = 0.55
const RETRY_CONFIDENCE = 0.52

const clamp = (v, min, max) => Math.max(min, Math.min(max, v))

export function cornerROI(width, height, corner) {
  const short = Math.min(width, height)
  // Wide enough for horizontal corner wordmarks on landscape media, while
  // staying clear of centered subtitles (which are rejected by isSubtitleLike).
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

export function boxIoU(a, b) {
  const x1 = Math.max(a.x, b.x)
  const y1 = Math.max(a.y, b.y)
  const x2 = Math.min(a.x + a.w, b.x + b.w)
  const y2 = Math.min(a.y + a.h, b.y + b.h)
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  if (!inter) return 0
  const union = a.w * a.h + b.w * b.h - inter
  return union > 0 ? inter / union : 0
}

function buildSparkleTemplate(cv, size) {
  const mat = new cv.Mat.zeros(size, size, cv.CV_8UC1)
  const c = (size - 1) / 2
  const rOuter = size * 0.44
  const rInner = size * 0.14
  const pts = [
    [c, c - rOuter], [c + rInner, c - rInner],
    [c + rOuter, c], [c + rInner, c + rInner],
    [c, c + rOuter], [c - rInner, c + rInner],
    [c - rOuter, c], [c - rInner, c - rInner],
  ]
  const flat = []
  for (const [px, py] of pts) flat.push(Math.round(px), Math.round(py))
  const poly = cv.matFromArray(pts.length, 1, cv.CV_32SC2, flat)
  const vec = new cv.MatVector()
  vec.push_back(poly)
  const color = new cv.Scalar(255)
  cv.fillPoly(mat, vec, color)
  vec.delete()
  poly.delete()
  return mat
}

function buildPillTemplate(cv, w, h) {
  const mat = new cv.Mat.zeros(h, w, cv.CV_8UC1)
  const pad = Math.max(1, Math.round(h * 0.12))
  const x1 = pad, y1 = pad, x2 = w - pad - 1, y2 = h - pad - 1
  cv.rectangle(mat, new cv.Point(x1, y1), new cv.Point(x2, y2), new cv.Scalar(255), -1)
  return mat
}

function normalizeBox(bx, by, bw, bh, roi, imgW, imgH, padPx) {
  const x0 = clamp(roi.x + bx - padPx, 0, imgW - 1)
  const y0 = clamp(roi.y + by - padPx, 0, imgH - 1)
  const x1 = clamp(roi.x + bx + bw + padPx, x0 + 1, imgW)
  const y1 = clamp(roi.y + by + bh + padPx, y0 + 1, imgH)
  return {
    x: x0 / imgW,
    y: y0 / imgH,
    w: (x1 - x0) / imgW,
    h: (y1 - y0) / imgH,
  }
}

function isSubtitleLike(box, corner) {
  if (!corner.startsWith('bottom')) return false
  // Wide centered bottom bars are usually captions/subtitles, not corner logos.
  if (box.w > 0.44) return true
  const touchesCenter = box.x < 0.52 && (box.x + box.w) > 0.48
  if (touchesCenter && box.w > 0.22) return true
  return false
}

function touchesInnerEdge(bx, by, bw, bh, roi) {
  const tol = Math.max(2, Math.round(Math.min(roi.width, roi.height) * 0.025))
  const touchesLeft = roi.corner.endsWith('right') && bx <= tol
  const touchesRight = roi.corner.endsWith('left') && (bx + bw) >= roi.width - tol
  const touchesTop = roi.corner.startsWith('bottom') && by <= tol
  const touchesBottom = roi.corner.startsWith('top') && (by + bh) >= roi.height - tol
  return (touchesLeft ? 1 : 0) + (touchesRight ? 1 : 0) + (touchesTop ? 1 : 0) + (touchesBottom ? 1 : 0)
}

function computeRegionStats(data, width, height, bx, by, bw, bh, pad = 6) {
  const x0 = clamp(Math.floor(bx), 0, width - 1)
  const y0 = clamp(Math.floor(by), 0, height - 1)
  const x1 = clamp(Math.ceil(bx + bw), x0 + 1, width)
  const y1 = clamp(Math.ceil(by + bh), y0 + 1, height)

  let inSum = 0, inSq = 0, inMax = 0, inCount = 0
  for (let y = y0; y < y1; y++) {
    const off = y * width
    for (let x = x0; x < x1; x++) {
      const v = data[off + x]
      inSum += v
      inSq += v * v
      if (v > inMax) inMax = v
      inCount++
    }
  }
  const ox0 = clamp(x0 - pad, 0, width - 1)
  const oy0 = clamp(y0 - pad, 0, height - 1)
  const ox1 = clamp(x1 + pad, ox0 + 1, width)
  const oy1 = clamp(y1 + pad, oy0 + 1, height)
  let outSum = 0, outSq = 0, outCount = 0
  for (let y = oy0; y < oy1; y++) {
    const off = y * width
    for (let x = ox0; x < ox1; x++) {
      if (x >= x0 && x < x1 && y >= y0 && y < y1) continue
      const v = data[off + x]
      outSum += v
      outSq += v * v
      outCount++
    }
  }
  const inMean = inCount ? inSum / inCount : 0
  const inStd = inCount ? Math.sqrt(Math.max(0, inSq / inCount - inMean * inMean)) : 0
  const outMean = outCount ? outSum / outCount : 0
  const outStd = outCount ? Math.sqrt(Math.max(0, outSq / outCount - outMean * outMean)) : 0
  return { inMean, inStd, inMax, outMean, outStd }
}

function scoreBox(roi, imgW, imgH, bx, by, bw, bh, grayData, residualData, edgeData, {
  method,
  templateScore = 0,
  temporalScore = 0,
  isVideo = false,
  dynamicBg = false,
}) {
  const short = Math.min(imgW, imgH)
  const minSide = Math.max(6, short * 0.015)
  const maxW = roi.width * 0.90
  const maxH = roi.height * 0.88
  if (bw < minSide || bh < minSide || bw > maxW || bh > maxH) return null

  const aspect = bw / bh
  if (aspect < 0.25 || aspect > 8.5) return null

  const areaFrac = (bw * bh) / (imgW * imgH)
  if (areaFrac > 0.11 || areaFrac < 0.00018) return null

  // Reject candidates anchored deep into the ROI's inner boundary (scene objects/horizons).
  const leaks = touchesInnerEdge(bx, by, bw, bh, roi)
  if (leaks >= 2) return null

  const padPx = Math.max(3, Math.round(short * 0.007))
  const norm = normalizeBox(bx, by, bw, bh, roi, imgW, imgH, padPx)
  if (isSubtitleLike(norm, roi.corner)) return null

  // Compute local contrast & edge separation against immediate surrounding ring.
  const ringPad = Math.max(5, Math.round(Math.min(bw, bh) * 0.35))
  const resStats = computeRegionStats(residualData, roi.width, roi.height, bx, by, bw, bh, ringPad)
  const edgeStats = computeRegionStats(edgeData, roi.width, roi.height, bx, by, bw, bh, ringPad)
  const grayStats = computeRegionStats(grayData, roi.width, roi.height, bx, by, bw, bh, ringPad)

  // Real logos have meaningfully stronger residual and edges than their surround.
  const resRatio = (resStats.inMean + 1) / (resStats.outMean + 1)
  const edgeRatio = (edgeStats.inMean + 0.5) / (edgeStats.outMean + 0.5)
  const peakContrast = resStats.inMax / 255
  const surroundCalm = clamp(1 - resStats.outStd / 42, 0, 1)

  // Distance from the expected corner (tightly inset marks score highest).
  const cxDist = roi.corner.endsWith('left') ? bx : roi.width - (bx + bw)
  const cyDist = roi.corner.startsWith('top') ? by : roi.height - (by + bh)
  const insetNorm = Math.hypot(cxDist, cyDist) / Math.max(1, short)
  const cornerScore = clamp(1 - Math.max(0, insetNorm - 0.08) / 0.24, 0, 1)

  // Ignore completely flat/empty patches or uniform featureless rectangles.
  if (edgeStats.inMean < 4 && templateScore < 0.72) return null
  if (resStats.inMax < 11 && templateScore < 0.72) return null
  // Reject huge noisy natural textures where the surround is just as chaotic.
  if (resRatio < 1.35 && edgeRatio < 1.4 && templateScore < 0.65 && !(isVideo && dynamicBg && temporalScore > 0.7)) {
    return null
  }
  // Reject very bright-only/dark-only full-corner gradients with almost no stroke density.
  const strokeRatio = edgeStats.inMean / 255
  if (strokeRatio < 0.025 && templateScore < 0.65) return null

  const contrastEvidence = clamp((resRatio - 1.15) / 2.6, 0, 1)
  const edgeEvidence = clamp((edgeRatio - 1.15) / 2.8, 0, 1)
  const peakEvidence = clamp((peakContrast - 0.06) / 0.34, 0, 1)
  const graySep = clamp(Math.abs(grayStats.inMean - grayStats.outMean) / 55, 0, 1)
  const leakPenalty = leaks === 1 ? 0.16 : 0

  let confidence = 0
  if (isVideo && dynamicBg) {
    confidence =
      0.34 * temporalScore +
      0.20 * contrastEvidence +
      0.16 * edgeEvidence +
      0.10 * peakEvidence +
      0.10 * cornerScore +
      0.06 * surroundCalm +
      0.04 * graySep
  } else if (method === 'template-sparkle' || method === 'template-pill') {
    confidence =
      0.42 * clamp((templateScore - 0.48) / 0.40, 0, 1) +
      0.20 * contrastEvidence +
      0.16 * edgeEvidence +
      0.10 * cornerScore +
      0.07 * peakEvidence +
      0.05 * surroundCalm
  } else {
    confidence =
      0.28 * contrastEvidence +
      0.26 * edgeEvidence +
      0.16 * peakEvidence +
      0.12 * cornerScore +
      0.10 * surroundCalm +
      0.05 * graySep +
      0.03 * clamp((templateScore - 0.45) / 0.45, 0, 1)
  }

  // Slight boost for very crisp, isolated corner text/logos against calm backgrounds.
  if (resRatio >= 3.0 && edgeRatio >= 2.5 && leaks === 0 && cornerScore >= 0.7) {
    confidence = Math.min(0.98, confidence + 0.10)
  }
  confidence = clamp(confidence - leakPenalty, 0, 0.99)

  return {
    corner: roi.corner,
    box: norm,
    pixelBox: { x: Math.round(bx), y: Math.round(by), w: Math.round(bw), h: Math.round(bh) },
    confidence,
    method,
    metrics: {
      resRatio: Number(resRatio.toFixed(2)),
      edgeRatio: Number(edgeRatio.toFixed(2)),
      peakContrast: Number(peakContrast.toFixed(2)),
      cornerScore: Number(cornerScore.toFixed(2)),
      surroundCalm: Number(surroundCalm.toFixed(2)),
      templateScore: Number(templateScore.toFixed(2)),
      temporalScore: Number(temporalScore.toFixed(2)),
      leaks,
    },
  }
}

function buildResidualAndEdges(cv, roiGray, mats, polarity = 'both', blurSigma = 7) {
  const blurred = new cv.Mat()
  const residual = new cv.Mat()
  const gradX = new cv.Mat()
  const gradY = new cv.Mat()
  const absX = new cv.Mat()
  const absY = new cv.Mat()
  const edge = new cv.Mat()
  mats.push(blurred, residual, gradX, gradY, absX, absY, edge)

  const ksize = Math.max(3, (Math.round(blurSigma) * 2) | 1)
  cv.GaussianBlur(roiGray, blurred, new cv.Size(ksize, ksize), blurSigma)

  if (polarity === 'light') {
    cv.subtract(roiGray, blurred, residual)
  } else if (polarity === 'dark') {
    cv.subtract(blurred, roiGray, residual)
  } else {
    cv.absdiff(roiGray, blurred, residual)
  }

  cv.Sobel(roiGray, gradX, cv.CV_16S, 1, 0, 3)
  cv.Sobel(roiGray, gradY, cv.CV_16S, 0, 1, 3)
  cv.convertScaleAbs(gradX, absX)
  cv.convertScaleAbs(gradY, absY)
  cv.addWeighted(absX, 0.5, absY, 0.5, 0, edge)
  return { residual, edge }
}

function otsuBinaryBoxes(cv, signalMat, roi, morphW, morphH, minArea, binaryFloor = 0) {
  const mats = []
  try {
    const bin = new cv.Mat()
    const closed = new cv.Mat()
    const contours = new cv.MatVector()
    const hierarchy = new cv.Mat()
    mats.push(bin, closed, contours, hierarchy)

    if (binaryFloor > 0) {
      cv.threshold(signalMat, bin, binaryFloor, 255, cv.THRESH_BINARY)
    } else {
      const threshVal = cv.threshold(signalMat, bin, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU)
      // Avoid segmenting pure noise on ultra-flat regions.
      if (threshVal < 12) cv.threshold(signalMat, bin, 12, 255, cv.THRESH_BINARY)
    }

    const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(morphW, morphH))
    mats.push(kernel)
    cv.morphologyEx(bin, closed, cv.MORPH_CLOSE, kernel)

    cv.findContours(closed, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
    const raw = []
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i)
      const r = cv.boundingRect(c)
      const area = r.width * r.height
      c.delete()
      if (area < minArea) continue
      if (r.width > roi.width * 0.92 && r.height > roi.height * 0.92) continue
      raw.push(r)
    }
    return mergeNearbyBoxes(raw, roi, Math.max(6, morphW), Math.max(3, Math.round(morphH * 0.7)))
  } finally {
    for (const m of mats) m.delete()
  }
}

function mergeNearbyBoxes(boxes, roi, gapX, gapY) {
  const merged = boxes.map(b => ({ x: b.x, y: b.y, w: b.width, h: b.height }))
  let changed = true
  while (changed) {
    changed = false
    for (let i = 0; i < merged.length; i++) {
      for (let j = i + 1; j < merged.length; j++) {
        const a = merged[i], b = merged[j]
        const nx0 = Math.min(a.x, b.x)
        const ny0 = Math.min(a.y, b.y)
        const nx1 = Math.max(a.x + a.w, b.x + b.w)
        const ny1 = Math.max(a.y + a.h, b.y + b.h)
        const horizGap = Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w))
        const vertGap = Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h))
        if (horizGap <= gapX && vertGap <= gapY && (nx1 - nx0) <= roi.width * 0.88 && (ny1 - ny0) <= roi.height * 0.84) {
          merged[i] = { x: nx0, y: ny0, w: nx1 - nx0, h: ny1 - ny0 }
          merged.splice(j, 1)
          changed = true
          break
        }
      }
      if (changed) break
    }
  }
  return merged
}

function matchCornerTemplates(cv, roiGray, roiEdge, roi, imgW, imgH, residualData, edgeData, grayData) {
  const candidates = []
  const short = Math.min(roi.width, roi.height)
  const sparkleSizes = [0.16, 0.22, 0.30, 0.40].map(f => Math.max(12, Math.round(short * f)))
  const mats = []
  try {
    for (const sz of sparkleSizes) {
      if (sz >= roi.width - 2 || sz >= roi.height - 2) continue
      const tpl = buildSparkleTemplate(cv, sz)
      const tplEdge = new cv.Mat()
      const res = new cv.Mat()
      mats.push(tpl, tplEdge, res)
      cv.Canny(tpl, tplEdge, 50, 150)

      // Transparency-aware normalized cross-correlation on both intensity residual and edge maps.
      cv.matchTemplate(roiGray, tpl, res, cv.TM_CCOEFF_NORMED)
      const mm1 = cv.minMaxLoc(res)
      const bestLoc1 = mm1.maxVal >= Math.abs(mm1.minVal) ? mm1.maxLoc : mm1.minLoc
      const bestVal1 = Math.max(mm1.maxVal, Math.abs(mm1.minVal))

      cv.matchTemplate(roiEdge, tplEdge, res, cv.TM_CCOEFF_NORMED)
      const mm2 = cv.minMaxLoc(res)
      const loc = mm2.maxVal > bestVal1 ? mm2.maxLoc : bestLoc1
      const score = Math.max(bestVal1, mm2.maxVal)

      if (score >= 0.56) {
        const cand = scoreBox(roi, imgW, imgH, loc.x, loc.y, sz, sz, grayData, residualData, edgeData, {
          method: 'template-sparkle',
          templateScore: score,
        })
        if (cand) candidates.push(cand)
      }
    }
    // Check a subtle pill/badge corner shape (multi-scale).
    for (const frac of [0.22, 0.34, 0.46]) {
      const tw = Math.max(20, Math.round(roi.width * frac))
      const th = Math.max(12, Math.round(tw * 0.34))
      if (tw >= roi.width - 2 || th >= roi.height - 2) continue
      const tpl = buildPillTemplate(cv, tw, th)
      const res = new cv.Mat()
      mats.push(tpl, res)
      cv.matchTemplate(roiEdge, tpl, res, cv.TM_CCOEFF_NORMED)
      const mm = cv.minMaxLoc(res)
      if (mm.maxVal >= 0.60) {
        const cand = scoreBox(roi, imgW, imgH, mm.maxLoc.x, mm.maxLoc.y, tw, th, grayData, residualData, edgeData, {
          method: 'template-pill',
          templateScore: mm.maxVal,
        })
        if (cand) candidates.push(cand)
      }
    }
  } finally {
    for (const m of mats) m.delete()
  }
  return candidates
}

function detectCornerCandidates(cv, gray, roi, imgW, imgH, options = {}) {
  const {
    polarity = 'both',
    blurSigma = 7,
    method = 'edge-contrast',
    binaryFloor = 0,
    cannyLow = 45,
    cannyHigh = 135,
    useTemplates = true,
    isVideo = false,
    dynamicBg = false,
    temporalMap = null,
    temporalScore = 0,
  } = options

  const mats = []
  try {
    const roiGray = gray.roi(new cv.Rect(roi.x, roi.y, roi.width, roi.height))
    mats.push(roiGray)
    const { residual, edge } = buildResidualAndEdges(cv, roiGray, mats, polarity, blurSigma)

    const grayData = roiGray.data
    const residualData = residual.data
    const edgeData = edge.data
    const candidates = []

    const short = Math.min(roi.width, roi.height)
    const morphW = Math.max(5, Math.round(short * 0.085))
    const morphH = Math.max(3, Math.round(short * 0.032))
    const minArea = Math.max(24, Math.round(short * short * 0.0025))

    // 1. Contrast-residual connected components (great for text & semi-transparent logos).
    const resBoxes = otsuBinaryBoxes(cv, residual, roi, morphW, morphH, minArea, binaryFloor)
    for (const b of resBoxes) {
      const cand = scoreBox(roi, imgW, imgH, b.x, b.y, b.w, b.h, grayData, residualData, edgeData, {
        method, isVideo, dynamicBg, temporalScore,
      })
      if (cand) candidates.push(cand)
    }

    // 2. Canny edge connected components (catches thin outlines & vector marks).
    const canny = new cv.Mat()
    mats.push(canny)
    cv.Canny(roiGray, canny, cannyLow, cannyHigh)
    const edgeBoxes = otsuBinaryBoxes(cv, canny, roi, morphW, morphH, minArea, 100)
    for (const b of edgeBoxes) {
      const cand = scoreBox(roi, imgW, imgH, b.x, b.y, b.w, b.h, grayData, residualData, edgeData, {
        method: method === 'edge-contrast' ? 'canny-shape' : method,
        isVideo, dynamicBg, temporalScore,
      })
      if (cand) candidates.push(cand)
    }

    // 3. Temporal persistence boxes (videos with changing backgrounds).
    if (temporalMap) {
      const tMat = cv.matFromArray(roi.height, roi.width, cv.CV_8UC1, temporalMap)
      mats.push(tMat)
      const tBoxes = otsuBinaryBoxes(cv, tMat, roi, morphW, morphH, minArea, 0)
      for (const b of tBoxes) {
        const tStats = computeRegionStats(temporalMap, roi.width, roi.height, b.x, b.y, b.w, b.h, Math.max(5, Math.round(Math.min(b.w, b.h) * 0.3)))
        const localTemporal = clamp(((tStats.inMean + 1) / (tStats.outMean + 1) - 1.1) / 3.2, 0, 1) * clamp(tStats.inMax / 38, 0, 1)
        const cand = scoreBox(roi, imgW, imgH, b.x, b.y, b.w, b.h, grayData, tMat.data, edgeData, {
          method: 'temporal-persistence',
          isVideo: true,
          dynamicBg: true,
          temporalScore: Math.max(temporalScore, localTemporal),
        })
        if (cand) candidates.push(cand)
      }
    }

    // 4. Multi-scale geometric template matching.
    if (useTemplates) {
      candidates.push(...matchCornerTemplates(cv, residual, edge, roi, imgW, imgH, residualData, edgeData, grayData))
    }

    return candidates
  } finally {
    for (const m of mats) m.delete()
  }
}

function chooseBestCandidate(candidates, threshold = MIN_CONFIDENCE) {
  if (!candidates.length) return { best: null, highestConfidence: 0 }
  const sorted = [...candidates].sort((a, b) => b.confidence - a.confidence)
  const top = sorted[0]
  const highestConfidence = top.confidence
  const passing = sorted.filter(c => c.confidence >= threshold)
  if (!passing.length) return { best: null, highestConfidence }

  // Prioritize bottom-right when a valid bottom-right detection is competitive.
  const bestBR = passing.find(c => c.corner === 'bottom-right')
  if (bestBR && bestBR.confidence >= passing[0].confidence - 0.09) {
    return { best: bestBR, highestConfidence }
  }
  return { best: passing[0], highestConfidence }
}

function toGrayMat(cv, rgba, width, height) {
  const src = new cv.Mat(height, width, cv.CV_8UC4)
  const gray = new cv.Mat()
  try {
    src.data.set(rgba)
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY)
    return gray
  } finally {
    src.delete()
  }
}

function verifyAcrossFrames(cv, candidate, grays, width, height) {
  const roi = cornerROI(width, height, candidate.corner)
  const pb = candidate.pixelBox
  const tx = clamp(pb.x, 0, roi.width - 1)
  const ty = clamp(pb.y, 0, roi.height - 1)
  const tw = clamp(pb.w, 4, roi.width - tx)
  const th = clamp(pb.h, 4, roi.height - ty)
  if (tw >= roi.width - 2 && th >= roi.height - 2) return 0

  const mats = []
  try {
    const refGray = grays[0].roi(new cv.Rect(roi.x, roi.y, roi.width, roi.height))
    const refEdge = new cv.Mat()
    const gx = new cv.Mat(), gy = new cv.Mat(), ax = new cv.Mat(), ay = new cv.Mat()
    mats.push(refGray, refEdge, gx, gy, ax, ay)
    cv.Sobel(refGray, gx, cv.CV_16S, 1, 0, 3)
    cv.Sobel(refGray, gy, cv.CV_16S, 0, 1, 3)
    cv.convertScaleAbs(gx, ax)
    cv.convertScaleAbs(gy, ay)
    cv.addWeighted(ax, 0.5, ay, 0.5, 0, refEdge)

    const tpl = refEdge.roi(new cv.Rect(tx, ty, tw, th))
    mats.push(tpl)

    const searchPad = Math.max(8, Math.round(Math.min(roi.width, roi.height) * 0.08))
    const sx = Math.max(0, tx - searchPad)
    const sy = Math.max(0, ty - searchPad)
    const sw = Math.min(roi.width - sx, tw + searchPad * 2)
    const sh = Math.min(roi.height - sy, th + searchPad * 2)
    if (sw < tw || sh < th) return 0

    let matched = 1
    let sumScore = 1
    for (let f = 1; f < grays.length; f++) {
      const fRoi = grays[f].roi(new cv.Rect(roi.x + sx, roi.y + sy, sw, sh))
      const fgx = new cv.Mat(), fgy = new cv.Mat(), fax = new cv.Mat(), fay = new cv.Mat(), fEdge = new cv.Mat(), res = new cv.Mat()
      try {
        cv.Sobel(fRoi, fgx, cv.CV_16S, 1, 0, 3)
        cv.Sobel(fRoi, fgy, cv.CV_16S, 0, 1, 3)
        cv.convertScaleAbs(fgx, fax)
        cv.convertScaleAbs(fgy, fay)
        cv.addWeighted(fax, 0.5, fay, 0.5, 0, fEdge)
        cv.matchTemplate(fEdge, tpl, res, cv.TM_CCOEFF_NORMED)
        const mm = cv.minMaxLoc(res)
        if (mm.maxVal >= 0.50) {
          matched++
          sumScore += mm.maxVal
        }
      } finally {
        fRoi.delete(); fgx.delete(); fgy.delete(); fax.delete(); fay.delete(); fEdge.delete(); res.delete()
      }
    }
    const ratio = matched / grays.length
    const avgScore = sumScore / grays.length
    return clamp(ratio * 0.6 + avgScore * 0.4, 0, 1)
  } finally {
    for (const m of mats) m.delete()
  }
}

export function detectLogo(cv, frames, width, height, {
  kind = 'image',
  sensitivity = 0.55,
  expansion = 2,
  smoothing = 1,
  onProgress,
} = {}) {
  const started = performance.now()
  if (!Array.isArray(frames) || !frames.length || !width || !height) {
    return {
      detected: false,
      confidence: 0,
      corner: null,
      box: null,
      method: 'none',
      reason: 'No media frame was available for automatic detection.',
      elapsedMs: Math.round(performance.now() - started),
    }
  }

  const grays = []
  try {
    onProgress?.(0.25, 'Detecting logo...')
    for (const rgba of frames) grays.push(toGrayMat(cv, rgba, width, height))

    const isVideo = kind === 'video' && grays.length >= 2
    const rois = CORNERS.map(c => cornerROI(width, height, c))

    // For videos, compute per-corner temporal persistence maps and detect whether
    // the background actually changes across frames.
    const temporalMaps = {}
    const dynamicBgByCorner = {}
    if (isVideo) {
      for (const roi of rois) {
        const len = roi.width * roi.height
        const gradStacks = []
        const rawMats = []
        try {
          for (const g of grays) {
            const sub = g.roi(new cv.Rect(roi.x, roi.y, roi.width, roi.height))
            const gx = new cv.Mat(), gy = new cv.Mat(), ax = new cv.Mat(), ay = new cv.Mat(), edge = new cv.Mat()
            rawMats.push(sub, gx, gy, ax, ay, edge)
            cv.Sobel(sub, gx, cv.CV_16S, 1, 0, 3)
            cv.Sobel(sub, gy, cv.CV_16S, 0, 1, 3)
            cv.convertScaleAbs(gx, ax)
            cv.convertScaleAbs(gy, ay)
            cv.addWeighted(ax, 0.5, ay, 0.5, 0, edge)
            gradStacks.push(new Uint8Array(edge.data))
          }
          // Measure frame-to-frame intensity change to detect moving/changing backgrounds.
          let diffSum = 0
          for (let f = 1; f < grays.length; f++) {
            const a = rawMats[(f - 1) * 6].data
            const b = rawMats[f * 6].data
            for (let p = 0; p < len; p += 4) diffSum += Math.abs(a[p] - b[p])
          }
          const avgDiff = diffSum / ((grays.length - 1) * Math.ceil(len / 4))
          dynamicBgByCorner[roi.corner] = avgDiff >= 4.5

          // Low-percentile (min / 2nd smallest) gradient persists strictly on static logos.
          if (dynamicBgByCorner[roi.corner]) {
            const persistent = new Uint8Array(len)
            const vals = new Uint8Array(gradStacks.length)
            const pick = gradStacks.length >= 4 ? 1 : 0
            for (let p = 0; p < len; p++) {
              for (let f = 0; f < gradStacks.length; f++) vals[f] = gradStacks[f][p]
              vals.sort()
              persistent[p] = vals[pick]
            }
            temporalMaps[roi.corner] = persistent
          }
        } finally {
          for (const m of rawMats) m.delete()
        }
      }
    }

    // Pass 1: Primary multi-signal detection (edge + contrast + templates + temporal).
    const primaryCandidates = []
    for (const roi of rois) {
      primaryCandidates.push(...detectCornerCandidates(cv, grays[0], roi, width, height, {
        polarity: 'both',
        blurSigma: Math.max(5, Math.min(13, Math.round(Math.min(roi.width, roi.height) * 0.045))),
        method: 'edge-contrast',
        isVideo,
        dynamicBg: !!dynamicBgByCorner[roi.corner],
        temporalMap: temporalMaps[roi.corner] || null,
      }))
    }

    let { best, highestConfidence } = chooseBestCandidate(primaryCandidates, MIN_CONFIDENCE)

    // For videos, verify detected candidate consistency across sampled frames.
    if (best && isVideo) {
      const consistency = verifyAcrossFrames(cv, best, grays, width, height)
      if (consistency < 0.58) {
        best = null
      } else {
        best.confidence = clamp(best.confidence * 0.72 + consistency * 0.28, 0, 0.99)
        best.metrics.frameConsistency = Number(consistency.toFixed(2))
      }
    }

    if (best && best.confidence >= MIN_CONFIDENCE) {
      const mask = segmentRegion(cv, frames, width, height, best.box, { sensitivity, expansion, smoothing })
      return {
        detected: true,
        confidence: Number(best.confidence.toFixed(2)),
        corner: best.corner,
        box: mask ? { x: mask.x, y: mask.y, w: mask.w, h: mask.h } : best.box,
        mask,
        method: best.method,
        metrics: { ...best.metrics, ...(mask ? { coverage: mask.coverage, maskConsistency: mask.consistency } : {}) },
        retried: false,
        elapsedMs: Math.round(performance.now() - started),
      }
    }

    // Pass 2 (Fallback Retry): Transparency-aware polarity-separated local contrast.
    onProgress?.(0.65, 'Retrying detection with alternative methods…')
    const retryCandidates = []
    for (const polarity of ['light', 'dark']) {
      for (const roi of rois) {
        retryCandidates.push(...detectCornerCandidates(cv, grays[0], roi, width, height, {
          polarity,
          blurSigma: Math.max(7, Math.min(17, Math.round(Math.min(roi.width, roi.height) * 0.06))),
          method: `transparency-${polarity}`,
          binaryFloor: 9,
          cannyLow: 25,
          cannyHigh: 85,
          useTemplates: false,
          isVideo,
          dynamicBg: !!dynamicBgByCorner[roi.corner],
          temporalMap: temporalMaps[roi.corner] || null,
        }))
      }
    }

    const retryPick = chooseBestCandidate(retryCandidates, RETRY_CONFIDENCE)
    highestConfidence = Math.max(highestConfidence, retryPick.highestConfidence)
    let retryBest = retryPick.best

    if (retryBest && isVideo) {
      const consistency = verifyAcrossFrames(cv, retryBest, grays, width, height)
      if (consistency < 0.58) {
        retryBest = null
      } else {
        retryBest.confidence = clamp(retryBest.confidence * 0.70 + consistency * 0.30, 0, 0.99)
        retryBest.metrics.frameConsistency = Number(consistency.toFixed(2))
      }
    }

    if (retryBest && retryBest.confidence >= RETRY_CONFIDENCE) {
      const mask = segmentRegion(cv, frames, width, height, retryBest.box, { sensitivity, expansion, smoothing })
      return {
        detected: true,
        confidence: Number(retryBest.confidence.toFixed(2)),
        corner: retryBest.corner,
        box: mask ? { x: mask.x, y: mask.y, w: mask.w, h: mask.h } : retryBest.box,
        mask,
        method: retryBest.method,
        metrics: { ...retryBest.metrics, ...(mask ? { coverage: mask.coverage, maskConsistency: mask.consistency } : {}) },
        retried: true,
        elapsedMs: Math.round(performance.now() - started),
      }
    }

    return {
      detected: false,
      confidence: Number(highestConfidence.toFixed(2)),
      corner: null,
      box: null,
      method: 'none',
      retried: true,
      reason: 'No fixed corner logo was detected with sufficient confidence. Select the region manually.',
      elapsedMs: Math.round(performance.now() - started),
    }
  } finally {
    for (const g of grays) g.delete()
  }
}
