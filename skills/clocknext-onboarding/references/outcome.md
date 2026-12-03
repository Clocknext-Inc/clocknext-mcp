# Outcome — billed per completed deliverable

An **outcome** is a catalogue entitlement for a **multi-step LLM deliverable** that you charge
for **once, when it completes** — not per call. Think "$5 per contract reviewed", where a review
is several LLM steps (extract → analyse → summarise).

## When to pick it
- Billing sounds like *"per job / per workflow / per result / per document processed."*
- The unit of value is a **finished deliverable** made of **multiple LLM steps**.
- You want to charge a single price for the whole thing regardless of exact token use.

If it's one token-metered call, use a [credit](credit.md). If a step is a **non-LLM, fixed-cost**
event (an upload, an export), that's a [unit](unit.md) — **not** an outcome step.

## Create it — `clocknext_create_outcome`

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Human label. |
| `agentKey` | yes | The **outcome's own** stable key. Unique org-wide, `[A-Za-z0-9._-]`, matched exactly (case included). |
| `marginPercent` | yes | Markup over the **summed** step base costs. `100` = double; negative discounts (down to `-100`). |
| `steps` | yes | **1–50 steps.** Each has its own `name`, its own `agentKey`, and its own **model mixer** (`models`). |
| `description` | no | Optional. |

> **Two different agent keys — don't conflate them.** The outcome carries its own
> `agentKey` (its identity, mirroring a credit's), and every step carries its own. They live
> in **separate namespaces** and both must be unique across the organization. Usage is always
> reported against a **step's** key — never the outcome's. Omitting the outcome-level
> `agentKey` fails with a `400 ValidationError`.

Each step is priced from its own mixer (same mechanics as a [credit](credit.md)); the tool sums
the step base prices and applies the margin.

**Bundle tools.** A step's mixer line may add `tools` (tool key → average quantity per response,
0 to 1,000,000,000), as on a credit. The step's base price then includes Σ average × the model's
tool price. A key the model has no price for (a typo, or any key on a Manual-priced model) is a
400 and nothing is saved. A step's `models` sent on update is its complete new mixer: lines
without `tools` remove them. `clocknext_get_outcome` shows a line's `tools` only when it has
tools.
 A step that prices to **$0 is rejected** — give it
real token usage, or model it as a [unit](unit.md) if it's a fixed-cost, non-LLM event.

## Pricing mechanics (verified)

    stepBasePrice_i = the step's model-mixer provider cost (USD, no margin)   // see credit.md formula
    outcomeBasePrice = Σ stepBasePrice_i
    pricePerOutcome  = outcomeBasePrice × (1 + marginPercent/100)

### Worked example
Three steps, base costs **$0.10 + $0.05 + $0.15**, margin **25%**:

    outcomeBasePrice = 0.30
    pricePerOutcome  = 0.30 × 1.25 = $0.375   ← charged once per completed outcome

## Completion — how it actually bills (important)
Billing is **declared, never inferred**. At runtime the product advances steps by their
`agentKey`, tying them to one workflow **run**, and marks the final signal complete:
```ts
signals.outcome({ customerId, model, agentKey: "<step key>", tokens, runId, complete, tools })  // SDK; tools optional
// or POST /api/v1/signal/outcome  { customerId, agentKey, runId, complete?,
//                                   usage: { model, inputTokens, outputTokens, cacheTokens, tools } }  (REST)
```
- Signals with `complete: false` are **attached to the run but cost nothing**.
- The signal carrying **`complete: true` closes the run and bills exactly `pricePerOutcome` once.**
- A duplicate `complete: true` is **idempotent** — no second charge.
- The completion charge is `pricePerOutcome`, which you can read from
  `clocknext_get_outcome`. There is no MCP tool that previews what a run will cost — a run
  is only ever opened, advanced and completed by the product's own SDK calls.

So partial / abandoned runs are free; you're paid only for finished outcomes.

**Provider tools (`usage.tools`).** When the call used provider tools (OpenAI web search, file
search, containers…; Claude web search, code execution…), send them as
`tools: { "<key>": quantity }` (SDK) / `usage.tools` (REST). Each key costs quantity × the
model's tool price (USD per 1 unit), added to the step's `providedCost` (its provider cost).
Only models with an **Automatic** price have tool prices (OpenAI and Claude, today); a
Manual-priced model has none. A key the model has no price for (an unknown key too: a typo such
as `websearch`, another provider's key, or any key on a Manual-priced model)
holds the **whole signal** `PENDING` with `error.type: "user_error"`, tokens included, and nothing is
charged until it is retried. Its `error.message` names the model and the tool, and
lists the model's tool keys: `Model "…" has no price for the tool "…". Its tools are: …`.
A tool key has 1 to 64 characters, and only letters `A`–`Z` and `a`–`z`, digits, `_`, `-` and
`.`. Any other key is a `400` (an emoji, a non-Latin letter or a space, for example), and the
signal is not taken.
Keys, units and prices: the help docs' quickstart, "Tools a call used". The Claude keys and the code execution rule:
[`code-metering.md`](code-metering.md).

## In a plan
Granted via an **OUTCOME component** referencing the outcome id:
- **ADVANCE** — prepay a `quantity` of outcomes.
- **ARREAR** — bill each completed outcome as it happens (optionally [wallet-funded](wallet.md)).
See [`plans.md`](plans.md).

## Common mistakes
- **Making a non-LLM step an outcome step.** Fixed-cost events are [units](unit.md).
- **Expecting per-step billing.** You're billed per *completed outcome*, once.
- **Forgetting `complete: true`.** Without it a run never bills — it stays open and free.
- **Non-unique step names / agent keys** within one outcome — each must be unique, and every
  `agentKey` must also be unique across the organization.
- **Forgetting the outcome's own `agentKey`**, or reusing a step's key for it. Both are
  required, both are org-wide unique, and they are not interchangeable.
- **Re-sending steps you didn't mean to change.** `clocknext_update_outcome` is partial: leave
  `steps` out and the steps are untouched. If you do send `steps`, it is the complete list —
  pass each existing step's `id` (from `clocknext_get_outcome`) or its same `agentKey` so it
  keeps its identity; a step left out is removed.
