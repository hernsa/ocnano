import { expect, test } from "bun:test"
import { isFreeModel } from "./models"

test("recognizes free models from the current catalog and older catalogs", () => {
  expect(isFreeModel({ provider: { id: "opencode" }, cost: { input: 0 } })).toBe(true)
  expect(isFreeModel({ provider: { id: "ocnano" }, cost: { input: 0 } })).toBe(true)
  expect(isFreeModel({ provider: { id: "opencode" }, cost: { input: 1 } })).toBe(false)
  expect(isFreeModel({ provider: { id: "other" }, cost: { input: 0 } })).toBe(false)
})
