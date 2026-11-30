import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"

test("notification deduplication does not retain full serialized skill catalogs", () => {
  const source = new URL("../src/state.ts", import.meta.url).href
  const script = `
    import { changes } from ${JSON.stringify(source)}
    import { Effect } from "effect"
    import { heapStats } from "bun:jsc"
    const content = "x".repeat(8 * 1024 * 1024)
    const callbacks = []
    globalThis.memoryRegressionCallbacks = callbacks
    Bun.gc(true)
    const baseline = heapStats().heapSize
    let notifications = 0
    for (let i = 0; i < 6; i++) {
      const publish = changes(value => value, () => Effect.sync(() => notifications++))
      callbacks.push(publish)
      Effect.runSync(publish([[{ id: String(i), name: "fixture", path: "/fixture", content }], []]))
    }
    Bun.gc(true)
    const retained = heapStats().heapSize - baseline
    console.log(JSON.stringify({ retained, notifications, callbacks: callbacks.length }))
    if (notifications !== 6 || retained > 24 * 1024 * 1024) process.exit(1)
  `
  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  })
  expect(result.error).toBeUndefined()
  console.log(result.stdout.trim())
  expect(result.status, result.stdout + result.stderr).toBe(0)
}, 65_000)
