const rational = value => {
  const [numerator, denominator = 1] = String(value).split('/')
  const n = Number(numerator) / Number(denominator)
  return Number.isFinite(n) && n > 0 ? n : 0
}

// Browser recorders often write WebM without a duration, a frame count or
// a usable average rate. Read presentation timestamps only in that case.
export function describeVideo({ streams, format }, getTimestamps) {
  const video = streams?.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
  if (!video?.width || !video.height) {
    throw new Error('No playable video track found. Try an H.264 MP4 or VP9 WebM file.')
  }
  const audio = streams.find(stream => stream.codec_type === 'audio')
  let duration = rational(video.duration) || rational(format?.duration)
  let fps = rational(video.avg_frame_rate)
  const nominal = rational(video.r_frame_rate)
  if (!duration || !fps || fps > 240) {
    const times = getTimestamps().map(Number).filter(Number.isFinite).sort((a, b) => a - b)
    const span = times.at(-1) - times[0]
    if (span > 0 && (!fps || fps > 240)) fps = (times.length - 1) / span
    fps ||= nominal
    if (!duration && times.length && fps) duration = span + 1 / fps
  }
  if (!duration || !Number.isFinite(fps) || fps <= 0 || fps > 240) {
    throw new Error('Cannot determine a supported frame rate or duration. Re-export as a constant-rate MP4.')
  }
  const bitrate = rational(video.bit_rate) || rational(format?.bit_rate)
  return {
    duration, fps, width: video.width, height: video.height,
    videoCodec: video.codec_name, audioCodec: audio?.codec_name || null,
    bitrateKbps: bitrate > 0 ? Math.round(bitrate / 1000) : null,
  }
}

export function rateExpression(fps) {
  // Preserve standard NTSC rates exactly across all encoded segments.
  for (const rate of [24000, 30000, 48000, 60000, 120000]) {
    if (Math.abs(fps - rate / 1001) < 0.0001) return `${rate}/1001`
  }
  return `${Math.round(fps * 10000)}/10000`
}
