import { expect, test } from "bun:test"
import { clipTranscriptEntry } from "../src/session/transcript-clip"

test("keeps text within the code point limit", () => {
  for (const text of ["", "a".repeat(2_000), "🧪".repeat(2_000)]) {
    expect(clipTranscriptEntry(text)).toBe(text)
  }
})

test("keeps the edges of a large transcript entry", () => {
  const head = "a".repeat(1_000)
  const tail = "z".repeat(1_000)
  const middle = "x".repeat(4 * 1024 * 1024)
  expect(clipTranscriptEntry(head + middle + tail)).toBe(
    `${head}\n[… ${middle.length} characters omitted …]\n${tail}`,
  )
})

test("preserves surrogate pairs at both edges and counts omitted code points", () => {
  const head = "a".repeat(999) + "🧪"
  const tail = "🙂" + "z".repeat(999)
  expect(clipTranscriptEntry(head + "👋漢\r\n" + tail)).toBe(
    `${head}\n[… 4 characters omitted …]\n${tail}`,
  )
})

test("counts isolated surrogates as individual code points", () => {
  const head = "\uD800" + "a".repeat(999)
  const tail = "z".repeat(999) + "\uDC00"
  expect(clipTranscriptEntry(head + "\uD800" + "x" + "\uDC00" + tail)).toBe(
    `${head}\n[… 3 characters omitted …]\n${tail}`,
  )
})
