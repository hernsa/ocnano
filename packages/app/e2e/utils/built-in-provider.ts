import { Provider } from "@ocnano/schema/provider"
import { provider } from "./app"

// Use the canonical provider ID for cases that exercise built-in model behavior.
export function builtInProvider(...models: Parameters<typeof provider>) {
  const catalog = provider(...models)

  return {
    ...catalog,
    all: catalog.all.map((item) => ({ ...item, id: Provider.ID.ocnano })),
    connected: [Provider.ID.ocnano],
    default: { ...catalog.default, providerID: Provider.ID.ocnano },
  }
}
