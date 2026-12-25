import { initEditor } from './editor.js'
import { $, clock, clockPrecise, freeMedia, message, whenReady } from './utils.js'
import { enhanceVideo, probeVideo, processVideo } from './video-processor.js'

const source = $('source')
const movie = $('movie')
const stage = $('stage')
let player = source
let splitActive = false

function updatePlayback() {
  $('play').setAttribute('aria-label', player.paused ? 'Play' : 'Pause')
  $('mute').setAttribute('aria-label', player.muted ? 'Unmute' : 'Mute')
  $('time').textContent = clock(player.currentTime)
  $('timeline').value = player.currentTime
  $('timeline').setAttribute('aria-valuetext', clock(player.currentTime))
}

function setSplitActive(active) {
  splitActive = !!active
  stage.classList.toggle('video-split', splitActive)
  $('split-view')?.setAttribute('aria-pressed', String(splitActive))
  if (splitActive) {
    source.hidden = movie.hidden = false
    movie.muted = true
    if (movie.readyState >= 1) movie.currentTime = Math.min(source.currentTime, movie.duration || source.currentTime)
    player = source
    $('original').setAttribute('aria-pressed', 'false')
    $('processed').setAttribute('aria-pressed', 'false')
  }
}

function play() {
  player.play().catch(error => {
    if (error.name !== 'AbortError') message('error', 'Could not play this track. Try a different browser or a compatible H.264 MP4.')
  })
  if (splitActive && movie.readyState >= 1) {
    movie.currentTime = Math.min(source.currentTime, movie.duration || source.currentTime)
    movie.play().catch(() => {})
  }
}

function pauseAll() {
  source.pause()
  movie.pause()
}

function switchTo(next) {
  const wasSplit = splitActive
  if (splitActive) setSplitActive(false)
  if (next !== player || wasSplit) {
    const playing = !player.paused
    const time = player.currentTime
    pauseAll()
    source.hidden = next !== source
    movie.hidden = next !== movie
    next.muted = player.muted
    player = next
    if (player.readyState >= 1) player.currentTime = Math.min(time, player.duration || time)
    if (playing) play()
  }
  $('original').setAttribute('aria-pressed', String(next === source))
  $('processed').setAttribute('aria-pressed', String(next === movie))
  updatePlayback()
}

async function snapshot(signal) {
  source.pause()
  if (source.seeking) await whenReady(source, 'seeked', signal)
  if (source.readyState < 2) await whenReady(source, 'loadeddata', signal)
  const canvas = new OffscreenCanvas(source.videoWidth, source.videoHeight)
  canvas.getContext('2d').drawImage(source, 0, 0)
  return canvas.convertToBlob()
}

function setup(info) {
  $('length').textContent = clockPrecise(info.duration)
  $('timeline').max = info.duration
  $('mute').disabled = !info.audioCodec
  $('mute').title = info.audioCodec ? 'Toggle sound' : 'No audio track'
  updatePlayback()
}

async function sampleFrames(count, duration, width, height, signal) {
  const wasPlaying = !source.paused
  const prevTime = source.currentTime
  source.pause()
  const samples = Math.max(1, Math.min(count, 7))
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const frames = []
  try {
    for (let i = 0; i < samples; i++) {
      signal?.throwIfAborted()
      const frac = samples === 1 ? 0.5 : 0.08 + (0.84 * i) / (samples - 1)
      const target = Math.min(Math.max(0, duration * frac), Math.max(0, duration - 0.05))
      if (Math.abs(source.currentTime - target) > 0.02) {
        const seeked = whenReady(source, 'seeked', signal)
        source.currentTime = target
        await seeked
      } else if (source.readyState < 2) {
        await whenReady(source, 'loadeddata', signal)
      }
      ctx.clearRect(0, 0, width, height)
      ctx.drawImage(source, 0, 0, width, height)
      const data = ctx.getImageData(0, 0, width, height).data
      frames.push(new Uint8Array(data.buffer.slice(0)))
    }
    return frames
  } finally {
    canvas.width = canvas.height = 0
    if (Number.isFinite(prevTime) && source.readyState >= 1) {
      source.currentTime = Math.min(prevTime, source.duration || prevTime)
    }
    if (wasPlaying) play()
  }
}

const video = {
  probeVideo, processVideo, enhanceVideo, setup, snapshot, sampleFrames,
  pause: pauseAll,
  showMovie: () => switchTo(movie),
  showSplit: () => setSplitActive(true),
  isSplit: () => splitActive,
  reset() {
    setSplitActive(false)
    switchTo(source)
    freeMedia(movie)
  }
}
const editor = initEditor('video', video)
for (const el of [source, movie]) {
  for (const event of ['play','pause','timeupdate','volumechange','ended']) el.addEventListener(event, updatePlayback)
}
$('play').onclick = () => {
  if (!splitActive && !$('comparison').hidden) editor.edit()
  if (player.paused) play()
  else pauseAll()
}
$('mute').onclick = () => {
  player.muted = !player.muted
  if (splitActive) movie.muted = true
}
$('timeline').oninput = event => {
  const seconds = Number(event.target.value)
  if (!splitActive && !$('comparison').hidden) editor.edit()
  player.currentTime = seconds
  if (splitActive && movie.readyState >= 1) movie.currentTime = Math.min(seconds, movie.duration || seconds)
}
$('original').onclick = () => switchTo(source)
$('processed').onclick = () => switchTo(movie)
$('split-view').onclick = () => {
  if (!movie.hasAttribute('src')) return
  const pct = editor.smartSplitPercent?.() ?? 50
  const cmp = $('comparison')
  const slider = cmp.querySelector('input')
  $('clean').hidden = true
  cmp.hidden = false
  setSplitActive(true)
  slider.value = pct
  slider.dispatchEvent(new Event('input'))
  stage.style.setProperty('--split', `${pct}%`)
  cmp.style.setProperty('--split', `${pct}%`)
  message('hint', 'Drag the slider to compare Original vs. Processed video frames in sync.')
}
$('comparison').querySelector('input').addEventListener('input', event => {
  stage.style.setProperty('--split', `${event.target.value}%`)
})
