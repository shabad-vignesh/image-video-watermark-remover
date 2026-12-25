// Exclusive Google Gemini visible four-pointed concave star logo detector.
// Uses multi-scale normalized cross-correlation (transparency-aware),
// exact quadratic/cubic Bézier astroid reference templates, Hu-moment
// shape matching (cv.matchShapes), radial concavity/tip-sharpness/4-fold-symmetry
// verification, tight free-form bitmap masking, and multi-frame video verification.
//
// Rejects text watermarks, rectangular badges, diamonds, circles, hollow rings,
// plus/cross shapes, 5-pointed stars, subtitles, and unrelated brand logos.

import { aspectRatioLabel, cornerROI } from './detect-geometry.js'

export { aspectRatioLabel, cornerROI }

const clamp = (v, min, max) => Math.max(min, Math.min(max, v))

// Evaluate a canonical Gemini four-pointed concave star.
// Supports both superellipse/astroid curves (curveP = 0.50 / 0.56) AND the
// exact circular-arc Gemini sparkle ('arc': four tangent quarter-circles,
// implicit equation (1-|x|)^2 + (1-|y|)^2 >= 1 inside the [-1..1] square).
function buildGeminiStarMask(size, curveP = 0.50, fill = true) {
  const data = new Uint8Array(size * size)
  const c = (size - 1) / 2
  const r = size * 0.45
  const sub = 2
  const step = 1 / sub
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hits = 0
      for (let sy = 0; sy < sub; sy++) {
        const py = Math.abs((y - 0.5 + (sy + 0.5) * step - c) / r)
        for (let sx = 0; sx < sub; sx++) {
          const px = Math.abs((x - 0.5 + (sx + 0.5) * step - c) / r)
          let inside, onEdge
          if (curveP === 'arc') {
            if (px > 1 || py > 1) { inside = false; onEdge = false }
            else {
              const d = Math.hypot(1 - px, 1 - py)
              inside = d >= 1.0
              onEdge = Math.abs(d - 1.0) <= 0.14
            }
          } else {
            const val = Math.pow(px, curveP) + Math.pow(py, curveP)
            inside = val <= 1.0
            onEdge = Math.abs(val - 1.0) <= 0.14
          }
          if (fill ? inside : onEdge) hits++
        }
      }
      data[y * size + x] = hits >= 2 ? 255 : 0
    }
  }
  return data
}

function buildGeminiMat(cv, size, curveP = 0.50) {
  const data = buildGeminiStarMask(size, curveP, true)
  return cv.matFromArray(size, size, cv.CV_8UC1, data)
}

function buildReferenceContour(cv, size = 96, curveP = 0.50) {
  const mat = buildGeminiMat(cv, size, curveP)
  const contours = new cv.MatVector()
  const hier = new cv.Mat()
  try {
    cv.findContours(mat, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE)
    if (!contours.size()) return null
    let best = contours.get(0)
    let bestArea = cv.contourArea(best)
    for (let i = 1; i < contours.size(); i++) {
      const c = contours.get(i)
      const a = cv.contourArea(c)
      if (a > bestArea) {
        best.delete()
        best = c
        bestArea = a
      } else {
        c.delete()
      }
    }
    return best
  } finally {
    mat.delete()
    contours.delete()
    hier.delete()
  }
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

// Copy a contiguous w×h patch directly from a continuous CV_8UC1 Mat (avoids
// OpenCV.js 4.11's non-continuous roi().clone() .data stride quirk).
function copyContinuousPatch(cv, srcMat, x, y, w, h) {
  const srcCols = srcMat.cols
  const srcData = srcMat.data
  const out = new Uint8Array(w * h)
  for (let row = 0; row < h; row++) {
    const srcOff = (y + row) * srcCols + x
    out.set(srcData.subarray(srcOff, srcOff + w), row * w)
  }
  return { mat: cv.matFromArray(h, w, cv.CV_8UC1, out), data: out }
}

// Compute tight binary free-form mask of the Gemini star inside a local window,
// using outer-border-calibrated polarity so both white-on-dark and dark-on-light
// semi-transparent marks segment cleanly without grabbing background pixels.
// When `localOnly` is true, uses purely local Gaussian residual subtraction
// to handle uneven gradients or sunlit/shadowed photographic corners.
function segmentStarCandidate(cv, roiGray, x0, y0, size, { localOnly = false } = {}) {
  const { mat: sub, data } = copyContinuousPatch(cv, roiGray, x0, y0, size, size)
  const blur = new cv.Mat()
  const res = new cv.Mat()
  const bin = new cv.Mat()
  const clean = new cv.Mat()
  const mats = [sub, blur, res, bin, clean]
  try {
    const len = size * size

    // Estimate background mean from 2-px outer border ring (clean background).
    let bSum = 0, bCnt = 0
    for (let x = 0; x < size; x++) {
      bSum += data[x] + data[(size - 1) * size + x]
      bCnt += 2
      if (size > 4) {
        bSum += data[size + x] + data[(size - 2) * size + x]
        bCnt += 2
      }
    }
    for (let y = 2; y < size - 2; y++) {
      bSum += data[y * size] + data[y * size + size - 1]
      bCnt += 2
    }
    const bgMean = bCnt ? bSum / bCnt : 128

    // Measure contrast polarity (light vs dark logo relative to background).
    let maxAbove = 0, maxBelow = 0, sumAbove = 0, sumBelow = 0
    for (let i = 0; i < len; i++) {
      const d = data[i] - bgMean
      if (d > 0) { sumAbove += d * d; if (d > maxAbove) maxAbove = d }
      else { const ad = -d; sumBelow += ad * ad; if (ad > maxBelow) maxBelow = ad }
    }
    const isLight = sumAbove >= sumBelow
    const peakDelta = isLight ? maxAbove : maxBelow
    if (peakDelta < 8) return null

    // Local background subtraction using large Gaussian blur handles uneven gradients.
    const k = Math.max(7, (Math.round(size * 0.55) | 1))
    cv.GaussianBlur(sub, blur, new cv.Size(k, k), Math.max(3, size * 0.22))
    if (isLight) cv.subtract(sub, blur, res)
    else cv.subtract(blur, sub, res)

    // Combine local high-pass residual with global-border-relative polarity difference
    // (or pure local high-pass in fallback mode for uneven/gradient corners).
    const combined = new Uint8Array(len)
    let peakComb = 0
    for (let i = 0; i < len; i++) {
      const gDiff = isLight ? Math.max(0, data[i] - bgMean) : Math.max(0, bgMean - data[i])
      const v = localOnly
        ? res.data[i]
        : Math.min(255, Math.round(res.data[i] * 0.55 + gDiff * 0.45))
      combined[i] = v
      if (v > peakComb) peakComb = v
    }
    if (peakComb < 7) return null

    const combMat = cv.matFromArray(size, size, cv.CV_8UC1, combined)
    mats.push(combMat)
    const otsu = cv.threshold(combMat, bin, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU)
    // Guard against tiny thresholds on uniform background noise while keeping
    // faint anti-aliased star tips intact in low-opacity / JPEG media.
    const floor = Math.max(6, Math.round(peakComb * (localOnly ? 0.22 : 0.30)))
    if (otsu < floor) {
      cv.threshold(combMat, bin, floor, 255, cv.THRESH_BINARY)
    }

    // Pick the connected component closest to the template window center
    // (weighted by area) so nearby bright background patches never steal the match.
    const contours = new cv.MatVector()
    const hier = new cv.Mat()
    mats.push(contours, hier)
    cv.findContours(bin.clone(), contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE)
    if (!contours.size()) return null
    const winMid = size / 2
    let bestIdx = -1, bestScore = 0
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i)
      const a = cv.contourArea(c)
      const r = cv.boundingRect(c)
      c.delete()
      if (a < 24) continue
      const d = Math.hypot((r.x + r.width / 2) - winMid, (r.y + r.height / 2) - winMid)
      const prox = Math.max(0.05, 1 - d / (size * 0.65))
      const score = a * prox * prox
      if (score > bestScore) { bestScore = score; bestIdx = i }
    }
    if (bestIdx < 0) return null

    const out = cv.Mat.zeros(size, size, cv.CV_8UC1)
    cv.drawContours(out, contours, bestIdx, new cv.Scalar(255), -1)
    const dataOut = new Uint8Array(out.data)
    out.delete()
    return { mask: dataOut, size, polarity: isLight ? 'light' : 'dark', contrast: peakDelta / 255 }
  } finally {
    for (const m of mats) m.delete()
  }
}

// Strict geometric verification ensuring the segmented component is EXCLUSIVELY
// a concave four-pointed Gemini star (not a diamond, circle, square, cross, or 5-star).
function verifyGeminiGeometry(cv, seg, refContours) {
  const { mask, size } = seg
  const mat = cv.matFromArray(size, size, cv.CV_8UC1, mask)
  const contours = new cv.MatVector()
  const hier = new cv.Mat()
  const hull = new cv.Mat()
  try {
    cv.findContours(mat, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE)
    if (!contours.size()) return null
    const contour = contours.get(0)
    const area = cv.contourArea(contour)
    const rect = cv.boundingRect(contour)
    cv.convexHull(contour, hull)
    const hullArea = cv.contourArea(hull)

    if (area < 24 || rect.width < 8 || rect.height < 8 || hullArea <= 0) {
      contour.delete()
      return null
    }

    // Reject contours truncated flush on more than one window edge.
    const edgeTouches =
      (rect.x <= 1 ? 1 : 0) + (rect.y <= 1 ? 1 : 0) +
      (rect.x + rect.width >= size - 1 ? 1 : 0) + (rect.y + rect.height >= size - 1 ? 1 : 0)
    if (edgeTouches >= 2) {
      contour.delete()
      return null
    }

    const aspect = rect.width / rect.height
    if (aspect < 0.76 || aspect > 1.32) { contour.delete(); return null }

    const fillRatio = area / (rect.width * rect.height)
    // Gemini concave star fill ratio ≈ 0.21–0.38 (circular-arc ≈ 0.215, astroid ≈ 0.30;
    // diamond = 0.50, circle = 0.79, square = 1.00).
    if (fillRatio < 0.13 || fillRatio > 0.48) { contour.delete(); return null }

    const solidity = area / hullArea
    // Diamond = 1.00, circle = 1.00, square = 1.00; concave 4-star ≈ 0.38–0.68.
    if (solidity < 0.28 || solidity > 0.72) { contour.delete(); return null }

    // Hu-moment shape similarity against reference Gemini curves.
    let bestMatchDist = Infinity
    for (const ref of refContours) {
      const dist = cv.matchShapes(contour, ref, cv.CONTOURS_MATCH_I1, 0)
      if (dist < bestMatchDist) bestMatchDist = dist
    }
    contour.delete()
    if (!Number.isFinite(bestMatchDist) || bestMatchDist > 0.38) return null

    // Compute centroid & radial profile along 8 compass rays (4 cardinal + 4 diagonal).
    let sx = 0, sy = 0, cnt = 0
    for (let y = 0; y < size; y++) {
      const off = y * size
      for (let x = 0; x < size; x++) {
        if (mask[off + x]) { sx += x; sy += y; cnt++ }
      }
    }
    if (!cnt) return null
    const cx = sx / cnt
    const cy = sy / cnt

    const rayRadius = (dx, dy) => {
      const maxR = size * 0.65
      let last = 0
      for (let r = 1; r <= maxR; r += 0.5) {
        const px = Math.round(cx + dx * r)
        const py = Math.round(cy + dy * r)
        if (px < 0 || py < 0 || px >= size || py >= size) break
        if (mask[py * size + px]) last = r
      }
      return last
    }

    const card = [
      rayRadius(0, -1),
      rayRadius(1, 0),
      rayRadius(0, 1),
      rayRadius(-1, 0),
    ]
    const d = Math.SQRT1_2
    const diag = [
      rayRadius(d, -d),
      rayRadius(d, d),
      rayRadius(-d, d),
      rayRadius(-d, -d),
    ]

    const cardMin = Math.min(...card)
    const cardMax = Math.max(...card)
    const cardMean = (card[0] + card[1] + card[2] + card[3]) / 4
    const diagMean = (diag[0] + diag[1] + diag[2] + diag[3]) / 4
    if (cardMean < 4 || cardMax <= 0) return null

    // All 4 cardinal tips must be present and reasonably balanced.
    const cardinalUniformity = cardMin / cardMax
    if (cardinalUniformity < 0.64) return null

    // Diagonal waists must be deeply concave (diamond ≈ 0.71, circle ≈ 1.00, square ≈ 1.41).
    const concaveRatio = diagMean / cardMean
    if (concaveRatio > (rect.width <= 24 ? 0.58 : 0.56)) return null

    // Tip-sharpness check: rejects fat rounded plus/cross shapes (+).
    // Measure perpendicular width of lobes at 78% of each cardinal radius.
    let tipWidthSum = 0
    for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
      const rTest = cardMean * 0.78
      const px = -dy, py = dx
      let span = 0
      for (let t = -cardMean * 0.6; t <= cardMean * 0.6; t += 0.5) {
        const ix = Math.round(cx + dx * rTest + px * t)
        const iy = Math.round(cy + dy * rTest + py * t)
        if (ix >= 0 && iy >= 0 && ix < size && iy < size && mask[iy * size + ix]) span += 0.5
      }
      tipWidthSum += span / (cardMean * 2)
    }
    const avgTipWidth = tipWidthSum / 4
    // Sharp tapered Gemini tips stay narrow (< 0.28 of diameter); plus signs stay wide.
    if (avgTipWidth > 0.34) return null

    // 4-fold rotational symmetry check: IoU of mask vs its 90°-rotated version.
    // Immediately rejects 5-pointed stars, text, hearts, arrows, and random shapes!
    let inter90 = 0, union90 = 0
    const rcx = Math.round(cx), rcy = Math.round(cy)
    const half = Math.floor(Math.min(rcx, rcy, size - 1 - rcx, size - 1 - rcy))
    for (let dy = -half; dy <= half; dy++) {
      for (let dx = -half; dx <= half; dx++) {
        const a = mask[(rcy + dy) * size + (rcx + dx)] > 0
        const b = mask[(rcy + dx) * size + (rcx - dy)] > 0
        if (a && b) inter90++
        if (a || b) union90++
      }
    }
    const rot90IoU = union90 > 0 ? inter90 / union90 : 0
    // Rejects 5-pointed stars, text, hearts, arrows, and random shapes while
    // tolerating 1-px quantization/JPEG noise on tiny or translucent Gemini stars.
    if (rot90IoU < (rect.width <= 26 ? 0.54 : 0.56)) return null

    // Exact tight crop inside the window for the final free-form bitmap mask.
    const tight = new Uint8Array(rect.width * rect.height)
    let pixCount = 0
    for (let y = 0; y < rect.height; y++) {
      const srcOff = (rect.y + y) * size + rect.x
      for (let x = 0; x < rect.width; x++) {
        const v = mask[srcOff + x]
        if (v) { tight[y * rect.width + x] = 255; pixCount++ }
      }
    }

    const shapeScore = clamp(1 - bestMatchDist / 0.34, 0, 1)
    const concavityScore = clamp((0.62 - concaveRatio) / 0.38, 0, 1)
    const symScore = clamp((rot90IoU - 0.55) / 0.40, 0, 1)
    const tipScore = clamp((0.36 - avgTipWidth) / 0.24, 0, 1)
    const geomConfidence = 0.30 * symScore + 0.28 * concavityScore + 0.24 * shapeScore + 0.18 * tipScore

    return {
      rect,
      tightMask: tight,
      pixelCount: pixCount,
      coverage: Number((pixCount / (rect.width * rect.height)).toFixed(3)),
      geomConfidence,
      metrics: {
        fillRatio: Number(fillRatio.toFixed(3)),
        solidity: Number(solidity.toFixed(3)),
        concaveRatio: Number(concaveRatio.toFixed(3)),
        cardinalUniformity: Number(cardinalUniformity.toFixed(2)),
        avgTipWidth: Number(avgTipWidth.toFixed(2)),
        rot90IoU: Number(rot90IoU.toFixed(2)),
        matchShapesDist: Number(bestMatchDist.toFixed(3)),
      },
    }
  } finally {
    mat.delete()
    contours.delete()
    hier.delete()
    hull.delete()
  }
}

function dilateBinary(src, w, h, radius) {
  if (radius <= 0) return src
  const out = new Uint8Array(w * h)
  const r2 = radius * radius
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (src[y * w + x]) { out[y * w + x] = 255; continue }
      let hit = false
      for (let dy = -radius; dy <= radius && !hit; dy++) {
        const ny = y + dy
        if (ny < 0 || ny >= h) continue
        for (let dx = -radius; dx <= radius; dx++) {
          if (dx * dx + dy * dy > r2) continue
          const nx = x + dx
          if (nx < 0 || nx >= w) continue
          if (src[ny * w + nx]) { hit = true; break }
        }
      }
      if (hit) out[y * w + x] = 255
    }
  }
  return out
}

function verifyVideoConsistency(cv, grays, roi, winX, winY, winSize, tplMat) {
  let matched = 1
  let scoreSum = 1
  const pad = Math.max(4, Math.round(winSize * 0.12))
  const sx = Math.max(0, roi.x + winX - pad)
  const sy = Math.max(0, roi.y + winY - pad)
  const sw = Math.min(grays[0].cols - sx, winSize + pad * 2)
  const sh = Math.min(grays[0].rows - sy, winSize + pad * 2)
  if (sw < tplMat.cols || sh < tplMat.rows) return 0

  for (let f = 1; f < grays.length; f++) {
    const sub = grays[f].roi(new cv.Rect(sx, sy, sw, sh))
    const res = new cv.Mat()
    try {
      cv.matchTemplate(sub, tplMat, res, cv.TM_CCOEFF_NORMED)
      const mm = cv.minMaxLoc(res)
      const ncc = Math.max(mm.maxVal, Math.abs(mm.minVal))
      if (ncc >= 0.56) {
        matched++
        scoreSum += ncc
      }
    } finally {
      sub.delete()
      res.delete()
    }
  }
  const ratio = matched / grays.length
  const avg = scoreSum / grays.length
  return ratio >= 0.60 ? clamp(ratio * 0.55 + avg * 0.45, 0, 1) : 0
}

// Build canonical circular-arc Gemini free-form bitmap mask centered at (cx, cy).
function buildExactArcMask(cx, cy, rad, width, height, expansion = 2) {
  const pad = Math.max(0, Math.min(6, Math.round(expansion)))
  const half = Math.ceil(rad) + pad + 1
  const fx0 = clamp(Math.floor(cx - half), 0, width - 1)
  const fy0 = clamp(Math.floor(cy - half), 0, height - 1)
  const fx1 = clamp(Math.ceil(cx + half), fx0 + 1, width)
  const fy1 = clamp(Math.ceil(cy + half), fy0 + 1, height)
  const fw = fx1 - fx0
  const fh = fy1 - fy0
  const raw = new Uint8Array(fw * fh)
  for (let y = 0; y < fh; y++) {
    const py = Math.abs((fy0 + y - cy) / rad)
    for (let x = 0; x < fw; x++) {
      const px = Math.abs((fx0 + x - cx) / rad)
      if (px <= 1 && py <= 1 && Math.hypot(1 - px, 1 - py) >= 1.0) {
        raw[y * fw + x] = 255
      }
    }
  }
  const finalData = pad > 0 ? dilateBinary(raw, fw, fh, pad) : raw
  let finalCount = 0
  for (let i = 0; i < finalData.length; i++) if (finalData[i]) finalCount++
  return {
    type: 'bitmap',
    x: fx0 / width,
    y: fy0 / height,
    w: fw / width,
    h: fh / height,
    width: fw,
    height: fh,
    data: finalData,
    coverage: Number((finalCount / (fw * fh)).toFixed(3)),
    pixelCount: finalCount,
  }
}

// Signed boundary point generator for a concave 4-point circular-arc star,
// plus competing shapes (diamond, circle, 45°-rotated X-star) for rejection.
function makeArcSamplePoints(rad) {
  const arcPts = []
  const quads = [[1, 1], [-1, 1], [-1, -1], [1, -1]]
  for (let q = 0; q < 4; q++) {
    const [sx, sy] = quads[q]
    for (let k = 1; k <= 8; k++) {
      // Sample along interior of each quarter-circle (avoid noisy extreme tips).
      const ang = (0.10 + 0.80 * (k - 0.5) / 8) * (Math.PI / 2)
      const nx = -sx * Math.cos(ang)
      const ny = -sy * Math.sin(ang)
      const px = sx * rad + nx * rad
      const py = sy * rad + ny * rad
      arcPts.push({ q, px, py, ix: nx * 1.5, iy: ny * 1.5, ox: -nx * 1.5, oy: -ny * 1.5 })
    }
  }
  return arcPts
}

function makeDiamondPoints(rad) {
  const pts = []
  const d = Math.SQRT1_2
  const edges = [[0, -1, 1, 0, -d, d], [1, 0, 0, 1, -d, -d], [0, 1, -1, 0, d, -d], [-1, 0, 0, -1, d, d]]
  for (const [x0, y0, x1, y1, nx, ny] of edges) {
    for (let k = 1; k <= 6; k++) {
      const t = k / 7
      pts.push({ px: (x0 + (x1 - x0) * t) * rad, py: (y0 + (y1 - y0) * t) * rad, ix: nx * 1.5, iy: ny * 1.5, ox: -nx * 1.5, oy: -ny * 1.5 })
    }
  }
  return pts
}

function makeCirclePoints(rad) {
  const pts = []
  // Bounding-scale circle (0.80*rad) stays clearly outside the star's concave
  // waists so round pebbles and circles are rejected without hurting true stars.
  const r = rad * 0.80
  for (let k = 0; k < 24; k++) {
    const a = (k / 24) * Math.PI * 2
    const cx = Math.cos(a), cy = Math.sin(a)
    pts.push({ px: cx * r, py: cy * r, ix: -cx * 1.5, iy: -cy * 1.5, ox: cx * 1.5, oy: cy * 1.5 })
  }
  return pts
}

function makeRotatedArcPoints(rad) {
  const d = Math.SQRT1_2
  return makeArcSamplePoints(rad).map(p => ({
    px: (p.px - p.py) * d, py: (p.px + p.py) * d,
    ix: (p.ix - p.iy) * d, iy: (p.ix + p.iy) * d,
    ox: (p.ox - p.oy) * d, oy: (p.ox + p.oy) * d,
  }))
}

function evalSignedBoundary(data, w, h, cx, cy, pts, polarity = 1, threshold = 2.5) {
  let hits = 0, sum = 0, valid = 0
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]
    const xi = Math.round(cx + p.px + p.ix)
    const yi = Math.round(cy + p.py + p.iy)
    const xo = Math.round(cx + p.px + p.ox)
    const yo = Math.round(cy + p.py + p.oy)
    if (xi < 0 || yi < 0 || xo < 0 || yo < 0 || xi >= w || yi >= h || xo >= w || yo >= h) continue
    const d = (data[yi * w + xi] - data[yo * w + xo]) * polarity
    if (d > threshold) hits++
    sum += d
    valid++
  }
  if (!valid) return { frac: 0, mean: 0 }
  return { frac: hits / valid, mean: sum / valid }
}

// Secondary physics-based detector specifically for real translucent circular-arc
// Gemini/Veo watermarks layered over busy/textured backgrounds (pebbles, hair,
// embroidery, foliage, video compression) where filled templates lose NCC.
// Strictly verifies all 4 concave arcs, quadrant balance, polarity, multi-frame
// persistence, and superiority over diamond / circle / 45°-X-star distractors.
function detectGeminiSignedArc(grayRoi, frameGrays, roi, width, height, { isVideo, expansion }) {
  const rw = roi.width, rh = roi.height
  const data = grayRoi.data
  const short = Math.min(width, height)
  const minSz = Math.max(20, Math.round(short * 0.048))
  const maxSz = Math.min(Math.round(Math.min(rw, rh) * 0.72), Math.max(minSz + 4, Math.round(short * 0.135)))

  const candidates = []
  for (let sz = minSz; sz <= maxSz; sz += 2) {
    const rad = sz * 0.45
    const arcPts = makeArcSamplePoints(rad)
    const margin = Math.ceil(rad) + 3
    if (rw <= margin * 2 || rh <= margin * 2) continue

    // Coarse 2-px scan across the ROI for both light (+1) and dark (-1) marks.
    // Enforce per-quadrant balance AND tip-vs-pocket contrast right inside the
    // scan so a single bright pebble cannot hijack the slot from the real star.
    const dDiag = Math.SQRT1_2
    const tipOffs = [[0, -1], [1, 0], [0, 1], [-1, 0]].map(([dx, dy]) => [Math.round(dx * rad * 0.72), Math.round(dy * rad * 0.72)])
    const pktOffs = [[dDiag, -dDiag], [dDiag, dDiag], [-dDiag, dDiag], [-dDiag, -dDiag]].map(([dx, dy]) => [Math.round(dx * rad * 0.64), Math.round(dy * rad * 0.64)])
    for (let cy = margin; cy <= rh - margin; cy += 2) {
      for (let cx = margin; cx <= rw - margin; cx += 2) {
        let qPos = 0, qNeg = 0, sumAll = 0
        const qp = [0, 0, 0, 0], qn = [0, 0, 0, 0]
        for (let i = 0; i < arcPts.length; i++) {
          const p = arcPts[i]
          const xi = Math.round(cx + p.px + p.ix)
          const yi = Math.round(cy + p.py + p.iy)
          const xo = Math.round(cx + p.px + p.ox)
          const yo = Math.round(cy + p.py + p.oy)
          const d = data[yi * rw + xi] - data[yo * rw + xo]
          if (d > 2.5) { qPos++; qp[p.q]++ }
          else if (d < -2.5) { qNeg++; qn[p.q]++ }
          sumAll += d
        }
        const polarity = qPos >= qNeg ? 1 : -1
        const frac = (polarity > 0 ? qPos : qNeg) / arcPts.length
        if (frac < 0.80) continue
        const qArr = polarity > 0 ? qp : qn
        const minQ = Math.min(qArr[0], qArr[1], qArr[2], qArr[3]) / 8
        if (minQ < 0.625) continue
        const mean = (sumAll * polarity) / arcPts.length
        if (mean < 5.5) continue
        let tSum = 0, pSum = 0
        for (let k = 0; k < 4; k++) {
          tSum += data[(cy + tipOffs[k][1]) * rw + (cx + tipOffs[k][0])]
          pSum += data[(cy + pktOffs[k][1]) * rw + (cx + pktOffs[k][0])]
        }
        const tpDelta = ((tSum - pSum) / 4) * polarity
        if (tpDelta < 5.0) continue
        const score = frac * Math.min(1, mean / 20) * Math.min(1, tpDelta / 20) * (0.7 + 0.3 * minQ)
        candidates.push({ sz, rad, cx, cy, polarity, frac, mean, score })
      }
    }
  }
  if (!candidates.length) return null

  // Deduplicate spatially and evaluate up to top 8 distinct candidate peaks.
  candidates.sort((a, b) => b.score - a.score)
  const picked = []
  for (const cand of candidates) {
    if (picked.some(p => Math.hypot(p.cx - cand.cx, p.cy - cand.cy) < Math.min(p.sz, cand.sz) * 0.5)) continue
    picked.push(cand)
    if (picked.length >= 8) break
  }

  let bestVerified = null
  for (const best of picked) {
    const hit = verifySignedArcCandidate(best, data, rw, rh, frameGrays, roi, width, height, { isVideo, expansion })
    if (hit && (!bestVerified || hit.confidence > bestVerified.confidence)) {
      bestVerified = hit
    }
  }
  return bestVerified
}

function verifySignedArcCandidate(best, data, rw, rh, frameGrays, roi, width, height, { isVideo, expansion }) {

  // Local 1-px refinement around best coarse match (position & radius).
  let refined = best
  for (let dsz = -4; dsz <= 6; dsz += 2) {
    const sz = best.sz + dsz
    if (sz < 16) continue
    const rad = sz * 0.45
    const arcPts = makeArcSamplePoints(rad)
    const dDiag = Math.SQRT1_2
    const tipOffs = [[0, -1], [1, 0], [0, 1], [-1, 0]].map(([dx, dy]) => [Math.round(dx * rad * 0.72), Math.round(dy * rad * 0.72)])
    const pktOffs = [[dDiag, -dDiag], [dDiag, dDiag], [-dDiag, dDiag], [-dDiag, -dDiag]].map(([dx, dy]) => [Math.round(dx * rad * 0.64), Math.round(dy * rad * 0.64)])
    const margin = Math.ceil(rad) + 2
    for (let dy = -3; dy <= 3; dy++) {
      const cy = best.cy + dy
      if (cy < margin || cy > rh - margin) continue
      for (let dx = -3; dx <= 3; dx++) {
        const cx = best.cx + dx
        if (cx < margin || cx > rw - margin) continue
        const ev = evalSignedBoundary(data, rw, rh, cx, cy, arcPts, best.polarity, 2.5)
        let tSum = 0, pSum = 0
        for (let k = 0; k < 4; k++) {
          tSum += data[(cy + tipOffs[k][1]) * rw + (cx + tipOffs[k][0])]
          pSum += data[(cy + pktOffs[k][1]) * rw + (cx + pktOffs[k][0])]
        }
        const tpDelta = ((tSum - pSum) / 4) * best.polarity
        if (tpDelta < 5.0) continue
        const score = ev.frac * Math.min(1, ev.mean / 20) * Math.min(1, tpDelta / 20)
        if (score > refined.score) {
          refined = { sz, rad, cx, cy, polarity: best.polarity, frac: ev.frac, mean: ev.mean, score }
        }
      }
    }
  }

  const { rad, cx, cy, polarity } = refined
  const arcPts = makeArcSamplePoints(rad)
  // Gate 1: Every single one of the 4 concave quadrants must independently match!
  const qHits = [0, 0, 0, 0], qMeans = [0, 0, 0, 0], qCnt = [0, 0, 0, 0]
  for (const p of arcPts) {
    const xi = Math.round(cx + p.px + p.ix), yi = Math.round(cy + p.py + p.iy)
    const xo = Math.round(cx + p.px + p.ox), yo = Math.round(cy + p.py + p.oy)
    if (xi < 0 || yi < 0 || xo < 0 || yo < 0 || xi >= rw || yi >= rh || xo >= rw || yo >= rh) continue
    const d = (data[yi * rw + xi] - data[yo * rw + xo]) * polarity
    if (d > 2.5) qHits[p.q]++
    qMeans[p.q] += d
    qCnt[p.q]++
  }
  let minQFrac = 1, minQMean = Infinity, maxQMean = 0
  for (let q = 0; q < 4; q++) {
    if (!qCnt[q]) return null
    const qf = qHits[q] / qCnt[q]
    const qm = qMeans[q] / qCnt[q]
    if (qf < minQFrac) minQFrac = qf
    if (qm < minQMean) minQMean = qm
    if (qm > maxQMean) maxQMean = qm
  }
  if (refined.frac < 0.84 || minQFrac < 0.72) return null
  if (maxQMean <= 0 || minQMean < 4.0 || minQMean / maxQMean < 0.16) return null

  // Gate 2: Must decisively beat competing shapes (diamond, circle, 45° X-star).
  const diam = evalSignedBoundary(data, rw, rh, cx, cy, makeDiamondPoints(rad), polarity, 2.5)
  const circ = evalSignedBoundary(data, rw, rh, cx, cy, makeCirclePoints(rad), polarity, 2.5)
  const xstar = evalSignedBoundary(data, rw, rh, cx, cy, makeRotatedArcPoints(rad), polarity, 2.5)
  const rivalMaxFrac = Math.max(diam.frac, circ.frac, xstar.frac)
  const rivalMaxMean = Math.max(diam.mean, circ.mean, xstar.mean)
  if (refined.frac < rivalMaxFrac + 0.14) return null
  if (refined.mean < Math.max(6.0, rivalMaxMean * 1.40)) return null

  // Gate 3: Solid interior polarity check (rejects hollow rings / outlines).
  let inSum = 0, inCnt = 0, outSum = 0, outCnt = 0
  const rIn = Math.max(2, rad * 0.24)
  for (let dy = -Math.ceil(rIn); dy <= Math.ceil(rIn); dy++) {
    for (let dx = -Math.ceil(rIn); dx <= Math.ceil(rIn); dx++) {
      if (dx * dx + dy * dy > rIn * rIn) continue
      const tx = Math.round(cx + dx), ty = Math.round(cy + dy)
      if (tx >= 0 && ty >= 0 && tx < rw && ty < rh) { inSum += data[ty * rw + tx]; inCnt++ }
    }
  }
  // Sample the 4 concave outer pockets (inside bounding square, outside star).
  for (const [sx, sy] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) {
    const ox = Math.round(cx + sx * rad * 0.68)
    const oy = Math.round(cy + sy * rad * 0.68)
    if (ox >= 0 && oy >= 0 && ox < rw && oy < rh) { outSum += data[oy * rw + ox]; outCnt++ }
  }
  if (!inCnt || !outCnt) return null
  const interiorDelta = ((inSum / inCnt) - (outSum / outCnt)) * polarity
  if (interiorDelta < 3.5) return null

  // Gate 3b: All 4 cardinal tip lobes must independently stand out against the
  // adjacent outer background (average small radial triplet per tip to avoid
  // brittle 1-px noise from H.264 / YUV decoding over busy pebbles).
  let tipHits = 0
  for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
    let tipMax = -Infinity, outAvg = 0, outCnt = 0
    for (const rf of [0.64, 0.72, 0.80]) {
      const tx = Math.round(cx + dx * rad * rf), ty = Math.round(cy + dy * rad * rf)
      if (tx >= 0 && ty >= 0 && tx < rw && ty < rh) {
        const v = data[ty * rw + tx]
        if (v * polarity > tipMax) tipMax = v * polarity
      }
    }
    for (const rf of [1.14, 1.24]) {
      const ox = Math.round(cx + dx * rad * rf), oy = Math.round(cy + dy * rad * rf)
      if (ox >= 0 && oy >= 0 && ox < rw && oy < rh) { outAvg += data[oy * rw + ox] * polarity; outCnt++ }
    }
    if (!outCnt || tipMax === -Infinity) return null
    if (tipMax - outAvg / outCnt > 2.0) tipHits++
  }
  if (tipHits < 4) return null

  // Gate 3c: Cross-check local normalized cross-correlation against the exact
  // canonical arc template at (cx, cy, sz) so random texture clumps cannot pass.
  const winPad = 3
  const wSz = Math.round(refined.sz)
  const wx = Math.max(0, Math.round(cx - wSz / 2 - winPad))
  const wy = Math.max(0, Math.round(cy - wSz / 2 - winPad))
  const ww = Math.min(rw - wx, wSz + winPad * 2)
  const wh = Math.min(rh - wy, wSz + winPad * 2)
  let localNcc = 0
  if (ww >= wSz && wh >= wSz) {
    const tplArr = buildGeminiStarMask(wSz, 'arc', true)
    let tMean = 0, tCnt = wSz * wSz
    for (let i = 0; i < tCnt; i++) tMean += tplArr[i]
    tMean /= tCnt
    let tVar = 0
    for (let i = 0; i < tCnt; i++) { const d = tplArr[i] - tMean; tVar += d * d }
    let bestN = -1
    for (let sy = wy; sy <= wy + wh - wSz; sy++) {
      for (let sx = wx; sx <= wx + ww - wSz; sx++) {
        let pMean = 0
        for (let r = 0; r < wSz; r++) {
          const rOff = (sy + r) * rw + sx
          for (let c = 0; c < wSz; c++) pMean += data[rOff + c]
        }
        pMean /= tCnt
        let cov = 0, pVar = 0
        for (let r = 0; r < wSz; r++) {
          const rOff = (sy + r) * rw + sx
          const tOff = r * wSz
          for (let c = 0; c < wSz; c++) {
            const pd = data[rOff + c] - pMean
            const td = tplArr[tOff + c] - tMean
            cov += pd * td
            pVar += pd * pd
          }
        }
        const denom = Math.sqrt(pVar * tVar)
        if (denom > 0) {
          const n = (cov / denom) * polarity
          if (n > bestN) bestN = n
        }
      }
    }
    localNcc = bestN
  }
  // Translucent stars over busy high-contrast pebbles/water can have modest
  // filled-template NCC (~0.28–0.32) even when every single concave arc matches
  // across all frames and beats diamond/circle/X-star by a wide margin.
  if (localNcc < 0.25) return null

  // Gate 4: Video temporal persistence across multiple frames at the EXACT position.
  let temporalScore = 1
  if (isVideo && frameGrays.length >= 2) {
    let matched = 0, sumFrac = 0
    for (const fg of frameGrays) {
      const fEv = evalSignedBoundary(fg.data, fg.cols, fg.rows, roi.x + cx, roi.y + cy, arcPts, polarity, 2.5)
      if (fEv.frac >= 0.72 && fEv.mean >= 4.0) {
        matched++
        sumFrac += fEv.frac
      }
    }
    const ratio = matched / frameGrays.length
    if (ratio < 0.60) return null
    temporalScore = clamp(ratio * 0.55 + (sumFrac / Math.max(1, matched)) * 0.45, 0, 1)
  }

  const gcx = roi.x + cx
  const gcy = roi.y + cy
  const maskObj = buildExactArcMask(gcx, gcy, rad, width, height, expansion)
  maskObj.consistency = Number(temporalScore.toFixed(2))
  const marginScore = clamp((refined.frac - rivalMaxFrac) / 0.45, 0, 1)
  const conf = clamp(
    0.34 * refined.frac + 0.24 * minQFrac + 0.22 * marginScore + 0.20 * temporalScore,
    0, 0.96,
  )
  if (conf < 0.56) return null

  return {
    confidence: Number(conf.toFixed(2)),
    box: { x: maskObj.x, y: maskObj.y, w: maskObj.w, h: maskObj.h },
    mask: maskObj,
    method: 'gemini-signed-arc',
    metrics: {
      arcFrac: Number(refined.frac.toFixed(2)),
      minQFrac: Number(minQFrac.toFixed(2)),
      meanEdge: Number(refined.mean.toFixed(1)),
      rivalMaxFrac: Number(rivalMaxFrac.toFixed(2)),
      interiorDelta: Number(interiorDelta.toFixed(1)),
      temporalScore: Number(temporalScore.toFixed(2)),
      coverage: maskObj.coverage,
    },
  }
}

// Primary entry point: detect ONLY the Google Gemini visible four-pointed star logo.
export function detectGeminiLogo(cv, frames, width, height, {
  kind = 'image',
  expansion = 2,
  onProgress,
} = {}) {
  const started = performance.now()
  if (!Array.isArray(frames) || !frames.length || !width || !height) {
    return {
      detected: false,
      confidence: 0,
      corner: null,
      box: null,
      mask: null,
      method: 'gemini-only',
      reason: 'Gemini logo not detected.',
      elapsedMs: Math.round(performance.now() - started),
    }
  }

  const grays = []
  const refContours = []
  try {
    onProgress?.(0.20, 'Detecting Gemini logo...')
    for (const rgba of frames) grays.push(toGrayMat(cv, rgba, width, height))

    refContours.push(
      buildReferenceContour(cv, 96, 'arc'),
      buildReferenceContour(cv, 96, 0.50),
      buildReferenceContour(cv, 96, 0.56),
    )
    const validRefs = refContours.filter(Boolean)

    const isVideo = kind === 'video' && grays.length >= 2
    // Prioritize bottom-right corner first, then check remaining corners only as secondary.
    const corners = ['bottom-right', 'bottom-left', 'top-right', 'top-left']
    const short = Math.min(width, height)

    // Multi-scale template sizes covering tiny Imagen/Veo corner marks through large logos.
    // ~18% spacing prevents real-world star sizes from falling between templates.
    const sizeFracs = [0.028, 0.036, 0.044, 0.053, 0.064, 0.074, 0.086, 0.102, 0.122, 0.150]
    const rawSizes = [...new Set(sizeFracs.map(f => Math.max(14, Math.round(short * f))))]

    // Build templates once across both circular-arc and quadratic/cubic Gemini curve variants.
    const templateEntries = []
    for (const sz of rawSizes) {
      for (const curveP of ['arc', 0.50, 0.56]) {
        const mat = buildGeminiMat(cv, sz, curveP)
        templateEntries.push({ size: sz, curveP, mat })
      }
    }

    const candidates = []
    try {
      for (const corner of corners) {
        const roi = cornerROI(width, height, corner)
        const { mat: roiGray } = copyContinuousPatch(cv, grays[0], roi.x, roi.y, roi.width, roi.height)
        // For dynamic videos, compute a quick temporal-median image so moving backgrounds
        // drop out while the fixed Gemini logo stands out crisply.
        let matchSource = roiGray
        let medianMat = null
        if (isVideo && grays.length >= 3) {
          const stack = []
          for (const g of grays) {
            stack.push(copyContinuousPatch(cv, g, roi.x, roi.y, roi.width, roi.height))
          }
          const len = roi.width * roi.height
          const medData = new Uint8Array(len)
          const vals = new Uint8Array(stack.length)
          const mid = stack.length >> 1
          for (let p = 0; p < len; p++) {
            for (let f = 0; f < stack.length; f++) vals[f] = stack[f].data[p]
            vals.sort()
            medData[p] = vals[mid]
          }
          medianMat = cv.matFromArray(roi.height, roi.width, cv.CV_8UC1, medData)
          matchSource = medianMat
          for (const s of stack) s.mat.delete()
        }

        // Gather top normalized cross-correlation peaks (both light and dark polarity).
        const peaks = []
        for (const tpl of templateEntries) {
          if (tpl.size >= roi.width - 4 || tpl.size >= roi.height - 4) continue
          const res = new cv.Mat()
          try {
            cv.matchTemplate(matchSource, tpl.mat, res, cv.TM_CCOEFF_NORMED)
            const mm = cv.minMaxLoc(res)
            const posVal = mm.maxVal
            const negVal = Math.abs(mm.minVal)
            const bestVal = Math.max(posVal, negVal)
            const loc = posVal >= negVal ? mm.maxLoc : mm.minLoc
            if (bestVal >= 0.58) {
              peaks.push({ x: loc.x, y: loc.y, size: tpl.size, ncc: bestVal, tplMat: tpl.mat })
            }
          } finally {
            res.delete()
          }
        }

        onProgress?.(0.62, 'Verifying logo shape...')
        // Deduplicate & verify highest NCC peaks through strict Gemini geometry gates.
        peaks.sort((a, b) => b.ncc - a.ncc)
        const checked = []
        for (const pk of peaks.slice(0, 16)) {
          // Skip redundant overlapping scale peak near an already-checked center.
          const cx = pk.x + pk.size / 2
          const cy = pk.y + pk.size / 2
          if (checked.some(ch => Math.hypot(ch.cx - cx, ch.cy - cy) < Math.min(ch.size, pk.size) * 0.45 && ch.verified)) {
            continue
          }

          // Keep window tight around the matched star so nearby background texture
          // (grass/rocks/waves) cannot merge with the star tips.
          const pad = Math.max(4, Math.round(pk.size * 0.16))
          const wx0 = Math.max(0, pk.x - pad)
          const wy0 = Math.max(0, pk.y - pad)
          const wSize = Math.min(roi.width - wx0, roi.height - wy0, pk.size + pad * 2)
          if (wSize < 16) continue

          // Try combined polarity segmentation first; if gradient/uneven background
          // disrupts it on a strong template match, retry with local high-pass residual.
          let seg = segmentStarCandidate(cv, matchSource, wx0, wy0, wSize)
          let geom = seg ? verifyGeminiGeometry(cv, seg, validRefs) : null
          if (!geom && pk.ncc >= 0.64) {
            seg = segmentStarCandidate(cv, matchSource, wx0, wy0, wSize, { localOnly: true })
            geom = seg ? verifyGeminiGeometry(cv, seg, validRefs) : null
          }
          if (!geom) { checked.push({ cx, cy, size: pk.size, verified: false }); continue }

          let temporalScore = 1
          if (isVideo) {
            temporalScore = verifyVideoConsistency(cv, grays, roi, pk.x, pk.y, pk.size, pk.tplMat)
            if (temporalScore < 0.60) {
              checked.push({ cx, cy, size: pk.size, verified: false })
              continue
            }
          }

          // Final calibrated confidence score.
          const nccScore = clamp((pk.ncc - 0.50) / 0.42, 0, 1)
          const conf = clamp(
            isVideo
              ? 0.30 * nccScore + 0.42 * geom.geomConfidence + 0.28 * temporalScore
              : 0.38 * nccScore + 0.62 * geom.geomConfidence,
            0, 0.99,
          )
          // Prioritize verified bottom-right corner matches (every candidate here has
          // already passed all 9 strict Gemini shape/symmetry/concavity/Hu gates).
          if (conf >= 0.52) {
            // Apply modest padding dilation around the verified star contour (stays free-form!).
            const expPx = Math.max(0, Math.min(6, Math.round(expansion)))
            const gx0 = roi.x + wx0 + geom.rect.x
            const gy0 = roi.y + wy0 + geom.rect.y
            const padM = expPx
            const fx0 = clamp(gx0 - padM, 0, width - 1)
            const fy0 = clamp(gy0 - padM, 0, height - 1)
            const fx1 = clamp(gx0 + geom.rect.width + padM, fx0 + 1, width)
            const fy1 = clamp(gy0 + geom.rect.height + padM, fy0 + 1, height)
            const fw = fx1 - fx0
            const fh = fy1 - fy0
            const padded = new Uint8Array(fw * fh)
            for (let y = 0; y < geom.rect.height; y++) {
              const dstOff = (gy0 - fy0 + y) * fw + (gx0 - fx0)
              padded.set(geom.tightMask.subarray(y * geom.rect.width, (y + 1) * geom.rect.width), dstOff)
            }
            const finalData = expPx > 0 ? dilateBinary(padded, fw, fh, expPx) : padded
            let finalCount = 0
            for (let i = 0; i < finalData.length; i++) if (finalData[i]) finalCount++

            const maskObj = {
              type: 'bitmap',
              x: fx0 / width,
              y: fy0 / height,
              w: fw / width,
              h: fh / height,
              width: fw,
              height: fh,
              data: finalData,
              coverage: Number((finalCount / (fw * fh)).toFixed(3)),
              pixelCount: finalCount,
              consistency: Number(temporalScore.toFixed(2)),
            }

            candidates.push({
              corner,
              confidence: Number(conf.toFixed(2)),
              box: { x: maskObj.x, y: maskObj.y, w: maskObj.w, h: maskObj.h },
              mask: maskObj,
              metrics: { ...geom.metrics, ncc: Number(pk.ncc.toFixed(2)), temporalScore: Number(temporalScore.toFixed(2)), coverage: maskObj.coverage },
            })
            checked.push({ cx, cy, size: pk.size, verified: true })
          }
        }

  // Signed-arc fallback runs exclusively on bottom-right (Gemini's canonical corner)
  // so foliage/texture in other corners never triggers a false positive.
        if (corner === 'bottom-right' && !candidates.some(c => c.corner === corner)) {
          const arcHit = detectGeminiSignedArc(matchSource, grays, roi, width, height, { isVideo, expansion })
          if (arcHit) {
            candidates.push({ corner, ...arcHit })
          }
        }
        roiGray.delete()
        medianMat?.delete()

        // Early return if we already have a strong verified Gemini match in bottom-right!
        if (corner === 'bottom-right' && candidates.some(c => c.confidence >= 0.72)) {
          break
        }
      }
    } finally {
      for (const tpl of templateEntries) tpl.mat.delete()
    }

    if (!candidates.length) {
      return {
        detected: false,
        confidence: 0,
        corner: null,
        box: null,
        mask: null,
        method: 'gemini-template+shape',
        reason: 'Gemini logo not detected.',
        elapsedMs: Math.round(performance.now() - started),
      }
    }

    candidates.sort((a, b) => b.confidence - a.confidence)
    const br = candidates.find(c => c.corner === 'bottom-right')
    const winner = br && br.confidence >= candidates[0].confidence - 0.08 ? br : candidates[0]

    return {
      detected: true,
      confidence: winner.confidence,
      corner: winner.corner,
      box: winner.box,
      mask: winner.mask,
      method: winner.method || 'gemini-template+shape',
      metrics: winner.metrics,
      elapsedMs: Math.round(performance.now() - started),
    }
  } finally {
    for (const g of grays) g.delete()
    for (const r of refContours) r?.delete()
  }
}
