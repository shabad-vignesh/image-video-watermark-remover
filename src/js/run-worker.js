// A job owns its worker, including the decoder, encoder, OpenCV heap and
// in-memory files. Termination interrupts even a synchronous WASM call.
export function runWorker(kind, job, { signal, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const abort = () => finish(reject, new DOMException('Media processing cancelled.', 'AbortError'))
    let timer
    let worker

    function finish(settle, value) {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (worker) {
        // Ignore messages already queued when the user cancels or swaps files.
        worker.onmessage = worker.onerror = worker.onmessageerror = null
        worker.terminate()
      }
      settle(value)
    }

    function watch() {
      clearTimeout(timer)
      timer = setTimeout(() => finish(reject, new Error(
        'The processing engine stopped responding. Check your connection or try a smaller file.'
      )), 120_000)
    }

    if (signal?.aborted) return abort()
    try {
      worker = kind === 'image'
        ? new Worker(new URL('../workers/image.worker.js', import.meta.url), { type: 'module' })
        : kind === 'detect'
          ? new Worker(new URL('../workers/detect.worker.js', import.meta.url), { type: 'module' })
          : new Worker(new URL('../workers/video.worker.js', import.meta.url), { type: 'module' })
      signal?.addEventListener('abort', abort, { once: true })
      worker.onerror = worker.onmessageerror = () => finish(reject, new Error(
        'The editor could not run. Reload the page, close other tabs and try a smaller file.'
      ))
      worker.onmessage = ({ data }) => {
        if (data.type === 'progress') {
          watch()
          onProgress?.(data.fraction, data.message)
        } else if (data.type === 'result') {
          finish(resolve, data.value)
        } else {
          finish(reject, new Error(data.message))
        }
      }
      watch()
      const assets = new URL(`${import.meta.env.BASE_URL}engines/`, document.baseURI).href
      worker.postMessage({ ...job, assets })
    } catch {
      finish(reject, new Error('Local editing needs Web Workers. Try a recent desktop browser.'))
    }
  })
}
