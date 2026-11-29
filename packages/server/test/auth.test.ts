import { expect, test } from "bun:test"
import { Credential } from "@ocnano/core/credential"
import { Integration } from "@ocnano/core/integration"
import { ServerAuth } from "@ocnano/server/auth"
import { Context, Effect, Option, Redacted } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"
import { startServer } from "./fixture/server"

test("accepts only the fixed ocnano username", () => {
  const config = { password: Option.some("secret"), username: "ocnano" }
  expect(ServerAuth.authorized({ username: "ocnano", password: Redacted.make("secret") }, config)).toBe(true)
  expect(ServerAuth.authorized({ username: "custom", password: Redacted.make("secret") }, config)).toBe(false)
})

test("session tokens expire, resist tampering, and are revoked by changing the password", () => {
  const config = { password: Option.some("secret"), username: "ocnano" }
  const now = Date.now()
  const token = ServerAuth.issueSession(config, now)
  if (!token) throw new Error("Expected a session token")
  expect(ServerAuth.verifySession(token, config, now)).toBe(true)
  expect(ServerAuth.authorized({ username: "ocnano", password: Redacted.make(token) }, config)).toBe(true)
  expect(ServerAuth.verifySession(token, config, now + ServerAuth.SESSION_TTL_SECONDS * 1000)).toBe(false)
  expect(ServerAuth.verifySession(`${token}x`, config, now)).toBe(false)
  const parts = token.split(".")
  expect(ServerAuth.verifySession(`${Number(parts[0]) + 1}.${parts[1]}`, config, now)).toBe(false)
  expect(ServerAuth.verifySession(token, { ...config, password: Option.some("rotated") }, now)).toBe(false)
  expect(ServerAuth.issueSession({ ...config, password: Option.none() })).toBeUndefined()
})

it.live("credential export requires header or cookie authentication and disables caching", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("ocnano-credential-export-")
    const routes = yield* serveRoutes({
      password: "secret",
      database: { path: ":memory:" },
      config: { directory: tmp.path },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const credentials = Context.get(routes.context, Credential.Service)
    const entry = yield* credentials.create({
      integrationID: Integration.ID.make("example"),
      value: { type: "key", key: "test-key", metadata: { client: { client_secret: "test-client-secret" } } },
    })
    const url = new URL("http://ocnano.local/api/credential")
    const token = btoa("ocnano:secret")
    url.searchParams.set("auth_token", token)
    const listing = yield* Effect.promise(() => routes.fetch(url))
    expect(listing.status).toBe(200)
    const body = yield* Effect.promise(() => listing.text())
    expect(JSON.parse(body)).toMatchObject({
      data: [{ id: entry.id, value: { type: "key", key: "" } }],
    })
    expect(body).not.toContain("test-client-secret")
    url.pathname += "/export"
    expect((yield* Effect.promise(() => routes.fetch(url))).status).toBe(401)
    url.search = ""
    const exported = yield* Effect.promise(() => routes.fetch(url, { headers: { authorization: `Basic ${token}` } }))
    expect(exported.status).toBe(200)
    expect(exported.headers.get("cache-control")).toBe("no-store")
    expect(yield* Effect.promise(() => exported.json())).toMatchObject({ data: [{ id: entry.id, value: entry.value }] })
  }),
)

it.live("counts authentication failures by the transport peer and preserves active sessions", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("ocnano-auth-throttle-")
    const server = yield* startServer(tmp.path)
    const url = new URL("/api/info", server.base)
    const request = (headers: HeadersInit) => Effect.promise(() => fetch(url, { headers }))
    const config = { password: Option.some("secret"), username: "ocnano" }
    const oldSession = ServerAuth.issueSession(config)
    const cookie = `${ServerAuth.sessionCookieName(url.host)}=${oldSession}`
    expect((yield* request(server.headers)).status).toBe(200)
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = yield* request({
        authorization: `Basic ${btoa("ocnano:incorrect")}`,
        "x-forwarded-for": `192.0.2.${attempt + 1}`,
      })
      expect(response.status).toBe(401)
      yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve())
    }
    const throttled = yield* request(server.headers)
    expect(throttled.status).toBe(429)
    expect(throttled.headers.get("retry-after")).toBeTruthy()
    expect((yield* request({ cookie })).status).toBe(200)
  }),
)
