import assert from "node:assert/strict"
import { test } from "node:test"

import { FREE_TTL_MS, FreeRegistry, detectFree, type FreeStore } from "./free.ts"

function memoryStore() {
  const data = new Map<string, unknown>()
  const store: FreeStore = {
    async get(key) {
      return data.get(key)
    },
    async set(key, value) {
      data.set(key, structuredClone(value))
    },
  }
  return { store, data }
}

function testClock(start = 1_700_000_000_000) {
  let now = start
  return {
    now: () => now,
    advance(ms: number) {
      now += ms
    },
  }
}

test("price 0 is free with signal price", () => {
  assert.deepEqual(detectFree({ id: "some-model", price: 0 }), { free: true, signal: "price" })
})

test("a positive price with no suffix is not free", () => {
  assert.deepEqual(detectFree({ id: "some-model", price: 1 }), { free: false })
})

test("foo:free and foo-free are free with signal id-suffix", () => {
  assert.deepEqual(detectFree({ id: "foo:free", price: 1 }), { free: true, signal: "id-suffix" })
  assert.deepEqual(detectFree({ id: "foo-free", price: 1 }), { free: true, signal: "id-suffix" })
})

test("freeform-70b is not free, and freedom is not free", () => {
  assert.deepEqual(detectFree({ id: "freeform-70b", price: 1 }), { free: false })
  assert.deepEqual(detectFree({ id: "freedom", price: 1 }), { free: false })
})

test("noBilling true beats a positive price and reports no-billing", () => {
  assert.deepEqual(detectFree({ id: "some-model", price: 5 }, true), { free: true, signal: "no-billing" })
})

test("verify returns the stored verdict before the TTL and re-detects after it", async () => {
  const { store } = memoryStore()
  const clock = testClock()
  const registry = new FreeRegistry(store, clock.now)

  const first = await registry.detect({ id: "m", price: 0 })
  assert.equal(first.free, true)

  // The catalogue now says the model costs money. Before the TTL the stored
  // verdict stands, even though the input changed underneath it.
  const before = await registry.verify({ id: "m", price: 5 })
  assert.deepEqual(before, { free: true, signal: "price" })

  clock.advance(FREE_TTL_MS)
  const after = await registry.verify({ id: "m", price: 5 })
  assert.deepEqual(after, { free: false })
})

test("refreshAll reports the refreshed count and the free ids", async () => {
  const { store } = memoryStore()
  const clock = testClock()
  const registry = new FreeRegistry(store, clock.now)

  const result = await registry.refreshAll([
    { id: "a", price: 0 },
    { id: "b", price: 2 },
    { id: "c:free", price: 3 },
  ])
  assert.deepEqual(result, { refreshed: 3, free: ["a", "c:free"] })
})

test("corrupt stored JSON does not throw and is treated as missing", async () => {
  const { store, data } = memoryStore()
  const clock = testClock()
  const registry = new FreeRegistry(store, clock.now)

  data.set("free:broken-json", "{not json")
  await assert.doesNotReject(() => registry.verify({ id: "broken-json", price: 1 }))
  assert.deepEqual(await registry.verify({ id: "broken-json", price: 1 }), { free: false })

  data.set("free:broken-shape", { free: "yes", at: "soon" })
  assert.deepEqual(await registry.verify({ id: "broken-shape", price: 1 }), { free: false })
})
