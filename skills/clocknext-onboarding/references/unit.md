# Unit — fixed price per event (no tokens)

A **unit** is a catalogue entitlement for a **discrete, non-LLM event**: one event = one unit,
**no tokens, no model**. Seats, reports generated, exports, API actions, documents uploaded —
anything token-shaped is a [credit](credit.md), not a unit.

A unit is priced in one of **three ways**: **FLAT**, **SLAB**, or **VOLUME**. Choosing between
them is the main thing to get right, so they're worked out side-by-side below.

## When to pick it
- Billing sounds like *"$X per report / per seat / per export / per action."*
- The event has **no token cost** to meter — it's a countable thing, not an LLM call.
- **All FLAT (per-event) pricing lives here** — including simple "$0.10 per event."

## Create it — `clocknext_create_unit`

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | yes | Human label. |
| `agentKey` | yes | Durable identity `[A-Za-z0-9._-]`, matched exactly (case included), **unique org-wide**; what the product reports consumption against. |
| `pricingType` | yes | `FLAT` \| `SLAB` \| `VOLUME` (below). |
| `flatPrice` | FLAT only | Price per event (default 0). |
| `tiers` | SLAB/VOLUME only | **1–50 ordered tiers**, each `{ upTo, price }`. `upTo` is the tier's **inclusive** upper bound, rising tier by tier; **the last tier must be `upTo: null`** ("and above"), and only the last. On update, `tiers` is the complete new list; tier `id`s stay the same (a tier sent with its `id` updates that tier, one without updates the saved tier at the same position). |
| `description` | no | Optional. (Active state isn't a field — use `clocknext_archive_unit` / `_unarchive_unit`.) |

Unit prices are **set directly** (they aren't token-grounded) — there's no model mixer here.

## The three pricing types

- **FLAT** — one price per event. `cost = quantity × flatPrice`.
- **SLAB** (graduated / marginal) — each tier's rate applies **only to the units that fall in
  that tier's band**. Like income-tax brackets. `cost = Σ (units in band × band price)`.
- **VOLUME** — the **single tier the total quantity lands in** sets the rate for **all** units.
  `cost = quantity × (price of the tier the total lands in)`.

Boundaries: a tier `upTo` is inclusive; the next band starts at `upTo + 1`. The last tier is
always "and above", so every quantity lands in a band.

### FLAT worked example
`flatPrice = $4`. 7 events → `7 × 4 = $28`.

### SLAB vs VOLUME — same tiers, side by side
Tiers (stored as `upTo`): **1–10 @ $5**, **11–25 @ $10**, **26+ @ $12**
(`tiers: [{upTo:10,price:5}, {upTo:25,price:10}, {upTo:null,price:12}]`).

| Quantity | **SLAB** (per-band) | **VOLUME** (whole at landing tier) |
| --- | --- | --- |
| 10 | 10·$5 = **$50** | 10·$5 = **$50** |
| 11 | 10·$5 + 1·$10 = **$60** | 11·$10 = **$110** |
| 25 | 10·$5 + 15·$10 = **$200** | 25·$10 = **$250** |
| 30 | 10·$5 + 15·$10 + 5·$12 = **$260** | 30·$12 = **$360** |

Same tiers, very different bills once you cross a boundary. **SLAB rewards the first units at
cheap rates; VOLUME re-prices everything at the reached tier.** Pick SLAB for "gentle graduated"
pricing, VOLUME for "buy more, the whole order gets cheaper (or, above a line, pricier)."

## How it's metered at runtime — NEVER via the MCP
A unit event is recorded **in the customer's product**, one call = one unit unless it passes
`quantity`:
```ts
signals.unit({ customerId, agentKey })          // SDK — no tokens, no model
// or POST /api/v1/signal/unit  { customerId, agentKey, quantity? }   (REST)
```
The MCP builds the unit catalogue and does **not** record unit events. `signals.unit()` sends
immediately and returns a Promise; handle failures at the product's server boundary. The MCP
has no unit-event read tool, and an ARREAR Unit may have no balance decrement. Confirm
consumption through the product SDK/API's supported Unit usage/event-count endpoint, not a
balance alone. See [`code-metering.md`](code-metering.md).

## In a plan
Granted via a **UNIT component** referencing the unit id:
- **ADVANCE** — prepay a `quantity` × the `flatPrice`. FLAT units only: Slab and volume units are billed in arrear
  (an ADVANCE line with a SLAB or VOLUME unit is refused, 400).
- **ARREAR** — meter actual events, priced through the tiers (optionally [wallet-funded](wallet.md)).
See [`plans.md`](plans.md).

## Unit rules — charge some signals another price per unit (optional)
A unit can carry **rules** that charge the units of the unit signals that match their
conditions at the rule's price, instead of the unit's price — e.g. charge any upload
over 100 pages $0.25 a page (a bulk price), charge trial signals (`custom.plan` = `trial`) 0
(free), or charge big uploads the unit's provider cost plus 25% (a margin). The quantity is
not changed. It changes what the customer pays on a metered (arrear)
plan line; on an advance line the units are already paid for. Only set them up when the user
asks for it; a unit works without any.

Tools: `clocknext_list_unit_rules`, `clocknext_get_unit_rule`, `clocknext_create_unit_rule`,
`clocknext_update_unit_rule` — all by the unit's **id** (not its `agentKey`). There is no
delete: turn a rule off with `isActive: false`.

- **Order.** Rules run by `priority`, **1 first**; the first active rule that matches wins and
  only one rule applies. A signal no rule matches is priced on the unit. Creating with a
  `priority` inserts the rule there and moves the others down; leaving it out puts it last.
  The answer's `moved` lists the other rules whose place changed.
- **Price or margin.** `mode` is `PRICE` (the default) or `MARGIN` (since 2026-12-14). Send
  the value of the rule's mode only: a price with a margin is refused (400).
  - `PRICE`: `pricePerUnit`, USD, 0 to 1,000,000, decimals allowed; 0 makes the signal free.
    (Until 2026-12-13 a rule set a `quantity`; the API now refuses that field.)
  - `MARGIN`: `marginPercent`, -100 to 1,000,000,000. Each unit is charged the unit's provider
    cost per unit (`basePrice`) × (1 + `marginPercent` / 100): with a `basePrice` of $0.40 and
    25, $0.50 a unit. The unit needs a `basePrice` above 0 (check it with
    `clocknext_get_unit`; it is set on the unit in the Clocknext product), or the rule is
    refused (400). While the unit has a MARGIN rule, its `basePrice` can't go back to 0 (409).
  - An update that changes `mode` drops the old mode's value: send the new mode's value with it.
- **Conditions.** `fieldPath` + `operator` + `value` (always a string) + `joiner` (AND/OR).
  The fields are `quantity`, `customerId` (`EQ`/`NEQ`, a customer id of the
  workspace; a private unit's rule can't have a `customerId` condition: 400) and `custom.<key>` (needs `valueType`). The same conditions as another rule of the
  unit are refused (409) — update that rule instead.
- **Update is partial**, but `conditions` sent replaces the whole list.
- A signal that a composite bills still shows the rule, and is not counted on the unit.
- **Default status.** `enableByDefault` (default `true`) says whether the rule is **Enabled** or
  **Disabled** for the customers that have no override of their own. `false` applies the rule to no
  customer until you turn it on for one (`clocknext_set_customer_unit_rule_override` with `enabled: true`); `isActive: false` still
  turns it off for everyone. Changing `enableByDefault` later is **not retroactive**: a customer that
  already has the unit on an active plan (a free or on-hold plan counts), through a package or as a
  private unit keeps the state it has now; every other customer follows the new value, also one
  that buys the plan later. Say that before you change it on a live unit.
- It needs the Unit rules feature (a 403 naming `UNIT_RULES` otherwise) and takes effect on the
  next signal. Ask the user before creating one: it changes what their customers pay.

### One customer: turn a rule off, or charge them differently
Tools: `clocknext_list_customer_unit_rules`, `clocknext_set_customer_unit_rule_override`,
`clocknext_reset_customer_unit_rule_override`. The customer is named by `customerId` (the
Clocknext id) **or** `externalId` (the id the product gave it), never both.

- **List first.** It shows each rule with the customer's `override` (null: none) and `enabled` (the state
  that counts for them: the override's `enabled`, else the rule's `enableByDefault`), for the units on
  the customer's subscription. Setting an override works on any rule of the workspace.
- **Set.** `enabled: false` skips the rule **for this customer only** (the next matching rule, or
  the unit's own price, applies); it is not the rule's own `isActive`, which changes it for
  everyone. To charge them differently, send the value of the rule's mode: `pricePerUnitOverride`
  (USD, 0 to 1,000,000) on a `PRICE` rule, `marginOverride` (-100 to 1,000,000,000) on a `MARGIN`
  rule. A value of the other mode is refused (400). `enabled: true` turns the rule on for this customer; on a
  rule that is Disabled by default it is a real override that stays. The state the rule has
  by default (`enableByDefault`), sent with no value, is a reset.
- **Reset** removes the override and is safe to repeat: the customer follows the rule's default status
  again. The rule and other customers are not changed.
- Same feature (403 naming `UNIT_RULES`) and the same care: it changes what that customer pays,
  so say which customer and rule, and ask first.

## Common mistakes
- **Confusing unit-FLAT with a plan-FLAT.** Unit-FLAT is **per event**; a plan FLAT component is a
  **single** fee. See [`plans.md`](plans.md).
- **Using a unit for token usage.** Token-shaped spend is a [credit](credit.md).
- **Mixing up SLAB and VOLUME.** Re-read the table — the difference is large past tier 1.
- **A non-last tier with `upTo: null`, or a capped last tier.** The final tier — and only it —
  is `upTo: null`.
- **Metering units through the MCP.** It's the product's job at runtime.
