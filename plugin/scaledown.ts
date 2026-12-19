/**
 * Optional, free-promo-only ScaleDown context compression.
 *
 * This is a cost-saving accelerator, not a dependency. The request path stays on
 * its original text when disabled, unconfigured, out of the verified promo
 * window, rate limited, or otherwise unavailable. The API key is read from the
 * process environment and is never stored or logged.
 */

export const SCALEDOWN_FREE_UNTIL = Date.parse("2027-01-01T00:00:00Z")
const ENDPOINT = "https://api.scaledown.ai/compress/raw/"
const DEFAULT_MIN_CHARS = 1_800
const DEFAULT_TIMEOUT_MS = 3_000
const DEFAULT_BACKOFF_MS = 60_000
const MAX_BACKOFF_MS = 15 * 60_000

export type CompressionResult = {
  text: string
  used: boolean
  originalChars: number
  compressedChars: number
  reason?: "disabled" | "missing-key" | "promo-ended" | "too-short" | "cooldown" | "rate-limited" | "payment-required" | "service-error" | "timeout" | "invalid-response" | "no-savings"
}

export type ScaleDownOptions = {
  enabled?: boolean
  apiKey?: string
  minChars?: number
  timeoutMs?: number
  freeUntil?: number
  now?: () => number
  fetcher?: typeof fetch
}

function retryAfterMs(value: string | null, now: number): number {
  if (!value) return DEFAULT_BACKOFF_MS
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1_000, seconds * 1_000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(1_000, date - now) : DEFAULT_BACKOFF_MS
}

/**
 * Make an opt-in compressor with a small in-memory backoff. It only returns a
 * replacement when the API confirms success and the result is actually shorter.
 */
export function createScaleDownCompressor(options: ScaleDownOptions = {}) {
  const now = options.now ?? Date.now
  const fetcher = options.fetcher ?? globalThis.fetch
  let blockedUntil = 0
  let failures = 0

  return async function compress(context: string, prompt: string): Promise<CompressionResult> {
    const originalChars = context.length
    const unchanged = (reason: CompressionResult["reason"]): CompressionResult => ({
      text: context,
      used: false,
      originalChars,
      compressedChars: originalChars,
      ...(reason ? { reason } : {}),
    })

    if (!options.enabled) return unchanged("disabled")
    if (!options.apiKey?.trim()) return unchanged("missing-key")
    if (now() >= (options.freeUntil ?? SCALEDOWN_FREE_UNTIL)) return unchanged("promo-ended")
    if (context.length < (options.minChars ?? DEFAULT_MIN_CHARS)) return unchanged("too-short")
    if (now() < blockedUntil) return unchanged("cooldown")

    const controller = new AbortController()
    const timeoutMs = Math.max(250, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetcher(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": options.apiKey,
        },
        body: JSON.stringify({ context, prompt, scaledown: { rate: "auto" } }),
        signal: controller.signal,
      })

      if (response.status === 401 || response.status === 402 || response.status === 403) {
        blockedUntil = options.freeUntil ?? SCALEDOWN_FREE_UNTIL
        return unchanged("payment-required")
      }
      if (response.status === 429) {
        blockedUntil = now() + retryAfterMs(response.headers.get("retry-after"), now())
        return unchanged("rate-limited")
      }
      if (!response.ok) {
        failures += 1
        blockedUntil = now() + Math.min(MAX_BACKOFF_MS, DEFAULT_BACKOFF_MS * 2 ** (failures - 1))
        return unchanged("service-error")
      }

      const result = (await response.json().catch(() => undefined)) as
        | { results?: { success?: boolean; compressed_prompt?: unknown } }
        | undefined
      const compressed = result?.results?.compressed_prompt
      if (result?.results?.success !== true || typeof compressed !== "string" || compressed.trim().length === 0) {
        failures += 1
        blockedUntil = now() + Math.min(MAX_BACKOFF_MS, DEFAULT_BACKOFF_MS * 2 ** (failures - 1))
        return unchanged("invalid-response")
      }
      if (compressed.length >= context.length) return unchanged("no-savings")

      failures = 0
      blockedUntil = 0
      return {
        text: compressed,
        used: true,
        originalChars,
        compressedChars: compressed.length,
      }
    } catch (error) {
      failures += 1
      blockedUntil = now() + Math.min(MAX_BACKOFF_MS, DEFAULT_BACKOFF_MS * 2 ** (failures - 1))
      return unchanged(controller.signal.aborted ? "timeout" : "service-error")
    } finally {
      clearTimeout(timer)
    }
  }
}
