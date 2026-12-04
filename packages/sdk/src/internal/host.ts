export * as EmbeddedHost from "./host"

import { SdkPlugins } from "@ocnano/core/plugin/sdk"
import type { Plugin } from "@ocnano/plugin/effect/plugin"
import { SessionRestart } from "@ocnano/core/session/execution/restart"
import { Session } from "@ocnano/core/session"
import { Workspace } from "@ocnano/core/workspace"
import { WorkspaceDriver } from "@ocnano/core/workspace/driver"
import { createEmbeddedRoutes } from "@ocnano/server/routes"
import type { ServerOptions } from "@ocnano/server/options"
import type { LayerNode } from "@ocnano/util/effect/layer-node"
import { Context, Effect, Layer, ManagedRuntime, Scope } from "effect"
import { HttpEffect, HttpRouter, HttpServer, HttpServerRequest } from "effect/http"
import { context, layer, type LogOptions } from "../logging"
import { OwnedFetch } from "./fetch"
import { SdkInstances } from "./instances"

export interface CreateOptions<R = never> extends Omit<ServerOptions, "hostname" | "port" | "password"> {
  readonly log?: LogOptions
  readonly plugins?: ReadonlyArray<Plugin>
  readonly workspaceProviders?: Readonly<Record<string, WorkspaceDriver.Interface>>
  readonly instances?: SdkInstances.Options<R>
}

/** Host hooks for embedding ocnano on a non-default runtime profile. */
export interface EmbedOptions {
  readonly overrides?: LayerNode.Replacements
}

export const create = Effect.fn("EmbeddedHost.create")(function* <R = never>(
  options: CreateOptions<R> = {},
  embed: EmbedOptions = {},
) {
  const { log, plugins, workspaceProviders, instances, ...server } = options
  const password = crypto.randomUUID()
  const authorization = `Basic ${btoa(`ocnano:${password}`)}`
  const selector = instances ? SdkInstances.provide(instances, yield* Effect.context<R>()) : undefined
  const runtime = ManagedRuntime.make(
    createEmbeddedRoutes(
      {
        ...server,
        password,
        app: { ...server.app, name: server.app?.name ?? "sdk" },
        database: { path: ":memory:", ...server.database },
      },
      workspaceProviders
        ? [...(embed.overrides ?? []), WorkspaceDriver.node.replace(WorkspaceDriver.registryNode(workspaceProviders))]
        : embed.overrides,
      selector ? (replacements) => SdkInstances.node(selector, replacements) : undefined,
    ).pipe(Layer.provide(HttpServer.layerServices), Layer.provideMerge(layer(log))),
  )

  return yield* Effect.gen(function* () {
    const services = yield* runtime.contextEffect
    const sdkPlugins = Context.get(services, SdkPlugins.Service)
    for (const plugin of plugins ?? []) yield* sdkPlugins.register(plugin)
    // The sweep is a no-op when nothing is suspended. ManagedRuntime owns the
    // fiber so recovery never delays startup but still stops with the host.
    runtime.runFork(Context.get(services, SessionRestart.Service).resumeSuspendedSessions)
    const handler = HttpEffect.toWebHandlerWith<never, HttpServerRequest.HttpServerRequest | Scope.Scope>(
      context(services),
    )(Context.get(services, HttpRouter.HttpRouter).asHttpEffect())
    const transport = OwnedFetch.make((request) => {
      // This request is dispatched in process, never over the network.
      request.headers.set("authorization", authorization)
      return handler(request)
    }, runtime.dispose)

    return {
      runtime,
      fetch: transport.fetch,
      plugins: sdkPlugins,
      sessions: Context.get(services, Session.Service),
      workspace: Context.get(services, Workspace.Service),
      close: transport.close,
    }
  }).pipe(Effect.onError(() => runtime.disposeEffect))
})

export type Interface = Effect.Success<ReturnType<typeof create>>
