# Credit — token-metered balance

A **credit** is a catalogue entitlement: a balance a customer holds that each billable LLM call
**draws down in proportion to its real token cost**, plus your margin. It's the default choice
for variable, token-shaped AI usage ("chat turns", "generations", "AI credits").

## When to pick it
- Billing sounds like *"credits"*, *"tokens"*, or *"pay for what the AI uses."*
- Usage is **token-driven** and varies per call.
- You want a **margin** over raw provider cost (unlike a wallet, which is at cost).

If instead you charge a fixed price per finished *job*, that's an [outcome](outcome.md); a fixed
price per non-LLM *event* is a [unit](unit.md); at-cost pass-through is a [wallet](wallet.md).

## Create it — `clocknext_create_credit`
Fields (see also the mixer in [`pricing-and-models.md`](pricing-and-models.md)):

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Human label. |
| `agentKey` | yes | **Durable identity** — the stable key `[A-Za-z0-9._-]` your product sends, saved and matched exactly as sent (case included), when recording usage. A rename never changes it; it must be unique across the organization. |
| `models` | yes | The **model mixer**: 1+ enabled models, each with `avgTokens` and an `inputPct`/`outputPct`/`cachePct`/`cacheWritePct` split that totals 100 (`cacheWritePct` only on a model with a cache-write price). Grounds the price. |
| `marginPercent` | yes | Markup over the computed base cost. `100` = double the base = price per credit. `0` = at cost; negative discounts (down to `-100` = free). |
| `description` | no | Optional. |

The mixer is saved as the credit's model bundle, and **Clocknext works out `basePrice` and
`pricePerCredit` from it** at the models' live prices; a disabled/unknown model, a split ≠ 100
or a cache-write share on a model without a cache-write price is rejected. You never hand-type
a price. The money draw-down is cost-based (below).

**Update is partial** (`clocknext_update_credit`): pass the id plus only the fields to change.
Send `models` to re-price; leave it out to keep the current base price.

**Bundle tools.** A mixer line may add `tools`: the provider tools one LLM call uses on that model,
on average (tool key → average quantity per response, 0 to 1,000,000,000, decimals allowed; e.g.
`{ web_search: 2 }`). The base price then includes Σ average × the model's tool price: `gpt-5.4`
with 1M input tokens at $2.50/M and `web_search: 2` at $0.01 → `basePrice` 2.52. A key the model
has no price for (a typo such as `websearch`, or another provider's key) is a 400
(`The model "GPT-5.4" has no price for the tool "websearch". Remove the tool from the pricing.`)
and nothing is saved. `models` sent is the complete new mixer, so re-pricing with lines that have
no `tools` removes them; `clocknext_get_credit` shows a line's `tools` only when it has tools.

## Pricing mechanics (verified against the billing engine)

**Base price** = the whole mixer's real provider cost, in USD (no margin):

    basePrice = Σ  (avgTokens·inputPct%·inputPrice + avgTokens·outputPct%·outputPrice
                  + avgTokens·cachePct%·cachePrice + avgTokens·cacheWritePct%·cacheWritePrice) / 1e6

(prices are USD per 1,000,000 tokens), plus Σ tools average × tool price for a line with `tools`.
Then:

    pricePerCredit = basePrice × (1 + marginPercent/100)

**Draw-down per call** — margin cancels cleanly, so a call always costs the same money whether
you think in credits or dollars:

    providedCost = (inputTokens·inputPrice + outputTokens·outputPrice + cacheTokens·cachePrice + cacheWriteTokens·cacheWritePrice + cacheWriteLongTokens·cacheWriteLongPrice) / 1e6 + toolCost   // real cost; toolCost = Σ tools quantity × tool price
    creditsUsed  = providedCost / basePrice
    customerCost = creditsUsed × pricePerCredit  =  providedCost × (1 + marginPercent/100)

### Worked example
Credit bundle: **100,000 tokens** of a model priced input `$3`/M, output `$15`/M, cache `$1.5`/M,
split **60/30/10**, margin **30%**.

    basePrice      = (60,000·3 + 30,000·15 + 10,000·1.5) / 1e6 = 645,000/1e6 = $0.645
    pricePerCredit = 0.645 × 1.30 = $0.8385

One real call — input 1,500, output 750, cache 250 tokens:

    providedCost = (1,500·3 + 750·15 + 250·1.5)/1e6 = 16,125/1e6 = $0.016125
    creditsUsed  = 0.016125 / 0.645 ≈ 0.0250 credits
    customerCost = 0.0250 × 0.8385 ≈ $0.0210   ( = 0.016125 × 1.30 ✓ )

So the call draws ≈ **0.025 credits** (≈ **$0.021** to the customer, ≈ $0.0035 of it margin).

## How it's metered at runtime (in the customer's product, not the MCP)
```ts
signals.credit({ customerId, model, agentKey, tokens: { input, output, cache }, tools })  // SDK; tools optional
// or POST /api/v1/signal/credit  { customerId, agentKey, usage: { model, inputTokens, outputTokens, cacheTokens, tools } }  (REST)
```

**Provider tools (`usage.tools`).** When the call used provider tools (OpenAI web search, file
search, containers…; Claude web search, code execution…), send them as
`tools: { "<key>": quantity }` (SDK) / `usage.tools` (REST). Each key costs quantity × the
model's tool price (USD per 1 unit), added to `providedCost`, so it draws credits and a credit
rule on `providedCost` sees it. OpenAI, Claude and OpenRouter models have tool prices today, with an Automatic or a Manual price. A key the model has no price for (an unknown
key too: a typo such as `websearch`, or another provider's key)
holds the **whole signal** `PENDING` with `error.type: "user_error"`, tokens included, and nothing is
charged until it is retried. Its `error.message` names the model and the tool, and
lists the model's tool keys: `Model "…" has no price for the tool "…". Its tools are: …`.
A tool key has 1 to 64 characters, and only letters `A`–`Z` and `a`–`z`, digits, `_`, `-` and
`.`. Any other key is a `400` (an emoji, a non-Latin letter or a space, for example), and the
signal is not taken.
Keys, units and prices: the help docs' quickstart, "Tools a call used". The Claude and OpenRouter keys, and the code execution rule:
[`code-metering.md`](code-metering.md).

A signal whose amount is more than a balance can hold (for example a large tool cost on a credit
with a very low price) stays `PENDING` with `error.type: "user_error"`. Nothing is charged, and it
is not retried by itself. Its `error.message` is
`The signal's amount is more than a balance can hold. Nothing was charged.`
Send a smaller amount, or check the price of the credit.

Fire it **on the server, after the call succeeds**, at the billable boundary. See
[`code-metering.md`](code-metering.md) for the integration recipe.

## In a plan
A plan grants a credit via a **CREDIT component** referencing the credit's id:
- **ADVANCE** — grant a `quantity` of credits up-front (prepaid allowance, billed at purchase).
- **ARREAR** — meter and bill actual consumption (optionally [wallet-funded](wallet.md)).
See [`plans.md`](plans.md).

## Credit rules — price some signals differently (optional)
A credit can carry **rules** that change the price of the signals that match their conditions —
e.g. a higher margin for `gpt-4o`, or a fixed 5 credits for prompts over 10,000 input tokens.
Only set them up when the user asks for different prices by model, size, customer or a
`custom` field; a credit works without any.

Tools: `clocknext_list_credit_rules`, `clocknext_get_credit_rule`,
`clocknext_create_credit_rule`, `clocknext_update_credit_rule` — all by the credit's **id**
(not its `agentKey`). There is no delete: turn a rule off with `isActive: false`.

- **Order.** Rules run by `priority`, **1 first**; the first active rule that matches sets the
  price. A signal no rule matches is priced by the credit itself. Creating with a `priority`
  inserts the rule there and moves the others down; leaving it out puts it last. The answer's
  `moved` lists the other rules whose place changed.
- **Mode.** `MARGIN` + `marginPercent` (-100 or more), or `CREDIT` + `creditsValue` (credits
  per matching signal, 0 or more).
- **Conditions.** `fieldPath` + `operator` + `value` (always a string) + `joiner` (AND/OR).
  `modelName` takes an enabled model id from `clocknext_list_models`; `customerId` a customer id
  of the workspace (a private credit's rule can't have a `customerId` condition: 400); `custom.<key>` needs `valueType`; `tools.<key>` (e.g. `tools.web_search`) is the
  quantity of that tool in the signal's `usage.tools`, a number compared with EQ/NEQ/GT/GTE/LT/LTE and
  0 or more — the tool must have a price on an active model. A tool the signal didn't send
  never matches (not even `EQ "0"`). The same conditions as another rule of the
  credit are refused (409) — update that rule instead.
- **Update is partial**, but `conditions` sent replaces the whole list.
- **Default status.** `enableByDefault` (default `true`) says whether the rule is **Enabled** or
  **Disabled** for the customers that have no override of their own. `false` applies the rule to no
  customer until you turn it on for one (`clocknext_set_customer_credit_rule_override` with `enabled: true`); `isActive: false` still
  turns it off for everyone. Changing `enableByDefault` later is **not retroactive**: a customer that
  already has the credit on an active plan (a free or on-hold plan counts), through a package or as a
  private credit keeps the state it has now; every other customer follows the new value, also one
  that buys the plan later. Say that before you change it on a live credit.
- It needs the Credit rules feature (a 403 naming `CREDIT_RULES` otherwise) and takes effect on
  the next signal. Ask the user before creating one: it changes what their customers pay.

### One customer: turn a rule off, or charge them differently
Tools: `clocknext_list_customer_credit_rules`, `clocknext_set_customer_credit_rule_override`,
`clocknext_reset_customer_credit_rule_override`. The customer is named by `customerId` (the
Clocknext id) **or** `externalId` (the id the product gave it), never both.

- **List first.** It shows each rule with the customer's `override` (null: none) and `enabled`, the state
  that counts for them (the override's `enabled`, else the rule's `enableByDefault`). Only rules of
  credits the customer **holds** are listed: a customer on an arrears-only plan may hold none yet,
  and the list is then empty. Setting an override works on any rule of the workspace.
- **Set.** `enabled: false` skips the rule **for this customer only** (the next matching rule
  applies); it is not the rule's own `isActive`, which changes it for everyone. To charge them
  differently, send the value of the rule's mode: `creditsOverride` (0 or more) on a `CREDIT`
  rule, `marginOverride` (-100 to 1,000,000,000) on a `MARGIN` rule. A value of the other mode is
  refused (400). `enabled: true` turns the rule on for this customer; on a rule that is Disabled by
  default it is a real override that stays. The state the rule has by default (`enableByDefault`),
  sent with no value, is a reset.
- **Reset** removes the override and is safe to repeat: the customer follows the rule's default status
  again. The rule and other customers are not changed.
- Same feature (403 naming `CREDIT_RULES`) and the same care: it changes what that customer pays,
  so say which customer and rule, and ask first.

## Common mistakes
- **Typing a price.** Never — always the model mixer.
- **Reusing / renaming the `agentKey` loosely.** It's the runtime binding; changing it re-points
  which signals land here. Pick once, keep it.
- **Pricing against a disabled model.** Enable it first (`clocknext_add_model`) — see
  [`pricing-and-models.md`](pricing-and-models.md).
- **Using a credit for a non-LLM event.** That's a [unit](unit.md).
