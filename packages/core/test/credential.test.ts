import { afterAll, describe, expect, test } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import path from "node:path"
import { readFile, rm, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { Bus } from "@ocnano/core/bus"
import { Credential } from "@ocnano/core/credential"
import { CredentialTable } from "@ocnano/core/credential/sql"
import { Database } from "@ocnano/core/database/database"
import { Location } from "@ocnano/core/location"
import { AbsolutePath } from "@ocnano/core/schema"
import { Workspace } from "@ocnano/core/workspace"
import { Event } from "@ocnano/schema/event"
import { LayerNode } from "@ocnano/util/effect/layer-node"
import { Global } from "@ocnano/util/global"
import { Integration } from "@ocnano/core/integration"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

// The credential key belongs to the shared data directory, so the suite gets one
// of its own: the key it creates must never be the one the application uses.
const tmp = await tmpdir()
afterAll(() => rm(tmp.path, { recursive: true, force: true }).catch(() => {}))

const it = testEffect(
  LayerNode.compile(LayerNode.group([Credential.node, Bus.node, Database.node, Global.node]), {
    replacements: [Global.node.replace(Global.layerWith({ data: tmp.path }))],
  }),
)

// A second suite with a key that is already on disk. The create must not be
// treated as a failure when the file exists, or every boot after the first
// would die before the server came up.
const tmpExisting = await tmpdir()
const existingKey = randomBytes(32)
await writeFile(path.join(tmpExisting.path, "credential.key"), existingKey, { mode: 0o600 })
afterAll(() => rm(tmpExisting.path, { recursive: true, force: true }).catch(() => {}))

const itExisting = testEffect(
  LayerNode.compile(LayerNode.group([Credential.node, Bus.node, Database.node, Global.node]), {
    replacements: [Global.node.replace(Global.layerWith({ data: tmpExisting.path }))],
  }),
)

describe("Credential", () => {
  it.effect("stores, updates, lists, and removes credentials", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const created = yield* credentials.create({
        integrationID,
        label: "Work",
        value: Credential.Key.make({ type: "key", key: "secret" }),
      })

      expect(yield* credentials.list(integrationID)).toEqual([created])
      yield* credentials.update(created.id, { label: "Personal" })
      expect((yield* credentials.list(integrationID))[0]?.label).toBe("Personal")

      const additional = yield* credentials.create({
        integrationID,
        label: "Additional",
        value: Credential.Key.make({ type: "key", key: "additional" }),
      })
      expect(yield* credentials.list(integrationID)).toEqual([
        expect.objectContaining({ id: created.id, label: "Personal" }),
        additional,
      ])

      yield* credentials.remove(additional.id)
      expect(yield* credentials.list(integrationID)).toEqual([
        expect.objectContaining({ id: created.id, label: "Personal" }),
      ])
    }),
  )

  it.effect("reads key form answers stored in configuration before v2.1 as metadata", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const db = (yield* Database.Service).db
      const integrationID = Integration.ID.make("azure")
      // A row from an earlier release, which the current schema would otherwise strip.
      const legacy = {
        type: "key",
        key: "secret",
        metadata: { imported: true, resourceName: "older" },
        configuration: { resourceName: "answered" },
      }
      yield* db.run(
        sql`INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES ('cred_legacy', ${integrationID}, 'Legacy', ${JSON.stringify(legacy)}, 1, 0, 0)`,
      )

      expect((yield* credentials.get(Credential.ID.make("cred_legacy")))?.value).toEqual({
        type: "key",
        key: "secret",
        metadata: { imported: true, resourceName: "answered" },
      })
    }),
  )

  it.effect("publishes global events only for observable credential mutations", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const bus = yield* Bus.Service
      const integrationID = Integration.ID.make("openai")
      const events = new Array<Event.Payload>()
      yield* bus.listen((event) => Effect.sync(() => events.push(event)))

      const older = yield* credentials
        .create({ integrationID, value: Credential.Key.make({ type: "key", key: "older" }) })
        .pipe(
          Effect.provideService(
            Location.Service,
            Location.Service.of(
              location({ directory: AbsolutePath.make("project"), workspaceID: Workspace.ID.make("wrk_test") }),
            ),
          ),
        )
      const newer = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "newer" }),
      })

      yield* credentials.activate(newer.id)
      yield* credentials.activate(Credential.ID.create())
      yield* credentials.activate(older.id)
      yield* credentials.activate(older.id)
      yield* credentials.update(older.id, {})
      yield* credentials.update(Credential.ID.create(), { label: "Missing" })
      yield* credentials.update(older.id, { label: "default" })
      yield* credentials.update(older.id, { value: Credential.Key.make({ type: "key", key: "refreshed" }) })
      yield* credentials.update(older.id, { label: "Renamed" })
      yield* credentials.remove(Credential.ID.create())
      yield* credentials.remove(newer.id)
      yield* credentials.remove(newer.id)
      expect((yield* credentials.list(integrationID)).at(-1)?.id).toBe(older.id)

      const replacement = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "replacement" }),
      })
      yield* credentials.remove(replacement.id)
      expect((yield* credentials.list(integrationID)).at(-1)?.id).toBe(older.id)
      yield* credentials.remove(older.id)
      expect(yield* credentials.list(integrationID)).toEqual([])

      expect(events.map((event) => ({ type: event.type, data: event.data }))).toEqual([
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: older.id } },
        { type: Credential.Event.Switched.type, data: { integrationID, credentialID: older.id } },
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: newer.id } },
        { type: Credential.Event.Switched.type, data: { integrationID, credentialID: newer.id } },
        { type: Credential.Event.Switched.type, data: { integrationID, credentialID: older.id } },
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: older.id } },
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: newer.id } },
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: replacement.id } },
        { type: Credential.Event.Switched.type, data: { integrationID, credentialID: replacement.id } },
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: replacement.id } },
        { type: Credential.Event.Switched.type, data: { integrationID, credentialID: older.id } },
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: older.id } },
        { type: Credential.Event.Switched.type, data: { integrationID, credentialID: null } },
      ])
      expect(events.every((event) => !("location" in event))).toBeTrue()
    }),
  )

  it.effect("promotes the newest remaining legacy credential when the effective selection is removed", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const integrationID = Integration.ID.make("openai")
      const oldest = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "oldest" }),
      })
      const newer = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "newer" }),
      })
      const newest = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "newest" }),
      })
      yield* database.db
        .update(CredentialTable)
        .set({ active: null })
        .where(eq(CredentialTable.integration_id, integrationID))
        .run()
        .pipe(Effect.orDie)

      const events = new Array<Event.Payload>()
      yield* bus.listen((event) => Effect.sync(() => events.push(event)))
      yield* credentials.activate(newest.id)
      yield* credentials.remove(oldest.id)
      yield* credentials.remove(newest.id)

      expect(yield* credentials.list(integrationID)).toEqual([newer])
      expect(
        yield* database.db
          .select({ active: CredentialTable.active })
          .from(CredentialTable)
          .where(eq(CredentialTable.id, newer.id))
          .get()
          .pipe(Effect.orDie),
      ).toEqual({ active: true })
      expect(events.map((event) => ({ type: event.type, data: event.data }))).toEqual([
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: oldest.id } },
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: newest.id } },
        { type: Credential.Event.Switched.type, data: { integrationID, credentialID: newer.id } },
      ])
    }),
  )

  it.effect("activates older credentials without affecting other integrations", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("openai")
      const otherIntegrationID = Integration.ID.make("anthropic")
      const older = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "older" }),
      })
      const newer = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "newer" }),
      })
      const otherOlder = yield* credentials.create({
        integrationID: otherIntegrationID,
        value: Credential.Key.make({ type: "key", key: "other-older" }),
      })
      const otherNewer = yield* credentials.create({
        integrationID: otherIntegrationID,
        value: Credential.Key.make({ type: "key", key: "other-newer" }),
      })

      yield* credentials.activate(older.id)
      expect(yield* credentials.list(integrationID)).toEqual([newer, older])
      expect(yield* credentials.list(otherIntegrationID)).toEqual([otherOlder, otherNewer])

      yield* credentials.activate(Credential.ID.create())
      expect((yield* credentials.list(integrationID)).at(-1)).toEqual(older)

      yield* credentials.activate(otherOlder.id)
      expect(yield* credentials.list(otherIntegrationID)).toEqual([otherNewer, otherOlder])
      expect((yield* credentials.list(integrationID)).at(-1)).toEqual(older)

      yield* credentials.remove(older.id)
      expect((yield* credentials.list(integrationID)).at(-1)).toEqual(newer)
      expect((yield* credentials.list(otherIntegrationID)).at(-1)).toEqual(otherOlder)
    }),
  )

  it.effect("creates credentials with a requested ID without taking over the current selection", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const integrationID = Integration.ID.make("openai")
      const events = new Array<Event.Payload>()
      yield* bus.listen((event) => Effect.sync(() => events.push(event)))

      const first = yield* credentials.create({
        id: Credential.ID.make("cred_0000imported"),
        integrationID,
        value: Credential.Key.make({ type: "key", key: "first" }),
        activate: false,
      })
      expect(first.id).toBe(Credential.ID.make("cred_0000imported"))
      expect((yield* credentials.list(integrationID)).at(-1)).toEqual(first)

      const legacy = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "legacy" }),
      })
      yield* database.db
        .update(CredentialTable)
        .set({ active: null })
        .where(eq(CredentialTable.integration_id, integrationID))
        .run()
        .pipe(Effect.orDie)
      const imported = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "imported" }),
        activate: false,
      })

      expect(yield* credentials.list(integrationID)).toEqual([first, imported, legacy])
      expect(events.map((event) => ({ type: event.type, data: event.data }))).toEqual([
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: first.id } },
        { type: Credential.Event.Switched.type, data: { integrationID, credentialID: first.id } },
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: legacy.id } },
        { type: Credential.Event.Switched.type, data: { integrationID, credentialID: legacy.id } },
        { type: Credential.Event.Updated.type, data: { integrationID, credentialID: imported.id } },
      ])
    }),
  )

  it.effect("keeps the credential key in the shared data directory and encrypts with it", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const database = yield* Database.Service
      const global = yield* Global.Service
      const integrationID = Integration.ID.make("openai")

      const created = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "secret" }),
      })
      const row = yield* database.db
        .select({ value: CredentialTable.value })
        .from(CredentialTable)
        .where(eq(CredentialTable.id, created.id))
        .get()
        .pipe(Effect.orDie)

      // The stored value is ciphertext, so the key was loaded and used.
      expect(String(row?.value)).toStartWith("ocnano-enc-v1:")
      const key = yield* Effect.promise(() => readFile(path.join(global.data, "credential.key")))
      expect(key.length).toBe(32)
      // The key names a file every process reaches through the data directory,
      // never one under the directory the process happened to start in.
      expect(path.join(global.data, "credential.key")).not.toStartWith(process.cwd())
    }),
  )
})

describe("Credential with a key already on disk", () => {
  itExisting.effect("boots on the key that is already there and leaves it alone", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const global = yield* Global.Service
      const keyPath = path.join(global.data, "credential.key")
      const before = yield* Effect.promise(() => readFile(keyPath))
      const integrationID = Integration.ID.make("openai")

      const created = yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: "secret" }),
      })
      expect(yield* credentials.list(integrationID)).toEqual([created])

      // The key that was already there is the one that was used: the create
      // must not replace it, or two processes would hold different keys.
      const after = yield* Effect.promise(() => readFile(keyPath))
      expect(Buffer.from(after).equals(Buffer.from(before))).toBe(true)
    }),
  )
})

test("refuses to replace a missing key when encrypted credentials already exist", async () => {
  await using directory = await tmpdir()
  const layer = LayerNode.compile(Credential.node, {
    replacements: [
      Global.node.replace(Global.layerWith({ data: directory.path })),
      Database.node.replace(Database.configured({ path: "credentials.sqlite" })),
    ],
  })
  await Effect.runPromise(
    Credential.Service.use((credentials) =>
      credentials.create({ integrationID: Integration.ID.make("example"), value: { type: "key", key: "secret" } }),
    ).pipe(Effect.provide(layer)),
  )
  const keyPath = path.join(directory.path, "credential.key")
  await rm(keyPath)
  await expect(Effect.runPromise(Credential.Service.pipe(Effect.provide(layer)))).rejects.toThrow(
    "Credential key is missing for encrypted credentials",
  )
  await expect(readFile(keyPath)).rejects.toMatchObject({ code: "ENOENT" })
})

test("encrypts legacy database rows and protects the existing key without replacing it", async () => {
  await using directory = await tmpdir()
  const keyPath = path.join(directory.path, "credential.key")
  const legacyPath = path.join(directory.path, "auth.json")
  const legacyBackup = JSON.stringify({ anthropic: { type: "api", key: "legacy-file-secret" } })
  await writeFile(legacyPath, legacyBackup, { mode: 0o600 })
  const key = randomBytes(32)
  await writeFile(keyPath, key, { mode: 0o600 })
  const windows = process.platform === "win32"
  const windowsRoot = process.env.SystemRoot ?? ""
  if (windows) execFileSync(path.join(windowsRoot, "System32", "icacls.exe"), [keyPath, "/grant", "*S-1-1-0:(R)"])
  const options = {
    replacements: [
      Global.node.replace(Global.layerWith({ data: directory.path })),
      Database.node.replace(Database.configured({ path: "credentials.sqlite" })),
    ],
  }
  const layer = LayerNode.compile(LayerNode.group([Credential.node, Database.node]), options)
  const database = LayerNode.compile(Database.node, options)
  const legacy = { type: "key", key: "legacy-secret", configuration: { resourceName: "legacy-configuration" } }
  const id = Credential.ID.make("cred_legacy_at_rest")
  await Effect.runPromise(
    Database.Service.use(({ db }) => db.run(sql`
      INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
      VALUES (${id}, 'example', 'Backup', ${JSON.stringify(legacy)}, 1, 100, 200)
    `)).pipe(Effect.provide(database)),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const { db } = yield* Database.Service
      expect(yield* credentials.get(id)).toMatchObject({
        label: "Backup",
        value: { type: "key", key: legacy.key, metadata: legacy.configuration },
      })
      const row = yield* db.select().from(CredentialTable).where(eq(CredentialTable.id, id)).get()
      expect(row).toMatchObject({ active: true, time_created: 100, time_updated: 200 })
      expect(String(row?.value)).toStartWith("ocnano-enc-v1:")
      const rows = yield* db.select({ value: CredentialTable.value }).from(CredentialTable).all()
      expect(rows).toHaveLength(2)
      expect(rows.every((row) => String(row.value).startsWith("ocnano-enc-v1:"))).toBe(true)
    }).pipe(Effect.provide(layer)),
  )
  expect(await readFile(keyPath)).toEqual(key)
  expect(await readFile(legacyPath, "utf8")).toBe(legacyBackup)
  const storedDatabase = await readFile(path.join(directory.path, "credentials.sqlite"))
  expect(storedDatabase.includes(legacy.key)).toBe(false)
  expect(storedDatabase.includes("legacy-file-secret")).toBe(false)
  if (windows) {
    const acl = execFileSync(
      path.join(windowsRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[IO.FileInfo]::new($env:OCNANO_TEST_KEY_PATH).GetAccessControl().GetSecurityDescriptorSddlForm('Access')",
      ],
      { env: { SystemRoot: windowsRoot, OCNANO_TEST_KEY_PATH: keyPath }, encoding: "utf8" },
    )
    expect(acl).toContain("D:P")
    expect(acl).toContain(";;;SY)")
    expect(acl).not.toContain(";;;WD)")
  }
})
