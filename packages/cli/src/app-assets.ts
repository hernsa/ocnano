import { Effect, FileSystem, Option } from "effect"
import { readFileSync } from "node:fs"
import path from "node:path"
import { brotliDecompressSync } from "node:zlib"
import { AppArchive } from "./app-archive"
import { OCNANO_LOCAL } from "./version"

type Asset<T> = T | Promise<T>
export type AssetMap = Readonly<Record<string, Asset<string | Uint8Array>>>
/** Each asset's brotli-compressed bytes, when the build embedded them. */
export type BrotliMap = Readonly<Record<string, Asset<Uint8Array>>>

export const load = Effect.fn("cli.app-assets.load")(function* () {
  const embedded = yield* Effect.tryPromise(async () => {
    const archive = (await import("virtual:ocnano-app-assets")).default()
    return typeof archive === "string" ? AppArchive.read(archive) : AppArchive.decode(archive)
  }).pipe(
    Effect.option,
  )
  if (Option.isSome(embedded) && (Object.keys(embedded.value).length > 0 || !OCNANO_LOCAL))
    return {
      files: lazy(embedded.value, (key) => mapAsset(embedded.value[key]!, brotliDecompressSync)),
      brotli: embedded.value,
    }
  if (!OCNANO_LOCAL) return yield* Effect.fail(new Error("Web UI assets are missing from the CLI build"))
  return { files: yield* sourceAssets(), brotli: undefined }
})

const sourceAssets = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = path.resolve(import.meta.dirname, "../../app/dist")
  const files = yield* fs.readDirectory(root, { recursive: true })
  const assets = Object.fromEntries(
    (yield* Effect.forEach(
      files.filter((file) => !file.endsWith(".map")),
      Effect.fnUntraced(function* (file) {
        const target = path.join(root, file)
        if ((yield* fs.stat(target)).type === "Directory") return
        return [file, target] as const
      }),
      { concurrency: "unbounded" },
    )).filter((asset) => asset !== undefined),
  )
  return lazy(assets, (key) => readFileSync(assets[key]!))
})

function mapAsset<A, B>(asset: Asset<A>, map: (value: A) => B): Asset<B> {
  return asset instanceof Promise ? asset.then(map) : map(asset)
}

function lazy(assets: Readonly<Record<string, unknown>>, load: (key: string) => Asset<Uint8Array>): AssetMap {
  // Immutable browser caching makes retaining decompressed copies in the server unnecessary.
  return new Proxy(
    {},
    {
      get: (_, key) => {
        if (typeof key !== "string" || !Object.hasOwn(assets, key)) return
        return mapAsset(load(key), (body) => (isText(key) ? Buffer.from(body).toString() : body))
      },
    },
  )
}

function isText(file: string) {
  return file === "_headers" || /\.(?:css|html|js|json|svg|txt|webmanifest|xml)$/.test(file)
}
