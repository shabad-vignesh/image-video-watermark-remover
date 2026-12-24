// Carry over ordinary textual attribution on same-format exports. A Canvas
// bitmap has already been oriented and converted to sRGB. Reattaching original
// EXIF/ICC, previews or signed manifests could misdescribe the edited pixels.
const maxMetadata = 512 * 1024
const tag = (bytes, i, count = 4) => String.fromCharCode(...bytes.subarray(i, i + count))
const text = new TextDecoder()
const compatible = bytes => !/tiff:Orientation|HasExtendedXMP|c2pa:|xmp:Thumbnails/i.test(text.decode(bytes))

function collect(bytes, type) {
  const data = new DataView(bytes.buffer)
  const parts = []
  let total = 0
  const add = (start, end) => {
    if (total + end - start > maxMetadata || parts.length >= 128) return
    const part = bytes.subarray(start, end)
    if (compatible(part)) {
      parts.push(part)
      total += part.length
    }
  }
  if (type === 'image/png' && tag(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') {
    for (let i = 8; i + 12 <= bytes.length;) {
      const end = i + 12 + data.getUint32(i)
      if (end > bytes.length || tag(bytes, i + 4) === 'IEND') break
      if (['tEXt', 'iTXt', 'zTXt'].includes(tag(bytes, i + 4))) add(i, end)
      i = end
    }
  } else if (type === 'image/jpeg' && tag(bytes, 0, 2) === '\xff\xd8') {
    for (let i = 2; i + 4 <= bytes.length && bytes[i] === 255;) {
      const marker = bytes[i + 1]
      const end = i + 2 + data.getUint16(i + 2)
      if (end > bytes.length || end < i + 4 || marker === 0xda || marker === 0xd9) break
      if (marker === 0xfe || (marker === 0xe1 && tag(bytes, i + 4, 29) === 'http://ns.adobe.com/xap/1.0/\0')) {
        add(i, end)
      }
      i = end
    }
  } else if (type === 'image/webp' && tag(bytes, 0) === 'RIFF' && tag(bytes, 8) === 'WEBP') {
    for (let i = 12; i + 8 <= bytes.length;) {
      const size = data.getUint32(i + 4, true)
      const end = i + 8 + size + (size % 2)
      if (end > bytes.length) break
      if (tag(bytes, i) === 'XMP ') {
        add(i, end)
        break
      }
      i = end
    }
  }
  return parts
}

async function withWebpXmp(output, xmp, width, height) {
  const header = new Uint8Array(await output.slice(0, 30).arrayBuffer())
  const view = new DataView(header.buffer)
  const extended = tag(header, 12) === 'VP8X'
  if (!extended) {
    // Insert an extended header in simple Canvas WebP output. VP8X stores
    // each dimension minus one in three little-endian bytes.
    header.set([86, 80, 56, 88, 10, 0, 0, 0, 0, 0, 0, 0], 12)
    header.set([width - 1, (width - 1) >> 8, 0, height - 1, (height - 1) >> 8, 0], 24)
  }
  header[20] |= 4
  view.setUint32(4, output.size - 8 + xmp.length + (extended ? 0 : 18), true)
  return new Blob([header, output.slice(extended ? 30 : 12), xmp], { type: output.type })
}

export async function preserveMetadata(source, output, width, height) {
  if (source.type && source.type !== output.type) return output
  try {
    const parts = collect(new Uint8Array(await source.arrayBuffer()), output.type)
    if (!parts.length) return output
    if (output.type === 'image/webp') return await withWebpXmp(output, parts[0], width, height)
    // Place PNG text immediately after IHDR so metadata-only readers can
    // discover it before the pixel stream. Place JPEG comments/XMP after JFIF.
    let at = 33
    if (output.type === 'image/jpeg') {
      const header = new DataView(await output.slice(0, 6).arrayBuffer())
      at = header.getUint16(2) === 0xffe0 ? 4 + header.getUint16(4) : 2
    }
    return new Blob([output.slice(0, at), ...parts, output.slice(at)], { type: output.type })
  } catch {
    // Unreadable optional metadata must not prevent a successful export.
    return output
  }
}
