import { test, expect } from "bun:test"
import { Effect } from "effect"
import { deepStrictEqual } from "node:assert"
import { fileURLToPath } from "node:url"
import { ModelsDev } from "../src/models-dev"
import { committedSnapshot, modelsSnapshotPlugin } from "../script/models-snapshot"
import type packed from "../src/models-dev/packed"
import fixture from "./plugin/fixtures/models-dev.json"

async function buildPacked(raw: string): Promise<NonNullable<typeof packed>> {
  const build = await Bun.build({
    entrypoints: [fileURLToPath(new URL("../src/models-dev/packed.ts", import.meta.url))],
    target: "bun",
    plugins: [modelsSnapshotPlugin(raw)],
  })
  expect(build.success).toBe(true)
  const generated = await build.outputs[0].text()
  const moduleURL = "data:text/javascript;base64," + Buffer.from(generated).toString("base64")
  return (await import(moduleURL)).default
}

test("bundled catalog preserves every model and decodes only requested providers", async () => {
  const raw = await Bun.file(committedSnapshot).text()
  const expected = Effect.runSync(ModelsDev.decodeSnapshot(raw))
  const load = await buildPacked(raw)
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

test("reloaded catalogs reuse unchanged packed providers and preserve all live changes and order", async () => {
  const base = fixture.acme.models["acme-1"]
  const price = (value: number) => ({ text: { input: { price: value }, output: { price: 2 } } })
  const model = {
    ...base,
    description: "Bundled note",
    cost: price(1),
    api: {
      ...base.api,
      responses: { base_url: "https://responses.acme.test/v1", sdk: { aisdk: "@ai-sdk/openai" } },
    },
  }
  const provider = (id: string, entry = model) => ({ ...fixture.acme, id, name: id, models: { [entry.id]: entry } })
  const load = await buildPacked(
    JSON.stringify({
      stable: provider("stable"),
      changed: provider("changed"),
      gone: provider("gone"),
      reordered: provider("reordered"),
    }),
  )
  const bundled = load(() => {
    throw new Error("reading packed metadata must not decode any models")
  })
  const live = {
    new: provider("new"),
    stable: provider("stable", { ...model, description: "Updated note" }),
    invalid: { id: "invalid", models: null },
    reordered: provider("reordered", {
      ...model,
      api: { responses: model.api.responses, "chat-completions": model.api["chat-completions"] },
    }),
    changed: provider("changed", {
      ...model,
      api: {
        ...model.api,
        "chat-completions": { ...base.api["chat-completions"], base_url: "https://updated.acme.test/v1" },
      },
      cost: price(17),
    }),
  }
  const current = Effect.runSync(ModelsDev.catalogDirectory(live, load))
  expect(current.map(({ info }) => String(info.id))).toEqual(["new", "stable", "reordered", "changed"])
  expect(current[1].info).toBe(bundled[0].info)
  expect(current[2].info.settings?.baseURL).toBe("https://responses.acme.test/v1")
  expect(current[3].info).not.toBe(bundled[1].info)
  expect(current[3].info.settings?.baseURL).toBe("https://updated.acme.test/v1")
  expect(Number(current[3].models[0].cost[0].input)).toBe(17)
  expect(Effect.runSync(ModelsDev.catalogDirectory(live, load))[1]).toBe(current[1])
  deepStrictEqual(current, Effect.runSync(ModelsDev.decodeSnapshot(JSON.stringify(live))))
}, 60000)
