import path from "node:path"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { defineConfig, type Plugin, type UserConfig } from "vite"
import solid from "vite-plugin-solid"
import { nodeExecArgv, nodeTarget, type NodeTarget, photonWasmAsset } from "./src/node/target"
import { verifySimulationGraph } from "./script/verify-artifact"

const dir = import.meta.dirname

function rawTextPlugin(modelsSnapshot?: string): Plugin {
  return {
    name: "ocnano:raw-text",
    // "pre" is load-bearing for .txt: Vite's built-in asset plugin claims
    // known asset types (.txt among them) ahead of normal-priority plugins,
    // replacing the import with an asset URL string instead of the content.
    // .md only ever worked without it because .md is not a known asset type.
    enforce: "pre",
    async load(id) {
      if (!id.endsWith(".md") && !id.endsWith(".txt")) return
      const text =
        modelsSnapshot && /models-dev[/\\]snapshot\.txt$/.test(id) ? modelsSnapshot : await readFile(id, "utf8")
      return `export default ${JSON.stringify(text)}`
    },
  }
}

/** The web UI archive's SEA asset key. The prelude leaves it in place, and the server reads it from SEA memory. */
export const appArchiveAsset = "app-archive.bin"

function appAssetsPlugin(): Plugin {
  return {
    name: "ocnano:app-assets",
    resolveId(id) {
      if (id === "virtual:ocnano-app-assets") return "\0virtual:ocnano-app-assets"
    },
    load(id) {
      if (id !== "\0virtual:ocnano-app-assets") return
      return `import { readFileSync } from "node:fs"
import path from "node:path"
import { getRawAsset, isSea } from "node:sea"
export default () =>
  isSea()
    ? new Uint8Array(getRawAsset(${JSON.stringify(appArchiveAsset)}))
    : readFileSync(path.join(process.env.OCNANO_NODE_ASSETS_DIR, ${JSON.stringify(appArchiveAsset)}))`
    },
  }
}

function runtimeRequirePlugin(): Plugin {
  return {
    name: "ocnano:runtime-require",
    enforce: "pre",
    transform(code, id) {
      if (!id.endsWith("turndown/lib/turndown.es.js")) return
      const transformed = code.replace("    var domino = require('@mixmark-io/domino');", "")
      if (transformed === code) this.error("Failed to rewrite Turndown's Domino require")
      return `import domino from "@mixmark-io/domino"\n${transformed}`
    },
  }
}

function simulationGraphPlugin(): Plugin {
  return {
    name: "ocnano:simulation-graph",
    generateBundle() {
      verifySimulationGraph(this.getModuleIds())
    },
  }
}

function fffNodePlugin(): Plugin {
  return {
    name: "ocnano:fff-node",
    enforce: "pre",
    transform(code, id) {
      const normalized = id.replaceAll("\\", "/")
      if (normalized.endsWith("/ffi-rs/index.js")) {
        const start = code.indexOf("if (!nativeBinding) {")
        if (start === -1) this.error("Failed to rewrite ffi-rs native binding loader")
        return `const unavailable = () => { throw new Error("ffi-rs native binding unavailable") }
const nativeBinding = globalThis.__OCNANO_FFF_FFI ?? {
  DataType: new Proxy({}, { get: (target, key) => target[key] ?? key }),
  PointerType: {},
  FFITypeTag: {},
  open: unavailable,
  close: unavailable,
  load: unavailable,
  isNullPointer: unavailable,
  createPointer: unavailable,
  restorePointer: unavailable,
  unwrapPointer: unavailable,
  wrapPointer: unavailable,
  freePointer: unavailable,
}
const loadError = undefined
${code.slice(start)}`
      }
      if (!normalized.endsWith("/fff-node/dist/src/binary.js")) return
      const transformed = code.replace(
        "export function findBinary() {",
        "export function findBinary() { if (process.env.FFF_BINARY_PATH) return process.env.FFF_BINARY_PATH;",
      )
      if (transformed === code) this.error("Failed to rewrite FFF binary loader")
      return transformed
    },
  }
}

function ocNanoBindingPlugin(): Plugin {
  return {
    name: "ocnano:native-binding",
    enforce: "pre",
    load(id) {
      if (!/[/\\]native[/\\]oc-nano-binding\.ts$/.test(id)) return
      return "export default () => __ocLoadOcNano()"
    },
  }
}

const resolve = {
  alias: [
    { find: /^solid-js\/store$/, replacement: "solid-js/store/dist/store.js" },
    { find: /^solid-js$/, replacement: "solid-js/dist/solid.js" },
    {
      find: /^ws$/,
      replacement: path.join(path.dirname(createRequire(import.meta.url).resolve("ws/package.json")), "wrapper.mjs"),
    },
  ],
  conditions: ["node"],
}

const output = (entryFileNames: string, banner?: string) => ({
  format: "esm" as const,
  entryFileNames,
  inlineDynamicImports: true,
  banner,
})

function nodePrelude(input: NodeBuildInput) {
  const nodePtySpawnHelper =
    input.target.platform === "darwin"
      ? `${input.target.nodePtyPackage}/prebuilds/darwin-${input.target.arch}/spawn-helper`
      : undefined
  const ocnanoPtyAsset = input.target.ocnanoPtyAsset
  const promiseModule = `const sdk = globalThis[Symbol.for("ocnano.plugin.v2.promise")]
if (!sdk) throw new Error("OC Nano Promise plugin SDK is unavailable")
export const Agent = sdk.Agent
export const Command = sdk.Command
export const Connection = sdk.Connection
export const Credential = sdk.Credential
export const Integration = sdk.Integration
export const Model = sdk.Model
export const Plugin = sdk.Plugin
export const Provider = sdk.Provider
export const Reference = sdk.Reference
export const Skill = sdk.Skill`
  const effectModule = promiseModule
    .replace("ocnano.plugin.v2.promise", "ocnano.plugin.v2.effect")
    .replace("Promise plugin", "Effect plugin")
  const promisePluginModule = `const sdk = globalThis[Symbol.for("ocnano.plugin.v2.promise")]
if (!sdk) throw new Error("OC Nano Promise plugin SDK is unavailable")
export const define = sdk.Plugin.define`
  const effectPluginModule = promisePluginModule
    .replace("ocnano.plugin.v2.promise", "ocnano.plugin.v2.effect")
    .replace("Promise plugin", "Effect plugin")
  const promiseToolModule = `export {}`
  const effectToolModule = `const sdk = globalThis[Symbol.for("ocnano.plugin.v2.effect")]
if (!sdk) throw new Error("OC Nano Effect plugin SDK is unavailable")
export const Error = sdk.Tool.Error
`
  return `#!/usr/bin/env -S node ${nodeExecArgv.join(" ")}
import __cjs_mod__ from "node:module"
import { chmodSync as __ocChmod, lstatSync as __ocLstat, mkdirSync as __ocMkdir, readFileSync as __ocRead, renameSync as __ocRename, rmSync as __ocRm, writeFileSync as __ocWrite } from "node:fs"
import { tmpdir as __ocTmpdir } from "node:os"
import __ocPath from "node:path"
import { getAssetKeys as __ocAssetKeys, getRawAsset as __ocRawAsset, isSea as __ocIsSea } from "node:sea"
import { fileURLToPath as __ocFileURLToPath } from "node:url"
const __filename = import.meta.filename
const __dirname = import.meta.dirname
const require = __cjs_mod__.createRequire(import.meta.url)
const __ocPluginModules = ${JSON.stringify({
    "@ocnano/plugin": "ocnano:plugin-v2",
    "@ocnano/plugin/promise/plugin": "ocnano:plugin-promise-plugin",
    "@ocnano/plugin/promise/tool": "ocnano:plugin-promise-tool",
    "@ocnano/plugin/effect": "ocnano:plugin-v2-effect",
    "@ocnano/plugin/effect/plugin": "ocnano:plugin-v2-effect-plugin",
    "@ocnano/plugin/effect/tool": "ocnano:plugin-v2-effect-tool",
  })}
const __ocPluginSources = ${JSON.stringify({
    "ocnano:plugin-v2": promiseModule,
    "ocnano:plugin-promise-plugin": promisePluginModule,
    "ocnano:plugin-promise-tool": promiseToolModule,
    "ocnano:plugin-v2-effect": effectModule,
    "ocnano:plugin-v2-effect-plugin": effectPluginModule,
    "ocnano:plugin-v2-effect-tool": effectToolModule,
  })}
__cjs_mod__.registerHooks({
  resolve(__ocSpecifier, __ocContext, __ocNextResolve) {
    const __ocUrl = __ocPluginModules[__ocSpecifier]
    return __ocUrl ? { url: __ocUrl, shortCircuit: true } : __ocNextResolve(__ocSpecifier, __ocContext)
  },
  load(__ocUrl, __ocContext, __ocNextLoad) {
    const __ocSource = __ocPluginSources[__ocUrl]
    return __ocSource
      ? { format: "module", source: __ocSource, shortCircuit: true }
      : __ocNextLoad(__ocUrl, __ocContext)
  },
})
const __ocUid = typeof process.getuid === "function" ? process.getuid() : undefined
const __ocCacheRoot = __ocPath.join(__ocTmpdir(), \`ocnano-node-\${__ocUid ?? "user"}\`)
function __ocPrivateDir(dir) {
  try {
    __ocMkdir(dir, { mode: 0o700 })
  } catch (error) {
    if (error.code !== "EEXIST") throw error
  }
  const info = __ocLstat(dir)
  if (!info.isDirectory() || (__ocUid !== undefined && (info.uid !== __ocUid || (info.mode & 0o022) !== 0)))
    throw new Error("Unsafe Node asset cache directory: " + dir)
}
function __ocVerifiedFile(file, asset) {
  const info = __ocLstat(file, { throwIfNoEntry: false })
  if (!info) return false
  if (!info.isFile() || (__ocUid !== undefined && (info.uid !== __ocUid || (info.mode & 0o022) !== 0)))
    throw new Error("Unsafe Node asset cache file: " + file)
  return info.size === asset.length && __ocRead(file).equals(asset)
}
const __ocAssetRoot = __ocIsSea()
  ? __ocPath.join(__ocCacheRoot, ${JSON.stringify(`${input.assetHash}-${input.target.platform}-${input.target.arch}`)})
  : __ocFileURLToPath(new URL("./assets/", import.meta.url))
const __ocPersistentPty = ${JSON.stringify(ocnanoPtyAsset)}
if (__ocIsSea()) {
  __ocPrivateDir(__ocCacheRoot)
  __ocPrivateDir(__ocAssetRoot)
  const __ocPtySpawnHelper = ${JSON.stringify(nodePtySpawnHelper)}
  for (const __ocKey of __ocAssetKeys()) {
    if (__ocKey === ${JSON.stringify(appArchiveAsset)}) continue
    const segments = __ocKey.split("/")
    const file = segments.pop()
    let directory = __ocAssetRoot
    for (const segment of segments) {
      directory = __ocPath.join(directory, segment)
      __ocPrivateDir(directory)
    }
    const __ocTarget = __ocPath.join(directory, file)
    const asset = Buffer.from(__ocRawAsset(__ocKey))
    const mode = (__ocKey === __ocPtySpawnHelper || __ocKey === __ocPersistentPty) ? 0o700 : 0o600
    if (__ocVerifiedFile(__ocTarget, asset)) {
      if (__ocUid !== undefined && mode === 0o700) __ocChmod(__ocTarget, mode)
      continue
    }
    const __ocTemporary = \`${"${__ocTarget}"}.${"${process.pid}"}.${"${crypto.randomUUID()}"}.tmp\`
    try {
      __ocWrite(__ocTemporary, asset, { flag: "wx", mode })
      __ocRename(__ocTemporary, __ocTarget)
    } catch (__ocError) {
      if (!__ocVerifiedFile(__ocTarget, asset)) throw __ocError
    } finally {
      __ocRm(__ocTemporary, { force: true })
    }
  }
}
process.env.OCNANO_NODE_ASSETS_DIR = __ocAssetRoot
process.env.OTUI_ASSET_ROOT = __ocAssetRoot
process.env.OCNANO_NODE_PTY_PATH = __ocPath.join(__ocAssetRoot, ${JSON.stringify(input.target.nodePtyEntryAsset)})
process.env.OCNANO_PARCEL_WATCHER_PATH = __ocPath.join(__ocAssetRoot, ${JSON.stringify(input.target.parcelWatcherAsset)})
process.env.OCNANO_PHOTON_WASM_PATH = __ocPath.join(__ocAssetRoot, ${JSON.stringify(photonWasmAsset)})
process.env.FFF_BINARY_PATH = __ocPath.join(__ocAssetRoot, ${JSON.stringify(input.target.fffAsset)})
process.env.OCNANO_FFF_FFI_PATH = __ocPath.join(__ocAssetRoot, ${JSON.stringify(input.target.fffFfiAsset)})
const __ocNanoAsset = ${JSON.stringify(input.target.ocNanoAsset)}
function __ocLoadOcNano() {
  if (!__ocNanoAsset || (__ocIsSea() && !__ocAssetKeys().includes(__ocNanoAsset))) return undefined
  const file = __ocPath.join(__ocAssetRoot, __ocNanoAsset)
  return __ocLstat(file, { throwIfNoEntry: false })?.isFile() ? require(file) : undefined
}
if (__ocPersistentPty && !process.env.OCNANO_PTY_BIN) process.env.OCNANO_PTY_BIN = __ocPath.join(__ocAssetRoot, __ocPersistentPty)
try {
  globalThis.__OCNANO_FFF_FFI = require(process.env.OCNANO_FFF_FFI_PATH)
} catch {}
globalThis.__OCNANO_PHOTON_WASM_PATH = process.env.OCNANO_PHOTON_WASM_PATH
if (process.platform === "linux") process.env.OPENTUI_LIBC = "glibc"`
}

export type NodeBuildInput = {
  readonly version: string
  readonly channel: string
  readonly highlights?: string
  readonly modelsSnapshot?: string
  readonly assetHash: string
  readonly target: NodeTarget
}

export function mainConfig(input: NodeBuildInput): UserConfig {
  return defineConfig({
    root: dir,
    plugins: [
      appAssetsPlugin(),
      rawTextPlugin(input.modelsSnapshot),
      runtimeRequirePlugin(),
      fffNodePlugin(),
      ocNanoBindingPlugin(),
      simulationGraphPlugin(),
      solid({
        solid: {
          generate: "universal",
          moduleName: "@opentui/solid",
        },
      }),
    ],
    resolve,
    esbuild: { jsx: "automatic" },
    define: {
      OCNANO_VERSION: JSON.stringify(input.version),
      OCNANO_CLI_NAME: JSON.stringify("ocnano2-node"),
      OCNANO_CHANNEL: JSON.stringify(input.channel),
      OCNANO_ARTIFACT: JSON.stringify("cli-node"),
      ...(input.highlights ? { OCNANO_RELEASE_HIGHLIGHTS: JSON.stringify(input.highlights) } : {}),
      OCNANO_LIBC: input.target.platform === "linux" ? JSON.stringify("glibc") : "undefined",
      FFF_LIBC: input.target.platform === "linux" ? JSON.stringify("gnu") : "undefined",
      "process.env.WS_NO_BUFFER_UTIL": JSON.stringify("1"),
    },
    ssr: { noExternal: true },
    build: {
      ssr: "src/node/index.ts",
      target: "node26",
      outDir: "dist-node",
      emptyOutDir: false,
      minify: true,
      rollupOptions: {
        output: output("ocnano.mjs", nodePrelude(input)),
      },
    },
  })
}

export default mainConfig({
  version: process.env.OCNANO_VERSION ?? "local",
  channel: process.env.OCNANO_CHANNEL ?? "local",
  assetHash: "local",
  target: nodeTarget(process.platform, process.arch),
})
