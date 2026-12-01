import { Hash } from "@ocnano/util/hash"
import { isRecord } from "@ocnano/util/record"

// These are the only source fields the release bundles already discard.
const UNUSED_MODEL_FIELDS = new Set([
  "description",
  "canonical_id",
  "knowledge",
  "last_updated",
  "deprecation_date",
  "open_weights",
  "metadata",
])

export function trimProvider(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.models)) return value
  return {
    ...value,
    models: Object.fromEntries(
      Object.entries(value.models).map(([key, model]) => [
        key,
        isRecord(model)
          ? Object.fromEntries(Object.entries(model).filter(([field]) => !UNUSED_MODEL_FIELDS.has(field)))
          : model,
      ]),
    ),
  }
}

export function canonicalProvider(value: unknown): string {
  // Do not sort the keys: model order, first API, and price and route ties are meaningful.
  return JSON.stringify(trimProvider(value)) ?? ""
}

export const providerDigest = (canonical: string) => Hash.sha256(canonical)
