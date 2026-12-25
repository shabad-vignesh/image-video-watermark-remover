import { loadCV, createMask, inpaint, calibrateOverlayAlpha, extractMaskedRGB, opticalFlowRecover, poissonBlend, stabilizeMaskFrames } from './inpaint.js'
import { describeVideo, rateExpression } from './video-metadata.js'
import { validateDimensions, validateFile } from '../js/file-validator.js'

const MiB = 1024 * 1024
const progress = (fraction, message) => self.postMessage({ type: 'progress', fraction, message })
const memoryError = 'This clip needs more memory. Close other tabs, trim the clip or lower its resolution.'

// A single compilation serves both FFmpeg instances. The two static pieces
// fit on hosts with a 25 MiB per-file limit. No cross-origin isolation needed.
async function openEngineCache() {
  if (typeof caches === 'undefined') return null
  const prefix = 'clearframe-engines-'
  const key = typeof __ENGINE_CACHE_KEY__ !== 'undefined' ? __ENGINE_CACHE_KEY__ : 'dev'
  const current = prefix + key
  try {
    const keys = await caches.keys()
    await Promise.all(keys.filter(name => name.startsWith(prefix) && name !== current).map(name => caches.delete(name)))
    return await caches.open(current)
  } catch {
    return null
  }
}

async function loadEngine(assets) {
  const core = new URL('ffmpeg-core.js', assets).href
  const cache = await openEngineCache()
  const [{ default: createCore }, ...parts] = await Promise.all([
    import(/* @vite-ignore */ core),
    ...[0, 1].map(async part => {
      const url = new URL(`ffmpeg-core.wasm.${part}`, assets).href
      let response
      try {
        response = await cache?.match(url)
        if (!response) {
          response = await fetch(url, { mode: 'same-origin', cache: 'force-cache' })
          if (response.ok && cache) await cache.put(url, response.clone())
        }
      } catch {
        response = await fetch(url, { mode: 'same-origin', cache: 'force-cache' })
      }
      if (!response?.ok) throw new Error(`Failed to fetch ffmpeg-core.wasm.${part}.`)
      return response.blob()
    }),
  ])
  const module = await WebAssembly.compile(await new Blob(parts).arrayBuffer())
  return () => createCore({
    instantiateWasm(imports, ready) {
      const instance = new WebAssembly.Instance(module, imports)
      ready(instance, module)
      return instance.exports
    },
  })
}

// A read-only mount allows seeking through the original File without making
// a second file-sized copy. Never pass an uploaded filename to FFmpeg.
async function mountInput({ FS }, file) {
  if (FS.filesystems.WORKERFS && typeof FileReaderSync !== 'undefined') {
    FS.mkdir('/source')
    FS.mount(FS.filesystems.WORKERFS, { blobs: [{ name: 'clip', data: file }] }, '/source')
  } else {
    FS.mkdir('/source')
    FS.writeFile('/source/clip', new Uint8Array(await file.arrayBuffer()), { canOwn: true })
  }
  return ['-protocol_whitelist', 'file', '-f', /\.webm$/i.test(file.name) ? 'matroska' : 'mov', '-i', '/source/clip']
}

function command(engine, args, error, probe = false) {
  const code = probe ? engine.ffprobe('-v', 'error', ...args) : engine.exec('-v', 'error', ...args)
  engine.reset()
  // @ffmpeg/core 0.12.10 leaves its return-code slot at -1 after a
  // successful ffprobe. Verify the JSON and video track independently.
  if (code !== 0 && !(probe && code === -1)) throw new Error(error)
}

function inspect(engine, input) {
  const error = 'Could not read the video track. Try a local H.264 MP4 or VP9 WebM file.'
  function probe(options) {
    command(engine, [...options, ...input, '-o', 'info.json'], error, true)
    try {
      const text = engine.FS.readFile('info.json', { encoding: 'utf8' })
      engine.FS.unlink('info.json')
      return JSON.parse(text)
    } catch {
      throw new Error(error)
    }
  }
  const metadata = probe([
    '-of', 'json', '-show_entries',
    'format=duration,bit_rate:stream=codec_type,codec_name,width,height,duration,bit_rate,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic',
  ])
  return describeVideo(metadata, () => {
    const result = probe([
      '-of', 'json', '-select_streams', 'V:0', '-show_entries', 'packet=pts_time',
      '-read_intervals', '%+#40000',
    ])
    return (result.packets || []).map(packet => packet.pts_time)
  })
}

function codecSettings(mode, webm) {
  const fast = mode === 'fast'
  const high = mode === 'high'
  // Browser H.264 decoders generally require 4:2:0 and even dimensions.
  // VP8 can keep every pixel of an odd-sized source.
  if (webm) {
    return ['-c:v', 'libvpx', '-threads', '1', '-deadline', 'realtime', '-cpu-used', fast ? '8' : high ? '4' : '5',
      '-b:v', '8M', '-crf', fast ? '16' : high ? '8' : '10']
  }
  return ['-c:v', 'libx264', '-preset', fast ? 'ultrafast' : 'veryfast', '-crf', fast ? '21' : high ? '16' : '17',
    '-bf', '0', '-video_track_timescale', '90000']
}

// FFmpeg writes decoded RGBA bytes to a virtual device. Drain complete
// frames into one reusable buffer and encode immediately when full. A
// separate single-thread encoder lets the decoder run once, even for long
// GOPs and WebM recordings with no seek index. Both run in this one worker.
function editFrames(decoder, encoder, input, cv, job, webm) {
  const { width, height, mask, mode, fps, duration, maskOptions = {} } = job
  const plan = createMask(width, height, mask, mode, maskOptions)
  const rate = rateExpression(fps)
  const total = Math.max(1, Math.round(duration * fps))
  const frameBytes = width * height * 4
  const deviceMemory = navigator.deviceMemory || 4
  const budget = (deviceMemory <= 2 ? 12 : deviceMemory <= 4 ? 24 : 48) * MiB
  const batchLimit = deviceMemory <= 2 ? 6 : deviceMemory <= 4 ? 12 : 24
  const batchSize = Math.min(total, batchLimit, Math.max(1, Math.floor(budget / frameBytes)))
  const batch = new Uint8Array(frameBytes * batchSize)
  const segments = []
  const partFiles = []
  let used = 0
  let processed = 0
  let storedBytes = 0
  let prevOriginal = null
  let heldFrame = null
  let calibratedOverlay = null

  function encodeChunk(frames, count) {
    if (!count) return
    const payload = frames instanceof Uint8Array
      ? frames
      : (() => {
        const packed = new Uint8Array(count * frameBytes)
        for (let i = 0; i < count; i++) packed.set(frames[i], i * frameBytes)
        return packed
      })()
    progress(Math.min(0.99, processed / total), `Encoding through frame ${processed}`)
    const filename = `part${segments.length}.${webm ? 'webm' : 'mp4'}`
    // Omit canOwn so Emscripten never aliases the reusable batch buffer.
    encoder.FS.writeFile('batch.rgba', payload)
    command(encoder, [
      '-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', `${width}x${height}`,
      '-framerate', rate, '-i', 'batch.rgba', '-an', '-pix_fmt', 'yuv420p',
      ...codecSettings(mode, webm), filename,
    ], 'Could not encode this resolution. Try Fast mode or a smaller clip.')
    encoder.FS.unlink('batch.rgba')
    storedBytes += encoder.FS.stat(filename).size
    if (storedBytes > (navigator.deviceMemory <= 4 ? 96 : 192) * MiB) throw new Error(memoryError)
    partFiles.push(filename)
    segments.push(`file '${filename}'\nduration ${(count / fps).toFixed(9)}\n`)
  }

  function encode(final = false) {
    if (used % frameBytes) throw new Error('The last frame is incomplete. Try another export of this clip.')
    const frameSlices = []
    for (let start = 0; start < used; start += frameBytes) {
      frameSlices.push(batch.subarray(start, start + frameBytes))
    }

    // In High Quality mode, snapshot neighbors BEFORE spatial inpainting so dense
    // optical flow can recover real occluded background pixels from adjacent frames
    // when clouds, water, trees, or the camera move behind a fixed logo.
    const rawNeighbors = mode === 'high'
      ? frameSlices.map(f => new Uint8Array(f))
      : null

    // Calibrate fixed export-overlay opacity once across multiple frames so
    // every frame uses identical inverse compositing (zero shimmer / better
    // accuracy when individual frames cross dark/bright objects).
    if (mode !== 'fast' && !calibratedOverlay && frameSlices.length >= 2) {
      calibratedOverlay = calibrateOverlayAlpha(frameSlices, width, height, plan)
    }

    const repaired = []
    for (let idx = 0; idx < frameSlices.length; idx++) {
      const frame = frameSlices[idx]
      inpaint(cv, frame, width, height, plan, mode, { ...maskOptions, frameIndex: processed, calibratedOverlay })
      if (rawNeighbors) {
        const nbr = idx > 0 ? rawNeighbors[idx - 1] : (idx + 1 < rawNeighbors.length ? rawNeighbors[idx + 1] : null)
        if (nbr && opticalFlowRecover(cv, frame, nbr, width, height, plan) > 0) {
          poissonBlend(frame, width, height, plan, { iterations: 28, omega: 1.6 })
        }
      }
      repaired.push(frame)
      processed++
      if (processed === 1 || processed % 5 === 0) {
        progress(Math.min(0.99, processed / total), `Repairing frame ${processed} of ~${total}`)
      }
    }

    if (mode === 'fast') {
      if (repaired.length) encodeChunk(batch.subarray(0, used), repaired.length)
      used = 0
      return
    }

    // Carry one frame across batch boundaries so every interior frame of the
    // clip receives symmetric 3-frame temporal stabilization.
    const windowFrames = heldFrame ? [heldFrame, ...repaired] : repaired
    if (!windowFrames.length) {
      used = 0
      return
    }
    if (final || windowFrames.length === 1) {
      if (final) {
        stabilizeMaskFrames(windowFrames, width, height, plan, 0.22, { prevOriginal })
        encodeChunk(windowFrames, windowFrames.length)
        heldFrame = null
        prevOriginal = null
      } else {
        heldFrame = new Uint8Array(windowFrames[0])
      }
      used = 0
      return
    }

    const emitCount = windowFrames.length - 1
    const emitFrames = windowFrames.slice(0, emitCount)
    const nextOriginal = extractMaskedRGB(windowFrames[emitCount], width, plan)
    const nextPrevOriginal = extractMaskedRGB(emitFrames[emitCount - 1], width, plan)
    stabilizeMaskFrames(emitFrames, width, height, plan, 0.22, { prevOriginal, nextOriginal })
    heldFrame = new Uint8Array(windowFrames[emitCount])
    prevOriginal = nextPrevOriginal
    encodeChunk(emitFrames, emitCount)
    used = 0
  }

  const { FS } = decoder
  const device = FS.makedev(80, 0)
  FS.registerDevice(device, {
    write(stream, bytes, offset, length) {
      let remaining = length
      while (remaining > 0) {
        const amount = Math.min(batch.length - used, remaining)
        batch.set(bytes.subarray(offset, offset + amount), used)
        offset += amount
        used += amount
        remaining -= amount
        if (used === batch.length) encode()
      }
      return length
    },
  })
  FS.mkdev('/dev/frames', device)
  progress(0, 'Decoding video frames')
  command(decoder, [
    '-xerror', ...input, '-map', '0:V:0', '-an', '-sn', '-dn',
    '-vf', `fps=${rate}:start_time=0,scale=${width}:${height},setsar=1`,
    '-frames:v', String(total), '-pix_fmt', 'rgba', '-f', 'rawvideo', '/dev/frames',
  ], 'Cannot decode this video. Re-export the clip as a standard H.264 MP4.')
  encode(true)
  if (!processed) throw new Error('No complete video frames decoded. Choose another clip.')
  encoder.FS.writeFile('list.txt', segments.join(''))
  return partFiles
}

function mux(encoder, input, webm, audioCodec, partFiles) {
  progress(null, audioCodec ? 'Joining frames and restoring audio' : 'Joining encoded frames')
  const copy = webm ? ['opus', 'vorbis'].includes(audioCodec) : ['aac', 'mp3'].includes(audioCodec)
  const filename = webm ? 'clean.webm' : 'clean.mp4'
  command(encoder, [
    '-f', 'concat', '-safe', '1', '-i', 'list.txt', ...input,
    '-map', '0:v:0', '-map', '1:a:0?', '-map_metadata', '1', '-c:v', 'copy',
    ...(copy ? ['-c:a', 'copy'] : ['-c:a', webm ? 'libopus' : 'aac', '-b:a', '160k']),
    ...(!webm ? ['-movflags', '+faststart'] : []),
    filename,
  ], 'Could not combine the tracks. Try an MP4 with AAC audio.')
  // Free segment files before copying the final output into JS memory.
  for (const part of [...partFiles, 'list.txt']) {
    try { encoder.FS.unlink(part) } catch {}
  }
  const bytes = encoder.FS.readFile(filename)
  if (!bytes.length) throw new Error('The encoder returned an empty video. Try a shorter clip.')
  return new Blob([bytes], { type: webm ? 'video/webm' : 'video/mp4' })
}

function enhanceVideo(encoder, input, job) {
  const { width, height, targetWidth, targetHeight, mode = 'smart', bitrateKbps, audioCodec, webm, denoise, sharpen, deblock } = job
  const filters = []
  // Remove compression artifacts & spatio-temporal noise BEFORE scaling so
  // artifacts are never magnified and frame-to-frame consistency stays smooth.
  if (deblock) filters.push('deblock=filter=weak')
  if (denoise) filters.push(mode === 'ai-ultra' ? 'hqdn3d=2:2:4:4' : 'hqdn3d=1.4:1.4:2.8:2.8')
  const scaled = targetWidth !== width || targetHeight !== height
  if (scaled) {
    const flags = mode === 'fast' ? 'bicubic' : 'lanczos'
    filters.push(`scale=${targetWidth}:${targetHeight}:flags=${flags}`)
  }
  if (sharpen) {
    const strength = mode === 'ai-ultra' ? '0.32' : mode === 'smart' ? '0.24' : '0.16'
    filters.push(`cas=strength=${strength}`)
  }
  if (mode !== 'fast' && (denoise || scaled)) {
    filters.push('gradfun=1.1:8')
  }
  const filename = webm ? 'enhanced.webm' : 'enhanced.mp4'
  const copyAudio = webm ? ['opus', 'vorbis'].includes(audioCodec) : ['aac', 'mp3'].includes(audioCodec)
  const targetKbps = Math.max(500, Math.round(Number(bitrateKbps) || 8500))
  const vcodec = webm
    ? ['-c:v', 'libvpx', '-threads', '1', '-deadline', 'realtime', '-cpu-used', mode === 'fast' ? '8' : '5', '-b:v', `${targetKbps}k`, '-crf', mode === 'fast' ? '16' : '10']
    : ['-c:v', 'libx264', '-preset', mode === 'fast' ? 'ultrafast' : 'veryfast', '-b:v', `${targetKbps}k`, '-maxrate', `${Math.round(targetKbps * 1.35)}k`, '-bufsize', `${Math.round(targetKbps * 2)}k`, '-bf', '0', '-video_track_timescale', '90000']

  encoder.setProgress(({ progress: frac }) => {
    if (Number.isFinite(frac) && frac >= 0) {
      progress(Math.min(0.98, frac), `Upscaling & enhancing video (${Math.round(frac * 100)}%)`)
    }
  })
  progress(0.02, `Upscaling to ${targetWidth} × ${targetHeight}…`)
  command(encoder, [
    ...input,
    '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '0',
    ...(filters.length ? ['-vf', filters.join(',')] : []),
    '-pix_fmt', 'yuv420p',
    ...vcodec,
    ...(audioCodec ? (copyAudio ? ['-c:a', 'copy'] : ['-c:a', webm ? 'libopus' : 'aac', '-b:a', '160k']) : []),
    ...(!webm ? ['-movflags', '+faststart'] : []),
    filename,
  ], 'Could not upscale this video. Try a lower resolution or close other tabs.')
  const bytes = encoder.FS.readFile(filename)
  if (!bytes.length) throw new Error('The encoder returned an empty video. Try a lower target resolution.')
  return new Blob([bytes], { type: webm ? 'video/webm' : 'video/mp4' })
}

async function run(job) {
  const { file, assets } = job
  await validateFile(file, 'video')
  progress(null, 'Loading local video engine')
  let createCore
  let decoder
  try {
    createCore = await loadEngine(assets)
    decoder = await createCore()
  } catch (error) {
    const detail = error?.message ? ` (${error.message})` : ''
    throw new Error(`Could not load the video engine. Check your connection and reload the editor.${detail}`)
  }
  const input = await mountInput(decoder, file)
  progress(null, 'Reading video tracks')
  const info = inspect(decoder, input)
  if (job.action === 'probe') {
    if (![info.width, info.height].every(n => Number.isSafeInteger(n) && n > 0) ||
        Math.max(info.width, info.height) > 4096 || info.width * info.height > 4096 * 2160) {
      throw new Error('Choose a smaller video up to 4096 px per side.')
    }
    return info
  }
  validateDimensions(info.width, info.height, 'video', info.duration)
  if (job.action === 'enhance') {
    const webm = !!(job.targetWidth % 2 || job.targetHeight % 2)
    const output = enhanceVideo(decoder, input, { ...job, width: info.width, height: info.height, audioCodec: info.audioCodec, webm })
    progress(1, 'Enhanced video ready')
    return output
  }
  validateDimensions(job.width, job.height, 'video', info.duration)
  progress(null, 'Preparing local inpainting')
  const cv = await loadCV(new URL('opencv.js', assets).href)
  const encoder = await createCore()
  const muxInput = await mountInput(encoder, file)
  const webm = !!(job.width % 2 || job.height % 2)
  const partFiles = editFrames(decoder, encoder, input, cv, { ...job, fps: info.fps, duration: info.duration }, webm)
  const output = mux(encoder, muxInput, webm, info.audioCodec, partFiles)
  progress(1, 'Video ready')
  return output
}

self.onmessage = async ({ data }) => {
  try {
    const value = await run(data)
    self.postMessage({ type: 'result', value })
  } catch (error) {
    const message = /memory|allocat|typed array/i.test(error.message) ? memoryError : error.message
    self.postMessage({ type: 'error', message: message || 'Video processing failed. Try a shorter MP4.' })
  } finally {
    // No persistent storage. Closing the single-use worker discards both
    // heaps, all mounted files and every temporary segment, including on errors.
    self.close()
  }
}
