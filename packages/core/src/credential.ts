export * as Credential from "./credential.js"

import { asc, desc, eq, like, notLike, type SQL } from "drizzle-orm"
import { Cause, Clock, Context, Duration, Effect, Fiber, Layer, Schema } from "effect"
import { Credential } from "@ocnano/schema/credential"
import { CredentialLegacy } from "@ocnano/schema/credential-legacy"
import { Integration } from "@ocnano/schema/integration"
import { Database } from "./database/database.js"
import { Bus } from "./bus.js"
import { makeGlobalNode } from "@ocnano/util/effect/app-node"
import { EffectFlock } from "@ocnano/util/effect-flock"
import { CredentialTable } from "./credential/sql.js"
import { protectCredentialKey } from "./credential/key-permissions.js"
import { ErrorSummary } from "./util/error-summary.js"
import { FSUtil } from "@ocnano/util/fs-util"
import { Global } from "@ocnano/util/global"
import path from "node:path"
import { link, rm, writeFile } from "node:fs/promises"
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto"

const ENCRYPTION_PREFIX = "ocnano-enc-v1:"
const KEY_FILE = "credential.key"
const KEY_LENGTH = 32

// Opt-in fixture diagnostics: phase names only, never key paths, values, or credential metadata.
function traceCredentialStartup(phase: string) {
  if (process.env.OCNANO_TRACE_STARTUP_LAYERS === "1") console.error("credential startup: " + phase)
}

/**
 * The key encrypts rows in the shared database, so every process must find the
 * same file. The working directory differs between the desktop service, a CLI
 * run and the TUI, so it cannot name the key.
 */
function encryptionKeyPath(data: string) {
  return path.join(data, KEY_FILE)
}

function loadOrCreateKey(
  fs: FSUtil.Interface,
  flock: EffectFlock.Interface,
  data: string,
  hasEncryptedRows: Effect.Effect<boolean>,
) {
  return Effect.gen(function* () {
    traceCredentialStartup("key lock acquired")
    const keyPath = encryptionKeyPath(data)
    const exists = yield* Effect.tryPromise({
      try: async () => {
        await protectCredentialKey(keyPath)
        return true
      },
      catch: (error) => error as NodeJS.ErrnoException,
    }).pipe(Effect.catchIf((error) => error.code === "ENOENT", () => Effect.succeed(false)))
    if (exists) {
      const existing = yield* fs.readFile(keyPath)
      if (existing.length !== KEY_LENGTH)
        return yield* Effect.die(new Error(`Credential key is ${existing.length} bytes, expected ${KEY_LENGTH}`))
      return Buffer.from(existing)
    }
    traceCredentialStartup("no existing key; checking database")
    if (yield* hasEncryptedRows)
      return yield* Effect.die(new Error("Credential key is missing for encrypted credentials"))
    const key = randomBytes(KEY_LENGTH)
    const temporary = `${keyPath}.${randomUUID()}.tmp`
    // Publish the complete protected file without replacing an existing key.
    // The lock coordinates upgraded processes, and the link also protects against old writers.
    yield* Effect.promise(async () => {
      try {
        await writeFile(temporary, "", { flag: "wx", mode: 0o600 })
        traceCredentialStartup("applying permissions to new empty key file")
        await protectCredentialKey(temporary)
        traceCredentialStartup("new key file permissions verified")
        await writeFile(temporary, key, { flush: true })
        await link(temporary, keyPath)
        traceCredentialStartup("protected key file published")
      } finally {
        await rm(temporary, { force: true })
      }
    })
    return key
  }).pipe(flock.withLock("credential-key", data), Effect.orDie)
}

function encryptValue(value: unknown, key: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  const plaintext = JSON.stringify(value)
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return ENCRYPTION_PREFIX + Buffer.concat([iv, tag, encrypted]).toString("base64")
}

function decryptValue(stored: unknown, key: Buffer): unknown {
  // Stored rows are JSON: a legacy value reads back as an object, an encrypted one as a string.
  if (typeof stored !== "string") return Schema.decodeUnknownSync(CredentialLegacy.Value)(stored)
  if (!stored.startsWith(ENCRYPTION_PREFIX)) return Schema.decodeUnknownSync(CredentialLegacy.Value)(stored)
  const raw = Buffer.from(stored.slice(ENCRYPTION_PREFIX.length), "base64")
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(12, 28)
  const encrypted = raw.subarray(28)
  const decipher = createDecipheriv("aes-256-gcm", key, iv)
  decipher.setAuthTag(tag)
  // The plaintext is the JSON text of the value, so it is parsed before the schema sees it.
  const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8")
  return Schema.decodeUnknownSync(CredentialLegacy.Value)(JSON.parse(plaintext))
}

export const ID = Credential.ID
export type ID = Credential.ID

export const OAuth = Credential.OAuth
export type OAuth = Credential.OAuth

export const Key = Credential.Key
export type Key = Credential.Key

export const External = Credential.External
export type External = Credential.External

export const Value = Credential.Value
export type Value = Credential.Value

export const Event = Credential.Event

/** Whether an access token is due for a refresh. `expires` 0 means the issuer gave no lifetime. */
export const expiring = (value: OAuth, now: number) =>
  value.expires !== 0 && value.expires <= now + Duration.toMillis(Duration.minutes(5))

export class Info extends Schema.Class<Info>("Credential.Info")({
  id: ID,
  integrationID: Integration.ID,
  label: Schema.String,
  value: Value,
}) {}

export interface Interface {
  /** Returns every stored credential. */
  readonly all: () => Effect.Effect<Info[]>
  /** Returns stored credentials belonging to one integration. */
  readonly list: (integrationID: Integration.ID) => Effect.Effect<Info[]>
  /** Returns one stored credential by ID. */
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  /**
   * Refreshes a stored OAuth credential and saves the result. Every process and Location sharing the database
   * refreshes a credential one at a time, and concurrent callers share the running refresh, including its
   * failure. The row is read again under the lock: if `stale` is false, another caller already refreshed it and
   * that row is returned. If the row changes while `refresh` runs, the stored row wins. Resolves undefined when
   * the credential is gone.
   */
  readonly refresh: (
    id: ID,
    input: {
      readonly stale: (current: OAuth, now: number) => boolean
      readonly refresh: (current: OAuth) => Effect.Effect<OAuth, unknown>
    },
  ) => Effect.Effect<OAuth | undefined, unknown>
  /**
   * Creates a credential for an integration and returns the new record. The new credential becomes the
   * integration's selection unless `activate` is false and the integration already has a credential.
   */
  readonly create: (input: {
    readonly id?: ID
    readonly integrationID: Integration.ID
    readonly value: Value
    readonly label?: string
    readonly activate?: boolean
  }) => Effect.Effect<Info>
  /** Selects a stored credential for its integration. */
  readonly activate: (id: ID) => Effect.Effect<void>
  /** Updates the label or secret value of a stored credential. */
  readonly update: (id: ID, updates: Partial<Pick<Info, "label" | "value">>) => Effect.Effect<void>
  /** Removes a stored credential. */
  readonly remove: (id: ID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@ocnano/Credential") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const bus = yield* Bus.Service
    const flock = yield* EffectFlock.Service
    const scope = yield* Effect.scope
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const pending = new Map<ID, Fiber.Fiber<OAuth | undefined, unknown>>()
    const encrypted = `"${ENCRYPTION_PREFIX}%`
    const hasEncryptedRows = db
      .select({ id: CredentialTable.id })
      .from(CredentialTable)
      .where(like(CredentialTable.value, encrypted))
      .limit(1)
      .get()
      .pipe(Effect.map((row) => row !== undefined), Effect.orDie)
    const key = yield* loadOrCreateKey(fs, flock, global.data, hasEncryptedRows)
    traceCredentialStartup("key ready; starting credential migration")
    // Encrypt each existing value in place. Preserve the original JSON payload,
    // including fields older versions still need for decoding.
    const migrated = yield* db.transaction((tx) =>
      Effect.gen(function* () {
        traceCredentialStartup("credential migration transaction opened")
        const legacy = yield* tx
          .select({ id: CredentialTable.id, value: CredentialTable.value, updated: CredentialTable.time_updated })
          .from(CredentialTable)
          .where(notLike(CredentialTable.value, encrypted))
          .all()
        for (const row of legacy)
          yield* tx
            .update(CredentialTable)
            .set({ value: encryptValue(row.value, key) as unknown as Credential.Value, time_updated: row.updated })
            .where(eq(CredentialTable.id, row.id))
            .run()
        return legacy.length > 0
      }),
    ).pipe(flock.withLock("credential-migration", global.data), Effect.orDie)
    if (migrated) yield* Database.checkpointWal(db)
    traceCredentialStartup("credential migration complete")
    const stored = (row: typeof CredentialTable.$inferSelect) => {
      if (!row.integration_id) return
      return new Info({
        id: row.id,
        integrationID: row.integration_id,
        label: row.label,
        value: decryptValue(row.value as unknown as string, key) as Credential.Value,
      })
    }
    const storedRows = (rows: ReadonlyArray<typeof CredentialTable.$inferSelect>) =>
      rows.flatMap((row) => {
        const credential = stored(row)
        return credential ? [credential] : []
      })
    const rows = (where?: SQL) =>
      db
        .select()
        .from(CredentialTable)
        .where(where)
        .orderBy(asc(CredentialTable.active), asc(CredentialTable.time_created), asc(CredentialTable.id))
        .all()
        .pipe(Effect.orDie, Effect.map(storedRows))
    type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
    const currentActive = (tx: Transaction, integrationID: Integration.ID) =>
      tx
        .select({ id: CredentialTable.id, active: CredentialTable.active })
        .from(CredentialTable)
        .where(eq(CredentialTable.integration_id, integrationID))
        .orderBy(desc(CredentialTable.active), desc(CredentialTable.time_created), desc(CredentialTable.id))
        .get()
    const deactivateAll = (tx: Transaction, integrationID: Integration.ID) =>
      tx.update(CredentialTable).set({ active: false }).where(eq(CredentialTable.integration_id, integrationID)).run()
    const switchActive = (tx: Transaction, integrationID: Integration.ID, id: ID) =>
      Effect.gen(function* () {
        yield* deactivateAll(tx, integrationID)
        yield* tx.update(CredentialTable).set({ active: true }).where(eq(CredentialTable.id, id)).run()
      })
    const logFailure =
      (message: string, fields: Record<string, unknown>) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.onError((cause) =>
            Effect.logError(message, { ...fields, errors: ErrorSummary.from(Cause.squash(cause)) }),
          ),
          Effect.orDie,
        )

    const lock = (id: ID, operation: Effect.Effect<OAuth | undefined, unknown>) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const current = pending.get(id)
          if (current) return yield* restore(Fiber.join(current))
          // The global scope owns the operation, not the first Session or Location waiting for it.
          // The file lock extends this to other processes sharing the database.
          const fiber = yield* operation.pipe(
            flock.withLock(`credential-refresh:${id}`),
            Effect.ensuring(Effect.sync(() => pending.delete(id))),
            Effect.forkIn(scope),
          )
          pending.set(id, fiber)
          return yield* restore(Fiber.join(fiber))
        }),
      )

    const service: Interface = Service.of({
      refresh: Effect.fn("Credential.refresh")((id, input) =>
        lock(
          id,
          Effect.gen(function* () {
            const current = yield* service.get(id)
            if (current?.value.type !== "oauth") return undefined
            if (!input.stale(current.value, yield* Clock.currentTimeMillis)) {
              yield* Effect.logInfo("credential refresh skipped", { credentialID: id, reason: "already_refreshed" })
              return current.value
            }
            const value = yield* input.refresh(current.value).pipe(Effect.timeout("30 seconds"))
            const latest = yield* service.get(id)
            if (latest?.value.type !== "oauth") return undefined
            if (latest.value.access !== current.value.access || latest.value.refresh !== current.value.refresh) {
              yield* Effect.logWarning("credential refresh discarded", {
                credentialID: id,
                reason: "changed_meanwhile",
              })
              return latest.value
            }
            yield* service.update(id, { value })
            return value
          }),
        ),
      ),
      all: () => rows(),
      list: Effect.fn("Credential.list")((integrationID) => rows(eq(CredentialTable.integration_id, integrationID))),
      get: Effect.fn("Credential.get")(function* (id) {
        const row = yield* db.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get().pipe(Effect.orDie)
        return row ? stored(row) : undefined
      }),
      create: Effect.fn("Credential.create")(function* (input) {
        const credential = new Info({
          id: input.id ?? ID.create(),
          integrationID: input.integrationID,
          label: input.label ?? "default",
          value: input.value,
        })
        const activated = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const current = yield* currentActive(tx, credential.integrationID)
              const activate = input.activate !== false || !current
              if (activate) yield* deactivateAll(tx, credential.integrationID)
              // Legacy rows have no active flag and the newest one is selected, so pin it before inserting a newer row.
              if (!activate && current && !current.active)
                yield* tx.update(CredentialTable).set({ active: true }).where(eq(CredentialTable.id, current.id)).run()
              yield* tx
                .insert(CredentialTable)
                .values({
                  id: credential.id,
                  integration_id: credential.integrationID,
                  label: credential.label,
                  value: encryptValue(credential.value, key) as unknown as Credential.Value,
                  active: activate,
                })
                .run()
              return activate
            }),
          )
          .pipe(
            logFailure("credential create failed", {
              credentialID: credential.id,
              integrationID: credential.integrationID,
            }),
          )
        yield* Effect.logInfo("credential created", {
          credentialID: credential.id,
          integrationID: credential.integrationID,
          type: credential.value.type,
          active: activated,
        })
        yield* bus.publish(
          Event.Updated,
          { integrationID: credential.integrationID, credentialID: credential.id },
          { global: true },
        )
        if (activated)
          yield* bus.publish(
            Event.Switched,
            { integrationID: credential.integrationID, credentialID: credential.id },
            { global: true },
          )
        return credential
      }),
      activate: Effect.fn("Credential.activate")(function* (id) {
        const integrationID = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const credential = yield* tx.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get()
              if (!credential?.integration_id) return
              const active = yield* currentActive(tx, credential.integration_id)
              if (active?.id === id) return
              yield* switchActive(tx, credential.integration_id, id)
              return credential.integration_id
            }),
          )
          .pipe(logFailure("credential activate failed", { credentialID: id }))
        if (integrationID) {
          yield* Effect.logInfo("credential activated", { integrationID, credentialID: id })
          yield* bus.publish(Event.Switched, { integrationID, credentialID: id }, { global: true })
        }
      }),
      update: Effect.fn("Credential.update")(function* (id, updates) {
        if (updates.label === undefined && updates.value === undefined) return
        const credential = yield* db
          .select({ integrationID: CredentialTable.integration_id, label: CredentialTable.label })
          .from(CredentialTable)
          .where(eq(CredentialTable.id, id))
          .get()
          .pipe(logFailure("credential update lookup failed", { credentialID: id }))
        if (!credential?.integrationID) {
          yield* Effect.logWarning("credential update skipped", { credentialID: id, reason: "credential_missing" })
          return
        }
        if (updates.label === credential.label && updates.value === undefined) return
        const updated = yield* db
          .update(CredentialTable)
          .set({
            label: updates.label,
            ...(updates.value !== undefined
              ? { value: encryptValue(updates.value, key) as unknown as Credential.Value }
              : {}),
          })
          .where(eq(CredentialTable.id, id))
          .returning({ id: CredentialTable.id })
          .get()
          .pipe(logFailure("credential update failed", { credentialID: id, integrationID: credential.integrationID }))
        if (!updated) {
          yield* Effect.logWarning("credential update skipped", { credentialID: id, reason: "credential_removed" })
          return
        }
        yield* Effect.logInfo("credential updated", {
          credentialID: id,
          integrationID: credential.integrationID,
          valueChanged: updates.value !== undefined,
          labelChanged: updates.label !== undefined && updates.label !== credential.label,
        })
        if (updates.label !== undefined && updates.label !== credential.label)
          yield* bus.publish(
            Event.Updated,
            { integrationID: credential.integrationID, credentialID: id },
            { global: true },
          )
      }),
      remove: Effect.fn("Credential.remove")(function* (id) {
        const removed = yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const credential = yield* tx.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get()
              if (!credential) return
              const active = credential.integration_id ? yield* currentActive(tx, credential.integration_id) : undefined
              yield* tx.delete(CredentialTable).where(eq(CredentialTable.id, id)).run()
              if (!credential.integration_id || active?.id !== id)
                return { switched: false as const, integrationID: credential.integration_id }
              const replacement = yield* tx
                .select({ id: CredentialTable.id })
                .from(CredentialTable)
                .where(eq(CredentialTable.integration_id, credential.integration_id))
                .orderBy(desc(CredentialTable.time_created), desc(CredentialTable.id))
                .get()
              if (replacement) yield* switchActive(tx, credential.integration_id, replacement.id)
              return {
                switched: true as const,
                integrationID: credential.integration_id,
                credentialID: replacement?.id ?? null,
              }
            }),
          )
          .pipe(logFailure("credential remove failed", { credentialID: id }))
        if (!removed) return
        yield* Effect.logInfo("credential removed", {
          credentialID: id,
          integrationID: removed.integrationID,
          active: removed.switched,
          ...(removed.switched ? { replacementID: removed.credentialID } : {}),
        })
        if (removed.integrationID)
          yield* bus.publish(
            Event.Updated,
            { integrationID: removed.integrationID, credentialID: id },
            { global: true },
          )
        if (removed.switched)
          yield* bus.publish(
            Event.Switched,
            { integrationID: removed.integrationID, credentialID: removed.credentialID },
            { global: true },
          )
      }),
    })
    return service
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Global.node, Database.node, Bus.node, EffectFlock.node, FSUtil.node],
})
