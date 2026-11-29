import { test, expect } from "bun:test"
import { Effect } from "effect"
import { deepStrictEqual } from "node:assert"
import { fileURLToPath } from "node:url"
import { ModelsDev } from "../src/models-dev"
import { committedSnapshot, modelsSnapshotPlugin } from "../script/models-snapshot"
import type packed from "../src/models-dev/packed"

test("bundled catalog preserves every model and decodes only requested providers", async () => {
  const raw = await Bun.file(committedSnapshot).text()
  const expected = Effect.runSync(ModelsDev.decodeSnapshot(raw))
  const build = await Bun.build({
    entrypoints: [fileURLToPath(new URL("../src/models-dev/packed.ts", import.meta.url))],
    target: "bun",
    plugins: [modelsSnapshotPlugin(raw)],
  })
  expect(build.success).toBe(true)
  const generated = await build.outputs[0].text()
  const moduleURL = "data:text/javascript;base64," + Buffer.from(generated).toString("base64")
  const load: NonNullable<typeof packed> = (await import(moduleURL)).default
  let calls = 0
  const providers = load((text) => {
    calls++
    return Effect.runSync(ModelsDev.decodeSnapshot(text))
  })
  deepStrictEqual(
    providers.map(({ info, environment }) => [info, environment]),
    expected.map(({ info, environment }) => [info, environment]),
  )
  expect(calls).toBe(0)
  for (const [index, provider] of providers.entries()) {
    deepStrictEqual(provider.models, expected[index].models)
    expect(provider.models).toBe(provider.models)
  }
  expect(calls).toBe(expected.length)
}, 60000)
