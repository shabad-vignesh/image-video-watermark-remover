// Lightweight, local-only C2PA Content Credentials and AI-disclosure detector.
// Scans container headers and trailers without modifying or uploading the file.
// Note: invisible pixel-level signals (such as SynthID) are intentionally NOT
// targeted or inspected by this tool.

const C2PA_UUID = new Uint8Array([
  0xd8, 0xfe, 0xc3, 0xd6, 0x1b, 0x0e, 0x48, 0x3c,
  0x92, 0x97, 0x58, 0x28, 0x87, 0x7e, 0xc4, 0x81,
])

const decoder = new TextDecoder('latin1')

function findBytes(haystack, needle) {
  const end = haystack.length - needle.length
  outer: for (let i = 0; i <= end; i++) {
    if (haystack[i] !== needle[0]) continue
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer
    }
    return i
  }
  return -1
}

export async function inspectProvenance(file) {
  if (!file || typeof file.slice !== 'function' || !file.size) {
    return { hasC2pa: false, hasAiDisclosure: false, surfaceHint: null, summary: '' }
  }
  const headSize = Math.min(file.size, 512 * 1024)
  const head = new Uint8Array(await file.slice(0, headSize).arrayBuffer())
  let tail = new Uint8Array(0)
  if (file.size > headSize) {
    const tailSize = Math.min(file.size - headSize, 256 * 1024)
    tail = new Uint8Array(await file.slice(file.size - tailSize).arrayBuffer())
  }

  const headText = decoder.decode(head)
  const tailText = tail.length ? decoder.decode(tail) : ''
  const combined = headText + '\n' + tailText

  const hasUuid = findBytes(head, C2PA_UUID) >= 0 || (tail.length > 0 && findBytes(tail, C2PA_UUID) >= 0)
  const hasCabx = headText.includes('caBX') || tailText.includes('caBX')
  const hasC2pa = hasUuid || hasCabx || /\bc2pa\.manifest\b|urn:c2pa|c2pa:|\bjumb\b/i.test(combined)

  const hasAiDisclosure = /trainedAlgorithmicMedia|made with google ai|digitalSourceType|syntheticmedia/i.test(combined)
  let surfaceHint = null
  if (hasC2pa || hasAiDisclosure) {
    if (/\bveo\b/i.test(combined)) surfaceHint = 'Veo'
    else if (/\bimagen\b/i.test(combined)) surfaceHint = 'Imagen'
    else if (/\bgemini\b/i.test(combined)) surfaceHint = 'Gemini'
  }

  let summary = ''
  if (hasC2pa || hasAiDisclosure) {
    const parts = []
    if (hasC2pa) parts.push('C2PA Content Credentials detected')
    else parts.push('AI disclosure metadata detected')
    if (surfaceHint) parts.push(`(${surfaceHint})`)
    summary = `${parts.join(' ')}. Visible marks are only the surface layer — keep your original file to retain valid signed credentials. Invisible signals such as SynthID are not targeted.`
  }

  return { hasC2pa, hasAiDisclosure, surfaceHint, summary }
}
