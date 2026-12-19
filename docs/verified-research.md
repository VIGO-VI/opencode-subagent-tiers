# Verified research notes

Fetched on 2026-12-01. Every URL below returned HTTP 200, and every quotation
was located in the rendered page text. The quotations are verbatim. The numbers
they report belong to the sources and were not re-measured here.

## Small-context compaction

### Compaction

A conversation that nears its window limit is rewritten as a shorter summary,
then the loop restarts from that summary.

Source: https://www.anthropic.com/research/effective-context-engineering-for-ai-agents

> "Compaction is the practice of taking a conversation nearing the context window limit, summarizing its contents, and reinitiating a new context window with the summary."

### Recursive summarisation

Older messages fold into a hierarchy of summaries that keeps pointers back to
the originals.

Source: https://arxiv.org/html/2605.04050v1

> "recursive context compression, in which a hierarchical summary DAG automatically compacts older messages while retaining lossless pointers to every original"

### Context offloading

Bulky tool results move to a store and leave a short pointer in the conversation.

Source: https://docs.haystack.deepset.ai/docs/compaction

> "Tool result offloading writes large tool results to a store and leaves a pointer in the conversation."

## Weak-model scaffolding

### Structured outputs

A schema on the tool call makes the reply parseable instead of prose.

Source: https://aws.amazon.com/blogs/machine-learning/structured-outputs-with-amazon-nova-a-guide-for-builders/

> "Now, tools can be used with Amazon Nova foundation models (FMs) to extract data based on complex schemas, reducing tool use errors by over 95%."

### Constrained decoding

A grammar restricts each generated token so tool syntax cannot break.

Source: https://arxiv.org/abs/2310.07075

> "Our experiments show that TOOLDEC eliminates all syntax errors, achieving significantly better performance on various base models and benchmarks."

### Few-shot exemplars

A few worked trajectories in the prompt lift small models more than a larger
static set.

Source: https://blog.langchain.com/few-shot-prompting-to-improve-tool-calling-performance/

> "Claude 3 Haiku achieves overall correctness of 11% with no examples, but 75% with just 3 examples as messages."

### Tool minimalism

Only the tools relevant to the query are exposed, which cuts cost and improves
accuracy.

Source: https://arxiv.org/abs/2411.15399

> "Our approach is based on the key insight that selectively reducing the number of tools available to LLMs significantly improves their function-calling performance, execution time, and power efficiency on edge devices."

### Self-verification

An external check filters candidate answers before scoring, letting a 1B model
beat a larger one on the cited benchmark.

Source: https://arxiv.org/html/2504.04718v1

> "Experiments on the MATH benchmark demonstrate that, with T1, a Llama-3.2 1B model under test-time scaling outperforms the significantly larger Llama-3.1 8B model."

## Rate limits and pacing

### Token bucket

A bucket refills at a fixed rate and each call spends one token, so a shared
pool absorbs short bursts while capping the long-term average.

Source: https://smudge.ai/blog/ratelimit-algorithms

> "Each request withdraws one token from this bucket, and when the bucket is empty the next request will be blocked."

### Pacing

Queue calls and release them at a steady rate so parallel workers stay inside
per-minute caps instead of tripping cooldowns.

Source: https://portkey.ai/blog/tackling-rate-limiting-for-llm-apps/

> "Queue systems help smooth out traffic spikes by creating an orderly line of requests."

### Backoff

Retry with exponentially growing delays that are randomised with full jitter,
so contending workers spread their retries instead of synchronising.

Source: https://docs.aws.amazon.com/sdkref/latest/guide/feature-retry-behavior.html

> "The SDK uses exponential backoff with full jitter . On average, each retry waits longer than the last, with randomization to spread out requests from multiple clients."

The space before the period in that quotation is present in the rendered page
text and was left unchanged.

### Fair sharing

Partition a shared quota by workload class and apply weighted fair queuing so
low-priority jobs cannot starve interactive ones.

Source: https://mlflow.org/articles/rate-limiting-llm/

> "Partition quotas by tenant or workload class (interactive versus batch), and apply weighted fair queuing within each partition so low-priority jobs never permanently starve while high-priority ones stay responsive."

No source about multi-agent schedulers specifically was found. These are
general LLM and gateway rate-limit sources that apply to parallel callers. The
pacing source describes queue-based smoothing rather than a strict timed pacer.

## Where these land

- Compaction and offloading support issue 44.
- Tool minimalism supports issues 45 and 46.
- Pacing and fair sharing support issue 47, the pacing dashboard.
- Token buckets support issue 49, the batch reservation with refund.
- Structured outputs and few-shot exemplars belong in the skill-on-spawn
  generator, issue 48.
- Self-verification belongs in the verification step at section 6 item 6 of
  `free-subagent-playbook.md`.
