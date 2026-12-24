const MiB = 1024 * 1024
const env = import.meta.env || {}

function positive(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

export const LIMITS = {
  image: {
    maxBytes: positive(env.VITE_IMAGE_MAX_MB, 32) * MiB,
    maxPixels: 24_000_000,
    maxSide: 8192,
  },
  video: {
    maxBytes: positive(env.VITE_VIDEO_MAX_MB, 128) * MiB,
    maxPixels: 2048 * 2048,
    maxSide: 4096,
    maxDuration: positive(env.VITE_VIDEO_MAX_SECONDS, 120) *
      ((globalThis.navigator?.deviceMemory || 4) <= 2 ? 0.5 : 1),
  },
}

// Check the container independently of File.type. Mobile file pickers sometimes
// report an empty, generic or incorrect MIME type for otherwise valid files.
function hasHeader(bytes, type) {
  const tag = (start, length = 4) => String.fromCharCode(...bytes.subarray(start, start + length))
  switch (type) {
    case 'image/jpeg':
      return tag(0, 3) === '\xff\xd8\xff'
    case 'image/png':
      return tag(0, 8) === '\x89PNG\r\n\x1a\n' && tag(12) === 'IHDR'
    case 'image/webp':
      return tag(0) === 'RIFF' && tag(8) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(tag(12))
    case 'video/webm':
      return tag(0) === '\x1a\x45\xdf\xa3' && tag(4, bytes.length - 4).includes('webm')
    case 'video/mp4':
    case 'video/quicktime':
      // Older QuickTime sources sometimes lack ftyp. Decoder validation still
      // follows this check, including for ISO containers with an unknown brand.
      return (tag(4) === 'ftyp' && !['avif', 'avis', 'heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(tag(8))) ||
        (type === 'video/quicktime' && ['moov', 'mdat', 'wide', 'free'].includes(tag(4)))
    default:
      return false
  }
}

const formats = {
  image: { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' },
  video: { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' },
}

// Inspect common headers before asking the browser to allocate decoded
// pixels. Actual decoded dimensions are checked again by the editor.
function checkImageHeader(bytes, type) {
  const view = new DataView(bytes.buffer)
  if (type === 'image/png' && bytes.length >= 24) {
    validateDimensions(view.getUint32(16), view.getUint32(20), 'image')
  } else if (type === 'image/webp' && bytes.length >= 30) {
    if (bytes[15] === 88) { // VP8X
      const size = i => 1 + bytes[i] + (bytes[i + 1] << 8) + (bytes[i + 2] << 16)
      validateDimensions(size(24), size(27), 'image')
    } else if (bytes[15] === 76) { // VP8L
      const packed = view.getUint32(21, true)
      validateDimensions((packed & 16383) + 1, ((packed >>> 14) & 16383) + 1, 'image')
    } else {
      validateDimensions(view.getUint16(26, true) & 16383, view.getUint16(28, true) & 16383, 'image')
    }
  } else if (type === 'image/jpeg') {
    let i = 2
    while (i + 1 < bytes.length) {
      // Skip any number of 0xFF fill bytes allowed before a JPEG marker.
      if (bytes[i] !== 0xff) break
      while (i < bytes.length && bytes[i] === 0xff) i++
      if (i >= bytes.length) break
      const marker = bytes[i++]
      // Stuffed byte or standalone markers with no length field.
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (marker === 0xda || marker === 0xd9) break
      if (i + 2 > bytes.length) break
      const length = view.getUint16(i)
      if (length < 2) break
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (i + 7 > bytes.length) break
        validateDimensions(view.getUint16(i + 5), view.getUint16(i + 3), 'image')
        break
      }
      i += length
    }
  }
}

export async function validateFile(file, kind) {
  const { maxBytes } = LIMITS[kind]
  if (!file?.size) throw new Error('This file is empty. Pick a file that opens on your device.')
  if (file.size > maxBytes) {
    throw new Error(`This file exceeds the ${maxBytes / MiB} MB limit. Choose a smaller ${kind}.`)
  }
  const extension = /\.([a-z0-9]+)$/i.exec(file.name)?.[1].toLowerCase()
  const type = Object.hasOwn(formats[kind], extension) && formats[kind][extension]
  if (!type) {
    throw new Error(`Unsupported file type. Choose a ${kind === 'image' ? 'JPG, JPEG, PNG or WebP' : 'MP4, MOV or WebM'} file.`)
  }
  let header
  try {
    header = new Uint8Array(await file.slice(0, kind === 'image' ? 512 * 1024 : 512).arrayBuffer())
  } catch {
    throw new Error('Your browser could not read this file. Save a local copy and try again.')
  }
  if (header.length < 16 || !hasHeader(header, type)) {
    throw new Error('This file is damaged or its contents do not match its extension. Try another export.')
  }
  if (kind === 'image') checkImageHeader(header, type)
  return type
}

export function validateDimensions(width, height, kind, duration) {
  const { maxSide, maxPixels, maxDuration } = LIMITS[kind]
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error(`Cannot read this ${kind}’s dimensions. Try a different file or codec.`)
  }
  if (Math.max(width, height) > maxSide || width * height > maxPixels) {
    throw new Error(`Choose a smaller ${kind} up to ${maxPixels.toLocaleString()} pixels total and ${maxSide} px per side.`)
  }
  if (kind === 'video' && (!Number.isFinite(duration) || duration <= 0)) {
    throw new Error('This video has no readable duration. Re-export it as an MP4 with a timeline.')
  }
  if (duration > maxDuration) {
    throw new Error(`Trim your clip to ${maxDuration} seconds or less before opening it.`)
  }
}

export function memoryWarning(width, height, kind, bytes = 0) {
  const memoryGB = globalThis.navigator?.deviceMemory
  // Conservative estimates including decoded frames, Canvas and WASM heaps.
  const estimate = (kind === 'video' ? 200 * MiB : 64 * MiB) + width * height * 24 + bytes * 2
  if (estimate > (memoryGB || 4) * 1024 * MiB * 0.12 || (kind === 'video' && memoryGB <= 2)) {
    return 'This edit may strain your device’s memory. Close other tabs or try a smaller file.'
  }
  return ''
}
