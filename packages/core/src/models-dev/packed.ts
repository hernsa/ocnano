import type { Snapshot } from "../models-dev.js"
import { gunzipSync } from "node:zlib"
import rows, { type PackedRow } from "./packed-data.js"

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
  return (decode: Decode) => entries.map(([info, env, payload]) => deferredProvider(info, env, payload, decode))
}

export default rows && catalog(rows)
