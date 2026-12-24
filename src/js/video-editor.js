import { initEditor } from './editor.js'
import { $, clock, freeMedia, message, whenReady } from './utils.js'
import { probeVideo, processVideo } from './video-processor.js'

const source = $('source')
const movie = $('movie')
let player = source

function updatePlayback() {
  $('play').setAttribute('aria-label', player.paused ? 'Play' : 'Pause')
  $('mute').setAttribute('aria-label', player.muted ? 'Unmute' : 'Mute')
  $('time').textContent = clock(player.currentTime)
  $('timeline').value = player.currentTime
  $('timeline').setAttribute('aria-valuetext', clock(player.currentTime))
}

function play() {
  player.play().catch(error => {
    if (error.name !== 'AbortError') message('error', 'Could not play this track. Try a different browser or a compatible H.264 MP4.')
  })
}

function switchTo(next) {
  if (next !== player) {
    const playing = !player.paused
    const time = player.currentTime
    player.pause()
    player.hidden = true
    next.hidden = false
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
  $('length').textContent = clock(info.duration)
  $('timeline').max = info.duration
  $('mute').disabled = !info.audioCodec
  $('mute').title = info.audioCodec ? 'Toggle sound' : 'No audio track'
  updatePlayback()
}

const video = {
  probeVideo, processVideo, setup, snapshot,
  pause: () => player.pause(),
  showMovie: () => switchTo(movie),
  reset() {
    switchTo(source)
    freeMedia(movie)
  }
}
const editor = initEditor('video', video)
for (const el of [source, movie]) {
  for (const event of ['play','pause','timeupdate','volumechange','ended']) el.addEventListener(event, updatePlayback)
}
$('play').onclick = () => {
  if (!$('comparison').hidden) editor.edit()
  if (player.paused) play()
  else player.pause()
}
$('mute').onclick = () => { player.muted = !player.muted }
$('timeline').oninput = event => {
  const seconds = Number(event.target.value)
  if (!$('comparison').hidden) editor.edit()
  player.currentTime = seconds
}
$('original').onclick = () => switchTo(source)
$('processed').onclick = () => switchTo(movie)
