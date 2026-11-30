import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"

test("desktop backend defaults do not leak into Bun commands run by coding tools", () => {
  const source = new URL("../src/runtime-memory.ts", import.meta.url).href
  for (const [marker, setting, expected] of [
    ["1", "false", null],
    ["1", "true", "true"],
    [undefined, "false", "false"],
  ] as const) {
    const env = { ...process.env, BUN_JSC_useJIT: setting, OCNANO_BACKEND_NO_JIT: marker }
    const result = spawnSync(process.execPath, ["-e", `
      import ${JSON.stringify(source)}
      const child = Bun.spawnSync([process.execPath, "-e", "console.log(JSON.stringify([process.env.BUN_JSC_useJIT ?? null, process.env.OCNANO_BACKEND_NO_JIT ?? null]))"], {env: process.env})
      process.stdout.write(child.stdout)
      process.exit(child.exitCode)
    `], { env, encoding: "utf8", windowsHide: true, timeout: 15_000 })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual([expected, null])
  }
}, 50_000)
