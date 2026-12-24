// Build a local test recording with our own white logo and, optionally, a
// silent track. No downloaded files, device capture or external codecs.
export async function makeVideo(page, {
  width = 512, height = 512, fps = 10, frames = 10, extension = 'mp4', audio = true,
} = {}) {
  const data = await page.evaluate(async options => {
    async function render({ data: { assets, width, height, fps, frames, extension, audio } }) {
      try {
        const { default: createCore } = await import(assets + 'ffmpeg-core.js')
        const parts = await Promise.all([0, 1].map(async part => {
          return (await fetch(assets + 'ffmpeg-core.wasm.' + part)).blob()
        }))
        const core = await createCore({ wasmBinary: await new Blob(parts).arrayBuffer() })
        const log = []
        core.setLogger(({ message }) => log.push(message))
        const canvas = new OffscreenCanvas(width, height)
        const context = canvas.getContext('2d')
        context.fillStyle = '#153942'
        context.fillRect(0, 0, width, height)
        context.fillStyle = '#fff'
        context.fillRect(width * 0.8, height * 0.82, width * 0.12, height * 0.08)
        context.fillStyle = '#153942'
        context.font = 'bold ' + Math.floor(Math.min(width, height) * 0.032) + 'px sans-serif'
        context.fillText('TEST', width * 0.805, height * 0.87, width * 0.07)
        const raw = context.getImageData(0, 0, width, height).data
        core.FS.writeFile('frame.rgba', new Uint8Array(raw.buffer), { canOwn: true })
        const webm = extension === 'webm'
        const out = 'sample.' + extension
        if (audio) core.FS.writeFile('silence.raw', new Uint8Array(Math.round(48000 * frames / fps) * 2))
        const code = core.exec(
          '-v', 'error', '-stream_loop', '-1', '-f', 'rawvideo', '-pixel_format', 'rgba',
          '-video_size', width + 'x' + height, '-framerate', String(fps), '-i', 'frame.rgba',
          ...(audio ? ['-f', 's16le', '-ar', '48000', '-ac', '1', '-i', 'silence.raw',
            '-c:a', webm ? 'libopus' : extension === 'mov' ? 'pcm_s16le' : 'aac'] : []),
          '-t', String(frames / fps), '-pix_fmt', 'yuv420p',
          ...(webm ? ['-c:v', 'libvpx', '-threads', '1', '-deadline', 'realtime', '-cpu-used', '8'] :
            ['-c:v', 'libx264', '-preset', 'ultrafast']),
          out,
        )
        if (code !== 0) throw new Error(log.join('\n'))
        const bytes = core.FS.readFile(out)
        self.postMessage({ bytes }, [bytes.buffer])
      } catch (error) {
        self.postMessage({ error: String(error) })
      }
    }
    const url = URL.createObjectURL(new Blob(['self.onmessage = ' + render.toString()], { type: 'text/javascript' }))
    const worker = new Worker(url, { type: 'module' })
    try {
      return await new Promise((resolve, reject) => {
        worker.onerror = event => reject(new Error(event.message))
        worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(Array.from(data.bytes))
        worker.postMessage({ ...options, assets: new URL('engines/', location.href).href })
      })
    } finally {
      worker.terminate()
      URL.revokeObjectURL(url)
    }
  }, { width, height, fps, frames, extension, audio })
  return Buffer.from(data)
}
