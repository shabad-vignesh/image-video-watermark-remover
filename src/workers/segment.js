// Pixel-level free-form logo segmentation using OpenCV.js.
// Produces a tight binary bitmap mask hugging the logo's actual contours
// (letters, curves, emblems, semi-transparent marks) rather than a rectangle.

const clamp = (v, min, max) => Math.max(min, Math.min(max, v))

function smoothAndRefine(cv, binMat, { expansion = 1, smoothing = 1, minSpeckArea = 4 } = {}) {
  const mats = []
  try {
    let current = binMat.clone()
    mats.push(current)

    // Remove tiny isolated noise specks while preserving hollow interiors
    // (rings, letter counters like O/A/P/R/B, outlined badges).
    const contours = new cv.MatVector()
    const hierarchy = new cv.Mat()
    mats.push(contours, hierarchy)
    cv.findContours(current.clone(), contours, hierarchy, cv.RETR_CCOMP, cv.CHAIN_APPROX_SIMPLE)
    const cleaned = cv.Mat.zeros(current.rows, current.cols, cv.CV_8UC1)
    mats.push(cleaned)
    let kept = 0
    for (let i = 0; i < contours.size(); i++) {
      const parent = hierarchy.intPtr(0, i)[3]
      if (parent !== -1) continue
      const c = contours.get(i)
      const area = cv.contourArea(c)
      const r = cv.boundingRect(c)
      c.delete()
      if (area >= minSpeckArea || r.width * r.height >= minSpeckArea * 2) {
        cv.drawContours(cleaned, contours, i, new cv.Scalar(255), -1)
        // Punch back any meaningful interior holes belonging to this outer contour.
        let child = hierarchy.intPtr(0, i)[2]
        while (child !== -1) {
          const hc = contours.get(child)
          const hArea = cv.contourArea(hc)
          hc.delete()
          // Punch back large hollow interiors (e.g. ring/circle emblems), while filling
          // tiny letter counters (A/P/R/B) so anti-aliased specks never remain trapped.
          if (hArea >= Math.max(48, current.rows * current.cols * 0.03)) {
            cv.drawContours(cleaned, contours, child, new cv.Scalar(0), -1)
          }
          child = hierarchy.intPtr(0, child)[0]
        }
        kept++
      }
    }
    if (kept > 0) current = cleaned

    if (smoothing > 0) {
      const k = Math.max(3, (Math.round(smoothing) * 2) | 1)
      const blur = new cv.Mat()
      const sm = new cv.Mat()
      mats.push(blur, sm)
      cv.GaussianBlur(current, blur, new cv.Size(k, k), Math.max(0.8, smoothing * 0.65))
      cv.threshold(blur, sm, 118, 255, cv.THRESH_BINARY)
      current = sm
    }

    if (expansion !== 0) {
      const r = Math.min(12, Math.abs(Math.round(expansion)))
      const k = r * 2 + 1
      const se = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k, k))
      const out = new cv.Mat()
      mats.push(se, out)
      if (expansion > 0) cv.dilate(current, out, se)
      else cv.erode(current, out, se)
      current = out
    }

    const result = new Uint8Array(current.data)
    return result
  } finally {
    for (const m of mats) m.delete()
  }
}

function cropMaskToTightBounds(data, width, height, roiX, roiY, imgW, imgH) {
  let minX = width, minY = height, maxX = -1, maxY = -1, count = 0
  for (let y = 0; y < height; y++) {
    const off = y * width
    for (let x = 0; x < width; x++) {
      if (data[off + x]) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
        count++
      }
    }
  }
  if (!count || maxX < minX || maxY < minY) return null

  const tw = maxX - minX + 1
  const th = maxY - minY + 1
  const tight = new Uint8Array(tw * th)
  for (let y = 0; y < th; y++) {
    const srcOff = (minY + y) * width + minX
    tight.set(data.subarray(srcOff, srcOff + tw), y * tw)
  }

  return {
    type: 'bitmap',
    x: (roiX + minX) / imgW,
    y: (roiY + minY) / imgH,
    w: tw / imgW,
    h: th / imgH,
    width: tw,
    height: th,
    data: tight,
    coverage: Number((count / (tw * th)).toFixed(3)),
    pixelCount: count,
  }
}

// Segment the exact pixel-level logo shape inside a normalized bounding box
// (with a modest margin so curved edges and thin outer strokes are preserved).
export function segmentRegion(cv, rgbaFrames, width, height, normBox, {
  sensitivity = 0.55,
  expansion = 2,
  smoothing = 1,
  marginFrac = 0.14,
} = {}) {
  const frames = Array.isArray(rgbaFrames) ? rgbaFrames : [rgbaFrames]
  if (!frames.length || !normBox || !width || !height) return null

  const sens = clamp(Number(sensitivity) || 0.55, 0.1, 1.0)
  const bx = Math.round(normBox.x * width)
  const by = Math.round(normBox.y * height)
  const bw = Math.max(4, Math.round(normBox.w * width))
  const bh = Math.max(4, Math.round(normBox.h * height))
  const pad = Math.max(3, Math.round(Math.min(bw, bh) * marginFrac))

  const x0 = clamp(bx - pad, 0, width - 1)
  const y0 = clamp(by - pad, 0, height - 1)
  const x1 = clamp(bx + bw + pad, x0 + 1, width)
  const y1 = clamp(by + bh + pad, y0 + 1, height)
  const rw = x1 - x0
  const rh = y1 - y0
  const len = rw * rh

  const mats = []
  try {
    const grayRois = []
    const resStacks = []
    const edgeStacks = []

    const blurSigma = Math.max(4, Math.min(13, Math.round(Math.min(rw, rh) * 0.10)))
    const blurK = Math.max(3, (blurSigma * 2) | 1)

    for (const rgba of frames) {
      const full = new cv.Mat(height, width, cv.CV_8UC4)
      const fullGray = new cv.Mat()
      mats.push(full, fullGray)
      full.data.set(rgba)
      cv.cvtColor(full, fullGray, cv.COLOR_RGBA2GRAY)
      const roiGray = fullGray.roi(new cv.Rect(x0, y0, rw, rh))
      const blur = new cv.Mat()
      const resLight = new cv.Mat()
      const resDark = new cv.Mat()
      const res = new cv.Mat()
      const gx = new cv.Mat(), gy = new cv.Mat(), ax = new cv.Mat(), ay = new cv.Mat(), edge = new cv.Mat()
      mats.push(roiGray, blur, resLight, resDark, res, gx, gy, ax, ay, edge)

      cv.GaussianBlur(roiGray, blur, new cv.Size(blurK, blurK), blurSigma)
      // Use polarity-aware residual so dark hollow centers inside bright rings/letters
      // (and bright halos around dark logos) are excluded from the foreground mask.
      cv.subtract(roiGray, blur, resLight)
      cv.subtract(blur, roiGray, resDark)
      // Determine polarity against the ROI's outer border background mean so dark
      // hollow interiors of bright rings/letters (and bright halos around dark logos)
      // stay unselected instead of getting filled by absdiff.
      let bSum = 0, bCount = 0
      for (let x = 0; x < rw; x++) {
        bSum += roiGray.data[x] + roiGray.data[(rh - 1) * rw + x]
        bCount += 2
      }
      for (let y = 1; y < rh - 1; y++) {
        bSum += roiGray.data[y * rw] + roiGray.data[y * rw + rw - 1]
        bCount += 2
      }
      const bgMean = bCount ? bSum / bCount : 128
      let maxAbove = 0, maxBelow = 0
      let sumAbove = 0, sumBelow = 0
      for (let i = 0; i < len; i++) {
        const d = roiGray.data[i] - bgMean
        if (d > 0) { sumAbove += d * d; if (d > maxAbove) maxAbove = d }
        else { const ad = -d; sumBelow += ad * ad; if (ad > maxBelow) maxBelow = ad }
      }
      if (sumAbove > sumBelow * 1.4 && maxAbove > 12) {
        resLight.copyTo(res)
      } else if (sumBelow > sumAbove * 1.4 && maxBelow > 12) {
        resDark.copyTo(res)
      } else {
        cv.absdiff(roiGray, blur, res)
      }
      cv.Sobel(roiGray, gx, cv.CV_16S, 1, 0, 3)
      cv.Sobel(roiGray, gy, cv.CV_16S, 0, 1, 3)
      cv.convertScaleAbs(gx, ax)
      cv.convertScaleAbs(gy, ay)
      cv.addWeighted(ax, 0.5, ay, 0.5, 0, edge)

      grayRois.push(roiGray)
      resStacks.push(new Uint8Array(res.data))
      edgeStacks.push(new Uint8Array(edge.data))
    }

    // Check if video frames have changing backgrounds; if so, take the
    // low-percentile (persistent) residual/edge map so only static logo pixels survive.
    let dynamicBg = false
    if (grayRois.length >= 2) {
      let diffSum = 0
      for (let f = 1; f < grayRois.length; f++) {
        const a = grayRois[f - 1].data
        const b = grayRois[f].data
        for (let p = 0; p < len; p += 2) diffSum += Math.abs(a[p] - b[p])
      }
      dynamicBg = (diffSum / ((grayRois.length - 1) * Math.ceil(len / 2))) >= 4.0
    }

    const resMap = new Uint8Array(len)
    const edgeMap = new Uint8Array(len)
    if (dynamicBg) {
      const pick = resStacks.length >= 4 ? 1 : 0
      const vals = new Uint8Array(resStacks.length)
      for (let p = 0; p < len; p++) {
        for (let f = 0; f < resStacks.length; f++) vals[f] = resStacks[f][p]
        vals.sort()
        resMap[p] = vals[pick]
        for (let f = 0; f < edgeStacks.length; f++) vals[f] = edgeStacks[f][p]
        vals.sort()
        edgeMap[p] = vals[pick]
      }
    } else {
      resMap.set(resStacks[0])
      edgeMap.set(edgeStacks[0])
    }

    const resMat = cv.matFromArray(rh, rw, cv.CV_8UC1, resMap)
    const edgeMat = cv.matFromArray(rh, rw, cv.CV_8UC1, edgeMap)
    mats.push(resMat, edgeMat)

    // Combine high-pass residual (captures filled logos & semi-transparent marks)
    // with edge magnitude (captures outlines & thin curved strokes).
    const combined = new cv.Mat()
    const binOtsu = new cv.Mat()
    const binAdapt = new cv.Mat()
    const canny = new cv.Mat()
    mats.push(combined, binOtsu, binAdapt, canny)

    cv.addWeighted(resMat, 0.65, edgeMat, 0.35, 0, combined)

    // Sensitivity lowers/raises the binary threshold smoothly (higher sens = more pixels captured).
    const otsuVal = cv.threshold(combined, binOtsu, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU)
    const scaledThresh = clamp(Math.round(otsuVal * (1.32 - sens * 0.78)), 5, 220)
    cv.threshold(combined, binOtsu, scaledThresh, 255, cv.THRESH_BINARY)

    // Adaptive thresholding picks up faint semi-transparent details across uneven backgrounds.
    const adaptBlock = Math.max(7, (Math.round(Math.min(rw, rh) * 0.28) | 1))
    const adaptC = Math.round(14 - sens * 10) // 13 (strict) → 4 (sensitive)
    cv.adaptiveThreshold(grayRois[0], binAdapt, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, adaptBlock, adaptC)
    // Invert if the mark is dark-on-light (minority pixels should be foreground).
    let whiteCount = 0
    for (let i = 0; i < len; i++) if (binAdapt.data[i]) whiteCount++
    if (whiteCount > len * 0.55) cv.bitwise_not(binAdapt, binAdapt)

    // Canny contours help preserve crisp curved boundaries & hollow emblems.
    const cLow = clamp(Math.round(70 - sens * 45), 15, 70)
    const cHigh = clamp(cLow * 2.5, 40, 180)
    cv.Canny(grayRois[0], canny, cLow, cHigh)

    // Merge primary residual mask with Canny edges, and intersect adaptive mask with
    // pixels inside the detected logo core so background speckles outside never join.
    const merged = cv.Mat.zeros(rh, rw, cv.CV_8UC1)
    mats.push(merged)
    const inCore = new Uint8Array(len)
    const cx0 = clamp(bx - x0, 0, rw - 1)
    const cy0 = clamp(by - y0, 0, rh - 1)
    const cx1 = clamp(bx + bw - x0, cx0 + 1, rw)
    const cy1 = clamp(by + bh - y0, cy0 + 1, rh)
    for (let y = cy0; y < cy1; y++) {
      inCore.fill(1, y * rw + cx0, y * rw + cx1)
    }

    // Also evaluate peak/mean residual inside core to avoid filling hollow interiors
    // where a bright surrounding ring raises the local Gaussian average.
    const adaptResFloor = Math.max(8, Math.round(scaledThresh * 0.72))
    let resFloor = Math.max(5, Math.round(16 - sens * 12))
    if (dynamicBg) {
      resFloor = Math.max(4, Math.round(resFloor * 0.7))
    }

    for (let i = 0; i < len; i++) {
      const strong = binOtsu.data[i] > 0
      const edgeHit = canny.data[i] > 0 && resMap[i] >= resFloor
      const adaptHit = binAdapt.data[i] > 0 && resMap[i] >= adaptResFloor && edgeMap[i] >= resFloor && inCore[i]
      if (strong || edgeHit || adaptHit) {
        merged.data[i] = 255
      }
    }

    // Close tiny 1-pixel gaps inside curved strokes without bloating the shape.
    const closeK = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(3, 3))
    const closed = new cv.Mat()
    mats.push(closeK, closed)
    cv.morphologyEx(merged, closed, cv.MORPH_CLOSE, closeK)

    // Fill fully enclosed interior holes of solid shapes/badges ONLY if their
    // contrast isn't plain transparent background (e.g. keep ring interiors open when clear!).
    const extContours = new cv.MatVector()
    const extHier = new cv.Mat()
    mats.push(extContours, extHier)
    cv.findContours(closed.clone(), extContours, extHier, cv.RETR_CCOMP, cv.CHAIN_APPROX_SIMPLE)
    const filled = closed.clone()
    mats.push(filled)
    for (let i = 0; i < extContours.size(); i++) {
      const c = extContours.get(i)
      const area = cv.contourArea(c)
      const isHole = extHier.intPtr(0, i)[3] !== -1
      // Fill only tiny pinholes inside letter strokes; keep hollow ring interiors open.
      if (isHole && area < Math.max(12, len * 0.004)) {
        cv.drawContours(filled, extContours, i, new cv.Scalar(255), -1)
      }
      c.delete()
    }

    // For dynamic videos, enforce temporal consistency by masking out any pixel
    // that failed to show either residual or edge persistence across frames.
    if (dynamicBg) {
      let peakRes = 0
      for (let i = 0; i < len; i++) if (resMap[i] > peakRes) peakRes = resMap[i]
      const persistFloor = Math.max(4, Math.round(peakRes * (0.20 - sens * 0.10)))
      for (let i = 0; i < len; i++) {
        if (filled.data[i] && resMap[i] < persistFloor && edgeMap[i] < persistFloor) {
          filled.data[i] = 0
        }
      }
    }

    const minSpeck = Math.max(3, Math.round(Math.min(rw, rh) * 0.04))
    const refined = smoothAndRefine(cv, filled, { expansion, smoothing, minSpeckArea: minSpeck })
    const bitmap = cropMaskToTightBounds(refined, rw, rh, x0, y0, width, height)

    // Measure mask consistency across video frames (fraction of mask pixels present per frame).
    let consistency = 1
    if (bitmap && grayRois.length >= 2) {
      let peakR = 1
      for (let i = 0; i < len; i++) if (resMap[i] > peakR) peakR = resMap[i]
      const floor = Math.max(4, Math.round(peakR * 0.14))
      let totalHits = 0
      let totalCount = 0
      for (let f = 0; f < resStacks.length; f++) {
        const rs = resStacks[f]
        const es = edgeStacks[f]
        for (let i = 0; i < len; i++) {
          if (!refined[i]) continue
          totalCount++
          if (rs[i] >= floor || es[i] >= floor) totalHits++
        }
      }
      consistency = totalCount ? clamp(totalHits / totalCount, 0, 1) : 1
    }

    if (!bitmap) return null
    return { ...bitmap, consistency: Number(consistency.toFixed(2)) }
  } finally {
    for (const m of mats) m.delete()
  }
}
