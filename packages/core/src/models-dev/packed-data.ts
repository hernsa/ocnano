import type { Snapshot } from "../models-dev.js"

export type PackedRow = readonly [
  key: string,
  digest: string,
  info: Snapshot["info"],
  environment: Snapshot["environment"],
  payload: string,
]

// Replaced by the release bundler. Source runs use the committed snapshot.txt.
export default undefined as readonly PackedRow[] | undefined
