import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { Settings } from "../rpc.ts"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/plugin"

import { createTrace, defaultTracePath } from "./trace.ts"
import { detectFree } from "./free.ts"
import { Ledger } from "./limits.ts"

import {
  applyPricing,
  budgetFor,
  confidence,
  inferLocalPrice,
  inferLocalRank,
  isLocalProvider,
  blendedPrice,
  connectionCovers,
  modelKey,
  parseModel,
  effectivePick,
  kindForAgent,
  languageFor,
  resolveCandidates,
  withPaidTail,
  type BudgetSpec,
  type Candidate,
  type LanguageFit,
  type ModelRef,
  type PricingTable,
  type Resolved,
  type TierSpec,
} from "./select.ts"
import {
  classifyProviderError,
  cooldownFor,
  cooldownKeys,
  isCooling,
  providerKey,
  retryPlan,
  sliceBudget,
  type Refusal,
} from "./refusal.ts"

/**
 * Tier router for OpenCode 2.x.
 *
 * Two tools, neither of which hardcodes a model:
 *
 * - `consult` asks a blank-slate model at the same tier or a higher one for a
 *   decision. The caller's tier comes from its agent configuration, so a cheap
 *   conductor is pushed one tier up unless it asks for something explicit.
 * - `handoff` returns a finished report and has the tier above skim it first,
 *   so every hand-back to a parent gets a cheap second pair of eyes.
 *
 * A tier names models outright or describes a `pick` policy: a price band
 * relative to the session's base model, allow and deny patterns, a preference
 * for quality or cost, and an optional rank table. The band is what gives a
 * Claude user Claude-priced advisors and a cheap-model user cheap ones, and the
 * rank table is how a newer model of the same family wins without a code change.
 *
 * Both tools draw on token budgets, not call counts. The budget is keyed by the
 * root session, so a conductor and all its workers share one allowance per tier.
 */

type Options = {
  /** Low to high. Defaults to the key order of `tiers`. */
  order?: string[]
  tiers?: Record<string, TierSpec>
  /** Tier used when the caller's own tier cannot be determined. */
  fallback?: string
  /** Hard cap on a brief or report, in characters. */
  maxChars?: number
  /**
   * Per-tier spend policy. `share` is a fraction of the session's measured
   * tokens, `hardCap` is an absolute ceiling, `floor` is the base used before
   * the session has spent anything, and `bypass` lets a stated reason lift the
   * share up to the hard cap.
   */
  budget?: { floor?: number; tiers?: Record<string, BudgetSpec> }
  /**
   * The handoff skim has its own policy. `mode` is `risky` (skim only reports
   * where a wrong answer decides a change), `always`, or `off`.
   */
  skim?: BudgetSpec & {
    mode?: "risky" | "always" | "off"
    kinds?: string[]
    minChars?: number
  }
  /** Task kinds advertised to the tools. Each tier can override its policy per kind. */
  kinds?: string[]
  /** How long one consultant call may take before it is abandoned. */
  timeoutMs?: number
  /**
   * Where the `tier-router:` diagnostic lines go, on top of the console.
   * A path, or `false` for console only. Unset uses
   * `$XDG_DATA_HOME/opencode/log/tier-router.log`, beside the server's own log.
   * The file matters because a desktop-managed server runs with stdout on
   * `/dev/null`, so console output from a plugin is otherwise lost.
   */
  log?: string | false
  /**
   * Append one reminder line to the system prompt when a root session has run
   * this many tool calls since it last spawned a subagent. A child session is
   * never counted, because it already is the delegation. The line names the
   * count, and at twice the interval it stops suggesting and says to stop
   * reading inline. `true` or unset uses five calls, a number sets the
   * interval, `false` and `0` disable it. The hard block below is measured in
   * these intervals too.
   */
  nudge?: boolean | number
  /**
   * Hard enforcement, the third tier the soft reminders cannot reach. When the
   * root session has run this many inline tool calls since its last subagent
   * spawn, `execute.before` DENIES the next inline call by throwing, until the
   * session either spawns a subagent or calls `explain_no_subagent` with a
   * one-line reason; either resets the counter. A child session is never
   * counted or blocked. Defaults to `nudge * 3`
   * (15 with the default nudge), so the escalation is remind at 5, stern at 10,
   * block at 15. A number sets the threshold, `false` and `0` disable the hard
   * block and leave only the soft system-prompt reminders.
   *
   * The block denies reading, not working. It asks one question: would this
   * call pull more text into the conductor's context? A denied edit, write,
   * handoff or final answer never made a session delegate, and it did stop the
   * session from finishing what its reading had already found.
   */
  deny?: boolean | number
  /**
   * The tools the hard block denies at its ceiling, and the only tools it
   * counts on the way there. Defaults to the ones that load bulk text:
   * `read`, `shell`, `grep`, `glob`, `list`, `ls`, `webfetch`, `websearch` and
   * `execute`, the last because Code Mode can reach all the others. An array
   * replaces the list, `false` or `[]` denies nothing and leaves the soft
   * reminders only, and a tool the list does not name is always allowed,
   * because a gate must not break a tool it has never heard of.
   */
  inline?: boolean | string[]
  /**
   * Where a handoff report is delivered. `parent` posts it into the parent
   * session through the session API, so delivery cannot be lost or paraphrased
   * by the child. `child` only returns it as the tool result, the old behaviour.
   */
  handoff?: { deliver?: "parent" | "child"; maxChars?: number }
  /**
   * Cascade gate: when a worker report scores below `minScore`, ask the next
   * tier the same question and deliver both, the way a cascade escalates when
   * the cheap answer fails its check.
   */
  cascade?: { enabled?: boolean; minScore?: number }
  /** Agent id to tier, for agents whose tier cannot be read from a model list. */
  agents?: Record<string, string>
  /**
   * Agent id to task kind, so a subagent that is not spawned by `consult` still
   * gets the per-kind ranking and band. Unset infers it from the agent's name.
   */
  agentKinds?: Record<string, string>
  /**
   * What a model actually costs this machine, when that differs from the list
   * price: a subscription, a BYOK key, or a free tier. Wildcards, `"free"` for
   * zero, most specific pattern wins.
   */
  pricing?: PricingTable
  /** Provider ids confirmed to have no billing enabled, treated as free even if list prices are positive. */
  freeProviders?: string[]
  /** Exact model IDs per provider that are free, mapping providerID to a list of model IDs. */
  freeModels?: Record<string, string[]>
  /** Per-provider free-tier rate limits, mapping providerID (or "*" as fallback) to rpm/rpd. */
  freeLimits?: Record<string, { rpm?: number; rpd?: number }>
  /** Whether per-token models may be used after free and subscription-covered models are exhausted. Defaults to false. */
  allowPaidFallback?: boolean
  /**
   * Which models may be used at all: `hybrid` (default) both, `cloud` excludes
   * local providers, `local` excludes everything else.
   */
  mode?: "hybrid" | "cloud" | "local"
  /**
   * When a child's provider has nothing left, move the session's selected model
   * to the tier's next candidate on another provider and continue, instead of
   * waking the caller. The resolve hook cannot change provider, but
   * `session.switchModel` can, so the child keeps its history and the caller
   * hears nothing. Defaults to on.
   */
  crossProvider?: boolean
  /**
   * In hybrid, which side wins a close call. `value` (default) is price per
   * point, `local` and `cloud` bias their side. Ignored in a single-side mode.
   */
  prefer?: "value" | "local" | "cloud"
}

const DEFAULT_BRIEF = `You are a senior engineer brought in for a second opinion.

You cannot run tools, read files, or ask follow-up questions. The caller sees the
whole conversation; you see only the brief below. That is the point: a clean
context with no attachment to the caller's earlier reasoning.

Answer as the consultant, not as an assistant.`

const CONSULT_FORMAT = `Answer in this shape and nothing else:
1. Decision: one sentence.
2. Why: at most three bullets.
3. Next action: one concrete step.
If the brief is missing the fact that decides it, say "uncertain", name that fact, and stop.`

const SKIM_BRIEF = `You are checking work that a cheaper tier is about to hand back.

You get the task and the report. You do not get the conversation and you cannot
run tools. Skim, do not redo: look for a claim that does not follow, a step that
was skipped, or a result that does not match what was asked.

Reply in exactly one of these two shapes:
OK
or
PROBLEM: one sentence naming the defect, then one concrete correction.
End with a line starting "NEXT: " giving the single next action, so the caller can
continue from that line alone without re-reading the report.`

type Rankings = {
  rank: Record<string, number>
  byKind: Record<string, Record<string, number>>
  languages: LanguageFit
}

function loadRankings(trace: ReturnType<typeof createTrace>): Rankings {
  for (const relative of ["./rankings.json", "../rankings.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8")) as {
        rank?: Record<string, number>
        rankByKind?: Record<string, Record<string, number>>
        languages?: LanguageFit
      }
      if (parsed.rank && typeof parsed.rank === "object") {
        return { rank: parsed.rank, byKind: parsed.rankByKind ?? {}, languages: parsed.languages ?? {} }
      }
    } catch {
      continue
    }
  }
  trace.line("tier-router: rankings.json not readable, falling back to price percentiles")
  return { rank: {}, byKind: {}, languages: {} }
}

/**
 * The mtime of this file, so the trace names the build that is actually loaded.
 * A stale plugin and a queued message look identical from a notice, and this is
 * the only way to tell them apart from the outside.
 */
function buildStamp(): string {
  try {
    return statSync(fileURLToPath(import.meta.url)).mtime.toISOString()
  } catch {
    return "unknown"
  }
}

export default Plugin.define({
  id: "tier-router",

  async setup(ctx) {
    const options = (ctx.options ?? {}) as Options
    const tiers = options.tiers ?? {}
    const order = options.order ?? Object.keys(tiers)
    const maxChars = options.maxChars ?? 24_000
    const fallbackTier = options.fallback ?? order[order.length - 1] ?? "lead"
    const budget = options.budget ?? {}
    const skim = options.skim ?? {}
    const trace = createTrace(options.log ?? defaultTracePath)
    const rankings = loadRankings(trace)
    // The quota meter is shared by every session in this process. It is checked
    // before a free candidate is offered and reserved once one is served, so a
    // storm of subagents paces itself instead of discovering the limit through
    // 429s.
    const ledger = new Ledger(
      {
        get: async (key) => (await ctx.storage.get(key)) as unknown,
        set: async (key, value) => {
          await ctx.storage.set(key, value as never)
        },
      },
      () => Date.now(),
    )
    const freeLimitsFor = (providerID: string) =>
      options.freeLimits?.[providerID] ?? options.freeLimits?.["*"] ?? {}
    async function freeHeadroom(model: Candidate): Promise<boolean> {
      if (model.class !== "free") return true
      try {
        return (await ledger.check(`${model.providerID}/${model.id}`, freeLimitsFor(model.providerID))).ok
      } catch {
        // A meter that cannot be read must not block the request it guards.
        return true
      }
    }
    async function spendFree(model: Candidate): Promise<void> {
      if (model.class !== "free") return
      try {
        await ledger.reserve(`${model.providerID}/${model.id}`, freeLimitsFor(model.providerID))
      } catch {
        // A meter that cannot be written must not fail the request it served.
      }
    }
    const kinds = options.kinds ?? ["general", "code", "code-go", "lookup", "review", "write"]
    const timeoutMs = options.timeoutMs ?? 60_000

    /** A provider that stops answering must not hold a tool call open forever. */
    function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)
        work.then(
          (value) => {
            clearTimeout(timer)
            resolve(value)
          },
          (error) => {
            clearTimeout(timer)
            reject(error)
          },
        )
      })
    }
    const agentTiers = options.agents ?? {}
    const agentKinds = options.agentKinds ?? {}

    if (order.length === 0) {
      trace.line("tier-router: no tiers configured, tools disabled")
      return
    }

    /** Tier a model reference belongs to, ignoring its variant. */
    function tierOf(model: { providerID: string; id: string } | undefined) {
      if (!model) return undefined
      const wanted = modelKey(model)
      for (const [name, tier] of Object.entries(tiers)) {
        for (const reference of tier.models ?? []) {
          if (reference.includes("~")) continue
          try {
            if (modelKey(parseModel(reference)) === wanted) return name
          } catch {
            continue
          }
        }
      }
      return undefined
    }

    function rank(name: string | undefined) {
      if (!name) return -1
      return order.indexOf(name)
    }

    function oneAbove(name: string | undefined) {
      const index = rank(name)
      if (index < 0) return fallbackTier
      return order[Math.min(order.length - 1, index + 1)] ?? fallbackTier
    }

    function resolveTier(wanted: string, callerTier: string | undefined) {
      if (!wanted) return oneAbove(callerTier)
      if (wanted === "same") return callerTier ?? fallbackTier
      if (tiers[wanted]) return wanted
      throw new Error(`${wanted} is not a tier. Use "same" or one of: ${order.join(", ")}.`)
    }

    /** Rough token count. The ledger only has to stay proportional to spend. */
    function estimateTokens(...parts: string[]) {
      let chars = 0
      for (const part of parts) chars += part.length
      return Math.ceil(chars / 4)
    }

    const roots = new Map<string, string>()

    /** Child sessions share one budget with the session that started the tree. */
    async function rootSession(sessionID: string): Promise<string> {
      const known = roots.get(sessionID)
      if (known) return known
      let current = sessionID
      for (let depth = 0; depth < 8; depth++) {
        const info = await ctx.session.get({ sessionID: current }).catch(() => undefined)
        const parent = info?.parentID
        if (!parent) break
        current = parent
      }
      roots.set(sessionID, current)
      return current
    }

    /** Cached input is billed below face value, so a budget has to weight it the same way. */
    const CACHE_READ_WEIGHT = 0.1
    const CACHE_WRITE_WEIGHT = 1.25

    /**
     * Tokens the root session has measured so far, from its own messages.
     *
     * `tokens.input` holds only the uncached part of the prompt: a live session
     * shows `{"input":1784,"cache":{"read":58496}}` on one message. Adding only
     * input, output and reasoning therefore counts a warm prefix as free, and a
     * cached session reads as a fraction of what it costs, so the allowance
     * never bites. Cached reads are billed at a tenth of the input price by
     * DeepSeek and Anthropic and at a quarter by Gemini, so they are weighted
     * rather than counted whole. A provider that reports no cache is unaffected.
     */
    async function measuredTokens(sessionID: string) {
      const root = await rootSession(sessionID)
      const messages = await ctx.session.context({ sessionID: root }).catch(() => [])
      let total = 0
      for (const message of messages) {
        const tokens = (
          message as {
            tokens?: {
              input?: number
              output?: number
              reasoning?: number
              cache?: { read?: number; write?: number }
            }
          }
        ).tokens
        if (!tokens) continue
        total +=
          Number(tokens.input ?? 0) +
          Number(tokens.output ?? 0) +
          Number(tokens.reasoning ?? 0) +
          CACHE_READ_WEIGHT * Number(tokens.cache?.read ?? 0) +
          CACHE_WRITE_WEIGHT * Number(tokens.cache?.write ?? 0)
      }
      return total
    }

    /** The policy for one tier, with the shared floor folded in. */
    function budgetSpec(tier: string): BudgetSpec {
      const spec = options.budget?.tiers?.[tier] ?? {}
      return { floor: options.budget?.floor ?? 0, ...spec }
    }

    /** Read a ledger and check the next charge fits. */
    async function reserve(sessionID: string, kind: string, tier: string, cost: number, limit: number) {
      const ledgerSession = await rootSession(sessionID)
      const ledgerKey = `${kind}/${ledgerSession}`
      const ledger = ((await ctx.storage.get(ledgerKey)) ?? {}) as Record<string, number>
      const spent = Number(ledger[tier] ?? 0)
      const fits = !Number.isFinite(limit) || spent + cost <= limit
      return { ledgerKey, ledger, spent, fits }
    }

    async function charge(ledgerKey: string, tier: string, delta: number): Promise<number> {
      return serialise(async () => {
        const fresh = ((await ctx.storage.get(ledgerKey)) ?? {}) as Record<string, number>
        const next = Number(fresh[tier] ?? 0) + delta
        await ctx.storage.set(ledgerKey, { ...fresh, [tier]: next })
        return next
      })
    }

    /**
     * How long a model stays out after a rate limit, mirroring the exponential
     * backoff the runner already uses for a failed request, but per model and
     * across requests. One strike is a minute, then two, four, eight, and it
     * stops doubling at ten. The wait never leaves the minutes: free tiers have
     * strict limits and a 429 says "not now", not "not today", so a flapping free
     * model must not hand the tier to a paid model for the rest of the day. A
     * success clears the strikes, so a provider that recovers is used again
     * straight away.
     */
    const COOLDOWN_BASE_MS = 60_000
    const COOLDOWN_MAX_MS = 600_000
    const COOLDOWN_FORGET_MS = 3_600_000
    /** How far above the base price a cheap tier may reach for its paid tail. */
    const PAID_TAIL_RATIO = 2

    type Cooldown = { strikes: number; until: number; at: number }

    /**
     * The remembered strikes, including those whose window has ended. A model
     * that is cooling is not retried, so the next refusal always arrives after
     * its window and looked like a first strike, which is why the wait never
     * grew past a minute. A record is forgotten an hour after its last strike.
     */
    async function cooldowns(): Promise<Record<string, Cooldown>> {
      const raw = ((await ctx.storage.get("cooldown").catch(() => undefined)) ?? {}) as Record<string, Cooldown>
      const now = Date.now()
      const live: Record<string, Cooldown> = {}
      for (const [key, value] of Object.entries(raw)) {
        const until = Number(value?.until ?? 0)
        const at = Number(value?.at ?? until)
        // A window longer than the forget period is kept until it ends, so a
        // gated model stays out for its hours instead of being pruned early.
        if (until <= now && now - at > COOLDOWN_FORGET_MS) continue
        live[key] = { strikes: Number(value?.strikes ?? 1), until, at }
      }
      return live
    }

    /**
     * Cooldown writes are a read-modify-write against one storage document.
     * Two sessions failing at the same moment used to overwrite each other's
     * key, losing the refusal that was being recorded, so the writes queue.
     * Reads stay outside the queue: a single set is atomic, so a reader sees
     * either the old document or the new one.
     */
    let coolingWrites: Promise<unknown> = Promise.resolve()
    function serialise<T>(work: () => Promise<T>): Promise<T> {
      const run = coolingWrites.then(work, work)
      coolingWrites = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    }

    /**
     * Put a model out for a doubling wait, longer with every strike in a row.
     * A fixed wait is used for a refusal, which is a state rather than a
     * window, and the key decides whether that state covers one model or the
     * free or paid half of a provider.
     */
    async function strikeOne(key: string, fixedMs?: number) {
      const live = await cooldowns()
      const strikes = Number(live[key]?.strikes ?? 0) + 1
      // A rate limit stays in the minutes however many strikes it racks up. Free
      // tiers limit strictly, so a model that says 429 for the third time today
      // is telling the walk to look elsewhere for now, not to leave the free
      // pool for hours and make the tier pay. A refusal is the state that
      // deserves hours, and it arrives as `fixedMs`.
      const wait = fixedMs ?? Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * 2 ** (strikes - 1))
      const now = Date.now()
      // A window never shortens. A model that refused on a setting and later
      // answers a rate limit is still gated, so a minute must not replace the
      // hours it was already out for.
      const until = Math.max(Number(live[key]?.until ?? 0), now + wait)
      await ctx.storage.set("cooldown", { ...live, [key]: { strikes, until, at: now } })
      const kind = fixedMs === undefined ? "rate limited" : "refused"
      trace.line(`tier-router: ${key} ${kind}, out for ${Math.round((until - now) / 1000)}s (strike ${strikes})`)
    }

    /**
     * Write a failure's keys as one document, so a resolver in another session
     * cannot read the model key while the provider key that came with it is
     * still missing.
     */
    async function strikeAll(keys: string[], fixedMs?: number) {
      return serialise(async () => {
        for (const key of keys) await strikeOne(key, fixedMs)
      })
    }

    /** A reply clears the record, so a recovered model is tried at once. */
    async function forgive(key: string) {
      return serialise(async () => {
        const live = await cooldowns()
        if (!live[key]) return
        delete live[key]
        await ctx.storage.set("cooldown", live)
      })
    }

    /**
     * Which providers a subscription already covers, read from the connection
     * rather than configured. OAuth is a plan the owner already pays for, a key
     * is per token, and a credit wallet is prepaid so it stays paid. A provider
     * whose connection cannot be read stays paid, which is the safe direction: a
     * wasted attempt rather than a surprise bill.
     */
    async function coverage() {
      const integrations = new Map<string, string | undefined>()
      try {
        const result = (await ctx.provider.list()) as unknown as {
          data?: Array<{ id?: string; integrationID?: string }>
        }
        for (const provider of result.data ?? []) {
          if (provider.id) integrations.set(provider.id, provider.integrationID)
        }
      } catch {
        // The catalogue is still useful without the provider list.
      }
      const covered = new Map<string, boolean>()
      for (const [providerID, integrationID] of integrations) {
        if (!integrationID) {
          covered.set(providerID, false)
          continue
        }
        try {
          const connection = await ctx.integration?.connection?.active(integrationID)
          covered.set(providerID, connectionCovers(providerID, connection))
        } catch {
          covered.set(providerID, false)
        }
      }
      return { covered, integrations }
    }

    async function catalogue(): Promise<Candidate[]> {
      const { data } = await ctx.model.list()
      const { covered, integrations } = await coverage()
      const list: Candidate[] = []
      for (const model of data) {
        if (model.enabled === false) continue
        const context = Number(model.limit?.context ?? 0)
        const declared = applyPricing(blendedPrice(model.cost), options.pricing, modelKey(model), model.id)
        // A local model is compute-bound, not free. Give it a stand-in price and
        // rank so the same bands work without the user editing the tiers.
        const local = isLocalProvider(model.providerID)
        const mode = settings.mode
        if (mode === "cloud" && local) continue
        if (mode === "local" && !local) continue
        const catalogPrice = declared === 0 && local ? inferLocalPrice(model.id, context) : declared
        const noBilling = options.freeProviders?.includes(model.providerID) ?? false
        let price = noBilling ? 0 : catalogPrice
        // Free is also determined by the per-model detector and an explicit
        // list, so a model may be free even with a positive catalog price.
        const listedFree = options.freeModels?.[model.providerID]?.includes(model.id) ?? false
        const freeDetected = detectFree({ id: model.id, price: catalogPrice }, noBilling)
        if (listedFree || freeDetected.free) price = 0
        const klass: "free" | "included" | "paid" =
          price === 0 ? "free" : covered.get(model.providerID) ? "included" : "paid"
        const accountID = integrations.get(model.providerID)
        list.push({
          ref: { providerID: model.providerID, id: model.id },
          id: model.id,
          providerID: model.providerID,
          price,
          class: klass,
          ...(accountID !== undefined ? { accountID } : {}),
          tools: model.capabilities?.tools !== false,
          context,
          released: Number(model.time?.released ?? 0),
          ...(local ? { derivedRank: inferLocalRank(model.id, context) } : {}),
          // A preference only tilts ties; it never overrides the mode filter.
          ...(mode === "hybrid" && settings.prefer === "local" && local ? { bias: 0.7 } : {}),
          ...(mode === "hybrid" && settings.prefer === "cloud" && !local ? { bias: 0.7 } : {}),
          ...(mode === "hybrid" && settings.prefer === "cloud" && local ? { bias: 1.4 } : {}),
          ...(mode === "hybrid" && settings.prefer === "local" && !local ? { bias: 1.4 } : {}),
        })
      }
      return list
    }

    /**
     * The price that decides which half of a provider a cooldown covers. The
     * catalog is the authority; when it is empty the pricing table still says
     * whether the model is declared free, and anything else counts as paid.
     * Unknown is paid on purpose: it only widens the model cooldown, never the
     * provider one.
     */
    function priceFor(model: { providerID: string; id: string }): number {
      const found = poolCache.find((candidate) => modelKey(candidate.ref) === modelKey(model))
      if (found) return found.price
      return applyPricing(1, options.pricing, modelKey(model), model.id)
    }

    function accountFor(model: { providerID: string; id: string }): string | undefined {
      return poolCache.find((candidate) => modelKey(candidate.ref) === modelKey(model))?.accountID
    }

    /** Keep pay-per-token candidates out unless enabled globally or for this tier. */
    function routablePool(models: readonly Candidate[], tier?: TierSpec): Candidate[] {
      const allowPaid = tier?.allowPaidFallback ?? options.allowPaidFallback ?? false
      if (allowPaid) return [...models]
      return models.filter(
        (model) => model.class === "free" || model.class === "included" || (!model.class && model.price === 0),
      )
    }

    /** Try each candidate in order, the way a fallback list works. */
    async function ask(
      tierName: string,
      prompt: string,
      anchorKey: string | undefined,
      kind?: string,
      budgetMs: number = timeoutMs,
    ) {
      const spec = tiers[tierName] ?? {}
      const rawPool = routablePool(await catalogue(), spec)
      const allowedPool: Candidate[] = []
      for (const model of rawPool) {
        if (await freeHeadroom(model)) allowedPool.push(model)
      }
      const pool = allowedPool.length > 0 ? allowedPool : rawPool
      // A kind-specific table wins over the general one, so a model that is
      // strong at code but average overall can still lead a code consult.
      const table = kind && rankings.byKind[kind] ? { ...rankings.rank, ...rankings.byKind[kind] } : rankings.rank
      // The language dimension only bites when rankings.json has measurements
      // for it; `languageFor` reads the kind first, then the brief.
      const fit = { language: languageFor(kind, prompt, rankings.languages), languages: rankings.languages }
      // A cooling model answers with the same 429 it gave last time, so it goes
      // to the back of the walk. The list is reordered, never shortened: when
      // every model is cooling, the soonest to recover is still the best try,
      // and a paid model in the band is reached before a free one that is out.
      const live = await cooldowns()
      const now = Date.now()
      const priceOf = new Map(pool.map((model) => [modelKey(model), model.price]))
      const accountOf = new Map(pool.map((model) => [modelKey(model), model.accountID]))
      const priceAt = (candidate: Resolved) => priceOf.get(modelKey(candidate.ref)) ?? priceFor(candidate.ref)
      const accountAt = (candidate: Resolved) => accountOf.get(modelKey(candidate.ref)) ?? accountFor(candidate.ref)
      const coldOf = (candidate: Resolved) =>
        isCooling(live, candidate.ref, priceAt(candidate), now, accountAt(candidate))
      // The root provider's cheapest paid model is the floor of the walk, even
      // when the band does not reach it: a consult must not end empty while the
      // session it serves is still being answered.
      const picked = spec.pick ? effectivePick(spec.pick, kind) : undefined
      const candidates: Resolved[] = withPaidTail(
        resolveCandidates(spec, pool, anchorKey, table, kind, fit),
        { ...spec, ...(picked ? { pick: picked } : {}) },
        pool,
        anchorKey?.split("/")[0],
        (model) => !isCooling(live, model.ref, model.price, now, model.accountID),
      )
      if (candidates.length === 0) throw new Error(`tier "${tierName}" resolved no models`)
      trace.line(
        `tier-router: ${tierName}${kind ? `/${kind}` : ""} for base ${anchorKey ?? "unknown"} -> ` +
          candidates.map((candidate) => candidate.note).join(" | "),
      )
      const available = new Set(pool.map((model) => modelKey(model)))
      const warm = candidates.filter((candidate) => !coldOf(candidate))
      const cold = candidates.filter(coldOf)
      const walk = warm.length > 0 ? [...warm, ...cold] : cold
      const failures: string[] = []
      // The budget covers the whole walk, but each candidate gets a share of
      // what is left rather than the whole deadline. A slow second candidate
      // used to spend the lot and leave the last one "not tried"; a short list
      // now always reaches its tail.
      const deadline = Date.now() + budgetMs
      for (const [index, candidate] of walk.entries()) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          failures.push(`${modelKey(candidate.ref)}: not tried, the call budget ran out`)
          break
        }
        if (!available.has(modelKey(candidate.ref))) {
          failures.push(`${modelKey(candidate.ref)}: not available`)
          continue
        }
        const slice = sliceBudget(remaining, walk.length - index)
        try {
          const candidateModel = rawPool.find((model) => modelKey(model.ref) === modelKey(candidate.ref))
          if (candidateModel) await spendFree(candidateModel)
          const result = await withTimeout(
            ctx.experimental.generate.text({ model: candidate.ref, prompt }),
            slice,
            `${modelKey(candidate.ref)} reply`,
          )
          const text = (result?.text ?? "").trim()
          if (!text) {
            failures.push(`${modelKey(candidate.ref)}: empty reply`)
            continue
          }
          // A reply proves both the model and its provider half are usable, so
          // a cooldown that was too broad is cleared rather than left to expire.
          await forgive(modelKey(candidate.ref))
          await forgive(providerKey(candidate.ref.providerID, priceAt(candidate), accountAt(candidate)))
          // Name the shift only when the walk had to skip a higher-ranked
          // cooling model, not when a lower-ranked one was cooling or when the
          // winning candidate itself came from the cold tail.
          const winnerIndex = candidates.indexOf(candidate)
          const skippedCold = cold.filter((item) => {
            const idx = candidates.indexOf(item)
            return idx !== -1 && idx < winnerIndex
          })
          const lead =
            skippedCold.length > 0
              ? `[tier-router: ${skippedCold.map((item) => modelKey(item.ref)).join(", ")} cooling, ` +
                `served by ${modelKey(candidate.ref)}]\n`
              : ""
          return { text: lead + text, model: modelKey(candidate.ref), note: candidate.note }
        } catch (error) {
          const key = modelKey(candidate.ref)
          // The same classifier as the retry hook: a refusal is not a rate
          // limit, and a refusal is recorded even when this was the only
          // candidate or the budget ends the walk.
          const refusal: Refusal = classifyProviderError(error)
          await strikeAll(
            cooldownKeys(refusal, candidate.ref, priceAt(candidate), accountAt(candidate)),
            cooldownFor(refusal, priceAt(candidate) <= 0),
          )
          if (refusal.kind !== "none") {
            trace.line(`tier-router: ask ${tierName} ${key} ${refusal.kind}: ${refusal.reason}`)
          }
          failures.push(`${key}: ${(error as Error)?.message ?? String(error)}`)
        }
      }
      const coolingNote =
        cold.length > 0
          ? `\nCooling: ${cold.map((item) => modelKey(item.ref)).join(", ")}.` +
            " They recover on their own, so ask again rather than answering the question yourself."
          : ""
      throw new Error(`every model in tier "${tierName}" failed.\n${failures.join("\n")}${coolingNote}`)
    }

    async function callerOf(context: { agent: string; sessionID: string }) {
      const agent = await ctx.agent
        .get({ agentID: context.agent })
        .then((result) => result.data)
        .catch(() => undefined)
      const session = await ctx.session.get({ sessionID: context.sessionID }).catch(() => undefined)
      const root = await rootSession(context.sessionID)
      const rootInfo =
        root === context.sessionID ? session : await ctx.session.get({ sessionID: root }).catch(() => undefined)
      // The base model is the user's own choice for the tree, so it sets the ratio.
      const base = rootInfo?.model ?? session?.model ?? agent?.model ?? undefined
      const id = agent?.id ?? context.agent
      const declared = agentTiers[id]
      const tier = declared && tiers[declared] ? declared : tierOf(agent?.model ?? undefined)
      return { agent: id, tier, base: base ? modelKey(base) : undefined }
    }

    const shares = order
      .map((tier) => {
        const spec = options.budget?.tiers?.[tier] ?? {}
        const share = spec.share === undefined ? "no share" : `${Math.round(spec.share * 100)}%`
        const cap = spec.hardCap === undefined ? "" : `, cap ${Math.round(spec.hardCap)}`
        return `${tier} ${share}${cap}`
      })
      .join("; ")
    const shared =
      `Tiers, low to high: ${order.join(", ")}. ` +
      `Budgets are shares of the session's measured tokens (${shares}), shared by the whole session tree, ` +
      "so a worker and its conductor draw from the same allowance."

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "consult",
        description:
          "Ask a blank-slate model at the same tier or a higher one for a decision. " +
          `${shared} Omit tier to reach one tier above your own; "same" is a clean copy of your own. ` +
          "Use it when genuinely stuck: a decision that is expensive to reverse, the same error twice, " +
          "or a check before calling risky work done. Never for a fact a worker can look up. " +
          "It shares only what you write in the brief, never the conversation. " +
          "Each tier may spend a share of the session's measured tokens, with a hard cap above it, " +
          "and a reason lifts the share but never the cap.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            brief: {
              type: "string",
              description:
                "Everything the consultant needs, in your own words: the task, what you tried, " +
                "the evidence, and the constraint that matters. No secrets, credentials or hostnames.",
            },
            question: { type: "string", description: "The single decision you want answered." },
            kind: {
              type: "string",
              description:
                `What kind of work this is, so the tier can pick a model that fits: ${kinds.join(", ")}. ` +
                "Defaults to general.",
            },
            reason: {
              type: "string",
              description:
                "One line saying why this call must exceed the tier's share of the session, " +
                "for example the same failure twice or a decision that is expensive to reverse. " +
                "It can never exceed the hard cap.",
            },
            tier: {
              type: "string",
              description: `"same", or one of: ${order.join(", ")}. Omit to reach one tier above yours.`,
            },
          },
          required: ["brief", "question"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const args = input as { brief: string; question: string; tier?: string; kind?: string; reason?: string }
          const brief = String(args.brief ?? "").trim()
          const question = String(args.question ?? "").trim()
          if (!brief || !question) throw new Error("consult needs both a brief and a question")

          const caller = await callerOf(context)
          const target = resolveTier((args.tier ?? "").trim().toLowerCase(), caller.tier)
          const policy = budgetSpec(target)
          const prompt = [
            tiers[target]?.brief ?? DEFAULT_BRIEF,
            `You are the "${tiers[target]?.label ?? target}" consultant.`,
            "## Caller's brief",
            brief.slice(0, maxChars),
            "## Question",
            question,
            CONSULT_FORMAT,
            policy.maxReplyTokens === undefined
              ? ""
              : `Keep the whole answer under ${policy.maxReplyTokens} tokens.`,

          ].join("\n\n")

          const reserved = estimateTokens(prompt) + 400
          const slot = await reserve(context.sessionID, "consult", target, reserved, Number.POSITIVE_INFINITY)
          const sessionTokens = await measuredTokens(context.sessionID)
          const usesKey = `uses/${await rootSession(context.sessionID)}`
          const uses = ((await ctx.storage.get(usesKey)) ?? {}) as Record<string, number>
          const used = Number(uses[target] ?? 0)
          if (policy.maxUses !== undefined && used >= policy.maxUses) {
            throw new Error(
              `consult: the "${target}" tier allows ${policy.maxUses} calls per session and they are used. ` +
                "Answer from what you have.",
            )
          }
          const verdict = budgetFor(policy, sessionTokens, slot.spent, reserved, args.reason)
          if (!verdict.allowed) {
            throw new Error(
              `consult: the "${target}" tier may spend ${
                Number.isFinite(verdict.limit) ? Math.round(verdict.limit) : "any"
              } tokens ` +
                `(${verdict.bound}), the session has measured ${sessionTokens} tokens, and ` +
                `${slot.spent} is already spent, so this ${reserved}-token call does not fit. ` +
                "Pass a one-line `reason` to exceed the share up to the hard cap, " +
                "or answer from what you have.",
            )
          }

          const kind = (args.kind ?? "").trim().toLowerCase() || undefined
          const answer = await ask(target, prompt, caller.base, kind)
          const cap = policy.maxReplyTokens
          const reply =
            cap !== undefined && estimateTokens(answer.text) > cap
              ? `${answer.text.slice(0, cap * 4).trimEnd()}\n[capped at ${cap} tokens]`
              : answer.text
          const charged = estimateTokens(prompt, reply)
          const total = await charge(slot.ledgerKey, target, charged)
          const totalUses = await charge(usesKey, target, 1)
          // A bypassed call is spending against the hard cap, so show that
          // ceiling rather than the share it just crossed.
          const ceiling =
            verdict.bypassed && typeof policy.hardCap === "number" ? policy.hardCap : verdict.limit
          // Never put a non-finite number in the result: the harness drops it.
          const shown = Number.isFinite(ceiling)
            ? `${total}/${Math.round(ceiling)}${verdict.bypassed ? " bypassed" : ""}`
            : `${total}`
          return {
            content: `[${target} · ${answer.model} · ${shown} tokens]\n\n${reply}`,
            metadata: {
              tier: target,
              model: answer.model,
              picked: answer.note,
              callerTier: caller.tier ?? "unknown",
              base: caller.base ?? "unknown",
              tokens: charged,
              budget: Number.isFinite(ceiling) ? Math.round(ceiling) : null,
              budgetBound: verdict.bound,
              bypassed: verdict.bypassed,
              uses: `${totalUses}${policy.maxUses === undefined ? "" : `/${policy.maxUses}`}`,
            },
          }
        },
      })

      editor.add({
        name: "handoff",
        description:
          "Finish by handing a report back, with a quick skim by the tier above before the parent sees it. " +
          `${shared} The skim has its own allowance and is short, so use this for every report you return. ` +
          "It returns the skim verdict followed by your report, so you can fix a PROBLEM before you stop.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            task: {
              type: "string",
              description: "What was asked of you, in one or two lines. The skim checks the report against this.",
            },
            report: {
              type: "string",
              description: "Your finished report, in the shape your agent instructions ask for.",
            },
            kind: {
              type: "string",
              description: `What kind of work the report covers, so the skimmer fits: ${kinds.join(", ")}.`,
            },
            tier: {
              type: "string",
              description: `Who skims it. Defaults to one tier above yours. One of: ${order.join(", ")}.`,
            },
          },
          required: ["task", "report"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const args = input as { task: string; report: string; tier?: string; kind?: string }
          const task = String(args.task ?? "").trim()
          const report = String(args.report ?? "").trim().slice(0, maxChars)
          if (!task || !report) throw new Error("handoff needs both the task and the report")

          // A top-level session has no parent to hand to, so a skim would spend
          // the advisor tier to tell the user something they already have.
          const own = await ctx.session.get({ sessionID: context.sessionID }).catch(() => undefined)
          if (own && !own.parentID) {
            return {
              content: `[no skim · this is the top-level session]\n\n${report}`,
              metadata: { skim: "top-level" },
            }
          }

          // Persist before any model call, so an interrupted skim still leaves
          // the report on disk.
          let saved: string | undefined
          try {
            const dir = join(tmpdir(), "opencode-handoff")
            mkdirSync(dir, { recursive: true })
            saved = join(dir, `${context.sessionID}.md`)
            writeFileSync(saved, `# ${task}\n\n${report}\n`)
          } catch {
            saved = undefined
          }

          const caller = await callerOf(context)
          const target = resolveTier((args.tier ?? "").trim().toLowerCase(), caller.tier)
          const kind = (args.kind ?? "").trim().toLowerCase() || "general"
          const gate = confidence(report)
          let escalated: { tier: string; text: string; model: string } | undefined
          if (
            (options.cascade?.enabled ?? true) &&
            gate.score < (options.cascade?.minScore ?? 0.5) &&
            gate.missing.length > 0
          ) {
            const up = resolveTier("", caller.tier)
            const escalation =
              `A cheaper tier handed this back and it failed a check: ${gate.missing.join(", ")}.\n\n` +
              `## Task\n${task.slice(0, 1200)}\n\n## Its report\n${report.slice(0, 2500)}\n\n` +
              "Answer the task yourself, briefly, and name what the cheap report got wrong."
            const reserved = estimateTokens(escalation) + 300
            const slot = await reserve(context.sessionID, "consult", up, reserved, Number.POSITIVE_INFINITY)
            const allowed = budgetFor(budgetSpec(up), await measuredTokens(context.sessionID), slot.spent, reserved)
            if (allowed.allowed) {
              try {
                const answer = await ask(up, escalation, caller.base, kind === "general" ? undefined : kind)
                escalated = { tier: up, text: answer.text, model: answer.model }
                await charge(slot.ledgerKey, up, estimateTokens(escalation, answer.text))
              } catch {
                escalated = undefined
              }
            }
          }

          const deliverTo = options.handoff?.deliver ?? "parent"
          const deliverLimit = options.handoff?.maxChars ?? 8000

          /** Post the report into the parent session, so the child cannot drop it. */
          async function deliver(note: string) {
            if (deliverTo !== "parent" || !own?.parentID) return false
            const body =
              report.length <= deliverLimit
                ? report
                : `${report.slice(0, deliverLimit)}\n\n[truncated at ${deliverLimit} chars, full report: ${saved ?? "not saved"}]`
            const text = [
              `[handoff · ${caller.agent} · ${note}]`,
              `Task: ${task.slice(0, 400)}`,
              "",
              body,
              escalated
                ? `\n[escalated · ${escalated.tier} · ${escalated.model}]\n${escalated.text.slice(0, 3000)}`
                : "",
              saved ? `\nSaved: ${saved}` : "",
            ].join("\n")
            try {
              await ctx.session.synthetic({ sessionID: own.parentID, text })
              return true
            } catch {
              return false
            }
          }
          const body =
            report.length <= 3000
              ? report
              : `${report.slice(0, 2000)}\n\n[... ${report.length - 3000} chars omitted ...]\n\n${report.slice(-1000)}`
          const prompt = [
            SKIM_BRIEF,
            `## Task given to the ${caller.tier ?? caller.agent} tier (kind: ${kind})`,
            task.slice(0, 1500),
            "## Report it is handing back",
            body,
          ].join("\n\n")

          const escalatedBlock = escalated
            ? `\n\n[escalated · ${escalated.tier} · ${escalated.model}]\n${escalated.text.slice(0, 3000)}`
            : ""
          const mode = skim.mode ?? "risky"
          const skimmable =
            mode === "always" ||
            (mode === "risky" &&
              (skim.kinds ?? ["code", "code-go", "review", "write"]).includes(kind) &&
              report.length >= (skim.minChars ?? 200))
          if (!skimmable) {
            const sent = await deliver(`no skim · ${kind}`)
            return {
              content: sent
                ? `[delivered to your parent · no skim · ${kind}]\n\nYour report reached the parent session; you can end with one line.`
                : `[no skim · ${target} · ${kind} report is ${report.length} chars]\n\n${report}${escalatedBlock}`,
              metadata: { tier: target, skim: "not-needed", mode, delivered: sent },
            }
          }

          const reserved = estimateTokens(prompt) + 200
          const slot = await reserve(context.sessionID, "skim", target, reserved, Number.POSITIVE_INFINITY)
          const skimUsesKey = `uses-skim/${await rootSession(context.sessionID)}`
          const skimUses = ((await ctx.storage.get(skimUsesKey)) ?? {}) as Record<string, number>
          const skimUsed = Number(skimUses[target] ?? 0)
          if (skim.maxUses !== undefined && skimUsed >= skim.maxUses) {
            const sent = await deliver("skim skipped · maxUses spent")
            return {
              content: sent
                ? `[delivered to your parent · skim skipped]\n\nYour report reached the parent session; you can end with one line.`
                : `[skim skipped · ${target} allowed ${skim.maxUses} skims]\n\n${report}${escalatedBlock}`,
              metadata: { tier: target, skim: "skipped", uses: `${skimUsed}/${skim.maxUses}`, delivered: sent },
            }
          }
          const sessionTokens = await measuredTokens(context.sessionID)
          const verdictBudget = budgetFor(
            { floor: options.budget?.floor ?? 0, ...skim },
            sessionTokens,
            slot.spent,
            reserved,
          )
          if (!verdictBudget.allowed) {
            const sent = await deliver("skim skipped · allowance spent")
            return {
              content: sent
                ? `[delivered to your parent · skim skipped]\n\nYour report reached the parent session; you can end with one line.`
                : `[skim skipped · ${target} allowance ${Math.round(verdictBudget.limit)} spent]\n\n${report}${escalatedBlock}`,
              metadata: { tier: target, skim: "skipped", budget: Math.round(verdictBudget.limit), delivered: sent },
            }
          }

          let verdict: string
          let model: string
          try {
            const answer = await ask(
              target,
              prompt,
              caller.base,
              kind === "general" ? undefined : kind,
              Math.min(timeoutMs, 40_000),
            )
            const skimCap = skim.maxReplyTokens
            verdict =
              skimCap !== undefined && estimateTokens(answer.text) > skimCap
                ? `${answer.text.slice(0, skimCap * 4).trimEnd()}\n[capped at ${skimCap} tokens]`
                : answer.text
            model = answer.model
          } catch (error) {
            const reason = (error as Error)?.message ?? String(error)
            const sent = await deliver(`skim failed · ${reason}`)
            return {
              content: sent
                ? `[delivered to your parent · skim failed: ${reason}]\n\nYour report reached the parent session; you can end with one line.`
                : `[skim failed · ${target}]\n\n${report}${escalatedBlock}\n\nskimmer error: ${reason}`,
              metadata: { tier: target, skim: "failed", delivered: sent },
            }
          }

          const charged = estimateTokens(prompt, verdict)
          await charge(slot.ledgerKey, target, charged)
          const totalSkimUses = await charge(skimUsesKey, target, 1)
          const clean = verdict.trim().toUpperCase().startsWith("OK")
          const sent = await deliver(`skim by ${target} · ${model} · ${clean ? "ok" : "problem"}\n${verdict.slice(0, 600)}`)
          return {
            content: sent
              ? `[delivered to your parent · skim by ${target} · ${clean ? "ok" : "problem"}]\n${verdict.slice(0, 600)}\n\n` +
                "Your report reached the parent session; end with one line."
              : `[skim by ${target} · ${model}]\n${verdict}\n\n---\n\n${report}${escalatedBlock}`,
            metadata: {
              tier: target,
              model,
              callerTier: caller.tier ?? null,
              skim: clean ? "ok" : "problem",
              delivered: sent,
              tokens: charged,
              budget: Math.round(verdictBudget.limit),
              uses: `${totalSkimUses}${skim.maxUses === undefined ? "" : `/${skim.maxUses}`}`,
            },
          }
        },
      })
    })

    // Per-request reminder. Instructions are read once and compete with the
    // model's own plan; a line in the system prompt arrives at the moment the
    // decision is made. It stops as soon as the session spawns a child, so a
    // session that delegates pays for it at most once.
    //
    // The gate is parentage, not permission. A session with no parent is the
    // one the owner is talking to, and that is the only session this reminder
    // is for. A child already is the delegation: asking it to spawn again is
    // asking it to nest, and a worker stopped at its own step budget is a
    // worker that never finishes. The permission test this replaced was
    // silently inert, because the host puts a blanket `*: *: allow` ahead of
    // every agent's own rules, so it could not tell a conductor from a worker.
    /** Whether a session has a parent, for the delegation gate only. */
    const children = new Map<string, boolean>()
    async function isDelegationChild(sessionID: string): Promise<boolean> {
      const known = children.get(sessionID)
      if (known !== undefined) return known
      const info = await ctx.session.get({ sessionID }).catch(() => undefined)
      // A failed lookup must not turn a child into a conductor, and this hook
      // runs on every tool call, so that answer is not cached.
      if (!info) return true
      const result = Boolean(info.parentID)
      if (children.size > 1000) children.clear()
      children.set(sessionID, result)
      if (!result) trace.line(`tier-router: delegation gate on for root session ${sessionID}`)
      return result
    }
    /** Tool executions per session since the last subagent spawn. */
    const calls = new Map<string, number>()
    const reminding = new Set<string>()
    // A value saved from the desktop panel wins over the config file, so the
    // setting survives a restart without editing JSON.
    const saved = ((await ctx.storage.get("settings").catch(() => undefined)) ?? {}) as {
      mode?: string
      prefer?: string
    }
    const settings = {
      mode: (saved.mode ?? options.mode ?? "hybrid") as "hybrid" | "cloud" | "local",
      prefer: (saved.prefer ?? options.prefer ?? "value") as "value" | "local" | "cloud",
    }
    try {
      // The JSON Schema literal is portable at runtime; the promise helper types
      // it as a local ValueSchema, hence the cast.
      await ctx.rpc.register(Settings as never, {
        get: async () => ({ ...settings }),
        set: async (input) => {
          const patch = input as { mode?: string; prefer?: string }
          if (patch.mode === "hybrid" || patch.mode === "cloud" || patch.mode === "local") settings.mode = patch.mode
          if (patch.prefer === "value" || patch.prefer === "local" || patch.prefer === "cloud") {
            settings.prefer = patch.prefer
          }
          await ctx.storage.set("settings", { ...settings })
          poolAt = 0
          return { ...settings }
        },
      })
    } catch (error) {
      trace.line(`tier-router: settings rpc unavailable: ${(error as Error)?.message ?? error}`)
    }

    // A session that delegates once and then drifts back to doing the reading
    // itself needs the reminder again, so the interval is measured from the
    // last spawn instead of from the session start, and there is no budget.
    //
    // A number is taken literally, so 0 turns the reminder off rather than
    // silently becoming 5, which is what a person writing 0 means by it.
    const nudgeEvery =
      options.nudge === false
        ? 0
        : typeof options.nudge === "number"
          ? Math.max(0, options.nudge)
          : 5
    // The third tier is a hard block, not another sentence the model can ignore.
    // Two reminder levels (nudge, 2 x nudge) did not stop a session that had its
    // own plan: it simply kept working inline. So at 3 x nudge (15 by default)
    // execute.before denies further tool calls until the session spawns a
    // subagent or explains why it cannot. An explicit number wins; false / 0 keeps
    // only the soft reminders; turning the reminders off turns the block off too.
    const denyEvery =
      options.deny === false || options.deny === 0
        ? 0
        : typeof options.deny === "number"
          ? Math.max(0, options.deny)
          : nudgeEvery > 0
            ? nudgeEvery * 3
            : 0
    trace.line(
      denyEvery > 0
        ? `tier-router: delegation block on at ${denyEvery} tool calls (remind ${nudgeEvery}, stern ${nudgeEvery * 2})`
        : "tier-router: delegation block off (soft reminders only)",
    )

    // The block asks one question of a call: would it pull more text into the
    // conductor's context? The default list is the tools that do, plus
    // `execute`, because Code Mode can reach the rest of them through the
    // catalog. Work that costs no context is left alone, and so is any tool
    // this plugin has never heard of: a gate that breaks an unknown tool is
    // worse than a gate that misses one.
    const INLINE_TOOLS = [
      "read",
      "shell",
      "grep",
      "glob",
      "list",
      "ls",
      "webfetch",
      "websearch",
      "execute",
    ]
    const inlineTools =
      options.inline === false
        ? new Set<string>()
        : Array.isArray(options.inline)
          ? new Set(options.inline.map(String))
          : new Set(INLINE_TOOLS)
    // A block with nothing to deny is a reminder, so it must not register the
    // justification tool or claim to be active in the system prompt.
    const denyActive = denyEvery > 0 && inlineTools.size > 0
    if (denyEvery > 0 && !denyActive) {
      trace.line("tier-router: delegation block inert, no inline tools to deny: soft reminders only")
    }

    if (denyActive) {
      // "Explain why" has to be a tool: this plugin version has no chat.message
      // hook, so the only way a blocked model can lift the block without spawning
      // is to call a tool whose name is exempted in execute.before below.
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "explain_no_subagent",
          description:
            "Lift a delegation block by explaining why a step cannot be delegated. " +
            "Call this only when tool calls are being DENIED because you have worked " +
            "inline too long without spawning a subagent, and you genuinely cannot " +
            "delegate (one trivial step, or you are about to answer the user). " +
            "State the reason in one line; the block lifts and the counter resets.",
          options: { codemode: false },
          input: {
            type: "object",
            properties: {
              reason: { type: "string", description: "One line: why this step cannot be delegated to a subagent." },
            },
            required: ["reason"],
            additionalProperties: false,
          },
          execute: async (input, context) => {
            const reason = String((input as { reason?: string }).reason ?? "").trim()
            if (!reason) throw new Error("explain_no_subagent needs a one-line reason")
            const session = String(context.sessionID)
            calls.set(session, 0)
            reminding.delete(session)
            trace.line(`tier-router: delegation block lifted by explanation for ${session}: ${reason.slice(0, 200)}`)
            return {
              content:
                `Delegation block lifted. Reason recorded: ${reason}. ` +
                "You may continue; spawn a subagent for any further substantial reading.",
              metadata: { reason },
            }
          },
        })
      })
    }

    if (nudgeEvery > 0 || denyEvery > 0) {
      try {
        await ctx.tool.hook("execute.before", async (event) => {
          const session = String(event.sessionID)
          // Count the work, not the turns. A request counter cannot see past the
          // first call of a long turn, which is exactly the drift this is meant
          // to catch: twenty reads in one turn looked like one request.
          // A spawn is delegation, so it clears the count and any block.
          if (event.tool === "subagent") {
            calls.set(session, 0)
            reminding.delete(session)
            return
          }
          // The justification tool is the other escape hatch: never count it and
          // never block it; its execute resets the counter.
          if (event.tool === "explain_no_subagent") return
          // Only the session the owner is talking to is counted. A child is
          // already the delegation; its own agent step budget is what limits
          // it, and the plugin must not spend that budget on nesting.
          if (await isDelegationChild(session)) return
          // Count the calls the gate polices, not every call. An edit, a write,
          // a handoff or the answer costs no context, so letting it move the
          // counter would march a session into a block that its own unrelated
          // work earned, which is how the first version denied commits.
          const tool = String(event.tool)
          const bare = tool.slice(tool.lastIndexOf(".") + 1)
          if (!inlineTools.has(bare)) return
          if (calls.size > 1000) calls.clear()
          const since = (calls.get(session) ?? 0) + 1
          calls.set(session, since)
          // Hard enforcement. A rejected execute.before becomes a Tool.Error for
          // the model (only execute.before may reject a call), so throwing here
          // denies this tool call. Only the two escape hatches above lift it.
          if (denyActive && since >= denyEvery) {
            throw new Error(
              `Delegation block: ${since} inline tool calls since the last spawn and no subagent. ` +
                `This "${tool}" call is DENIED because it would pull more text into your context. ` +
                "You must either (1) spawn a subagent (swarm-worker / swarm-peer / swarm-worker-code) " +
                "for the remaining reading, or (2) call explain_no_subagent with a one-line reason why " +
                "this step cannot be delegated. Edits, writes, commands whose output you already have, " +
                "a handoff and your answer are NOT denied. The block lifts as soon as you spawn or " +
                "explain; it does not time out.",
            )
          }
        })
      } catch (error) {
        trace.line(`tier-router: tool hook unavailable, no nudge or block: ${(error as Error)?.message ?? error}`)
      }
    }

    if (nudgeEvery > 0) {
      try {
        await ctx.session.hook("context", async (event) => {
          try {
            const session = String(event.sessionID)
            const agent = String(event.agent)
            // A child is never reminded to delegate. The gate line is written
            // once per root session by isDelegationChild, so the log says why
            // a reminder did or did not appear.
            if (await isDelegationChild(session)) return
            const since = calls.get(session) ?? 0
            if (since < nudgeEvery) {
              reminding.delete(session)
              return
            }
            // Level 1 suggests, level 2 stops pretending the session will
            // delegate on its own, level 3 warns that the next tool call is
            // actually blocked until it delegates or explains.
            const blocked = denyActive && since >= denyEvery
            const escalated = since >= nudgeEvery * 2
            event.system.push({
              type: "text",
              text: blocked
                ? `Delegation block ACTIVE: ${since} inline tool calls since the last spawn. ` +
                  `Further reading is DENIED (${[...inlineTools].join(", ")}); edits, writes, ` +
                  "a handoff and your answer still work. Spawn a subagent now, or call " +
                  "explain_no_subagent with a one-line reason. Do one of them before the next read."
                : escalated
                  ? `Delegation reminder: ${since} inline tool calls since the last spawn. Stop reading inline. ` +
                    "Spawn a swarm-worker now for the remaining reading, or a swarm-peer when the judgement matters."
                  : `Delegation reminder: ${since} inline tool calls since the last spawn. If this task needs more ` +
                    "than one file read or shell call, spawn a swarm-worker for that reading now. Workers run on a free model.",
            })
            if (!reminding.has(session)) {
              reminding.add(session)
              trace.line(
                `tier-router: ${blocked ? "delegation block" : "delegation reminder"} on for ${agent} after ${since} tool calls without a spawn`,
              )
            }
          } catch {
            // A reminder must never break a request.
          }
        })
      } catch (error) {
        trace.line(`tier-router: session hook unavailable, no nudge: ${(error as Error)?.message ?? error}`)
      }
    }

    // A subagent takes its model from its tier on every request instead of
    // carrying a fixed one in its own file, so a model that answers with a rate
    // limit is swapped for the next candidate rather than failing the task. The
    // agent the user chose for the session keeps the model they chose, which is
    // why this only serves sessions that have a parent.
    const pinned = new Map<string, string>()
    /**
     * The model each session last resolved for a request. A session record does
     * not carry it, so both the peer band and the tierless fall-through would be
     * inert without this: each one asks what the session that called is running
     * on. Recording happens for the root too, before the child check, because the
     * root is the spawner every first-level child falls through to.
     */
    const resolved = new Map<string, ModelRef>()
    function remember(sessionID: string, model: { providerID: string; id: string }) {
      if (resolved.size > 1000) resolved.clear()
      resolved.set(sessionID, { providerID: model.providerID, id: model.id })
    }
    /** Per session, the models that have already refused, so none is asked twice. */
    const failed = new Map<string, Set<string>>()
    /** Per session, the anchor its bands were priced against, for a later switch. */
    const anchors = new Map<string, string | undefined>()
    /** Sessions with nothing left both untried and warm. */
    const exhausted = new Set<string>()
    /** Sessions told about the current outage, so a walk of three models is one message. */
    const announced = new Set<string>()
    /** Whether the last resolve had to reach past the free models to a paid one. */
    const paidServed = new Set<string>()
    /** Sessions whose ordered candidate list has been written to the trace. */
    const orderSeen = new Set<string>()
    const parented = new Map<string, boolean>()
    let poolAt = 0
    let poolCache: Candidate[] = []

    /** The model list, shared for a minute so a per-request hook stays cheap. */
    async function pool(): Promise<Candidate[]> {
      const now = Date.now()
      if (poolCache.length > 0 && now - poolAt < 60_000) return poolCache
      const list = await catalogue().catch(() => [])
      if (list.length > 0) {
        poolCache = list
        poolAt = now
      }
      return poolCache
    }

    /** A session with a parent is a subagent. The root one is the user's own. */
    async function isChild(sessionID: string): Promise<boolean> {
      const known = parented.get(sessionID)
      if (known !== undefined) return known
      const info = await ctx.session.get({ sessionID }).catch(() => undefined)
      if (!info) return false
      const child = Boolean(info.parentID)
      if (parented.size > 1000) parented.clear()
      parented.set(sessionID, child)
      return child
    }

    /**
     * Tell the caller that a subagent's model refused, so it does not take the
     * work over itself. One notice per caller per outage: a second refusal
     * inside the same window says nothing new, while a longer window after
     * another strike is worth saying again. The record is stored beside the
     * cooldowns it describes, so a plugin reload does not repeat a notice the
     * caller has already read.
     */
    async function inform(sessionID: string, agent: string, key: string, keys: string[], gaveUp: boolean) {
      try {
        const info = await ctx.session.get({ sessionID }).catch(() => undefined)
        const parent = info?.parentID
        if (!parent) return
        const now = Date.now()
        // Only a give-up is worth a word. While the walk is still retrying the
        // worker is alive and the caller has nothing to do, and a notice about a
        // state that has moved on by the time it is delivered is worse than none.
        if (!gaveUp) return
        if (announced.has(sessionID)) return
        announced.add(sessionID)
        const live = await cooldowns()
        // A provider-wide refusal parks every model of that class, so the
        // notice must quote the longest window among the keys that were struck.
        const until = keys.reduce(
          (latest, strikeKey) => Math.max(latest, live[strikeKey]?.until ?? 0),
          now + COOLDOWN_BASE_MS,
        )
        const slot = `${parent}|${keys.join(",")}`
        const shouldSend = await serialise(async () => {
          const told = ((await ctx.storage.get("informed").catch(() => undefined)) ?? {}) as Record<string, number>
          if (Number(told[slot] ?? 0) >= until) return false
          const kept: Record<string, number> = {}
          for (const [name, deadline] of Object.entries(told)) {
            if (Number(deadline) > now) kept[name] = Number(deadline)
          }
          kept[slot] = until
          await ctx.storage.set("informed", kept)
          return true
        })
        if (!shouldSend) return
        const seconds = Math.max(1, Math.round((until - now) / 1000))
        const span =
          seconds >= 3600 ? `${Math.round(seconds / 3600)}h` : seconds >= 90 ? `${Math.round(seconds / 60)} min` : `${seconds}s`
        // The wording follows what the retry does. The first two attempts are
        // still running on another model, so the caller should wait for that
        // worker rather than start the work itself. Neutral about the cause,
        // because a rate limit and a refusal read the same from here. It does
        // not name another agent, because the one that just failed may be that
        // agent's tier: `swarm-worker-code` is a lead-tier subagent now.
        const text =
          `${agent} could not use ${key}, which is out for about ${span}, and the tier has no working model ` +
          `left. Use a different subagent or do the reading yourself.`
        await ctx.session.synthetic({
          sessionID: parent,
          description: "tier router: subagent rate limit",
          delivery: "queue",
          text,
        })
      } catch (error) {
        trace.line(`tier-router: could not tell the caller about a rate limit: ${(error as Error)?.message ?? error}`)
      }
    }

    try {
      await ctx.session.hook("experimental.model.resolve", async (event) => {
        if (event.kind !== "primary") return
        remember(event.sessionID, event.model)
        if (!(await isChild(event.sessionID))) return
        const tierName = agentTiers[String(event.agent)]
        if (!tierName || !tiers[tierName]) {
          // A child with no tier falls through to whatever spawned it, rather
          // than keeping a model its own agent file happens to name. An agent
          // with no model line already inherits, so this only changes the case
          // where the file names one.
          //
          // The provider is not ours to change here, for the same reason the
          // walk below stays on one provider: a model from another one comes
          // back as `ModelUnavailableError` before the request is sent. So a
          // spawner on a different provider is said out loud and left alone,
          // instead of killing the child on its first request.
          const info = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
          const spawner = info?.parentID
            ? await ctx.session.get({ sessionID: info.parentID }).catch(() => undefined)
            : undefined
          const want = (info?.parentID ? resolved.get(info.parentID) : undefined) ?? spawner?.model
          if (want) {
            const kept = modelKey(event.model)
            if (modelKey(want) !== kept) {
              if (want.providerID === event.model.providerID) {
                event.model = {
                  providerID: want.providerID as typeof event.model.providerID,
                  id: want.id as typeof event.model.id,
                }
                trace.line(`tier-router: ${event.agent} has no tier; using the spawner's ${modelKey(want)}`)
                remember(event.sessionID, want)
              } else {
                trace.line(
                  `tier-router: ${event.agent} has no tier; spawner ${modelKey(want)} is on another provider, keeping ${kept}`,
                )
              }
            }
          }
          return
        }
        const models = await pool()
        if (models.length === 0) return
        const tier = tiers[tierName]
        const eligible = routablePool(models, tier)
        if (eligible.length === 0 && (tier.allowPaidFallback ?? options.allowPaidFallback) !== true) {
          throw new Error("tier-router: no free or subscription-covered models are available; paid fallback is disabled")
        }
        // A subagent spawned by the task tool carries no explicit kind, so the
        // per-kind rank table and band were skipped and every child was ranked
        // on general intelligence. Infer the kind from the agent id instead.
        const kind = kindForAgent(String(event.agent), agentKinds)
        const table = kind && rankings.byKind[kind] ? { ...rankings.rank, ...rankings.byKind[kind] } : rankings.rank
        const fit = { language: languageFor(kind, undefined, rankings.languages), languages: rankings.languages }
        // Two rules decide the order. Free before paid, so a paid model is used
        // only once every free candidate has been tried or is out. Then the
        // provider already in play before the rest, so the prompt cache stays
        // warm while that provider still has something to offer. Every tier
        // also ends with a paid model on that provider, so a walk cannot end
        // empty while there is still credit there.
        //
        // The walk stays on the provider the request started on. OpenCode's
        // resolve hook cannot change provider: a model from another provider
        // comes back as `ModelUnavailableError` before the request is sent, and
        // the subagent dies on its first failover. The provider is chosen by the
        // agent's model, or by the `model` passed to the spawn, and this hook
        // only walks the models on it.
        const from = event.model.providerID
        const resolvedPick = tier.pick ? effectivePick(tier.pick, kind) : undefined
        const spec = resolvedPick ? { ...tier, pick: { ...resolvedPick, providers: [from] } } : tier
        const cheap = !spec.pick?.ratio || spec.pick.ratio[0] === 0
        // The band is priced against the session's own base model, the anchor a
        // consult already uses. Without it the ratio has nothing to compare to,
        // which left the paid tail reaching only the cheapest paid models.
        const rootID = await rootSession(event.sessionID)
        const rootInfo = await ctx.session.get({ sessionID: rootID }).catch(() => undefined)
        // The session record does not carry the model, so prefer what the root
        // actually resolved for its own requests. Without it the band has no
        // anchor and a "priced against the caller" tier is priced against nothing.
        const rememberedRoot = resolved.get(rootID)
        const anchor = rememberedRoot
          ? modelKey(rememberedRoot)
          : rootInfo?.model
            ? modelKey(rootInfo.model)
            : undefined
        // The retry hook, which runs after the walk is spent, needs the same
        // anchor to price a candidate on another provider.
        if (anchors.size > 1000) anchors.clear()
        anchors.set(event.sessionID, anchor)
        const live = await cooldowns()
        const nowMs = Date.now()
        const priceOf = new Map(models.map((model) => [modelKey(model), model.price]))
        const accountOf = new Map(models.map((model) => [modelKey(model), model.accountID]))
        const accountAt = (candidate: Resolved) =>
          accountOf.get(modelKey(candidate.ref)) ?? accountFor(candidate.ref)
        // Every model this session has already failed on is out of the running,
        // whether or not its cooldown has ended. A tier is a list of attempts:
        // while an untried model remains, the failed one is not asked again.
        const done = failed.get(event.sessionID) ?? new Set<string>()
        failed.set(event.sessionID, done)
        // A model comes back once its window ends. A session that lives for
        // days must not remember a strike forever; the window is the authority
        // on how long the account needs.
        for (const key of [...done]) {
          if ((live[key]?.until ?? 0) <= nowMs) done.delete(key)
        }
        // The tail prefers a paid model that can answer now. When every paid
        // model of the root provider is out, the cheapest is still appended at
        // the very end, because a provider key can be broader than the model
        // the refusal was learned from.
        const usableTail = (model: Candidate) =>
          !done.has(modelKey(model.ref)) && !isCooling(live, model.ref, model.price, nowMs, model.accountID)
        const eligibleMetered = await Promise.all(
          eligible.map(async (model) => ({ model, ok: await freeHeadroom(model) })),
        )
        const eligibleLimited = eligibleMetered.filter((entry) => entry.ok).map((entry) => entry.model)
        const routePool = eligibleLimited.length > 0 ? eligibleLimited : eligible
        const reachable = withPaidTail(
          resolveCandidates(
            cheap && spec.pick ? { ...spec, pick: { ...spec.pick, ratio: [0, PAID_TAIL_RATIO] } } : spec,
            routePool,
            anchor,
            table,
            kind,
            fit,
          ),
          spec,
          eligible,
          from,
          usableTail,
        )
        // Every candidate is on this provider now, so the group orders by class:
        // free, subscription-covered, then per-token. The provider half stays for
        // the trace's shape.
        const classOf = new Map<string, "free" | "included" | "paid">()
        for (const model of models) {
          classOf.set(modelKey(model.ref), model.class ?? (model.price === 0 ? "free" : "paid"))
        }
        const group = (candidate: Resolved) => {
          const klass = classOf.get(modelKey(candidate.ref))
          return klass === "free" ? 0 : klass === "included" ? 1 : 2
        }
        // The paid floor is last, as the issue asks: an in-band candidate is
        // preferred even when the floor shares the session's own provider.
        const candidates = [...reachable].sort(
          (a, b) => Number(Boolean(a.tail)) - Number(Boolean(b.tail)) || group(a) - group(b),
        )
        if (candidates.length === 0) return
        if (!orderSeen.has(event.sessionID)) {
          orderSeen.add(event.sessionID)
          trace.line(
            `tier-router: ${event.agent} order ${candidates
              .slice(0, 8)
              .map((candidate) => `${group(candidate)}:${modelKey(candidate.ref)}`)
              .join(" ")}`,
          )
        }
        // An unknown price counts as paid, so the provider rule only ever
        // widens the cooldown for models known to be free.
        const cooling = (candidate: Resolved) =>
          isCooling(live, candidate.ref, priceOf.get(modelKey(candidate.ref)) ?? 1, nowMs, accountAt(candidate))
        const untried = candidates.filter((candidate) => !done.has(modelKey(candidate.ref)))
        const warm = untried.filter((candidate) => !cooling(candidate))
        if (warm.length === 0) {
          // Nothing left that is both untried and reachable now, so another
          // attempt would repeat a refusal the caller has already paid for.
          // Name what the provider boundary put out of reach: the tier may still
          // have candidates, but the hook cannot cross to them.
          const elsewhere = resolveCandidates(tier, eligible, anchor, table, kind, fit)
            .filter((candidate) => candidate.ref.providerID !== from)
            .filter((candidate) => !done.has(modelKey(candidate.ref)))
            .filter((candidate) =>
              !isCooling(live, candidate.ref, priceOf.get(modelKey(candidate.ref)) ?? 1, nowMs, accountAt(candidate)),
            )
          if (elsewhere.length > 0) {
            trace.line(
              `tier-router: ${event.agent} has nothing left on ${from}; the model hook cannot change provider, ` +
                `so ${elsewhere
                  .slice(0, 4)
                  .map((candidate) => modelKey(candidate.ref))
                  .join(", ")} stay out of reach`,
            )
          }
          exhausted.add(event.sessionID)
          return
        }
        exhausted.delete(event.sessionID)
        // The outage that produced the last notice is over, so a later one is a
        // different outage and deserves its own word.
        announced.delete(event.sessionID)
        // Hold whatever this session was first served while it is still warm and
        // untried. Re-picking the top candidate on every request would cold-write
        // the prefix whenever the model list reorders, which is the cost prompt
        // caching exists to avoid.
        const remembered = pinned.get(event.sessionID)
        const held = remembered ? warm.find((candidate) => modelKey(candidate.ref) === remembered) : undefined
        const pick = held ?? warm[0]
        if (!pick) {
          exhausted.add(event.sessionID)
          return
        }
        const key = modelKey(pick.ref)
        if (cheap && (priceOf.get(key) ?? 0) > 0 && !paidServed.has(event.sessionID)) {
          paidServed.add(event.sessionID)
          // A priced model can still be covered by a subscription. The class the
          // picker used is the honest label, otherwise the log invents a charge
          // that never happened and the next audit chases a ghost.
          const label = classOf.get(key) === "included" ? "subscription-covered" : "paid"
          trace.line(`tier-router: ${event.agent} had no free model left, served by ${label} ${key}`)
        }
        // Sessions come and go, so the memory is bounded rather than growing
        // with the life of the process.
        if (pinned.size > 1000) pinned.clear()
        pinned.set(event.sessionID, key)
        const servedModel = eligible.find((model) => modelKey(model.ref) === key)
        if (servedModel) await spendFree(servedModel)
        if (key !== modelKey(event.model)) {
          event.model = {
            providerID: pick.ref.providerID as typeof event.model.providerID,
            id: pick.ref.id as typeof event.model.id,
          }
          trace.line(`tier-router: ${event.agent} served by ${key} for ${tierName}`)
          remember(event.sessionID, pick.ref)
        }
      })
    } catch (error) {
      trace.line(
        `tier-router: model resolve hook unavailable, subagents keep the model in their file: ` +
          `${(error as Error)?.message ?? error}`,
      )
    }

    // A rate-limited worker would otherwise sit in a fifteen-minute backoff
    // with the conductor waiting behind it, which is long enough that delegating
    // looks broken. Fail the request instead: the next one picks another model.
    try {
      await ctx.session.hook("retry", async (event) => {
        // A rate limit and a refusal both deserve another model rather than
        // another attempt at the same one. The classifier owns the difference;
        // this hook supplies who failed, whether it is a routed subagent, and
        // what the resolver already knows about the walk.
        const refusal = classifyProviderError(event.error)
        if (refusal.kind === "none") return
        const sessionID = String(event.sessionID)
        const agent = String(event.agent)
        const tierName = agentTiers[agent]
        // The price decides whether a provider-wide strike covers the free or
        // the paid half, so the catalog is loaded before the plan is made.
        const models = await pool()
        const model = { providerID: event.model.providerID, id: event.model.id }
        const plan = retryPlan({
          refusal,
          child: await isChild(sessionID),
          tier: tierName,
          knownTier: Boolean(tierName && tiers[tierName]),
          model,
          price: priceFor(model),
          accountID: accountFor(model),
          attempt: event.attempt,
          exhausted: exhausted.has(sessionID),
        })
        if (!plan.act) return
        const key = modelKey(event.model)
        // Awaited, not fired and forgotten. A reload while the write is in
        // flight loses it, which showed as a strike that never reached storage
        // and a provider key that was never written.
        await strikeAll(plan.keys, plan.fixedMs)
        if (refusal.kind === "rate-limit") {
          const penaltyMs = plan.fixedMs ?? 60_000
          try {
            // The meter reads bare model keys in freeHeadroom and spendFree.
            // A prefixed key left the 429 invisible to the quota gate. Provider
            // scope is already handled by the cooldown list, not by this meter.
            await ledger.penalize(modelKey(event.model), penaltyMs)
          } catch (error) {
            trace.line(`tier-router: free ledger penalty failed: ${(error as Error)?.message ?? error}`)
          }
        }
        trace.line(
          `tier-router: ${agent} ${refusal.kind === "refusal" ? `refused (${refusal.reason})` : "rate limited"} ` +
            `on ${key}; out ${plan.keys.join(", ")}`,
        )
        // The model that just refused joins the ones this session will not ask
        // again, so the next attempt moves forward instead of circling.
        const done = failed.get(sessionID) ?? new Set<string>()
        failed.set(sessionID, done)
        done.add(key)
        // The resolve hook cannot change provider, but the session API can, and
        // it is the same call as `/model`: the session keeps its history and the
        // next request is built against the new selection. So when the walk on
        // this provider is spent and the tier still has a measured candidate
        // elsewhere, move the session there and retry in place. The caller hears
        // nothing, because the child continues rather than dying and being
        // recalled. Only a tier with nowhere left to go reaches `inform`.
        if (!plan.retry && options.crossProvider !== false) {
          const elsewhere = tierName ? tiers[tierName] : undefined
          if (elsewhere) {
            // Read the cooldowns after the strike, so a provider-wide refusal
            // just written is visible to this choice.
            const live = await cooldowns()
            const priceOf = new Map(models.map((candidate) => [modelKey(candidate), candidate.price]))
            const kind = kindForAgent(agent, agentKinds)
            const table =
              kind && rankings.byKind[kind] ? { ...rankings.rank, ...rankings.byKind[kind] } : rankings.rank
            const fit = {
              language: languageFor(kind, undefined, rankings.languages),
              languages: rankings.languages,
            }
            const now = Date.now()
            // Ask for the whole list, not the tier's `limit`. The limit is
            // applied before the provider filter, so a short list can be all
            // models on the provider that just failed, and `.find` would then
            // miss the candidate on the next provider and wake the caller for
            // nothing.
            const effectiveElsewhere = elsewhere.pick ? effectivePick(elsewhere.pick, kind) : undefined
            const unbounded = effectiveElsewhere
              ? { ...elsewhere, pick: { ...effectiveElsewhere, limit: Number.POSITIVE_INFINITY } }
              : elsewhere
            const next = resolveCandidates(unbounded, routablePool(models, elsewhere), anchors.get(sessionID), table, kind, fit).find(
              (candidate) =>
                candidate.ref.providerID !== model.providerID &&
                !done.has(modelKey(candidate.ref)) &&
                !isCooling(
                  live,
                  candidate.ref,
                  priceOf.get(modelKey(candidate.ref)) ?? 1,
                  now,
                  accountFor(candidate.ref),
                ),
            )
            if (next) {
              try {
                await ctx.session.switchModel({ sessionID, model: next.ref })
                remember(sessionID, next.ref)
                exhausted.delete(sessionID)
                pinned.delete(sessionID)
                trace.line(
                  `tier-router: ${agent} has nothing left on ${model.providerID}; ` +
                    `switching this session to ${modelKey(next.ref)} and continuing`,
                )
                event.decision = { retry: true, delay: Math.min(plan.delay ?? 0, 2_000) }
                return
              } catch (error) {
                trace.line(
                  `tier-router: could not switch ${agent} off ${model.providerID}: ` +
                    `${(error as Error)?.message ?? error}`,
                )
              }
            }
          }
        }
        // Another attempt is worth it only while the session has an untried
        // model that is reachable now, which is what the last resolve recorded.
        // Only an empty tier stops the walk. A cap on attempts used to be here, and
        // it gave up after four, which is fewer than the candidate list is long:
        // two gated models in front of a working one were enough to lose the task.
        // The failed set already limits each model to one attempt, so the walk
        // ends on its own when there is nothing untried left.
        // Decide before speaking, so the notice describes what will happen.
        await inform(sessionID, agent, key, plan.keys, !plan.retry)
        // Assign the decision rather than adjust it: a rate limit arrives with
        // retry already true and a plain provider error does not.
        event.decision = plan.retry ? { retry: true, delay: plan.delay } : { retry: false }
      })
    } catch (error) {
      trace.line(`tier-router: retry hook unavailable, no fast fail: ${(error as Error)?.message ?? error}`)
    }

    trace.line(
      `tier-router: consult and handoff ready, build ${buildStamp()}, tiers ${order.join(" < ")}` +
        ` (caller tier from the agent's model, price bands from the session's base model)` +
        (trace.path ? `; resolver trace in ${trace.path}` : ""),
    )
  },
})
