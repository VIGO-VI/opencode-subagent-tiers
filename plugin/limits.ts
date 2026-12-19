/**
 * A shared rolling-window ledger for provider rate limits, kept in the plugin's
 * key-value storage so concurrent sessions on one machine see one allowance.
 * No rate-limit text reaches a model's prompt; the router asks the ledger
 * before it routes.
 *
 * Windows are fixed, anchored at first use, never sliding: a minute window
 * covers [minuteStart, minuteStart + 60_000), a day window covers
 * [dayStart, dayStart + 86_400_000). They roll lazily when the state is read,
 * never on a timer. State that is missing or corrupt is read as a fresh
 * window, so a bad write costs one allowance, never a crash.
 *
 * The store has no compare-and-set, so reserves are serialised per key on an
 * in-process promise chain that is keyed on the store object itself, and the
 * state is re-read inside the chain. Two sessions on two Ledger instances
 * over the same store therefore cannot both spend the last unit of a cap.
 * The chain is per process; two machines sharing one remote store still race.
 */

export type WindowLimits = { rpm?: number; rpd?: number }

export type LedgerStore = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export type LedgerClock = () => number

export type LimitVerdict = { ok: true } | { ok: false; waitMs: number }

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000

type LedgerState = {
  minuteStart: number
  minuteCount: number
  dayStart: number
  dayCount: number
  blockedUntil: number
}

function freshState(now: number): LedgerState {
  return { minuteStart: now, minuteCount: 0, dayStart: now, dayCount: 0, blockedUntil: 0 }
}

/**
 * Read a stored value as state. A JSON string is parsed, anything that is not
 * an object with five finite numbers is treated as fresh, and counters may
 * never be negative. Nothing here throws.
 */
function parseState(raw: unknown, now: number): LedgerState {
  let value = raw
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return freshState(now)
    }
  }
  if (typeof value !== "object" || value === null) return freshState(now)
  const record = value as Record<string, unknown>
  const fields = [record.minuteStart, record.minuteCount, record.dayStart, record.dayCount, record.blockedUntil]
  if (!fields.every((field) => typeof field === "number" && Number.isFinite(field))) {
    return freshState(now)
  }
  const [minuteStart, minuteCount, dayStart, dayCount, blockedUntil] = fields as [
    number,
    number,
    number,
    number,
    number,
  ]
  if (minuteCount < 0 || dayCount < 0 || minuteStart < 0 || dayStart < 0) return freshState(now)
  return { minuteStart, minuteCount, dayStart, dayCount, blockedUntil }
}

/** Roll expired windows forward in memory. Each new window anchors at `now`. */
function roll(state: LedgerState, now: number): LedgerState {
  let { minuteStart, minuteCount, dayStart, dayCount } = state
  if (now - minuteStart >= MINUTE_MS) {
    minuteStart = now
    minuteCount = 0
  }
  if (now - dayStart >= DAY_MS) {
    dayStart = now
    dayCount = 0
  }
  return { ...state, minuteStart, minuteCount, dayStart, dayCount }
}

/**
 * How long the caller must wait. When more than one limit blocks, the answer
 * is the longest of the waits, because waiting for a shorter one still leaves
 * a limit in the way.
 */
function verdict(state: LedgerState, limits: WindowLimits, now: number): LimitVerdict {
  const waits: number[] = []
  if (limits.rpm !== undefined && state.minuteCount >= limits.rpm) {
    waits.push(state.minuteStart + MINUTE_MS - now)
  }
  if (limits.rpd !== undefined && state.dayCount >= limits.rpd) {
    waits.push(state.dayStart + DAY_MS - now)
  }
  if (state.blockedUntil > now) waits.push(state.blockedUntil - now)
  if (waits.length === 0) return { ok: true }
  return { ok: false, waitMs: Math.max(...waits) }
}

const chains = new WeakMap<LedgerStore, Map<string, Promise<unknown>>>()

export class Ledger {
  private readonly store: LedgerStore
  private readonly clock: LedgerClock
  private readonly prefix: string

  constructor(store: LedgerStore, clock: LedgerClock, prefix = "limits") {
    this.store = store
    this.clock = clock
    this.prefix = prefix
  }

  private storeKey(key: string): string {
    return `${this.prefix}:${key}`
  }

  private async readState(full: string, now: number): Promise<LedgerState> {
    let raw: unknown
    try {
      raw = await this.store.get(full)
    } catch {
      // A store that cannot be read has no state to trust. Fresh is the only
      // answer that cannot wedge every model behind a broken storage layer.
      return freshState(now)
    }
    return roll(parseState(raw, now), now)
  }

  private enqueue<T>(full: string, task: () => Promise<T>): Promise<T> {
    let perStore = chains.get(this.store)
    if (!perStore) {
      perStore = new Map()
      chains.set(this.store, perStore)
    }
    const previous = perStore.get(full) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(task)
    perStore.set(full, run)
    return run
  }

  /** Read-only check. Never persists, so a rolled window is re-rolled on the next call. */
  async check(key: string, limits: WindowLimits): Promise<LimitVerdict> {
    const now = this.clock()
    const state = await this.readState(this.storeKey(key), now)
    return verdict(state, limits, now)
  }

  /**
   * Check, then spend one unit of the allowance. The check and the increment
   * happen inside the per-key chain, with the state re-read there, so two
   * callers cannot both spend the last unit.
   */
  reserve(key: string, limits: WindowLimits): Promise<LimitVerdict> {
    const full = this.storeKey(key)
    return this.enqueue(full, async () => {
      const now = this.clock()
      const state = await this.readState(full, now)
      const current = verdict(state, limits, now)
      if (!current.ok) return current
      const next: LedgerState = {
        ...state,
        minuteCount: state.minuteCount + 1,
        dayCount: state.dayCount + 1,
      }
      await this.store.set(full, next)
      return { ok: true }
    })
  }

  /** Block the key until `now + ms`. Counters are left alone. */
  penalize(key: string, ms: number): Promise<void> {
    const full = this.storeKey(key)
    return this.enqueue(full, async () => {
      const now = this.clock()
      const state = await this.readState(full, now)
      await this.store.set(full, { ...state, blockedUntil: now + ms })
    })
  }
}
