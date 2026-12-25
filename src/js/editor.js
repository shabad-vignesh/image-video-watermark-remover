import { buildEdgeMap, Selection } from './selection.js'
import { LIMITS, validateDimensions, validateFile, memoryWarning } from './file-validator.js'
import { enhanceImage, processImage } from './image-processor.js'
import { analysisSize, detectMediaLogo, segmentMediaRegion } from './detector.js'
import { inspectProvenance } from './provenance.js'
import { aspectRatioLabel } from '../workers/detect.js'
import {
  detectUpscaleCapabilities, estimateOutputBytes, formatBitrate,
  imageTargetDimensions, needsEnhancement, recommendBitrateKbps,
  recommendedVideoPreset, upscaleMemoryWarning, videoTargetDimensions,
} from './upscale.js'
import { $, bytes, downloadName, freeMedia, loadMedia, message, sampleFile } from './utils.js'

const ALL_TOOLS = ['auto', 'lasso', 'magnetic', 'brush', 'eraser', 'rect']
const toolHints = {
  auto: 'Auto Snap mode. Drag over a logo to snap the selection to its exact contour, or use Smart Brush / Eraser to refine.',
  lasso: 'Drag around the logo to draw a free-form selection shape.',
  magnetic: 'Drag along the logo outline — points automatically snap to nearby detected edges.',
  brush: 'Paint over the logo to add pixels to your free-form mask.',
  eraser: 'Paint over unwanted background pixels to erase them from the selection.',
  rect: 'Optional fallback rectangle. Drag to select or use handles to resize.',
}
const tips = toolHints.auto
const levels = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4]
const supported = () => window.Worker && window.WebAssembly && window.createImageBitmap &&
  window.OffscreenCanvas?.prototype.convertToBlob && window.ResizeObserver && window.AbortController &&
  document.createElement('canvas').getContext('2d')

export function initEditor(kind, video) {
  const limits = LIMITS[kind]
  const editor = document.querySelector('.editor')
  const original = $('source')
  const viewport = $('viewport')
  const download = $('download')
  const comparison = $('comparison')
  const split = comparison.querySelector('input')
  const progress = document.querySelector('progress')
  let session, selection, operation, output, zoom = 1
  let lastSnapBox = null, cachedFrames = null, refineTimer = null
  let cleanedBlob = null, enhancedBlob = null, capabilities = null, editedHeightLast = false
  let lastRepairedBounds = null, lastRunMode = null, lastEnhanceSig = '', compareWithCleaned = false
  let reencodeBusy = false, isSampleMedia = false, verifiedOutputInfo = null
  detectUpscaleCapabilities().then(cap => { capabilities = cap })

  $('limits').textContent = `· ${limits.maxBytes / 1024 ** 2} MB max` + (video ? ` · ${limits.maxDuration}s max` : '')
  if (!supported()) {
    message('error','Local processing needs WebAssembly, workers and OffscreenCanvas. Update your browser or try a recent version of Chrome or Edge.')
    $('drop').inert = true
    return {}
  }

  function onProgress(fraction, text) {
    if (fraction == null) progress.removeAttribute('value')
    else progress.value = fraction
    $('progress-text').textContent = text
  }

  async function run(label, work) {
    if (operation) return
    operation = new AbortController()
    const signal = operation.signal
    video?.pause()
    message('notice')
    message('error')
    $('busy').hidden = false
    $('drop').inert = $('studio').inert = true
    onProgress(null, label)
    try {
      await work(signal)
    } catch (error) {
      if (signal.aborted) message('notice', 'Cancelled. You can try again.')
      else message('error', error instanceof TypeError || error instanceof DOMException
        ? 'Could not read the media or load the editor. Check your connection, close other tabs and retry with a smaller file.'
        : error.message || 'Processing failed. Try a smaller file.')
    } finally {
      $('busy').hidden = true
      $('drop').inert = $('studio').inert = false
      operation = null
      const status = !$('error').hidden ? $('error') : $('notice')
      if (!status.hidden) status.scrollIntoView({block:'nearest'})
    }
  }

  function edit() {
    if (output) URL.revokeObjectURL(output)
    output = null
    cleanedBlob = enhancedBlob = null
    lastEnhanceSig = ''
    lastRunMode = null
    compareWithCleaned = false
    download.removeAttribute('href')
    download.hidden = $('saved-info').hidden = $('dl-note').hidden = $('review').hidden = comparison.hidden = $('export-panel').hidden = true
    $('zoom-fix').hidden = $('rerun').hidden = $('enhance-stale').hidden = true
    if (!video) {
      $('compare-mode').hidden = true
      freeMedia($('compare-base'))
      $('compare-base').hidden = true
    }
    $('process').hidden = $('mask').hidden = false
    $('selection-panel').open = true
    freeMedia($('clean'))
    if (video) {
      $('clean').hidden = true
      $('preview').hidden = false
      video.reset()
    }
    if (zoom !== 1) setZoom(1)
    message('hint', toolHints[selection?.tool] || tips)
    message('notice')
    message('error')
  }

  function setDetectCard({ state = 'hidden', status = '', score = null, detail = '', showAdjust = false } = {}) {
    const card = $('detect-card')
    if (state === 'hidden') {
      card.hidden = true
      card.dataset.state = ''
      return
    }
    card.hidden = false
    card.dataset.state = state
    $('detect-status').textContent = status
    const hasScore = Number.isFinite(score)
    $('detect-score').hidden = !hasScore
    $('detect-meter').hidden = !hasScore
    if (hasScore) {
      const pct = Math.round(Math.max(0, Math.min(1, score)) * 100)
      $('detect-score').textContent = `${pct}% confidence`
      $('detect-bar').style.width = `${pct}%`
    }
    $('detect-detail').textContent = detail
    $('adjust').hidden = !showAdjust
  }

  function release() {
    video?.pause()
    clearTimeout(refineTimer)
    edit()
    selection?.destroy()
    selection = session = lastSnapBox = cachedFrames = lastRepairedBounds = null
    freeMedia(original)
    $('permission').checked = false
    $('studio').hidden = true
    $('drop').hidden = false
    editor.classList.remove('loaded')
    setDetectCard({ state: 'hidden' })
    message('provenance-note')
    message('memory')
  }

  function maskOptions() {
    return {
      sensitivity: Number($('sensitivity').value) / 100,
      expansion: Number($('expansion').value),
      feather: Number($('feather').value),
      smoothing: Number($('smoothing').value),
    }
  }

  function sync() {
    const box = selection.bounds
    const hasRect = selection.mask.some(s => s.type === 'rect')
    $('width').disabled = $('height').disabled = !hasRect
    $('width').value = box?.width ?? ''
    $('height').value = box?.height ?? ''
    $('undo').disabled = !selection.canUndo
    $('redo').disabled = !selection.canRedo
    $('reset').disabled = !selection.mask.length
    $('preset').value = ''
  }

  async function ensureEdgeMap() {
    if (!session || !selection) return
    const size = analysisSize(session.width, session.height, 640)
    const canvas = new OffscreenCanvas(size.width, size.height)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    try {
      ctx.drawImage(original, 0, 0, size.width, size.height)
      const data = ctx.getImageData(0, 0, size.width, size.height).data
      selection.setEdgeMap(buildEdgeMap(data, size.width, size.height))
    } catch {
      // Edge snapping degrades gracefully to free-form drawing.
    } finally {
      canvas.width = canvas.height = 0
    }
  }

  function setTool(name) {
    if (!ALL_TOOLS.includes(name)) return
    if (!$('review').hidden) edit()
    selection.setTool(name)
    for (const tool of ALL_TOOLS) $(tool).setAttribute('aria-pressed', String(tool === name))
    $('size-field').hidden = name !== 'brush' && name !== 'eraser'
    if (name === 'magnetic') ensureEdgeMap()
    message('hint', toolHints[name] || tips)
  }

  function preset(corner) {
    setTool('rect')
    if (corner) selection.preset(corner)
    else $('mask').focus()
    $('preset').value = corner
  }

  function layout() {
    if (!session || !viewport.clientWidth) return
    const {width, height} = session
    const ratio = Math.min(viewport.clientWidth / width, viewport.clientHeight / height) * zoom
    $('stage').style.width = `${width * ratio}px`
    $('stage').style.height = `${height * ratio}px`
    $('fit').textContent = Math.round(zoom * 100) + '%'
    $('out').disabled = zoom === levels.at(0)
    $('in').disabled = zoom === levels.at(-1)
    if (!$('zoom-fix').hidden && $('zoom-fix').lastChild) {
      $('zoom-fix').lastChild.textContent = zoom > 1.2 ? 'Fit view' : 'Inspect repair'
    }
  }

  function setZoom(value) {
    const sw = viewport.scrollWidth || viewport.clientWidth || 1
    const sh = viewport.scrollHeight || viewport.clientHeight || 1
    const fractionX = (viewport.scrollLeft + viewport.clientWidth / 2) / sw
    const fractionY = (viewport.scrollTop + viewport.clientHeight / 2) / sh
    zoom = value
    layout()
    viewport.scrollLeft = fractionX * viewport.scrollWidth - viewport.clientWidth / 2
    viewport.scrollTop = fractionY * viewport.scrollHeight - viewport.clientHeight / 2
  }

  function formatCorner(corner) {
    if (!corner) return ''
    return corner.replace('-', ' ').replace(/^./, c => c.toUpperCase())
  }

  async function snapBox(hintBox, { silent = false } = {}) {
    if (!session || !selection || !hintBox) return
    const opts = maskOptions()
    const runSnap = async signal => {
      const size = analysisSize(session.width, session.height)
      const frames = cachedFrames || (video
        ? await video.sampleFrames(5, session.duration, size.width, size.height, signal)
        : [session.file])
      if (video && !cachedFrames) cachedFrames = frames
      signal.throwIfAborted()
      const res = await segmentMediaRegion({
        frames, width: size.width, height: size.height, box: hintBox,
        sensitivity: opts.sensitivity, expansion: opts.expansion, smoothing: opts.smoothing,
        signal, onProgress: silent ? undefined : onProgress,
      })
      signal.throwIfAborted()
      if (res?.mask) {
        lastSnapBox = hintBox
        selection.setBitmapMask(res.mask, { replace: true })
        const box = selection.bounds
        const pct = Math.round((res.mask.coverage ?? 1) * 100)
        setDetectCard({
          state: 'found',
          status: 'Logo shape snapped',
          score: null,
          showAdjust: true,
          detail: `${box.width} × ${box.height} px · ${pct}% tight shape (${res.elapsedMs} ms). Refine with Smart Brush, Eraser, or sliders.`,
        })
      } else if (!silent) {
        setDetectCard({
          state: 'none',
          status: 'No clear shape inside selection',
          showAdjust: true,
          detail: 'Try adjusting Sensitivity, or draw directly with Free-form Lasso or Smart Brush.',
        })
      }
    }
    if (silent) {
      const ctrl = new AbortController()
      try { await runSnap(ctrl.signal) } catch {}
    } else {
      await run('Snapping to logo shape…', runSnap)
    }
  }

  async function detectCurrent(signal) {
    if (!session || !selection) return
    const { width, height, file } = session
    const size = analysisSize(width, height)
    const opts = maskOptions()
    onProgress(null, 'Detecting Gemini logo...')
    setDetectCard({
      state: 'working',
      status: 'Detecting Gemini logo...',
      detail: video
        ? `Analyzing multiple frames across ${width} × ${height} (${aspectRatioLabel(width, height)}) for the fixed Gemini four-pointed star.`
        : `Scanning corner regions of ${width} × ${height} (${aspectRatioLabel(width, height)}) for the Gemini four-pointed star.`,
    })
    const frames = video
      ? await video.sampleFrames(5, session.duration, size.width, size.height, signal)
      : [file]
    if (video) cachedFrames = frames
    signal.throwIfAborted()
    const result = await detectMediaLogo({
      frames, width: size.width, height: size.height, kind,
      sensitivity: opts.sensitivity, expansion: opts.expansion, smoothing: opts.smoothing,
      signal,
      onProgress: (frac, msg) => {
        onProgress(frac, msg)
        if (msg === 'Verifying logo shape...') {
          setDetectCard({
            state: 'working',
            status: 'Verifying logo shape...',
            detail: 'Checking concave four-pointed star geometry, 4-fold symmetry, and transparency.',
          })
        }
      },
    })
    signal.throwIfAborted()
    if (result.detected && result.mask) {
      lastSnapBox = result.box
      setTool('auto')
      selection.setBitmapMask(result.mask, { replace: true })
      const box = selection.bounds
      const tightNote = ` · ${Math.round(result.mask.coverage * 100)}% tight shape`
      setDetectCard({
        state: 'found',
        status: 'Gemini logo detected.',
        score: result.confidence,
        showAdjust: true,
        detail: `Selection ready. ${formatCorner(result.corner)} · ${box.width} × ${box.height} px${tightNote} · ${result.elapsedMs} ms.`,
      })
      message('hint', 'Selection ready. Confirm authorization under applicable provider terms and click Remove Logo.')
    } else {
      lastSnapBox = null
      selection.reset()
      setTool('auto')
      setDetectCard({
        state: 'none',
        status: 'Gemini logo not detected.',
        detail: isSampleMedia
          ? 'Built-in sample uses text ("SAMPLE"), not a Gemini star, so detection intentionally skips it. Select a corner preset to try manual removal.'
          : 'No verified Gemini four-pointed star found. If this clip uses a different visible corner label (such as Veo or Flow) or the star is clipped by glare, select it manually with Rectangle or Smart Brush.',
        showAdjust: false,
      })
      message('hint', 'Gemini logo not detected. Automatic removal is disabled while detection is uncertain.')
    }
  }

  async function redetect() {
    if (!session || operation) return
    await run('Detecting Gemini logo...', async signal => {
      edit()
      await detectCurrent(signal)
    })
  }

  async function open(file, sample = false) {
    await run('Analyzing media...', async signal => {
      setDetectCard({ state: 'working', status: 'Analyzing media...', detail: 'Checking format, dimensions, and aspect ratio locally.' })
      if (sample) file = await sampleFile(kind, signal)
      const mime = await validateFile(file, kind)
      signal.throwIfAborted()
      if (file.type !== mime) file = new File([file], file.name, {type:mime})
      // Inspect container metadata before allocating a browser video frame.
      const info = video ? await video.probeVideo(file, {signal, onProgress}) : {}
      signal.throwIfAborted()
      release()
      try {
        await loadMedia(original, URL.createObjectURL(file), signal)
        const width = video ? original.videoWidth : original.naturalWidth
        const height = video ? original.videoHeight : original.naturalHeight
        validateDimensions(width, height, kind, info.duration)
        session = { ...info, width, height, file }
        isSampleMedia = !!sample
        verifiedOutputInfo = null
        $('filename').textContent = file.name
        const stats = [`${width} × ${height} (${aspectRatioLabel(width, height)})`, bytes(file.size)]
        if (video) {
          const br = info.bitrateKbps || Math.round((file.size * 8) / (Math.max(0.1, info.duration) * 1000))
          stats.push(`${Number(info.duration.toFixed(2))} s`, `${Number(info.fps.toFixed(3))} fps`,
            formatBitrate(br), info.audioCodec ? info.audioCodec.toUpperCase() + ' audio' : 'No audio')
          video.setup(info)
        } else {
          $('format').value = mime
          $('quality-field').hidden = mime === 'image/png'
        }
        $('metadata').textContent = stats.join('  ·  ')
        message('memory', memoryWarning(width, height, kind, file.size))
        inspectProvenance(file).then(prov => {
          if (session?.file === file && prov?.summary) message('provenance-note', prov.summary)
        }).catch(() => {})
        $('drop').hidden = true
        $('studio').hidden = false
        editor.classList.add('loaded')
        $('width').max = width
        $('height').max = height
        $('size').max = Math.max(1, Math.floor(Math.min(width, height) * .36))
        $('size').value = Math.min(80, Math.round(Math.min(width, height) * .05))
        selection = new Selection($('mask'), {
          width, height,
          onEdit() { video?.pause(); edit() },
          onChange: sync,
          onSnapRequest: box => snapBox(box),
        })
        selection.setMaskOpacity(Number($('opacity').value) / 100)
        setTool('auto')
        sync()
        updateBrush()
        zoom = 1
        layout()
        try {
          await detectCurrent(signal)
        } catch (error) {
          if (signal.aborted) throw error
          setDetectCard({
            state: 'none',
            status: 'Automatic detection unavailable',
            detail: error?.message || 'Select the region manually or try Reset Detection.',
            showAdjust: false,
          })
          message('hint', tips)
        }
      } catch (error) {
        release()
        throw error
      }
    })
    if (session && $('error').hidden) $('filename').focus({preventScroll:true})
  }

  function currentExportTarget() {
    if (!session) return { width: 0, height: 0, scale: 1, capped: false }
    const preset = $('export-res').value
    if (video) return videoTargetDimensions(session.width, session.height, preset)
    return imageTargetDimensions(session.width, session.height, preset, {
      width: $('custom-w').value,
      height: $('custom-h').value,
      lockAspect: $('lock-aspect').checked,
      editedHeight: editedHeightLast,
    })
  }

  function enhanceSignature() {
    if (!session) return ''
    return [
      $('export-res').value,
      video ? $('bitrate').value : `${$('custom-w').value}x${$('custom-h').value}:${$('lock-aspect').checked}`,
      $('upscale-mode').value,
      $('enh-sharpen').checked ? 1 : 0,
      $('enh-denoise').checked ? 1 : 0,
      $('enh-deblock').checked ? 1 : 0,
    ].join('|')
  }

  function formatSummary(blob, w, h, { enhanced = false, probed = null } = {}) {
    const outW = probed?.width || w
    const outH = probed?.height || h
    const base = `${blob.type.split('/')[1].toUpperCase()} · ${bytes(blob.size)} · ${outW} × ${outH}`
    if (!video || !session) return enhanced ? `${base} (enhanced)` : base
    const info = probed || session
    const dur = info.duration ? `${Number(info.duration.toFixed(1))} s` : ''
    const fps = info.fps ? `${Number(info.fps.toFixed(2))} fps` : ''
    const br = info.duration ? formatBitrate((blob.size * 8) / (Math.max(0.1, info.duration) * 1000)) : ''
    const aud = info.audioCodec ? `${info.audioCodec.toUpperCase()} audio verified` : 'No audio'
    return [base, dur, fps, br, aud].filter(Boolean).join(' · ')
  }

  async function probeExportedVideo(blob, signal) {
    if (!video || !blob?.size) return null
    try {
      const ext = blob.type.includes('webm') ? 'webm' : 'mp4'
      return await video.probeVideo(new File([blob], `output.${ext}`, { type: blob.type }), { signal })
    } catch {
      return null
    }
  }

  function updateEnhanceButtonState(active) {
    const stale = !!enhancedBlob && enhanceSignature() !== lastEnhanceSig
    $('enhance').hidden = !active
    $('enhance-stale').hidden = !stale
    if (active) {
      $('enhance').lastChild.textContent = enhancedBlob && stale ? 'Re-apply enhancement' : 'Apply enhancement'
    }
  }

  function refreshExportUI({ autoBitrate = false } = {}) {
    if (!session || $('export-panel').hidden) return
    const target = currentExportTarget()
    const sharpen = $('enh-sharpen').checked
    const denoise = $('enh-denoise').checked
    const deblock = $('enh-deblock').checked
    const mode = $('upscale-mode').value
    const active = needsEnhancement({
      srcWidth: session.width, srcHeight: session.height,
      dstWidth: target.width, dstHeight: target.height,
      denoise, sharpen, deblock,
    })

    if (!video) {
      $('custom-res').hidden = $('export-res').value !== 'custom'
      if ($('export-res').value === 'custom') {
        if (editedHeightLast) $('custom-w').value = target.width
        else $('custom-h').value = target.height
      }
    } else if (autoBitrate) {
      const rec = recommendBitrateKbps(target.width, target.height, session.fps) / 1000
      $('bitrate').value = Math.max(1, Math.min(45, rec))
    }
    if (video) $('bitrate-value').value = `${Number($('bitrate').value).toFixed(1)} Mbps`

    const scaleText = target.scale !== 1 ? ` (${target.scale}×)` : ''
    const capText = target.capped ? ' · capped to browser limit' : ''
    $('export-dims').textContent = `Output: ${target.width} × ${target.height} px${scaleText}${capText}`

    const estBytes = estimateOutputBytes({
      width: target.width, height: target.height,
      duration: session.duration || 0,
      bitrateKbps: video ? Number($('bitrate').value) * 1000 : 0,
      format: video ? 'video/mp4' : $('format').value,
      quality: video ? 0.95 : Number($('quality').value) / 100,
      isVideo: !!video, sharpen, denoise,
    })
    $('export-est').textContent = active
      ? `Estimated size: ~${bytes(estBytes)}`
      : 'Original processed output — no extra re-encoding needed.'

    const memMsg = upscaleMemoryWarning(target.width, target.height, !!video)
    $('export-mem').textContent = memMsg
    $('export-mem').hidden = !memMsg

    const noteEl = $('upscale-note')
    if (mode === 'ai-ultra') {
      noteEl.hidden = false
      noteEl.textContent = capabilities?.aiNotice || 'No local Real-ESRGAN/ONNX model bundled; falling back to OpenCV Lanczos4 + adaptive enhancement (conventional, not AI super-resolution).'
    } else {
      noteEl.hidden = true
    }

    updateEnhanceButtonState(active)
    if (!active && cleanedBlob && enhancedBlob) {
      enhancedBlob = null
      lastEnhanceSig = ''
      compareWithCleaned = false
      if (!video) {
        $('compare-mode').hidden = true
        freeMedia($('compare-base'))
        $('compare-base').hidden = true
        const url = URL.createObjectURL(cleanedBlob)
        freeMedia($('clean'))
        loadMedia($('clean'), url).catch(() => URL.revokeObjectURL(url))
      }
      if (output) URL.revokeObjectURL(output)
      output = URL.createObjectURL(cleanedBlob)
      download.href = output
      download.download = downloadName(session.file.name, cleanedBlob.type)
      message('saved-info', formatSummary(cleanedBlob, session.width, session.height))
      $('enhance-stale').hidden = true
    }
  }

  function setCompareMode(withCleaned) {
    if (video) return
    compareWithCleaned = withCleaned && !!cleanedBlob && !!enhancedBlob
    $('cmp-original').setAttribute('aria-pressed', String(!compareWithCleaned))
    $('cmp-cleaned').setAttribute('aria-pressed', String(compareWithCleaned))
    const baseEl = $('compare-base')
    const beforeTag = comparison.querySelector('.tag.before')
    const afterTag = comparison.querySelector('.tag.after')
    if (compareWithCleaned) {
      if (!baseEl.hasAttribute('src')) {
        const url = URL.createObjectURL(cleanedBlob)
        loadMedia(baseEl, url).catch(() => URL.revokeObjectURL(url))
      }
      baseEl.hidden = false
      if (beforeTag) beforeTag.textContent = 'Cleaned (1×)'
      if (afterTag) afterTag.textContent = 'Enhanced'
    } else {
      baseEl.hidden = true
      if (beforeTag) beforeTag.textContent = 'Before'
      if (afterTag) afterTag.textContent = 'After'
    }
  }

  async function reencodeImageResult() {
    if (video || !cleanedBlob || reencodeBusy || operation) return
    const activeBlob = enhancedBlob || cleanedBlob
    const fmt = $('format').value
    const q = fmt === 'image/png' ? undefined : Number($('quality').value) / 100
    reencodeBusy = true
    try {
      const bmp = await createImageBitmap(activeBlob)
      const c = new OffscreenCanvas(bmp.width, bmp.height)
      const ctx = c.getContext('2d')
      if (fmt === 'image/jpeg') {
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(0, 0, c.width, c.height)
      }
      ctx.drawImage(bmp, 0, 0)
      bmp.close()
      const converted = await c.convertToBlob({ type: fmt, quality: q })
      if (!cleanedBlob) return
      if (output) URL.revokeObjectURL(output)
      output = URL.createObjectURL(converted)
      download.href = output
      const baseName = downloadName(session.file.name, fmt)
      download.download = enhancedBlob ? baseName.replace('-clearframe.', `-clearframe-${c.height}p.`) : baseName
      const url = URL.createObjectURL(converted)
      freeMedia($('clean'))
      loadMedia($('clean'), url).catch(() => URL.revokeObjectURL(url))
      message('saved-info', formatSummary(converted, c.width, c.height, { enhanced: !!enhancedBlob }))
      message('dl-note')
      refreshExportUI()
    } catch {
      edit()
    } finally {
      reencodeBusy = false
    }
  }

  async function runEnhance() {
    if (!cleanedBlob || !session) return
    const target = currentExportTarget()
    const mode = $('upscale-mode').value
    const sig = enhanceSignature()
    const opts = {
      denoise: $('enh-denoise').checked,
      sharpen: $('enh-sharpen').checked,
      deblock: $('enh-deblock').checked,
    }
    await run(`Enhancing to ${target.width} × ${target.height}…`, async signal => {
      const blob = video
        ? await video.enhanceVideo({
          file: new File([cleanedBlob], downloadName(session.file.name, cleanedBlob.type), { type: cleanedBlob.type }),
          targetWidth: target.width, targetHeight: target.height,
          mode, bitrateKbps: Number($('bitrate').value) * 1000,
          ...opts, signal, onProgress,
        })
        : await enhanceImage({
          source: cleanedBlob, width: session.width, height: session.height,
          targetWidth: target.width, targetHeight: target.height,
          format: $('format').value, quality: Number($('quality').value) / 100,
          mode, ...opts, signal, onProgress,
        })
      signal.throwIfAborted()
      if (!blob?.size) throw new Error('Enhancement returned an empty file. Try a lower resolution.')
      enhancedBlob = blob
      lastEnhanceSig = sig
      if (output) URL.revokeObjectURL(output)
      output = URL.createObjectURL(blob)
      download.href = output
      download.download = downloadName(session.file.name, blob.type).replace('-clearframe.', `-clearframe-${target.height}p.`)
      const media = video ? $('movie') : $('clean')
      freeMedia(media)
      const previewUrl = URL.createObjectURL(blob)
      try {
        await loadMedia(media, previewUrl, signal)
      } catch {
        URL.revokeObjectURL(previewUrl)
      }
      if (!video) $('compare-mode').hidden = false
      $('enhance-stale').hidden = true
      $('enhance').lastChild.textContent = 'Apply enhancement'
      const probed = video ? await probeExportedVideo(blob, signal) : null
      verifiedOutputInfo = probed
      message('saved-info', formatSummary(blob, target.width, target.height, { enhanced: true, probed }))
      message('dl-note')
    })
  }
  function smartSplitPercent() {
    if (!lastRepairedBounds || !session?.width) return 50
    const leftEdge = lastRepairedBounds.x / session.width
    const rightEdge = (lastRepairedBounds.x + lastRepairedBounds.width) / session.width
    // If repaired area sits on the right side (e.g. bottom-right Gemini corner),
    // place the split just left of it so the cleaned result is immediately visible.
    if (leftEdge > 0.45) return Math.round(Math.max(15, Math.min(82, (leftEdge - 0.08) * 100)))
    if (rightEdge < 0.55) return Math.round(Math.max(18, Math.min(85, (rightEdge + 0.08) * 100)))
    return 50
  }

  function showComparison() {
    $('mask').hidden = true
    $('review').hidden = comparison.hidden = false
    if (video) {
      $('clean').hidden = false
      $('switches').hidden = true
    }
    split.value = smartSplitPercent()
    split.dispatchEvent(new Event('input'))
    message('hint', video
      ? 'Frame preview only. Drag to compare. Seek to check another frame or process the full clip.'
      : 'Drag the slider to compare. Use Inspect repair to zoom straight to the edited area.')
  }

  function toggleInspectZoom() {
    if (!session || !lastRepairedBounds) return
    if (zoom > 1.2) {
      setZoom(1)
      $('zoom-fix').lastChild.textContent = 'Inspect repair'
      return
    }
    const targetZoom = levels.find(l => l >= 2.5) || levels.at(-1)
    zoom = targetZoom
    layout()
    const cx = (lastRepairedBounds.x + lastRepairedBounds.width / 2) / session.width
    const cy = (lastRepairedBounds.y + lastRepairedBounds.height / 2) / session.height
    viewport.scrollLeft = Math.max(0, cx * viewport.scrollWidth - viewport.clientWidth / 2)
    viewport.scrollTop = Math.max(0, cy * viewport.scrollHeight - viewport.clientHeight / 2)
    $('zoom-fix').lastChild.textContent = 'Fit view'
  }

  async function process(preview = false) {
    const mask = selection.mask
    if (!mask.length || !$('permission').checked) {
      const missing = !mask.length
      message('error', missing ? 'Select an area to repair with the rectangle, brush or a corner preset.'
        : 'Confirm your permission to remove this mark before processing.')
      $(missing ? 'mask' : 'permission').focus()
      $('error').scrollIntoView({block:'nearest'})
      return
    }
    await run(preview ? 'Capturing this frame…' : 'Preparing your edit…', async signal => {
      edit()
      lastRepairedBounds = selection.bounds ? { ...selection.bounds } : null
      const { width, height, file } = session
      const mode = $('mode').value
      lastRunMode = mode
      const opts = maskOptions()
      const job = { width, height, mask, mode, maskOptions: opts, signal, onProgress }
      const blob = video && !preview
        ? await video.processVideo({ ...session, ...job })
        : await processImage({
          ...job, source: preview ? await video.snapshot(signal) : file,
          format: preview ? 'image/png' : $('format').value,
          quality: preview ? 1 : Number($('quality').value) / 100
        })
      signal.throwIfAborted()
      if (!blob?.size) throw new Error('No output was produced. Try a smaller selection.')
      const media = video && !preview ? $('movie') : $('clean')
      let playable = true
      const previewUrl = URL.createObjectURL(blob)
      try {
        await loadMedia(media, previewUrl, signal)
      } catch (error) {
        URL.revokeObjectURL(previewUrl)
        freeMedia(media)
        if (preview || signal.aborted) throw error
        playable = false
        message('notice', 'Your browser cannot preview this export. Download the file to check it in a compatible viewer.')
      }
      $('mask').hidden = true
      $('review').hidden = false
      $('zoom-fix').hidden = !lastRepairedBounds
      if (lastRepairedBounds) $('zoom-fix').lastChild.textContent = 'Inspect repair'
      $('rerun').hidden = true
      if (video && !preview) {
        $('switches').hidden = !playable
        $('preview').hidden = true
        if (playable) video.showMovie()
        message('hint', playable ? 'Switch between Original and Processed at the same point in the clip.' : 'Showing the original video.')
      } else if (playable) showComparison()
      if (!preview) {
        const probed = video ? await probeExportedVideo(blob, signal) : null
        verifiedOutputInfo = probed
        cleanedBlob = blob
        enhancedBlob = null
        lastEnhanceSig = ''
        output = URL.createObjectURL(blob)
        download.href = output
        download.download = downloadName(file.name, blob.type)
        message('saved-info', formatSummary(blob, width, height, { probed }))
        message('dl-note')
        $('process').hidden = true
        download.hidden = false
        $('export-panel').hidden = false
        $('selection-panel').open = false
        if ($('detect-card').dataset.state === 'none') {
          setDetectCard({
            state: 'manual',
            status: 'Manual selection repaired.',
            detail: 'Your selected area has been processed locally. You can still retry Gemini detection or edit the selection.',
            showAdjust: false,
          })
        }
        if (video) {
          const rec = recommendedVideoPreset(width, height)
          const opt1080 = $('export-res').querySelector('option[value="1080p"]')
          if (opt1080) opt1080.textContent = rec === '1080p' ? '1080p Full HD (Recommended)' : '1080p Full HD'
          $('export-res').value = 'original'
        } else {
          $('export-res').value = 'original'
          $('custom-w').value = width
          $('custom-h').value = height
        }
        refreshExportUI({ autoBitrate: true })
      }
    })
    if (!$('review').hidden) {
      if (preview) comparison.scrollIntoView({block:'nearest'})
      else download.focus({preventScroll:true})
    }
  }

  function updateBrush() {
    selection.setBrushSize($('size').value)
    $('size-value').value = $('size').value + ' px'
  }
  function scheduleRefine() {
    if (!lastSnapBox || !selection?.hasShapeMask || operation) return
    clearTimeout(refineTimer)
    refineTimer = setTimeout(() => { snapBox(lastSnapBox, { silent: true }) }, 180)
  }
  $('size').oninput = updateBrush
  $('opacity').oninput = () => {
    $('opacity-value').value = $('opacity').value + '%'
    selection?.setMaskOpacity(Number($('opacity').value) / 100)
  }
  $('sensitivity').oninput = () => {
    $('sensitivity-value').value = $('sensitivity').value + '%'
    scheduleRefine()
  }
  $('expansion').oninput = () => {
    $('expansion-value').value = $('expansion').value + ' px'
    edit()
    scheduleRefine()
  }
  $('feather').oninput = () => {
    $('feather-value').value = $('feather').value + ' px'
    edit()
  }
  $('smoothing').oninput = () => {
    $('smoothing-value').value = $('smoothing').value
    edit()
    scheduleRefine()
  }
  $('preset').onchange = event => preset(event.target.value)
  for (const tool of ALL_TOOLS) $(tool).onclick = () => setTool(tool)
  for (const action of ['undo','redo','reset']) $(action).onclick = () => selection[action]()
  for (const side of ['width','height']) $(side).onchange = () => {
    if (!$(side).value || !$(side).checkValidity()) {
      message('error', 'Enter whole pixel dimensions between 1 and the size of your media.')
      sync()
      return
    }
    selection.resize(+$('width').value, +$('height').value)
  }
  $('in').onclick = () => setZoom(levels[levels.indexOf(zoom)+1])
  $('out').onclick = () => setZoom(levels[levels.indexOf(zoom)-1])
  $('fit').onclick = () => setZoom(1)
  new ResizeObserver(layout).observe(viewport)
  $('edit').onclick = edit
  $('zoom-fix').onclick = toggleInspectZoom
  $('rerun').onclick = () => process(false)
  if (!video) {
    $('cmp-original').onclick = () => setCompareMode(false)
    $('cmp-cleaned').onclick = () => setCompareMode(true)
  }
  $('adjust').onclick = () => {
    if (!$('review').hidden) edit()
    setTool(selection?.hasShapeMask ? 'brush' : 'lasso')
    $('mask').scrollIntoView({ block: 'nearest' })
    $('mask').focus({ preventScroll: true })
  }
  $('redetect').onclick = redetect
  $('export-res').onchange = () => refreshExportUI({ autoBitrate: true })
  $('upscale-mode').onchange = () => refreshExportUI()
  for (const id of ['enh-sharpen', 'enh-denoise', 'enh-deblock']) $(id).onchange = () => refreshExportUI()
  if (video) {
    $('bitrate').oninput = () => refreshExportUI()
  } else {
    $('custom-w').oninput = () => { editedHeightLast = false; refreshExportUI() }
    $('custom-h').oninput = () => { editedHeightLast = true; refreshExportUI() }
    $('lock-aspect').onchange = () => refreshExportUI()
  }
  $('enhance').onclick = runEnhance
  $('process').onclick = () => process()
  $('cancel').onclick = () => operation?.abort()
  $('permission').onchange = () => {
    if (!$('permission').checked) edit()
    else message('error')
  }
  const modeNotes = {
    fast: 'Lightweight Telea inpainting for plain backgrounds and quick previews.',
    smart: video
      ? 'Smart Mode adapts to background texture with Poisson blending and temporal stabilization.'
      : 'Smart Mode analyzes the surround, matches local texture, and applies Poisson gradient blending.',
    high: video
      ? 'High Quality adds multi-scale patches, Poisson blending, and optical-flow motion recovery.'
      : 'High Quality uses multi-scale exemplar patch synthesis, deep Poisson blending, and grain matching.',
  }
  const modeLabels = { fast: 'Fast Mode', smart: 'Smart Mode', high: 'High Quality' }
  $('mode').onchange = () => {
    const val = $('mode').value
    $('mode-note').textContent = modeNotes[val] || modeNotes.smart
    if (cleanedBlob && lastRunMode) {
      const differs = val !== lastRunMode
      $('rerun').hidden = !differs
      if (differs) $('rerun').lastChild.textContent = `Re-run (${modeLabels[val] || val})`
    } else if (!$('review').hidden) {
      edit()
    }
  }
  if (video) {
    $('preview').onclick = () => process(true)
  } else {
    $('format').onchange = () => {
      $('quality-field').hidden = $('format').value === 'image/png'
      if (cleanedBlob) reencodeImageResult()
      else edit()
    }
    $('quality').oninput = () => {
      $('quality-value').value = $('quality').value + '%'
    }
    $('quality').onchange = () => {
      if (cleanedBlob) reencodeImageResult()
      else edit()
    }
  }
  document.addEventListener('keydown', event => {
    if (!selection || operation || !(event.ctrlKey || event.metaKey)) return
    const target = event.target
    if (target instanceof HTMLElement && (target.matches('input,textarea,select,[contenteditable="true"]') || target === $('mask'))) return
    const key = event.key.toLowerCase()
    if (key === 'z') {
      event.preventDefault()
      if (event.shiftKey) selection.redo()
      else selection.undo()
    } else if (key === 'y' && !event.shiftKey) {
      event.preventDefault()
      selection.redo()
    }
  })
  download.onclick = event => {
    if (!output || !download.hasAttribute('download')) {
      event.preventDefault()
      message('error', 'The result is no longer available. Process the file again.')
    } else message('dl-note','If the download does not start, allow downloads for this site or use Save link as.')
  }
  $('choose').onclick = $('replace').onclick = () => $('picker').click()
  $('picker').onchange = event => {
    const file = event.target.files[0]
    event.target.value = ''
    if (file) open(file)
  }
  $('sample').onclick = () => open(null, true)
  document.addEventListener('dragover', event => {
    event.preventDefault()
    if (!operation) editor.classList.add('dragging')
  })
  document.addEventListener('dragleave', event => {
    if (!event.relatedTarget) editor.classList.remove('dragging')
  })
  document.addEventListener('drop', event => {
    event.preventDefault()
    editor.classList.remove('dragging')
    if (operation) return
    if (event.dataTransfer.files.length !== 1) message('error', 'Drop one file at a time.')
    else open(event.dataTransfer.files[0])
  })
  window.addEventListener('pagehide', () => { operation?.abort(); release() })
  return { edit, smartSplitPercent }
}
