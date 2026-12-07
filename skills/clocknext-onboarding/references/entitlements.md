# Entitlements & billing building blocks — the map

Clocknext bills a product out of a small set of building blocks. This file is the **decision
guide** — what each one is, and which to reach for. Each has its own deep reference (pricing
math, exact MCP tool fields, runtime signal, worked examples); open the one you're working on.

Ground anything you're unsure about in the docs first: call `clocknext_search_docs`
and then `clocknext_get_doc` for the matching result. This is a curated summary, not the
source of truth.

## The blocks

| Block | Kind | One-line | Deep reference |
| --- | --- | --- | --- |
| **Credit** | catalogue entitlement | Token-metered balance, drawn down per call by real token cost (+ your margin). | [`credit.md`](credit.md) |
| **Outcome** | catalogue entitlement | Billed once per *completed* multi-step LLM deliverable. | [`outcome.md`](outcome.md) |
| **Unit** | catalogue entitlement | Fixed price per *event*, no tokens — FLAT / SLAB / VOLUME pricing. | [`unit.md`](unit.md) |
| **Composite** | catalogue + plan component | Several credits/outcomes/units bundled and billed as **ONE** thing, per completed occurrence. | [`composite.md`](composite.md) |
| **Wallet** | plan component | Prepaid USD balance. Plain wallet signals debit at **raw** model cost (no margin); when it funds metered usage (`useWalletForArrear`) it debits the **customer price — margin included**. | [`wallet.md`](wallet.md) |
| **Flat** | plan component | A one-off fee on the plan (e.g. setup). | [`plans.md`](plans.md) |
| **Plan** | the wrapper | Bundles the above into what a customer subscribes to and pays for. | [`plans.md`](plans.md) |

**Catalogue entitlements** (credit / outcome / unit) are created and priced on their own, then
referenced by a plan. **Wallet** and **flat** aren't catalogue objects — they exist only as
components *inside* a plan. A **composite** is both: it is created in the catalogue like an
entitlement, but it wraps entitlements that already exist and only bills once a plan sells it
as a component. See [`plans.md`](plans.md) for how it all composes.

Reach for a composite only **after** the individual meters are settled — it is priced on top
of them, so there is nothing to bundle until they exist.

## Which one? — decide by how the customer's billing "sounds"

- *"credits" / "tokens" / "pay for AI usage"* → **Credit**. Variable, token-shaped spend with a
  margin. → [`credit.md`](credit.md)
- *"$X per job / per workflow / per result / per document processed"*, where the job is several
  LLM steps → **Outcome**. You charge only when the whole thing finishes. → [`outcome.md`](outcome.md)
- *"$X per report / per seat / per export / per action"* — a discrete event with **no tokens**
  → **Unit**. Flat per event, or tiered (SLAB/VOLUME). → [`unit.md`](unit.md)
- *"top up a balance and burn it down at cost"* → **Wallet** (prepaid, no margin). → [`wallet.md`](wallet.md)
- *"a setup / onboarding fee"* → a **FLAT** plan component (≠ a unit priced FLAT). → [`plans.md`](plans.md)

### The two easy-to-confuse pairs — get these right
- **Unit-FLAT vs plan-FLAT.** A **unit** priced FLAT charges **per event** (10 exports = 10×).
  A **plan FLAT component** is a **single** charge on the plan (one setup fee). Different things.
- **Outcome step vs unit.** Every **outcome step is an LLM step** (token-priced). A fixed-cost,
  non-LLM event (an upload, an export) is a **unit**, never an outcome step.

## Mixing them
A product can use several blocks, and more than one of each — e.g. a "chat" **credit** + a
"reports" **unit** + a "contract-review" **outcome**, all bundled in one plan with a prepaid
**wallet**. Create each catalogue entitlement one at a time (confirm each), then assemble the
plan. Loop until the user says the catalogue is complete.

## Private entitlements — for one customer only
Everything above is built for **plans**: the same credit, outcome, unit or composite is sold to
every customer on the plan. Sometimes one customer has a deal the plans don't — "Acme gets
its own 10,000-report bundle at $0.08 a report" — and changing a plan for one customer would
change it for everyone. That is a **private entitlement**: a credit / outcome / unit /
composite made with `private: true`, for **one customer only**. It never goes on a plan, and
it can't be made public later.

Giving it to the customer adds **one more line** to that customer's **running subscription**
(not a free plan, not on hold, not ending):
- **Advance** — the customer pays quantity × its price at the start of each cycle. The first
  invoice is raised **at once**; the line starts when it is paid.
- **Metered** (arrear) — billed at the end of each cycle for what was used.

Only one customer holds it at a time. A plan change carries it over to the new plan (a free
plan can't take it — remove it first).

**When to reach for it:** a negotiated, one-customer price or allowance, on top of the plan the
customer already has. **When not to:** if two customers would get the same thing, it's a plan
(or a plan line) — make it public and put it on a plan.

How, step by step — each its own approved step, like everything else:
1. Create it with `private: true` (`clocknext_create_credit` / `_outcome` / `_unit` /
   `_composite`). Manually in the Clocknext, tick **Private** in the same New form.
2. Give it to the customer — either in the same create (`customer`: the customer, `billingMode`,
   and `quantity` for Advance) or later with `clocknext_add_customer_to_credit` (and
   `_outcome` / `_unit` / `_composite`). ⛔ **An Advance add raises a real invoice at once**
   (paid from the customer's invoice balance, then their saved card when auto-payment is on).
   Ask for it **alone**, naming the customer, the quantity and the amount — the same rule as the
   purchase gate. A metered add bills at cycle end, but it is still real billing: ask too.
3. To end it: `clocknext_remove_customer_from_credit` (and `_outcome` / `_unit` / `_composite`),
   or Remove on the customer's page (`{base}/customers`). It ends **at once**: metered usage so
   far is still billed; an Advance line's unused balance is **written off, no refund**; an
   unpaid Advance invoice is voided. ⛔ Ask for it alone too — it changes what a real customer
   is billed.

`clocknext_get_credit` (and the other gets and lists) show `private` and `customer` (who holds
it, how it's billed, and whether it is still waiting for its first payment).

## Pricing is always model-grounded
Credit and outcome prices are **computed from a model mixer**, never hand-typed — see
[`pricing-and-models.md`](pricing-and-models.md) for the formula and the enable-a-model step.
Unit prices are set directly (they're not token-based). Wallet carries no price of its own —
plain wallet spend is raw cost; wallet-funded metered usage debits at the funded entitlement's
customer price.
