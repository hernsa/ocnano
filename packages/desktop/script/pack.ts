#!/usr/bin/env bun
import { $ } from "bun"
import { cp, mkdir, readdir, rm } from "node:fs/promises"
import path from "node:path"
import { getCurrentCli, resolveChannel } from "./utils"

// Packages the built app (out/) for OCNANO_TARGET into dist/desktop at the repository root, unsigned:
// macOS: the .app as a tarball. Windows: the unpacked app in app/, or with OCNANO_DESKTOP_APP, the NSIS
// installer around that app. Linux: AppImage, deb and rpm.
const dir = path.resolve(import.meta.dir, "..")

const out = path.resolve(dir, "../../dist/desktop")

const cli = getCurrentCli()

const os =
  new Map([
    ["darwin", "mac"],
    ["win32", "win"],
  ]).get(cli.os) ?? "linux"

const app = process.env.OCNANO_DESKTOP_APP

// Packaging clears both directories below. Refuse an input inside either one
// before cleanup rather than deleting the prepackaged app being installed.
if (app) {
  const input = path.resolve(app)

  for (const directory of [path.join(dir, "dist"), out]) {
    const relative = path.relative(directory, input)

    if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)))
      throw new Error(`OCNANO_DESKTOP_APP must be outside packaging output directories: ${input}`)
  }
}

const flags = [`--${os}`, `--${cli.cpu}`, "--publish", "never", "--config", "electron-builder.config.ts"]

process.chdir(dir)

await rm("dist", { recursive: true, force: true })

await rm(out, { recursive: true, force: true })

await mkdir(out, { recursive: true })

if (app) {
  // The installer uses the channel's icons and includes the already packaged app.
  await $`bun ./script/copy-icons.ts ${resolveChannel()}`
  await $`bun x --no-install electron-builder ${flags} --prepackaged ${app}`
  await cp(`dist/ocnano-desktop-win-${cli.cpu}.exe`, path.join(out, `ocnano-desktop-win-${cli.cpu}.exe`))
}

if (!app && os === "linux") {
  await $`bun x --no-install electron-builder ${flags}`
  const files = (await readdir("dist")).filter((file) => /\.(AppImage|deb|rpm)$/.test(file))
  await Promise.all(files.map((file) => cp(path.join("dist", file), path.join(out, file))))
}

if (!app && os === "mac") {
  await $`bun x --no-install electron-builder ${flags} --dir -c.mac.identity=null`
  const parent = path.join("dist", cli.cpu === "arm64" ? "mac-arm64" : "mac")
  const bundles = (await readdir(parent)).filter((file) => file.endsWith(".app"))

  if (bundles.length !== 1) throw new Error(`Expected one .app bundle in ${parent}, found ${bundles.join(", ")}`)
  await removeUpdateConfig(path.join(parent, bundles[0], "Contents", "Resources"))
  await $`tar -cf ${path.join(out, `ocnano-desktop-mac-${cli.cpu}.app.tar`)} -C ${parent} ${bundles[0]}`
}

if (!app && os === "win") {
  await $`bun x --no-install electron-builder ${flags} --dir`
  const unpacked = path.join("dist", cli.cpu === "arm64" ? "win-arm64-unpacked" : "win-unpacked")
  await removeUpdateConfig(path.join(unpacked, "resources"))
  await cp(unpacked, path.join(out, "app"), { recursive: true })
}

// This fork publishes manually installed releases. Remove any stale updater
// configuration so an older bundle cannot use OpenCode's update feed.
async function removeUpdateConfig(resources: string) {
  await rm(path.join(resources, "app-update.yml"), { force: true })
}
