# Plan: free, subscription, then paid

Status: design only. No code in this document has been written.

## Goal

The router should spend the cheapest allowance that can do the work, in this
order: a free model, then a subscription the owner already pays for, then
per-token billing. It must discover coverage and remaining allowance from the
machine, with no configuration from the owner and no caps invented by the
plugin.

Two constraints follow from that goal.

- A subscription tier can change without warning, so nothing may be derived from
  a stored cap. Only what a source reported, and when, is stored.
- A harness may be absent or signed out. An adapter that cannot read its source
  reports `unknown`, and the router carries on.

## Vocabulary

**Class** is what a model costs at the margin. `free` has list price 0 and no
quota. `included` is covered by a subscription the owner already pays for, so its
marginal price is 0 but it consumes an allowance. `paid` is billed per token.

**Allowance** is how much of a subscription window is left. It is either
`reported` (a source states a fraction, a remaining amount, or a reset time),
`observed` (the plugin counted the spend), or `unknown` (nothing readable).

Class decides order. Allowance only moves a model between "try now" and "defer
until reset". It never invents a limit.

**Adapter** is one built-in reader for one account or provider. It is code in the
plugin, not configuration.

## What was verified on this machine, 2026-11-30

`GET /api/experimental/usage/limits` returns:

```json
{"data":{"workspace":{"id":"org_...","name":"Personal","usageURL":"https://opencode.ai/console/..."},
 "go":{"rolling":{"percent":0,"limited":false,"resetsAt":1796065477000},
       "weekly":{"percent":0,"limited":false,"resetsAt":1796601600000},
       "monthly":{"percent":53,"limited":false,"resetsAt":1797192848000}},
 "budgets":[]}}
```

The bundled schema (`@opencode/schema`, `usage-limits`) defines a budget as a
monthly spend limit with `limit`, `spent`, `scope` and per-model entries, and its
provider id brand list names `opencode`, `anthropic`, `openai`, `google`,
`googleVertex`, `githubCopilot`, `claudeAgent`, `amazonBedrock`, `azure`,
`openrouter`, `mistral`, `gitlab`. OpenCode already models the accounts this plan
needs.

`GET /api/provider` returns each provider with `integrationID` and `activation`.
`ctx.provider.list()`, `ctx.integration.connection.active()` and
`ctx.integration.connection.resolve()` expose the same information to a plugin,
including whether the connection is OAuth or a key.

Installed harnesses: `~/.config/github-copilot/auth.db` and `~/.copilot/logs`
exist. No `~/.claude`, `~/.codex` or `~/.gemini`.

Session records show the model per message, and `cost` is 0 for the
subscription-covered models (OpenCode Go), which is the observation that makes
rule 3 below self-correcting.

## Detection, with no configuration

For each model in the catalogue:

1. List price 0 is `free`.
2. A provider whose connection is OAuth is `included`, unless the integration is
   a credit wallet.
3. A provider whose completed messages report `cost: 0` while its list price is
   above 0 is `included`. This overrides rule 2 in both directions.
4. Everything else is `paid`.

Credit wallets are prepaid balances, not plans, so they stay `paid` with a
balance guard: OpenCode Console, OpenRouter. DeepSeek is a key with a balance,
so it is also `paid` with a guard.

Rule 3 is the one that survives a tier change. An upgrade starts reporting 0 and
becomes `included` on the next observed message. A downgrade stops reporting 0
and falls back to `paid`. Nobody edits a file.

## Allowance sources, in priority order

1. OpenCode's own usage endpoint. Exact, local, covers Go and Console budgets.
2. A harness-owned source, read only if the harness is present and signed in.
3. A provider's documented balance endpoint, called with the credential the
   integration already holds.
4. Spend observed by the plugin from the message stream.
5. The refusal classifier that already exists, which marks a class limited until
   the refusal's own reset.

A reported source beats an observed one. The freshest reported source wins. If
two sources report for the same account, the tighter remaining value wins, since
the cost of being wrong in that direction is a wasted attempt rather than a
surprise bill.

## Adapter catalogue

The harness matters only because it is where an account's credential lives. The
same account can be reached by more than one harness, and the adapter is keyed by
account, not by harness.

### Reported, exact allowance

| Account | Harness that documents it | Licence | Mechanism | Status |
| --- | --- | --- | --- | --- |
| OpenCode Go and Console | OpenCode | MIT | `/api/experimental/usage/limits` | verified here |
| Gemini Code Assist | Gemini CLI, Qwen Code, iFlow CLI | Apache 2.0 | `POST cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota` returns one bucket per model with `remainingFraction` and `resetTime`. `loadCodeAssist` adds the tier name. `fetchAvailableModels` adds non-Google pool fractions. Credential at `~/.gemini/oauth_creds.json` | source verified, not on this machine |
| ChatGPT and Codex | Codex CLI, Cline | Apache 2.0 | Six headers on ordinary responses: `x-codex-{primary,secondary}-{used-percent,window-minutes,reset-at}`. The CLI also persists snapshots in its rollouts, so the adapter can read without spending a request | source verified, not on this machine |
| Claude (Pro, Max) | Claude Code | closed client, Agent SDK open | Community-known `api.anthropic.com/api/oauth/usage`. Treat as best effort and verify before relying on it | unverified |

### Observed or best effort

| Account | Harness | Licence | Mechanism | Status |
| --- | --- | --- | --- | --- |
| GitHub Copilot | Copilot CLI, OpenCode integration | closed | Internal user endpoint, plus the harness's own auth store | unverified |
| Zed hosted AI | Zed | GPL 3.0 | Client-side usage call in an open source client | unverified |
| Continue Hub | Continue | Apache 2.0 | Hub account usage | unverified |

### Harnesses with no subscription of their own

Aider, Goose, OpenHands and Crush carry provider keys and local models. They
report per-session cost, not a plan allowance, so they are credential carriers at
most. Their value is the balance guards below, not a quota meter.

### Balance guards, documented

| Provider | Endpoint | Credential |
| --- | --- | --- |
| DeepSeek | `GET /user/balance` | integration key |
| OpenRouter | `GET /api/v1/credits` | integration key |

### Harnesses connected through the Console

A harness set up with `npx @opencode/console setup <harness>` sends its requests
to the Console gateway, so its spend already lands in the Go meters or the
workspace budgets that the local endpoint returns. No per-harness adapter is
needed for it.

With `--keep-provider`, the harness keeps its own Claude or ChatGPT
subscription. That usage never reaches Console, so the harness adapter is the
only way to see it, and the fallback is observed spend plus refusals. The setup
path itself is readable at `anomalyco/opencode-console-cli`.

One asymmetry worth recording: free-tier chat models are only available from
inside OpenCode, and other harnesses receive HTTP 403 for them. A free-first
order therefore holds across the whole machine only for models OpenCode itself
can call.

### The honest summary

Four accounts carry a real, reported allowance: OpenCode Go, Gemini Code Assist,
ChatGPT and Codex, and Claude. Open source helps for the first three. Claude is
best effort because the client is closed and only the SDK and a community
endpoint remain. Copilot is best effort for the same reason. Every other
harness in a top-ten list is key-based and contributes no meter, which is fine:
the balance guards and the refusal classifier already cover that case.

## Ordering policy

For one routing decision:

1. Build the normal candidate set, after `allow`, `deny`, tools and context
   filters.
2. Split it into `free`, `included` and `paid`, preserving the existing score
   order inside each bucket.
3. Drop an `included` bucket whose allowance is `limited` for every account it
   covers, or whose reported remaining is zero.
4. Walk free, then included, then paid, capped by `freeSlots` and a new
   `includedSlots`. Leftovers stay at the end, as they do today.
5. `unknown` allowance keeps a model available. The refusal classifier demotes it
   if the attempt fails.

The price band applies to the `paid` bucket only. A band over a subscription's
pseudo-price means nothing, and a free model has ratio 0, which is below every
lower bound in the current tiers. This is why `swarm-worker-code` never sees a
free model today.

## What is stored

Only source-reported values, keyed by account:

```ts
type Allowance = {
  account: string
  windows: { name: string; used?: number; remaining?: number; resetAt?: number; limited: boolean }[]
  source: "reported" | "observed" | "inferred"
  fetchedAt: number
  tier?: string // informational, never used as a cap
}
```

No default budget, no token cap, no percentage threshold. `tier` is recorded so a
human can see why a number moved, and it is never read as a limit.

## Freshness and failure

- OpenCode endpoint: refresh at most every 60 seconds, and only when a decision
  needs it.
- Harness adapters: at most every 5 minutes.
- Balance adapters: at most every 10 minutes, and again after a 402 or a refusal.
- All cached in `ctx.storage` under `allowance/<account>`.
- A stale value is used, marked stale, and refreshed in the background. No
  message waits on a probe.
- A failed probe leaves the previous value with its original timestamp, and three
  consecutive failures mark the source `unknown`.

## Security

- Credentials are read through `ctx.integration.connection.resolve()`, never
  written to storage, logs or the router's pick line.
- Outbound calls go only to the host the credential belongs to. No relay, no
  third-party aggregator.
- Harness state files are opened read-only and never copied.
- Everything is opt-out with one option, and a dry-run mode logs the decision
  without changing it, in the same style as the existing resolver trace.

## Rollout, one slice per change

1. Class classifier, the three buckets, `includedSlots`, and the band applied to
   `paid` only. Uses observed cost and the OpenCode endpoint. This alone fixes the
   reason worker and worker-code look identical.
2. OpenCode Go adapter, wired to the buckets.
3. Gemini CLI adapter, ported from the open source client.
4. Codex adapter, reading headers or persisted snapshots.
5. Balance guards for DeepSeek and OpenRouter.
6. Claude and Copilot best effort, behind an explicit option.
7. Documentation and tests for each slice.

Slices 1 and 2 are the ones that change behaviour on this machine today. Slices 3
and 4 can be written and tested blind against recorded fixtures, then enabled
when a harness is connected.

## Open questions

1. **Reserve.** Do subagents spend the included allowance freely, or defer at
   some percent to keep it for the interactive session? Equal access is the
   no-artificial-limit default, and it means a busy fan-out can spend the month.
2. **Code kind.** Strict order means `swarm-worker-code` tries free first. Given
   the quality spread in the free pool, should a code request start at `included`
   when no free candidate is ranked within the band?
3. **Outbound calls.** Is calling a provider's usage endpoint with the stored
   credential acceptable, or is read-only local state the only permitted source?
   This decides whether Claude and Copilot are exact or merely observed.
4. **Harness reads.** Which harness credential stores may be opened, if any, when
   they are not connected through OpenCode's integration layer?

## Goal objective, for `/goal`

OpenCode's goal plugin rejects an objective longer than 2000 characters
(`MAX_OBJECTIVE_LENGTH`). The objective below fits.

> Ship the free, included, paid routing policy in opencode-subagent-tiers, one
> slice per change. Classify every catalogue model automatically: list price 0
> is free, an OAuth provider the owner pays for is included, a message cost of 0
> with a list price above 0 confirms included, everything else is paid. Walk
> free, then included, then paid, capped by freeSlots and a new includedSlots,
> and apply the price band only to paid. Add allowance adapters keyed by account:
> OpenCode Go via /api/experimental/usage/limits, Gemini Code Assist via
> retrieveUserQuota, ChatGPT and Codex via x-codex headers or persisted
> snapshots, Claude best effort through the Agent SDK, Copilot best effort.
> Harnesses connected through the Console are already metered by it, and only
> --keep-provider harnesses need their own adapter. Never store or derive a cap,
> never block a request on a probe, and treat unknown allowance as available.
> Start with the classifier, the buckets and the OpenCode Go adapter. The full
> design is PLAN-subscriptions.md.
