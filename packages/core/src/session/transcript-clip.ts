const TRANSCRIPT_CLIP = 2_000

/** Keeps the start and end of an oversized entry without allocating an array of all its code points. */
export function clipTranscriptEntry(value: string) {
  if (value.length <= TRANSCRIPT_CLIP) return value

  const half = TRANSCRIPT_CLIP / 2
  let count = 0
  let head = 0
  for (let offset = 0; offset < value.length; ) {
    const unit = value.charCodeAt(offset++)
    if (unit >= 0xd800 && unit <= 0xdbff && offset < value.length) {
      const next = value.charCodeAt(offset)
      if (next >= 0xdc00 && next <= 0xdfff) offset++
    }
    if (++count === half) head = offset
  }
  if (count <= TRANSCRIPT_CLIP) return value

  let tail = value.length
  for (let kept = 0; kept < half; kept++) {
    const unit = value.charCodeAt(--tail)
    if (unit >= 0xdc00 && unit <= 0xdfff && tail > 0) {
      const previous = value.charCodeAt(tail - 1)
      if (previous >= 0xd800 && previous <= 0xdbff) tail--
    }
  }
  return `${value.slice(0, head)}\n[… ${count - TRANSCRIPT_CLIP} characters omitted …]\n${value.slice(tail)}`
}
