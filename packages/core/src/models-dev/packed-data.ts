import type { Snapshot } from "../models-dev.js"

export type PackedRow = readonly [Snapshot["info"], Snapshot["environment"], string]

// Replaced by the release bundler. Source runs use the committed snapshot.txt.
export default undefined as readonly PackedRow[] | undefined
