import type { Snapshot } from "../models-dev.js"
import { gunzipSync } from "node:zlib"
import rows, { type PackedRow } from "./packed-data.js"
import { canonicalProvider, providerDigest } from "./canonical.js"

type Decode = (raw: string) => readonly Snapshot[]

export function deferredProvider(
  info: Snapshot["info"],
  environment: Snapshot["environment"],
  payload: string | Buffer,
  decode: Decode,
): Snapshot {
  let models: Snapshot["models"] | undefined
  return {
    info,
    environment,
    get models() {
      if (models) return models
      const compressed = typeof payload === "string" ? Buffer.from(payload, "base64") : payload
      models = decode(gunzipSync(compressed).toString())[0].models
      payload = ""
      return models
    },
  }
}

function catalog(entries: readonly PackedRow[]) {
  let byKey: Map<string, PackedRow> | undefined
  const loaded = new WeakMap<Decode, Map<PackedRow, Snapshot>>()
  const read = (row: PackedRow, decode: Decode) => {
    const cache = loaded.get(decode) ?? new Map<PackedRow, Snapshot>()
    const previous = cache.get(row)
    if (previous) return previous
    const [, , info, environment, payload] = row
    const snapshot = deferredProvider(info, environment, payload, decode)
    cache.set(row, snapshot)
    loaded.set(decode, cache)
    return snapshot
  }
  return Object.assign((decode: Decode) => entries.map((row) => read(row, decode)), {
    match(key: string, provider: unknown, decode: Decode) {
      const row = (byKey ??= new Map(entries.map((row) => [row[0], row]))).get(key)
      if (row && row[1] === providerDigest(canonicalProvider(provider))) return read(row, decode)
    },
  })
}

export default rows && catalog(rows)
