/**
 * Whether a catalogue model is free, decided from the signals the catalogue
 * exposes, and remembered with a timestamp so the verdict can be re-checked
 * monthly and again before use.
 *
 * Three signals, in precedence order: the account has no billing for the
 * model, the catalogue price is zero or negative, or the id marks itself
 * (`:free`/`-free` suffix, or a `free-`/`free/` prefix). The id patterns are
 * anchored at the edges on purpose: a bare "free" inside a longer name says
 * nothing, so `freeform-70b` and `freedom` stay paid.
 *
 * A stored record that is missing, unparsable or malformed is read as
 * missing, so a bad write costs one re-detection and never a crash. A
 * `store.get` rejection is treated the same. A `store.set` rejection
 * propagates: a verdict that could not be persisted must not look cached.
 */

export type FreeSignal = "price" | "id-suffix" | "no-billing"

export type FreeVerdict = { free: boolean; signal?: FreeSignal }

export type FreeStore = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export type FreeClock = () => number

export type FreeRecord = { free: boolean; signal?: FreeSignal; at: number }

export const FREE_TTL_MS = 30 * 86_400_000

const ID_SUFFIX = [/:free$/i, /-free$/i]
const ID_PREFIX = /^free[-/]/i
const SIGNALS: ReadonlySet<string> = new Set(["price", "id-suffix", "no-billing"])

export function detectFree(model: { id: string; price: number }, noBilling?: boolean): FreeVerdict {
  if (noBilling === true) return { free: true, signal: "no-billing" }
  if (model.price <= 0) return { free: true, signal: "price" }
  if (ID_SUFFIX.some((pattern) => pattern.test(model.id)) || ID_PREFIX.test(model.id)) {
    return { free: true, signal: "id-suffix" }
  }
  return { free: false }
}

/** Read a stored value as a record, or undefined when it is not one. Never throws. */
function parseRecord(raw: unknown): FreeRecord | undefined {
  let value = raw
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.free !== "boolean") return undefined
  if (typeof record.at !== "number" || !Number.isFinite(record.at)) return undefined
  if (record.signal !== undefined && (typeof record.signal !== "string" || !SIGNALS.has(record.signal))) {
    return undefined
  }
  const out: FreeRecord = { free: record.free, at: record.at }
  if (record.signal !== undefined) out.signal = record.signal as FreeSignal
  return out
}

function verdictOf(record: FreeRecord): FreeVerdict {
  const verdict: FreeVerdict = { free: record.free }
  if (record.signal !== undefined) verdict.signal = record.signal
  return verdict
}

export class FreeRegistry {
  private readonly store: FreeStore
  private readonly clock: FreeClock
  private readonly prefix: string

  constructor(store: FreeStore, clock: FreeClock, prefix = "free") {
    this.store = store
    this.clock = clock
    this.prefix = prefix
  }

  private storeKey(id: string): string {
    return `${this.prefix}:${id}`
  }

  private async readRecord(key: string): Promise<FreeRecord | undefined> {
    let raw: unknown
    try {
      raw = await this.store.get(key)
    } catch {
      // A store that cannot be read has no verdict to trust. Re-detecting is
      // the only answer that cannot wedge a model behind a broken layer.
      return undefined
    }
    return parseRecord(raw)
  }

  /** Detect, persist and return the record. A `set` rejection propagates. */
  async detect(model: { id: string; price: number }, noBilling?: boolean): Promise<FreeRecord> {
    const verdict = detectFree(model, noBilling)
    const record: FreeRecord = { free: verdict.free, at: this.clock() }
    if (verdict.signal !== undefined) record.signal = verdict.signal
    await this.store.set(this.storeKey(model.id), record)
    return record
  }

  /**
   * The before-use check. A record younger than the TTL is trusted; a missing,
   * corrupt or expired one is re-detected and persisted.
   */
  async verify(model: { id: string; price: number }, noBilling?: boolean): Promise<FreeVerdict> {
    const now = this.clock()
    const record = await this.readRecord(this.storeKey(model.id))
    if (record && now - record.at < FREE_TTL_MS) return verdictOf(record)
    // The fresh path must return the verdict, not the record: a caller that
    // compares verdicts should not see a timestamp on one branch and not the
    // other.
    return verdictOf(await this.detect(model, noBilling))
  }

  /** Re-detect every model, persist each verdict, and report what was refreshed. */
  async refreshAll(
    models: Array<{ id: string; price: number }>,
    noBilling?: (id: string) => boolean,
  ): Promise<{ refreshed: number; free: string[] }> {
    const free: string[] = []
    for (const model of models) {
      const record = await this.detect(model, noBilling?.(model.id))
      if (record.free) free.push(model.id)
    }
    return { refreshed: models.length, free }
  }
}
