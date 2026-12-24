import { createMask, inpaint, loadCV } from './inpaint.js'
import { validateDimensions } from '../js/file-validator.js'
import { preserveMetadata } from './image-metadata.js'

function progress(fraction, message) {
  self.postMessage({ type: 'progress', fraction, message })
}

async function edit({ source, width, height, mask, format, quality, mode, assets }) {
  validateDimensions(width, height, 'image')
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(format) ||
      !Number.isFinite(quality) || quality < 0 || quality > 1) {
    throw new Error('Choose a valid image format and a quality between 0 and 100%.')
  }
  if (!self.createImageBitmap || !self.OffscreenCanvas?.prototype.convertToBlob) {
    throw new Error('This browser cannot edit images in a worker. Update your browser and try again.')
  }
  const plan = createMask(width, height, mask, mode)
  progress(null, 'Loading OpenCV on your device…')
  const cv = await loadCV(assets + 'opencv.js')
  progress(0.2, 'Reading the original image…')
  let bitmap, canvas
  try {
    bitmap = await createImageBitmap(source)
    if (bitmap.width !== width || bitmap.height !== height) {
      throw new Error('This image’s dimensions changed. Reopen it and select the area again.')
    }
    canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('Canvas unavailable. Close other tabs and try a smaller image.')
    ctx.drawImage(bitmap, 0, 0)
    bitmap.close()
    bitmap = null

    progress(0.4, 'Reconstructing the selection…')
    const region = ctx.getImageData(plan.x, plan.y, plan.width, plan.height)
    inpaint(cv, region.data, region.width, region.height, plan, mode)
    ctx.putImageData(region, plan.x, plan.y)
    // JPEG has no alpha. Flatten against white after the selection is repaired.
    if (format === 'image/jpeg') {
      ctx.globalCompositeOperation = 'destination-over'
      ctx.fillStyle = 'white'
      ctx.fillRect(0, 0, width, height)
    }
    progress(0.8, 'Encoding at the original resolution…')
    const output = await canvas.convertToBlob({ type: format, quality })
    if (!output.size || output.type !== format) {
      throw new Error('This browser cannot export that format. Choose PNG and try again.')
    }
    progress(0.95, 'Finishing the image…')
    return preserveMetadata(source, output, width, height)
  } finally {
    bitmap?.close()
    if (canvas) canvas.width = canvas.height = 0
  }
}

self.onmessage = async ({ data }) => {
  try {
    const value = await edit(data)
    progress(1, 'Image ready')
    self.postMessage({ type: 'result', value })
  } catch (error) {
    let message = error.message || 'Processing failed. Try a smaller selection or a different image.'
    if (error instanceof DOMException) message = 'This image could not be decoded or exported. Try another file or export as PNG.'
    if (error instanceof RangeError || /out of memory|allocation failed/i.test(message)) {
      message = 'The browser ran out of memory. Close other tabs and try a smaller image.'
    }
    self.postMessage({ type: 'error', message })
  }
}
