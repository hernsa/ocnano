import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { link, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { protectCredentialKey } from "../../src/credential/key-permissions.js"
import { protectWindowsKeyNative } from "../../src/credential/key-permissions-native.js"

test.skipIf(process.platform !== "win32")("applies and verifies exact permissions before writing a new key", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "ocnano-native-key-test-"))
  const empty = path.join(scratch, "empty-fixture")
  const published = path.join(scratch, "published-fixture")
  const weak = path.join(scratch, "weak-fixture")
  const systemRoot = process.env.SystemRoot!
  try {
    await writeFile(empty, "", { flag: "wx" })
    const icacls = path.join(systemRoot, "System32", "icacls.exe")
    execFileSync(icacls, [empty, "/grant:r", "*S-1-5-32-544:F", "/L"], { timeout: 3_000, windowsHide: true })
    await protectCredentialKey(empty)
    const data = Buffer.alloc(32)
    await writeFile(empty, data, { flush: true })
    await link(empty, published)
    await protectWindowsKeyNative(published, systemRoot)
    expect(await readFile(published)).toEqual(data)

    await writeFile(weak, data, { flag: "wx" })
    execFileSync(icacls, [weak, "/grant:r", "*S-1-5-32-544:F", "*S-1-1-0:R", "/L"], { timeout: 3_000, windowsHide: true })
    await expect(protectWindowsKeyNative(weak, systemRoot)).rejects.toThrow("not the expected protected policy")
    expect(await readFile(weak)).toEqual(data)
    await protectWindowsKeyNative(weak, systemRoot, true)
    await protectWindowsKeyNative(weak, systemRoot)
    expect(await readFile(weak)).toEqual(data)
  } finally {
    await Promise.all([empty, published, weak].map((file) => rm(file, { force: true })))
    await rmdir(scratch)
  }
})
