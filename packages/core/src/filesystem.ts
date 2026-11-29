export * as FileSystem from "./filesystem.js"

import { makeLocationNode } from "@ocnano/util/effect/app-node"
import path from "path"
import { Context, Effect, Layer, Option, type PlatformError, Schema, type Stream } from "effect"
import { FSUtil } from "@ocnano/util/fs-util"
import { Location } from "./location.js"
import { AbsolutePath, PositiveInt, RelativePath } from "./schema.js"
import { FileSystemSearch } from "./filesystem/search.js"
import { Entry, FileSystem, FindInput, Write } from "@ocnano/schema/filesystem"

/**
 * The real path of `target`, resolved through the closest ancestor that exists. A symlink
 * inside the location resolves here, so a path that leaves the location can be refused
 * before anything is written.
 */
const resolveExistingAncestor = Effect.fnUntraced(function* (fs: FSUtil.Interface, target: string) {
  let dir = path.dirname(target)
  for (;;) {
    const real = yield* fs.realPath(dir).pipe(
      Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.succeed(undefined)),
    )
    if (real !== undefined) return path.join(real, path.relative(dir, target))
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
})
export { Entry, Match, Submatch } from "@ocnano/schema/filesystem"

export interface ReadInput {
  readonly path: RelativePath
}

export interface WriteInput {
  /** Absolute, or relative to the location directory. */
  readonly path: string
  readonly data: Uint8Array
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("FileSystem.NotFoundError", {
  path: RelativePath,
}) {}

export class DirectoryNotFoundError extends Schema.TaggedError<DirectoryNotFoundError>()(
  "FileSystem.DirectoryNotFoundError",
  {
    directory: AbsolutePath,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Directory not found: ${this.directory}`
  }
}

export class DirectoryAccessDeniedError extends Schema.TaggedError<DirectoryAccessDeniedError>()(
  "FileSystem.DirectoryAccessDeniedError",
  {
    directory: AbsolutePath,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Access denied to directory: ${this.directory}`
  }
}

export const Content = Schema.Struct({
  uri: Schema.String,
  name: Schema.String.pipe(Schema.optional),
  content: Schema.String,
  encoding: Schema.Literals(["utf8", "base64"]),
  mime: Schema.String,
}).annotate({ identifier: "FileSystem.Content" })
export type Content = typeof Content.Type

export interface ListInput {
  readonly path?: string
}

export { FindInput, Write }

export const DEFAULT_SEARCH_LIMIT = 100
export const DEFAULT_SEARCH_TIMEOUT_MS = 30_000

export class GlobInput extends Schema.Class<GlobInput>("FileSystem.GlobInput")({
  pattern: Schema.String,
  path: Schema.optionalKey(RelativePath),
  hidden: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt),
}) {}

export class GrepInput extends Schema.Class<GrepInput>("FileSystem.GrepInput")({
  pattern: Schema.String,
  path: Schema.optionalKey(RelativePath),
  include: Schema.optionalKey(Schema.String),
  literal: Schema.optionalKey(Schema.Boolean),
  caseSensitive: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt),
}) {}

export const Event = FileSystem.Event

export interface File {
  readonly mime: string
  readonly size: number
  readonly mtime: Option.Option<Date>
  readonly stream: (options?: {
    readonly offset?: number
    readonly bytesToRead?: number
  }) => Stream.Stream<Uint8Array, PlatformError.PlatformError>
}

export interface Interface {
  readonly read: (input: ReadInput) => Effect.Effect<File, NotFoundError>
  /** Fails with `NotFoundError` when the path is missing or is not a directory. */
  readonly list: (input?: ListInput) => Effect.Effect<Entry[], NotFoundError>
  readonly find: (input: FindInput) => Effect.Effect<Entry[]>
  /** Writes a file at an absolute path or one relative to the location; confined to it. */
  readonly write: (input: WriteInput) => Effect.Effect<Write, NotFoundError>
}

export class Service extends Context.Service<Service, Interface>()("@ocnano/FileSystem") {}

const baseLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const search = yield* FileSystemSearch.Service
    // Workspace-placed directories exist only inside the workspace, so a host
    // realpath probe at boot consults the wrong filesystem and would block
    // construction on servers without a matching local directory. Treat the
    // configured directory as canonical; local placements keep symlink
    // canonicalization. This skip is boot-only: resolve/read/list below still
    // access the host filesystem per operation (tracked in #44568).
    const root = location.workspaceID
      ? location.directory
      : yield* fs.realPath(location.directory).pipe(
          // Linux realpath succeeds on an unreadable directory, so probe readability explicitly.
          Effect.tap((real) => fs.access(real, { readable: true })),
          Effect.catch((cause): Effect.Effect<never, DirectoryNotFoundError | DirectoryAccessDeniedError> => {
            if (cause.reason._tag === "NotFound")
              return Effect.fail(new DirectoryNotFoundError({ directory: location.directory, cause }))
            if (FSUtil.isAccessDenied(cause))
              return Effect.fail(new DirectoryAccessDeniedError({ directory: location.directory, cause }))
            return Effect.die(cause)
          }),
        )
    const resolve = Effect.fnUntraced(function* (input: RelativePath) {
      if (input.includes("\u0000")) return yield* Effect.fail(new NotFoundError({ path: input }))
      const absolute = path.resolve(location.directory, input)
      if (!FSUtil.contains(location.directory, absolute)) return yield* Effect.fail(new NotFoundError({ path: input }))
      const real = yield* fs.realPath(absolute).pipe(
        Effect.catchReason(
          "PlatformError",
          "NotFound",
          () => Effect.fail(new NotFoundError({ path: input })),
          (_, error) => Effect.die(error),
        ),
      )
      if (!FSUtil.contains(root, real)) return yield* Effect.fail(new NotFoundError({ path: input }))
      return { absolute, real, directory: location.directory }
    })
    return Service.of({
      find: search.find,
      read: Effect.fn("FileSystem.read")(function* (input) {
        const target = yield* resolve(input.path)
        const info = yield* fs.stat(target.real).pipe(
          Effect.catchReason(
            "PlatformError",
            "NotFound",
            () => Effect.fail(new NotFoundError({ path: input.path })),
            (_, error) => Effect.die(error),
          ),
        )
        if (info.type !== "File") return yield* Effect.fail(new NotFoundError({ path: input.path }))
        return {
          mime: FSUtil.mimeType(target.real),
          size: Number(info.size),
          mtime: info.mtime,
          stream: (options) => fs.stream(target.real, options),
        }
      }),
      list: Effect.fn("FileSystem.list")(function* (input = {}) {
        // Navigation can leave the cwd without activating another Location.
        const directory = path.resolve(location.directory, input.path ?? ".")
        const missing = new NotFoundError({ path: RelativePath.make(input.path ?? ".") })
        const info = yield* fs.stat(directory).pipe(
          Effect.catchReason(
            "PlatformError",
            "NotFound",
            () => Effect.fail(missing),
            (_, error) => Effect.die(error),
          ),
        )
        if (info.type !== "Directory") return yield* missing
        return yield* fs.readDirectoryEntries(directory).pipe(
          Effect.orDie,
          Effect.map((items) =>
            items
              .flatMap((item) => {
                if (item.type !== "File" && item.type !== "Directory") return []
                const type = item.type === "Directory" ? "directory" : "file"
                const absolute = path.join(directory, item.name)
                const relative = path.relative(location.directory, absolute) || "."
                return [
                  Entry.make({
                    path: RelativePath.make(relative + (type === "directory" ? path.sep : "")),
                    type,
                  }),
                ]
              })
              .sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === "directory" ? -1 : 1)),
          ),
        )
      }),
      // Write is confined to the location directory so ../ traversal cannot write
      // arbitrary host paths. Clients that need to stage files should use a dedicated
      // temporary location instead of escaping the workspace.
      write: Effect.fn("FileSystem.write")(function* (input) {
        const target = path.resolve(location.directory, input.path)
        if (!FSUtil.contains(location.directory, target))
          return yield* Effect.fail(new NotFoundError({ path: RelativePath.make(input.path) }))
        // The lexical check above does not see a symlink inside the location, so the real
        // path of the target is checked as well.
        const rejected = new NotFoundError({ path: RelativePath.make(input.path) })
        const resolved = yield* resolveExistingAncestor(fs, target).pipe(Effect.mapError(() => rejected))
        if (resolved === undefined || !FSUtil.contains(root, resolved)) return yield* rejected
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* fs.ensureDir(path.dirname(resolved))
            // Open without truncation. A missing destination must be created exclusively,
            // so a dangling link cannot redirect creation into another directory.
            const file = yield* fs.open(resolved, { flag: "r+" }).pipe(
              Effect.catchIf((e) => e.reason._tag === "NotFound", () => fs.open(resolved, { flag: "wx+" })),
            )
            const real = yield* fs.realPath(resolved)
            if (!FSUtil.contains(root, real)) return yield* rejected
            const opened = yield* file.stat
            const named = yield* fs.stat(real)
            if (
              opened.type !== "File" ||
              opened.dev !== named.dev ||
              Option.isNone(opened.ino) ||
              Option.getOrUndefined(named.ino) !== opened.ino.value ||
              Option.getOrUndefined(opened.nlink) !== 1n
            )
              return yield* rejected
            yield* file.truncate(0)
            yield* file.writeAll(input.data)
          }),
        ).pipe(Effect.mapError(() => rejected))
        return Write.make({ path: AbsolutePath.make(target) })
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer: baseLayer,
  deps: [FSUtil.node, Location.node, FileSystemSearch.node],
})
