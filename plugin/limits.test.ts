import assert from "node:assert/strict"
import { test } from "node:test"

import { Ledger, type LedgerStore } from "./limits.ts"

function memoryStore() {
  const data = new Map<string, unknown>()
  const store: LedgerStore = {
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

test("rpm 2 allows two reserves and denies the third with waitMs > 0", async () => {
  const { store } = memoryStore()
  const clock = testClock()
  const ledger = new Ledger(store, clock.now)

  assert.deepEqual(await ledger.reserve("m", { rpm: 2 }), { ok: true })
  assert.deepEqual(await ledger.reserve("m", { rpm: 2 }), { ok: true })
  const third = await ledger.reserve("m", { rpm: 2 })
  assert.equal(third.ok, false)
  if (!third.ok) assert.ok(third.waitMs > 0)
})

test("advancing 60 s reopens the minute window", async () => {
  const { store } = memoryStore()
  const clock = testClock()
  const ledger = new Ledger(store, clock.now)

  assert.deepEqual(await ledger.reserve("m", { rpm: 1 }), { ok: true })
  const denied = await ledger.reserve("m", { rpm: 1 })
  assert.equal(denied.ok, false)
  clock.advance(60_000)
  assert.deepEqual(await ledger.reserve("m", { rpm: 1 }), { ok: true })
})

test("rpd 1 denies the second reserve on the same day", async () => {
  const { store } = memoryStore()
  const clock = testClock()
  const ledger = new Ledger(store, clock.now)

  assert.deepEqual(await ledger.reserve("m", { rpd: 1 }), { ok: true })
  // A minute passing does not reopen the day window.
  clock.advance(60_000)
  const second = await ledger.reserve("m", { rpd: 1 })
  assert.equal(second.ok, false)
  if (!second.ok) {
    assert.ok(second.waitMs > 0)
    assert.ok(second.waitMs <= 86_400_000 - 60_000)
  }
})

test("penalize blocks until the clock passes blockedUntil", async () => {
  const { store } = memoryStore()
  const clock = testClock()
  const ledger = new Ledger(store, clock.now)

  await ledger.penalize("m", 5_000)
  const blocked = await ledger.check("m", {})
  assert.equal(blocked.ok, false)
  if (!blocked.ok) assert.equal(blocked.waitMs, 5_000)

  clock.advance(4_999)
  assert.equal((await ledger.check("m", {})).ok, false)

  clock.advance(1)
  assert.deepEqual(await ledger.check("m", {}), { ok: true })
})

test("an empty limits object never blocks", async () => {
  const { store } = memoryStore()
  const clock = testClock()
  const ledger = new Ledger(store, clock.now)

  for (let i = 0; i < 10; i += 1) {
    assert.deepEqual(await ledger.reserve("m", {}), { ok: true })
  }
  assert.deepEqual(await ledger.check("m", {}), { ok: true })
})

test("two Ledger instances over one store enforce the cap together", async () => {
  const { store } = memoryStore()
  const clock = testClock()
  const first = new Ledger(store, clock.now)
  const second = new Ledger(store, clock.now)

  const results = await Promise.all([
    first.reserve("m", { rpm: 2 }),
    second.reserve("m", { rpm: 2 }),
    first.reserve("m", { rpm: 2 }),
    second.reserve("m", { rpm: 2 }),
  ])
  assert.equal(results.filter((result) => result.ok).length, 2)
  assert.equal(results.filter((result) => !result.ok).length, 2)
})

test("corrupt stored JSON does not throw and starts fresh", async () => {
  const { store, data } = memoryStore()
  const clock = testClock()
  const ledger = new Ledger(store, clock.now)

  data.set("limits:broken-json", "{not json")
  await assert.doesNotReject(() => ledger.check("broken-json", { rpm: 1 }))
  assert.deepEqual(await ledger.check("broken-json", { rpm: 1 }), { ok: true })
  assert.deepEqual(await ledger.reserve("broken-json", { rpm: 1 }), { ok: true })

  data.set("limits:broken-shape", { minuteCount: "lots", minuteStart: null })
  assert.deepEqual(await ledger.check("broken-shape", { rpm: 1 }), { ok: true })
  assert.deepEqual(await ledger.reserve("broken-shape", { rpm: 1 }), { ok: true })
})
