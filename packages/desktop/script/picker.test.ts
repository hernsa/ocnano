import { expect, test } from "bun:test"
import { loadConfigFromFile, RendererConfigFactory } from "electron-vite"
import { createServer } from "vite"
import { fileURLToPath } from "node:url"

test.each([true, false])(
  "serves browser-loadable picker scripts with bundled dev = %s",
  async (bundledDev) => {
    const loaded = await loadConfigFromFile(
      { command: "serve", mode: "development" },
      fileURLToPath(new URL("../electron.vite.config.ts", import.meta.url)),
    )

    if (!loaded.config.renderer) throw new Error("Missing renderer configuration")

    const config = await new RendererConfigFactory(
      loaded.config.renderer,
      { configFile: false, mode: "development" },
      { root: fileURLToPath(new URL("..", import.meta.url)) },
    ).build()

    const server = await createServer({
      ...config,
      configFile: false,
      root: fileURLToPath(new URL("./fixtures/picker", import.meta.url)),
      build: {
        ...config.build,
        rolldownOptions: { input: { main: fileURLToPath(new URL("./fixtures/picker/index.html", import.meta.url)) } },
      },
      experimental: { bundledDev },
      server: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    })

    await server.listen()
    const url = server.resolvedUrls?.local[0]

    if (!url) throw new Error("Missing fixture server URL")

    const socket = bundledDev
      ? new WebSocket(`${url.replace("http:", "ws:")}?token=${server.config.webSocketToken}`, "vite-hmr")
      : undefined

    let socketResolve: (() => void) | undefined
    let socketReject: ((reason?: unknown) => void) | undefined
    const socketReady = socket && !bundledDev && !server.environments.client.bundledDev?.hasBuildOutput
      ? new Promise<void>((resolve, reject) => {
          socketResolve = resolve
          socketReject = reject
        })
      : undefined

    // Attach listeners immediately after socket creation so an early `full-reload`
    // cannot arrive before we are listening. In `bundledDev` mode Vite does not
    // emit `full-reload`, so the wait is skipped for that case.
    if (socket && !bundledDev) {
      socket.addEventListener("error", socketReject!, { once: true })
      socket.addEventListener("message", (event) => {
        const message: { type: string } = JSON.parse(String(event.data))
        if (message.type === "full-reload") socketResolve?.()
      }, { once: true })
    }

    try {
      if (socketReady) await socketReady

      for (const path of ["/", "/index.html", "/server/example/session/example", "/new-session?draftId=example"]) {
        const html = await fetch(new URL(path, url)).then((response) => response.text())

        let scripts: string[]
        if (bundledDev) {
          // Bundled dev mode serves an HTML fallback page with inlined scripts;
          // there are no external <script src> tags to fetch individually.
          scripts = []
        } else {
          const sources = [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1])
          scripts = await Promise.all(
            sources.map((source) => fetch(new URL(source, url)).then((response) => response.text())),
          )
          expect(scripts.length).toBeGreaterThan(0)
        }

        expect([html, ...scripts].join("\n")).not.toMatch(/\bimport(?:\s*\(\s*|\s*)["']virtual:/)
      }

      const direct = await fetch(new URL("/__vite_ocnano_picker_client.js", url))
      expect(direct.ok).toBe(true)
      expect(await direct.text()).toContain("opencodePickerUi")
    } finally {
      socket?.close()
      await server.close()
    }
  },
  30_000,
)
