import { ServerAuth } from "../auth"
import { Authorization } from "@ocnano/protocol/middleware/authorization"
export { Authorization } from "@ocnano/protocol/middleware/authorization"
import { PTY_CONNECT_PATH, PTY_CONNECT_TICKET_QUERY } from "@ocnano/protocol/groups/pty"
import { PERSISTENT_PTY_CONNECT_PATH } from "@ocnano/protocol/groups/persistent-pty"
import { MCP_CLIENT_PATH } from "@ocnano/protocol/groups/mcp"
import { PAIRING_CONNECT_PATH } from "@ocnano/protocol/groups/server"
import { CREDENTIAL_EXPORT_PATH } from "@ocnano/protocol/groups/credential"
import { Clock, Effect, Layer, Option, Redacted } from "effect"
import { Base64 } from "effect/encoding"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

const AUTH_TOKEN_QUERY = "auth_token"
const WWW_AUTHENTICATE = 'Basic realm="Secure Area"'

function emptyCredential() {
  return { username: "", password: Redacted.make("") }
}

function decodeCredential(input: string) {
  return Effect.fromResult(Base64.decodeString(input)).pipe(
    Effect.match({
      onFailure: emptyCredential,
      onSuccess: (header) => {
        const separator = header.indexOf(":")
        if (separator === -1) return emptyCredential()
        return { username: header.slice(0, separator), password: Redacted.make(header.slice(separator + 1)) }
      },
    }),
  )
}

function credentialFromRequest(request: HttpServerRequest.HttpServerRequest, allowQuery: boolean) {
  // The header wins: it is the one credential the client controls and the one that never
  // reaches a log. A token in the query string is read only for plain reads, because a
  // query string ends up in access logs, proxy logs and browser history.
  const match = /^Basic\s+(.+)$/i.exec(request.headers.authorization ?? "")
  if (match) return decodeCredential(match[1])
  if (allowQuery && request.method === "GET") {
    const url = new URL(request.url, "http://localhost")
    const token = url.searchParams.get(AUTH_TOKEN_QUERY)
    if (token) return decodeCredential(token)
  }
  return Effect.succeed(emptyCredential())
}

const FAILURE_WINDOW_MS = 60_000
const MAX_FAILURES = 20
const MAX_TRACKED_CLIENTS = 1024

const UNAUTHORIZED_MESSAGE = "Authentication required"

// Browsers show a native credentials prompt for a Basic challenge even on fetch, which would stall the web app
// before it can show its own sign-in screen. Only non-browser clients and page navigations get the challenge.
function challengeRequest(request: HttpServerRequest.HttpServerRequest) {
  const mode = request.headers["sec-fetch-mode"]
  return mode === undefined || mode === "navigate"
}

function unauthorizedResponse(request: HttpServerRequest.HttpServerRequest) {
  return HttpServerResponse.jsonUnsafe(
    { _tag: "UnauthorizedError", message: UNAUTHORIZED_MESSAGE },
    { status: 401, headers: challengeRequest(request) ? { "www-authenticate": WWW_AUTHENTICATE } : undefined },
  )
}

function authorizedSessionCookie(request: HttpServerRequest.HttpServerRequest, config: ServerAuth.Info) {
  const token = request.cookies[ServerAuth.sessionCookieName(request.headers.host)]
  if (!token) return false
  // Same-site pages on other ports still send this cookie, so only same-origin requests may use it.
  const origin = request.headers.origin
  if (origin !== undefined && URL.parse(origin)?.host !== request.headers.host) return false
  return ServerAuth.verifySession(token, config)
}

export function makeAuthorizationCheck(config: ServerAuth.Info) {
  const failures = new Map<string, { count: number; resetAt: number }>()
  return Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest, routePath: string) {
    // Existing same-origin cookie sessions stay available when a shared peer is throttled.
    if (authorizedSessionCookie(request, config)) return
    // Use the adapter's socket peer. Embedded calls without peer metadata have no network identity here.
    const peer = Option.getOrUndefined(request.peerAddress)
    const now = yield* Clock.currentTimeMillis
    const failure = peer === undefined ? undefined : failures.get(peer)
    if (failure && now < failure.resetAt && failure.count >= MAX_FAILURES)
      return HttpServerResponse.jsonUnsafe(
        { _tag: "TooManyRequestsError", message: "Too many failed authentication attempts" },
        {
          status: 429,
          headers: { "retry-after": String(Math.ceil((failure.resetAt - now) / 1000)) },
        },
      )
    const credential = yield* credentialFromRequest(request, routePath !== CREDENTIAL_EXPORT_PATH)
    if (ServerAuth.authorized(credential, config)) {
      if (peer !== undefined) failures.delete(peer)
      return
    }
    if (peer !== undefined && credential.username !== "") {
      const current = failures.get(peer)
      if (current && now < current.resetAt) current.count += 1
      else {
        for (const [key, entry] of failures) if (now >= entry.resetAt) failures.delete(key)
        const oldest = failures.keys().next()
        if (failures.size >= MAX_TRACKED_CLIENTS && !oldest.done) failures.delete(oldest.value)
        failures.set(peer, { count: 1, resetAt: now + FAILURE_WINDOW_MS })
      }
    }
    return unauthorizedResponse(request)
  })
}

export const authorizationLayer = Layer.effect(
  Authorization,
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    if (!ServerAuth.required(config)) return Authorization.of((effect) => effect)
    const check = makeAuthorizationCheck(config)
    return Authorization.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const route = yield* HttpRouter.RouteContext
        const url = new URL(request.url, "http://localhost")
        // Ticketed connects (PTY, persistent PTY, client MCP) and pairing links carry their own
        // single-use credential: a browser cannot set an Authorization header on a WebSocket
        // upgrade. Their handler consumes and validates the ticket or code, so the request
        // reaches it untouched. Use the route selected by Effect so authorization and dispatch
        // cannot disagree about the request path.
        const ticketed =
          ((route.route.path === PTY_CONNECT_PATH ||
            route.route.path === PERSISTENT_PTY_CONNECT_PATH ||
            route.route.path === MCP_CLIENT_PATH) &&
            !!url.searchParams.get(PTY_CONNECT_TICKET_QUERY)) ||
          route.route.path === PAIRING_CONNECT_PATH
        if (ticketed) return yield* effect
        const rejection = yield* check(request, route.route.path)
        return rejection ?? (yield* effect)
      }),
    )
  }),
)
