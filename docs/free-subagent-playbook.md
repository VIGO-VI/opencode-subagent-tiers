# Free-tier subagent playbook

Working document, 2026-12-01. The goal is a setup where small, short-context,
rate-limited, free models do most of the work, and the result is better than the
expensive default rather than a cheaper imitation of it.

Two words are used precisely in this document.

- **Verified** means the URL resolved on 2026-12-01. The claim is still the
  source's claim, not a measurement made here.
- **Reported** means a source or a subagent said it and the page was not re-read
  for this document. Treat it as a lead, not a fact.

Nothing here is a promise about a provider's current limits. Limits move, and a
playbook that pretends otherwise is a liability.

## 1. The economics

### 1.1 A free tier is a meter, not a bucket

Every free tier is a window with a cap, and the window is usually one of three
shapes: per minute, per day, or per month. Some caps are account-wide, such as
Cloudflare's 10,000 Neurons a day and Cohere's 1,000 trial calls a month. Some
are per model, such as the per-model request limits on Groq and the free-model
limits on OpenRouter.

The shape decides the failure. An account-wide cap kills every model on that
provider at once. A per-model cap kills only that model, and the router can move
to a sibling.

### 1.2 The costs that are not tokens

A free request is not free if it is wasted. Four things burn quota without
producing work:

- a retry after a 429, which spends the request twice,
- a tool call that errors after the schema was already paid for,
- a screenshot that costs thousands of vision tokens,
- a long tool list that the model reads before every single call.

The cheapest optimisation is not a smaller model. It is not making the call at
all.

### 1.3 What the setup is optimising

The target is not "free at any quality". It is "quality per free request high
enough that spamming subagents is rational". That means the unit of design is a
small, well-scoped spawn with a clear output shape, not a long-running agent
that happens to run on a cheap model.

### 1.4 The cost vector

A single price per model is a convenient lie. A model can be free per token and
useless per minute, or included in a subscription but capped at a thousand calls
a month, or cheap but limited to one concurrent request.

The selector should carry a vector instead, with one entry per meter that can
run out:

- token price, per million input and output tokens,
- subscription headroom, as a fraction of the plan's remaining allowance,
- rate-limit headroom, per minute and per day,
- concurrency headroom, as free slots on the provider,
- time per request, as latency plus generation at the observed tokens per second,
- horizon, as the wall-clock time until the meter empties at the current rate.

Each entry is normalised to the same unit: the fraction of that budget one more
request spends. The effective price is the largest fraction, because the meter
that fills first is the one that stops the request. Quality is then weighed
against that number, not against tokens alone.

Multiple quota prices can coexist. A model with a subscription quota and a rate
limit carries both, and the selector prefers the one whose binding constraint is
furthest away.

Time is the axis that makes local models comparable. A local model has a money
price near zero and a real cost in wall-clock seconds and heat, so its horizon is
set by the machine rather than the invoice. The selector ranks on the horizon
when quality is close, because the model that is still alive in an hour beats the
one that is cheaper per token and dies in ten minutes.

The decision rule is value, not price. Value is quality multiplied by the chance
the call succeeds, divided by everything the call spends: money, quota fraction,
wall-clock seconds, and the expected cost of a retry. A model that is half the
price and twice as likely to flub the output is not cheap, it is a coin flip with
a receipt.

In words: `score = quality × success_probability / (money + quota + time + retry_cost)`.
The retry term is not decoration. A free model that needs three attempts has
already spent three requests, and on a daily meter that is the difference between
a supply and a drought.

## 2. Context

### 2.1 Context rot is real and early

Chroma's Context Rot work reports that model performance degrades as input grows,
including on tasks where the needed information is present. The practical lesson
is that the nominal window is not the working budget. A model with a 128K window
is not reliable at 128K, and a free model with a 32K window is usually reliable
at a fraction of that.

Verified: https://research.trychroma.com/context-rot

A long-context benchmark paper is also cited for the same shape of result, with
the caveat that the specific numbers were not re-measured here.

Reported: https://arxiv.org/html/2404.06654v2

Design consequence: keep the working set small on purpose. A subagent should
receive the lines that decide the answer, not the file that contains them.

### 2.2 Compaction strategies

Four strategies appear repeatedly, and each trades something different.

- **Sliding window.** Keep the last N turns. Cheap, loses old decisions.
- **Hierarchical summary.** Summarise older history into a shorter block. Keeps
  gist, adds a model call and can lose exact identifiers.
- **Structured notes.** Move facts, decisions and the next step into a small
  notes block outside the transcript. Preserves state, needs discipline.
- **Retrieval.** Search history on demand. Unlimited depth, depends on the
  search being right.

Verified: https://redis.io/blog/context-compaction/
Verified: https://docs.letta.com/guides/core-concepts/messages/compaction

Design consequence for this plugin: a notes block is the cheapest of the four
for a free worker, because it costs no extra model call. The worker maintains a
short block with three headings: facts, decisions, next step. Compaction
summarises everything except that block.

### 2.3 Brief discipline

The brief is the worker's whole world. A worker that has to rediscover the task
spends its small context on discovery.

A brief should carry:

- the exact files and line ranges,
- the output shape, before the task,
- what not to do,
- one concrete next action if the task cannot be finished.

Suggested caps, to be tuned by measurement rather than taste:

| Tier | Brief cap | Reply cap |
| --- | --- | --- |
| worker | 1,500 characters | 600 tokens |
| lead | 3,000 characters | 700 tokens |
| advisor | 4,000 characters | 700 tokens |

The reply caps already exist in `tiers.json`. The brief caps do not, and that is
a plugin change.

### 2.4 Output discipline

Cheap models truncate silently. A JSON object that ends mid-string still looks
like a response, and the caller only notices when the parse fails.

Rules:

- ask for a fixed shape, not free prose,
- keep the shape small enough to fit the reply cap,
- check `finish_reason` when the provider exposes it,
- prefer two short calls over one long one when the output is near the cap.

## 3. Scaffolding a cheap worker

### 3.1 One skill per spawn

The strongest pattern in the research is specialisation. A worker with one job,
one output shape and one tool set drifts less than a generalist with the same
model. This is the "one skill per spawn" idea, and it is cheaper than a bigger
model because it removes decisions rather than adding capability.

Anthropic's agent guidance names the shape directly: "In the
orchestrator-workers workflow, a central LLM dynamically breaks down tasks,
delegates them to worker LLMs, and synthesizes their results."

Verified URL: https://www.anthropic.com/engineering/building-effective-agents

The plugin already has agent definitions. The change is to make the skill part
of the spawn explicit: a worker that is told "you are a file:line locator" behaves
differently from one that is told "you are a helpful engineer".

### 3.2 Prompt patterns that survive a weak model

- **Schema first.** State the output shape before the task. A weak model follows
  the last strong constraint it read.
- **One worked example of the shape, not the content.** The example teaches
  format, not the answer.
- **Checklist before finishing.** Three lines: what was asked, what was done,
  what is missing.
- **Plan then execute.** For multi-step work, ask for the plan as the first
  reply, then execute step by step.
- **Self-verification.** Require a file:line citation or a command output. A
  claim without evidence is a guess with confidence.

### 3.3 Tool minimalism

Every tool description is paid for on every call. A worker with twelve tools
spends context deciding which one to use before it spends any on the task.

Anthropic's account of building a coding agent is blunt about where the effort
goes: "we actually spent more time optimizing our tools than the overall prompt."

Rules:

- give a worker only the tools its skill needs,
- keep descriptions short and concrete,
- prefer text tools over screenshot tools,
- filter MCP servers per agent rather than exposing the full set.

### 3.4 Failure modes to design against

- **Instruction drift.** The worker forgets the output shape after a long tool
  result. Fix: repeat the shape at the end of the brief.
- **Premature completion.** The worker says "done" without the evidence. Fix:
  require the citation or command output.
- **Hallucinated paths.** The worker invents a file that sounds plausible. Fix:
  give the exact paths in the brief, and require a read before a claim.
- **Fabricated citations.** A research worker returns confident URLs that 404.
  Fix: quote a sentence per URL, then check the status code.

The last one is not hypothetical. It happened in this session and is written up
in section 8.

## 4. The tool layer

### 4.1 Vision is the expensive tool

Images are tokenised, not free. Google's documented behaviour is 258 tokens for
an image up to 384 pixels, and larger images are tiled into 768x768 squares at
258 tokens each, so a 1920x1080 screenshot is six tiles, about 1,548 tokens,
before any reasoning.

Verified: https://ai.google.dev/gemini-api/docs/tokens

For a free worker on a 32K window, one screenshot can be about 5% of the context
before the task starts. The default should be text extraction, with vision as an
explicit request rather than a reflex.

### 4.2 Schema overhead is a tax on every call

Tool definitions are input tokens. Published measurements put a five-server MCP
stack at roughly 21,000 tokens before the first user message, and Claude Code's
tool definitions at roughly 15,000 to 20,000 tokens within a cold start of about
33,000 tokens.

Verified URL: https://agentscamp.com/guides/mcp/mcp-server-token-overhead-benchmark
Verified URL: https://aiprimetech.io/blog/claude-code-token-overhead-startup/

Those numbers are for large agents. The relevant version for a free worker is
smaller but still material: a few thousand tokens of schema is 10% or more of a
32K window.

### 4.3 Rate limits by provider

The table records what the official pages state. Where a number is missing, the
provider does not publish it, and the ledger has to learn it from 429s.

| Provider | Meter | Known numbers | Source status |
| --- | --- | --- | --- |
| Google AI Studio | per model, per day | most per-model limits are not published on the docs page, view in AI Studio | reported |
| Cloudflare Workers AI | account, per day | 10,000 Neurons a day, some models need paid billing | verified URL |
| Z.ai | per model | GLM-4.5-Flash and GLM-4.7-Flash free, limits unpublished | reported |
| Cohere trial | account, per month | 1,000 API calls a month, 20 requests a minute on chat | reported |
| NVIDIA NIM | trial, account | no fixed allowance published, trial data may train | reported |
| OpenRouter | per model, per day | 20 RPM and 50 RPD under 10 credits, 1,000 RPD at 10 or more | verified URL |

Verified URL: https://developers.cloudflare.com/workers-ai/platform/pricing/
Verified URL: https://openrouter.ai/docs/api-reference/limits

### 4.4 Retries are the real budget killer

A retry after a 429 spends the request twice and teaches the router nothing
unless the failure is recorded. The rule is: one retry with backoff, then move
to another provider, and write the penalty into the shared ledger so the next
session does not repeat the mistake.

## 5. Orchestration

### 5.1 Two keys per free model

A free model has two limits: the provider's account-wide meter and the model's
own meter. The ledger therefore reserves against two keys:

- `provider:<providerID>`, shared by every model on that provider,
- `model:<providerID>/<modelID>`, shared by every instance of that model.

The tighter key decides. This is the correction to the earlier idea of one free
model per provider as a concurrency rule. One model per provider is a pool rule,
not a scheduler rule. Multiple subagents may share a model while the meter
allows it.

### 5.2 Pace, do not sprint

The ledger should compare the request rate to the window and hold a margin,
rather than spending to the cap and then failing. A target of about 70% of the
window leaves room for retries, which are the thing that actually blows a daily
cap.

Pacing is a rate comparison, not a counter. Two requests at the start of a
minute are fine, forty in the first second are not.

### 5.3 Be conservative on limits, aggressive on choice

The two preferences point in different directions and both are correct.

- On limits: stay under, with headroom, and treat a 429 as a provider-wide
  warning.
- On choice: prefer free over included, and included over paid, every time.

A paid model costs only the tokens it uses. A 429 costs every instance sharing
that meter.

### 5.4 Paid is a floor, not a fallback

The paid tail exists so a task does not die when the free pool is spent. It
should stay rare, and it should stay off by default. `allowPaidFallback` is the
switch, and the default is `false`.

## 6. Plugin changes, ranked

1. **Wire the ledger.** Done on `feature/subscription-classes`. It is constructed
   in setup, checked before selection, reserved after selection, and penalised on
   a 429, with provider and model keys and pacing. Batch reservation with refund
   is issue 49.
2. **Wire the free registry.** Done on `feature/subscription-classes`. `detectFree`,
   `freeProviders` and `freeModels` feed the zero-price class, with a before-use
   headroom check. The monthly re-verification sweep is not built yet.
3. **Skill-on-spawn agents.** One job, one output shape, one tool set per agent,
   with per-kind prompts. Filed as issue 48.
4. **Brief and output caps.** Enforce the brief caps in section 2.3, and keep the
   reply caps in `tiers.json`.
5. **Tool filtering.** Per-agent tool sets, text-first defaults, no screenshots
   unless the task asks for one.
6. **Verification step.** Every worker reply carries a citation or a command
   output, or it is marked as a guess.
7. **Vision cost guard.** Warn or refuse when a free-tier worker would spend
   more than a set fraction of its context on images.

## 7. Too big for one change

These are candidates for issues on the plugin repository. Each is a real piece of
work, not a tweak.

- **Cross-provider synthetic `free` alias.** The resolve hook cannot change
  provider, so a single selectable `free` model needs either a per-provider alias
  or a gateway. This is the wall behind the Z.ai tests.
- **Compaction hook.** Summarise history for small-context workers while keeping
  the notes block intact.
- **Tool schema budgeter.** Measure the schema cost per agent and fail the spawn
  when it exceeds the budget.
- **Deferred MCP loading.** Load tool definitions on demand instead of shipping
  the whole set into every request.
- **Pacing dashboard.** Show remaining headroom per provider and model, and the
  current rate against the window.
- **Skill-on-spawn generator.** Turn a skill file into an agent definition with
  the right tools, brief cap and output shape.

## 8. Case study: the fabricated bibliography

Three research workers were spawned on free models to gather this material.

- The context thread returned ten URLs. Seven resolved, two failed at the TLS
  handshake, one returned 503.
- The tool-cost thread returned fifteen URLs. Fourteen resolved, one returned
  403.
- The scaffolding thread returned a summary with no URLs. The retry returned six
  URLs, and five were dead: three 404s, one 000, one 404. The sixth resolved to
  an arXiv id that could not be tied to the claim.

A second retry produced four quotes attributed to Anthropic, Claude Code,
OpenCode and Aider documentation. All four strings were absent from the pages
they named. The orchestrator-workers quote in section 3.1 is the one line from
that Anthropic page that actually appears, and it is there because the page was
fetched and searched rather than remembered.

The lesson is not "free models cannot research". It is that a citation is a claim
like any other, and the check is cheap. A `curl` status loop costs seconds. A
fabricated bibliography costs the credibility of the whole document.

The method that works on a weak model:

1. Name the sources you already trust.
2. Require one verbatim sentence per source.
3. Check the status code of every URL.
4. Keep only what survives both.

## 9. What "amazing" looks like

A free worker is doing well when:

- it answers the question that was asked, in the shape that was asked for,
- it cites the line or the command that supports the answer,
- it finishes inside its reply cap without truncation,
- it spends no more than a small fraction of its context on tool schema and
  images,
- it fails loudly and specifically when it cannot finish.

That is a measurable bar. The plugin can score it, the tiers can be tuned against
it, and the free pool can then be used liberally without pretending that cheap
is the same as good.

## 10. Routing survey: adopt now, file later

A survey of cost-aware routing found four families of technique. The reported
gains are large, and the complexity is real, so the split below is about what
earns a place in this plugin now versus what belongs in an issue.

Reported numbers, not re-measured here. Twelve source sentences with fetched
URLs and verbatim quotes are in `verified-research.md`:

- FrugalGPT reports up to a 98% cost cut at GPT-4-level accuracy by cascading and
  scoring quality. https://arxiv.org/html/2305.05176
- RouteLLM reports over 85% cost reduction on MT Bench while keeping about 95% of
  GPT-4 performance. https://github.com/lm-sys/routellm
- PILOT reports 93% of GPT-4 performance at 25% of the cost with a contextual
  bandit. https://aclanthology.org/2025.findings-emnlp.1301.pdf
- CORAL reports a 31.4% cost reduction at matched accuracy with a Pareto
  optimiser. https://arxiv.org/html/2508.12491v2

### Adopt now

- **Effective price, not list price.** Cache hits, peak and off-peak rates, and
  batch discounts change what a request actually costs. OpenRouter's provider
  routing already exposes effective price, throughput and reliability.
  https://openrouter.ai/docs/guides/routing/provider-selection
- **Token bucket with reservation and refund.** Reserve before the call, refund
  the unused part after it. This is the ledger's next shape, and it is what makes
  parallel subagents safe on a shared meter.
- **Subprovider metrics when exposed.** The same model can differ in speed and
  reliability by provider. Where the API reports it, weight it. Where it does
  not, learn it from latency and failures.

### File later

- **Pareto optimiser over the cost vector.** The right long-term selector, and
  too large for one change.
- **Cascade with a confidence scorer.** A small model answers, a scorer decides
  whether to escalate. It needs a scorer that is itself cheap and calibrated.
- **Bandit selection.** Thompson sampling over success probability is attractive
  and needs a feedback loop the plugin does not have yet.

The rule for this plugin: adopt the technique whose failure mode is a slow
request, file the technique whose failure mode is a wrong route.
