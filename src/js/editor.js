import { Selection } from './selection.js'
import { LIMITS, validateDimensions, validateFile, memoryWarning } from './file-validator.js'
import { processImage } from './image-processor.js'
import { $, bytes, downloadName, freeMedia, loadMedia, message, sampleFile } from './utils.js'

const tips = 'Drag to select a region or choose a corner. Use the handles to resize it.'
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
    download.removeAttribute('href')
    download.hidden = $('saved-info').hidden = $('review').hidden = comparison.hidden = true
    $('process').hidden = $('mask').hidden = false
    freeMedia($('clean'))
    if (video) {
      $('preview').hidden = false
      video.reset()
    }
    message('hint', $('brush').getAttribute('aria-pressed') === 'true'
      ? 'Paint over the mark. Brush strokes add to your current selection.' : tips)
    message('notice')
    message('error')
  }

  function release() {
    video?.pause()
    edit()
    selection?.destroy()
    selection = session = null
    freeMedia(original)
    $('permission').checked = false
    $('studio').hidden = true
    $('drop').hidden = false
    editor.classList.remove('loaded')
    message('memory')
  }

  function sync() {
    const box = selection.bounds
    $('width').disabled = $('height').disabled = !box
    $('width').value = box?.width ?? ''
    $('height').value = box?.height ?? ''
    $('undo').disabled = !selection.canUndo
    $('redo').disabled = !selection.canRedo
    $('reset').disabled = !selection.mask.length
    $('preset').value = ''
  }

  function setTool(name) {
    if (!$('review').hidden) edit()
    selection.setTool(name)
    for (const tool of ['rect','brush']) $(tool).setAttribute('aria-pressed', String(tool === name))
    $('size-field').hidden = name !== 'brush'
    message('hint', name === 'rect' ? tips : 'Paint over the mark. Brush strokes add to your current selection.')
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

  async function open(file, sample = false) {
    await run(sample ? 'Preparing practice file…' : 'Checking your file…', async signal => {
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
        $('filename').textContent = file.name
        const stats = [`${width} × ${height}`, bytes(file.size)]
        if (video) {
          stats.push(`${Number(info.duration.toFixed(2))} s`, `${Number(info.fps.toFixed(3))} fps`,
            info.audioCodec ? info.audioCodec.toUpperCase() + ' audio' : 'No audio')
          video.setup(info)
        } else {
          $('format').value = mime
          $('quality-field').hidden = mime === 'image/png'
        }
        $('metadata').textContent = stats.join('  ·  ')
        message('memory', memoryWarning(width, height, kind, file.size))
        $('drop').hidden = true
        $('studio').hidden = false
        editor.classList.add('loaded')
        $('width').max = width
        $('height').max = height
        $('size').max = Math.max(1, Math.floor(Math.min(width, height) * .36))
        $('size').value = Math.min(80, Math.round(Math.min(width, height) * .05))
        selection = new Selection($('mask'), {
          width, height, onEdit() { video?.pause(); edit() }, onChange:sync
        })
        setTool('rect')
        sync()
        updateBrush()
        zoom = 1
        layout()
        if (sample) {
          preset(video ? 'bottom-right' : 'top-left')
          message('notice', (video ? 'Practice clip.' : 'AI-generated practice image.') +
            ' You have permission to remove the SAMPLE mark. Adjust the selection or try it as is.')
        }
      } catch (error) {
        release()
        throw error
      }
    })
    if (session && $('error').hidden) $('filename').focus({preventScroll:true})
  }

  function showComparison() {
    $('mask').hidden = true
    $('review').hidden = comparison.hidden = false
    if (video) $('switches').hidden = true
    split.value = 50
    split.dispatchEvent(new Event('input'))
    message('hint', video
      ? 'Frame preview only. Drag to compare. Seek to check another frame or process the full clip.'
      : 'Drag the slider to compare. Download before editing the selection again.')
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
      const { width, height, file } = session
      const mode = $('mode').value
      const job = { width, height, mask, mode, signal, onProgress }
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
      try {
        await loadMedia(media, URL.createObjectURL(blob), signal)
      } catch (error) {
        freeMedia(media)
        if (preview || signal.aborted) throw error
        playable = false
        message('notice', 'Your browser cannot preview this export. Download the file to check it in a compatible viewer.')
      }
      $('mask').hidden = true
      $('review').hidden = false
      if (video && !preview) {
        $('switches').hidden = !playable
        $('preview').hidden = true
        if (playable) video.showMovie()
        message('hint', playable ? 'Switch between Original and Processed at the same point in the clip.' : 'Showing the original video.')
      } else if (playable) showComparison()
      if (!preview) {
        output = URL.createObjectURL(blob)
        download.href = output
        download.download = downloadName(file.name, blob.type)
        $('process').hidden = true
        download.hidden = false
        message('saved-info', `${blob.type.split('/')[1].toUpperCase()} · ${bytes(blob.size)} · ${width} × ${height}`)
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
  $('size').oninput = updateBrush
  $('preset').onchange = event => preset(event.target.value)
  for (const tool of ['rect','brush']) $(tool).onclick = () => setTool(tool)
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
  $('process').onclick = () => process()
  $('cancel').onclick = () => operation?.abort()
  $('permission').onchange = () => {
    if (!$('permission').checked) edit()
    else message('error')
  }
  $('mode').onchange = edit
  if (video) {
    $('preview').onclick = () => process(true)
  } else {
    $('format').onchange = () => {
      $('quality-field').hidden = $('format').value === 'image/png'
      edit()
    }
    $('quality').oninput = () => {
      $('quality-value').value = $('quality').value + '%'
      edit()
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
    } else message('saved-info','If the download does not start, allow downloads for this site or use Save link as.')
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
  return {edit}
}
