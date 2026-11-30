import { describe, expect, test } from "bun:test"
import { AppArchive } from "../src/app-archive"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

describe("app archive", () => {
  test("file directory reads the same assets and reports truncated data", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "archive-test-"))
    const file = path.join(directory, "assets.bin")
    try {
      const bytes = AppArchive.encode([["index.html", new Uint8Array([1, 2, 3])], ["empty", new Uint8Array()]])
      writeFileSync(file, bytes)
      const assets = await AppArchive.read(file)
      expect(Object.keys(assets)).toEqual(["index.html", "empty"])
      expect(await assets["index.html"]).toEqual(new Uint8Array([1, 2, 3]))
      expect(await assets["empty"]).toEqual(new Uint8Array())
      expect(assets["missing"]).toBeUndefined()
      writeFileSync(file, bytes.subarray(0, bytes.length - 1))
      await expect(assets["index.html"]).rejects.toThrow("Truncated")
    } finally {
      rmSync(directory, { recursive: true })
    }
  })
  test("reads back every asset's bytes by key", () => {
    const entries = [
      ["index.html", new TextEncoder().encode("<html></html>")],
      ["_assets/empty.js", new Uint8Array()],
      ["_assets/engine.wasm", Uint8Array.from({ length: 70_000 }, (_, index) => index % 251)],
    ] as const

    const assets = AppArchive.decode(AppArchive.encode(entries))

    expect(Object.keys(assets)).toEqual(entries.map((entry) => entry[0]))
    entries.forEach(([key, body]) => expect(assets[key]).toEqual(body))
  })

  test("reads an archive that starts partway into its buffer", () => {
    const archive = AppArchive.encode([["sw.js", new Uint8Array([1, 2, 3])]])
    const shared = new Uint8Array(archive.length + 7)
    shared.set(archive, 7)

    expect(AppArchive.decode(shared.subarray(7))["sw.js"]).toEqual(new Uint8Array([1, 2, 3]))
  })

  test("reads an empty archive as no assets", () => {
    expect(AppArchive.decode(AppArchive.encode([]))).toEqual({})
  })
})
