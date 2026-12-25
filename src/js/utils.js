export const $ = id => document.getElementById(id)
export const bytes = n => n < 1024 ** 2 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`
export const clock = t => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`
export const clockPrecise = t => {
  if (!Number.isFinite(t) || t < 0) return '0:00'
  if (t >= 60) return clock(t)
  const whole = Math.floor(t)
  const tenths = Math.round((t - whole) * 10)
  if (tenths === 10) return clock(whole + 1)
  return tenths > 0 ? `0:${String(whole).padStart(2, '0')}.${tenths}` : clock(whole)
}

export function downloadName(name, type) {
  const base = name.replace(/\.[^.]*$/, '').normalize('NFKC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 96)
  return `${base || 'media'}-clearframe.${type.split('/')[1].replace('jpeg','jpg')}`
}

export function message(id, text = '') {
  $(id).textContent = text
  $(id).hidden = !text
}

export function whenReady(media, event, signal) {
  return new Promise((resolve, reject) => {
    const failed = () => finish(new Error(media instanceof HTMLVideoElement
      ? 'This video is damaged or its codec is unsupported here. Try an H.264 MP4 with AAC audio.'
      : 'The image could not be opened. Save it as a new PNG or JPEG and try again.'))
    const cancel = () => finish(new DOMException('Cancelled', 'AbortError'))
    const ready = () => finish()
    const timer = setTimeout(failed, 30000)
    function finish(error) {
      clearTimeout(timer)
      media.removeEventListener('error', failed)
      media.removeEventListener(event, ready)
      signal?.removeEventListener('abort', cancel)
      if (error) reject(error)
      else resolve()
    }
    media.addEventListener('error', failed)
    media.addEventListener(event, ready)
    signal?.addEventListener('abort', cancel)
    if (signal?.aborted) cancel()
  })
}

export function loadMedia(media, url, signal) {
  const ready = whenReady(media, media instanceof HTMLVideoElement ? 'loadeddata' : 'load', signal)
  media.src = url
  return ready
}

export function freeMedia(media) {
  if (!media?.hasAttribute('src')) return
  const url = media.src
  media.pause?.()
  media.removeAttribute('src')
  media.load?.()
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
}

export async function sampleFile(kind, signal) {
  const video = kind === 'video'
  const path = video ? 'sample.mp4' : 'coast.webp'
  const response = await fetch(`${import.meta.env.BASE_URL}assets/${path}`, {signal})
  if (!response.ok) throw new Error('Could not open the sample. Reload or choose your own file.')
  const blob = await response.blob()
  if (video) return new File([blob], path, {type:'video/mp4'})
  const bitmap = await createImageBitmap(blob)
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const context = canvas.getContext('2d')
  context.drawImage(bitmap, 0, 0)
  bitmap.close()
  // Authorized practice mark centered inside the top-left corner preset.
  context.fillStyle = 'white'
  context.font = 'bold 49px sans-serif'
  context.textAlign = 'center'
  context.textBaseline = 'middle'
  context.fillText('SAMPLE', canvas.height * .14, canvas.height * .07, canvas.height * .215)
  return new File([await canvas.convertToBlob()], 'coast-ai-sample.png', {type:'image/png'})
}
