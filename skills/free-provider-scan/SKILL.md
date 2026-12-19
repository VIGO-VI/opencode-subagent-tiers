---
name: free-provider-scan
description: Re-verify free inference providers and their free model lists, then update free-providers.json. Use on the monthly cadence, when a free model starts failing, or when a provider changes its pricing.
---

# Free provider scan

Free-tier facts expire quietly. This skill re-checks them and writes the date, so
a stale row is visibly stale instead of silently wrong.

## Inputs

- `free-providers.json` at the repository root.
- Official provider pages. Never a blog, an aggregator, or a remembered number.

## Procedure

1. Read `free-providers.json`. Select every entry whose `nextCheck` is today or
   earlier, plus any provider whose models have started failing in the trace.
2. For each selected provider, fetch the official pricing and rate-limit pages.
   Record the URL you actually read.
3. Verify every id in `freeModels`:
   - does the id still exist,
   - is it still free on the plan the owner holds,
   - is it still tool-capable.
   Remove ids that fail any check. Add new free ids only when the page names them.
4. Check every `source` URL with a status request. A 404, a redirect to a generic
   pricing page, or a page that no longer mentions the model is a change.
5. Update the entry: `checkedAt`, `nextCheck` (today plus `cadenceDays`),
   `freeModels`, `limits`, `status`, `notes`.
6. Mark unknowns as `not stated`. Do not guess a limit, a model id, or a price.
7. Report a diff: added, removed, changed, unchanged. One line per provider.

## Rules

- A quote beats a paraphrase. When a claim matters, keep the sentence and the URL.
- A resolving URL is necessary, not sufficient. Check that the page still says it.
- `freeProviders` is provider-wide and dangerous. Prefer per-model `freeModels`
  entries, and use `freeProviders` only for a provider with no billing at all.
- A provider that starts charging is a removal, not a warning. Remove it from the
  free list and note why.

## Tools

- `websearch` to find the official page when the URL has moved.
- `webfetch` to read it.
- A `curl` status loop to check that the URL resolves, for example:
  `curl -o /dev/null -s -L -w '%{http_code}' <url>`.

No MCP is required. The expensive part is the discipline, not the integration.
