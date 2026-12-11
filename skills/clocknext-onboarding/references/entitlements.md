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

**Archive and restore follow what includes what.** A credit, outcome, unit or composite that an
active plan, package or composite includes can't be archived: 409 `ENTITLEMENT_IN_USE`, and the
error lists every one in the way (`usedBy`) — archive those, or drop the entitlement from them,
first. A plan, package or composite that includes an archived entitlement can't be restored:
409 `INCLUDES_ARCHIVED_ENTITLEMENT` (`archivedEntitlements`) — unarchive those first. A private
entitlement is never refused this way (it is never on a plan).

## Private entitlements — for one customer only
Everything above is built for **plans**: the same credit, outcome, unit or composite is sold to
every customer on the plan. Sometimes one customer has a deal the plans don't — "Acme gets
its own 10,000-report bundle at $0.08 a report" — and changing a plan for one customer would
change it for everyone. That is a **private entitlement**: a credit / outcome / unit /
composite made with `private: true`, for **one customer only**. It never goes on a plan, and
it can't be made public later.

Giving it to the customer adds **one more line** to that customer's **running subscription**
(not a free plan, not on hold, not ending):
- **Advance** — the customer pays quantity × its price at the start of each cycle. The line
  is active **at once** with 0 (the customer can use it, going below 0), the first invoice is
  raised **at once**, and paying it adds the quantity. With `term: ONE_TIME` it is billed and
  granted **once**, on that first invoice, and never again (no rollover). A slab or volume unit
  can't be Advance: Slab and volume units are billed in arrear.
- **Metered** (arrear) — billed at the end of each cycle for what was used. Never ONE_TIME.

One customer holds it, and **keeps** it: there is no remove. A plan change carries it over to
the new plan. When the customer has **no plan** (cancelled, hold ran out, plan-change invoice
voided or unpaid, or a free plan), the unused balance is written off and the customer keeps it
(`customer.status: "NO_PLAN"`); their next plan that is not free takes it over and bills the
Advance ones on its first invoice.

**When to reach for it:** a negotiated, one-customer price or allowance, on top of the plan the
customer already has. **When not to:** if two customers would get the same thing, it's a plan
(or a plan line) — make it public and put it on a plan.

How, step by step — each its own approved step, like everything else:
1. Create it with `private: true` **and** `customer` (the customer, `billingMode`, and
   `quantity` for Advance) — `private: true` without `customer` is refused
   (`clocknext_create_credit` / `_outcome` / `_unit` / `_composite`). Manually in the
   Clocknext, tick **Private** in the same New form and pick the customer.
2. A private entitlement nobody holds (for example a duplicate) is given later with
   `clocknext_add_customer_to_credit` (and `_outcome` / `_unit` / `_composite`). ⛔ **An Advance add raises a real invoice at once**
   (paid from the customer's invoice balance, then their saved card when auto-payment is on).
   Ask for it **alone**, naming the customer, the quantity and the amount — the same rule as the
   purchase gate. A metered add bills at cycle end, but it is still real billing: ask too.
3. There is no remove: the customer keeps it. Archiving it is the only way its line leaves the
   customer's plan: on archive their line ends (Advance: what is left is written off and an
   unpaid add invoice is voided; Metered: the use so far is billed at the cycle end), and the
   customer stays its holder (`customer.status: "ARCHIVED"`). Unarchiving opens their line again
   on their running plan (Advance: at 0 with its own invoice), or as `NO_PLAN` with no plan.

`clocknext_get_credit` (and the other gets and lists) show `private` and `customer` (who holds
it, how it's billed, and `status`: `ACTIVE`, `NO_PLAN` while the customer has no plan, or `ARCHIVED` while it is archived).

## Pricing is always model-grounded
Credit and outcome prices are **computed from a model mixer**, never hand-typed — see
[`pricing-and-models.md`](pricing-and-models.md) for the formula and the enable-a-model step.
Unit prices are set directly (they're not token-based). Wallet carries no price of its own —
plain wallet spend is raw cost; wallet-funded metered usage debits at the funded entitlement's
customer price.
