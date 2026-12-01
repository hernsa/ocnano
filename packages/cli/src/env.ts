import { Config } from "effect"

// Every environment variable the CLI reads, in one place. Consumers yield
// these instead of touching process.env so the full surface stays visible,
// typed, and redacted where secret.

// The ocnano server password: sent by clients connecting to an explicit
// --server, and adopted by a manually run or standalone server. The legacy
// name is still honored.
export const password = Config.Redacted("OCNANO_PASSWORD").pipe(
  Config.orElse(() => Config.Redacted("OCNANO_SERVER_PASSWORD")),
  Config.withDefault(undefined),
)

const credentialVariables = new Set([
  "OCNANO_PASSWORD",
  "OCNANO_SERVER_PASSWORD",
  "OCNANO_API_KEY",
  "OCNANO_SSH_ASKPASS_TOKEN",
])

export function session() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !credentialVariables.has(entry[0].toUpperCase()),
    ),
  )
}

export * as Env from "./env"
