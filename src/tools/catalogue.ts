import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ClocknextApi } from "../api";
import { errMsg, errorResult, jsonResult } from "./util";
import { PRIVATE_CREATE_RULES, privateCreateFields, privateCreateShape } from "./customer-entitlements";
import { listPageArgs, listPageRules } from "./list-page";

/**
 * Operate-mode catalogue tools — CRUD (create / read / update / archive) over the
 * /api/v1 catalogue resources: plans, credits, outcomes, units. These MUTATE the
 * organisation's billing configuration, so they go through the MCP's own API
 * client (`src/api.ts`) rather than letting a model assemble raw API calls.
 *
 * Credit / outcome PRICING is model-grounded: the tool takes a `models` mixer
 * (enabled catalog model + avg tokens + input/output/cache/cache-write split),
 * checks it against the org's live models via list_models, and sends it as the
 * credit's / step's `modelBundle`. The SERVER works the base price out from that
 * bundle (and refuses a credit or new step without one) — an agent can never
 * hand-type an ungrounded price here. (The Clocknext product's mixer is still
 * the preferred, first-class way to price — it previews live; these tools are
 * the fallback and save the same bundle.)
 *
 * Every update tool is a PARTIAL update, like the API behind it: send the id
 * plus only the fields to change; everything left out keeps its stored value.
 *
 * "Archive" maps to `setActive(id, false)`: it stops new sales and keeps the item
 * for current customers. "Restore" (unarchive) sells it again. The public API
 * has no delete for a credit, an outcome, a unit or a plan.
 */

// ---------- shared field schemas ----------

/** One line of a pricing mixer: an enabled catalog model + how many tokens it
 *  uses on average, split across input/output/cache/cache-write as PERCENTAGES
 *  that total 100. The 100% rule is enforced here (refine) so a bad split is
 *  rejected at parse. */
const mixerLine = z
  .object({
    model: z
      .string()
      .min(1)
      .describe(
        "Enabled catalog model id from clocknext_list_models (e.g. 'gpt-4o'). Grounds the price in that model's live per-1M-token cost.",
      ),
    avgTokens: z
      .number()
      .positive()
      .describe("Average TOTAL tokens per credit / per step (input + output + cache combined)."),
    inputPct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .describe("Percent of avgTokens that are input tokens (whole number)."),
    outputPct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .describe("Percent that are output tokens (whole number)."),
    cachePct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .default(0)
      .describe("Percent that are cache-READ tokens (whole number). Default 0."),
    cacheWritePct: z
      .number()
      .int()
      .min(0)
      .max(100)
      .default(0)
      .describe(
        "Percent that are cache-WRITE tokens (whole number). Default 0. Only for a model that has a cache-write price (cacheWritePrice in clocknext_list_models); must be 0 otherwise.",
      ),
    tools: z
      .record(z.string().min(1), z.number().min(0).max(1_000_000_000))
      .optional()
      .describe(
        "Optional. The provider tools one LLM call uses on this model, on average: tool key → average quantity per response, 0 to 1,000,000,000, decimals allowed (e.g. { web_search: 2 }). Keys are those of the help docs' \"Tools a call used\": OpenAI web_search, web_search_preview, file_search, file_search_storage, container_1g/4g/16g/64g, chatkit_storage; Claude (Anthropic) web_search, web_fetch (free), code_execution (minutes: 5 per request that runs code), session_runtime (Managed Agents minutes); OpenRouter web_search (the model's own search, if it has a price), web_search_parallel, web_search_parallel_turbo, web_search_exa, web_search_exa_deep, web_search_exa_deep_reasoning, web_search_perplexity, web_fetch (free), web_fetch_exa, web_fetch_parallel, web_fetch_firecrawl, shell and bash (minutes). Their cost, average × the model's tool price, is in the base price (gpt-5.4, 1M input tokens at $2.50/M and web_search: 2 → 2.52; claude-sonnet-5-5, 1M input tokens at $2/M and code_execution: 5 → 2.004166665). A key the model has no price for (a typo, or another provider's key) is refused by the server (400) and nothing is saved.",
      ),
  })
  .refine(
    (l) => l.inputPct + l.outputPct + (l.cachePct ?? 0) + (l.cacheWritePct ?? 0) === 100,
    { message: "inputPct + outputPct + cachePct + cacheWritePct must total 100." },
  );

type MixerLine = {
  model: string;
  avgTokens: number;
  inputPct: number;
  outputPct: number;
  cachePct?: number;
  cacheWritePct?: number;
  tools?: Record<string, number>;
};

/**
 * One saved line of the Clocknext product's pricing calculator — the same shape
 * the product stores on a credit / outcome step as `modelBundle`. The server
 * prices the credit / step from it, and it is what makes the calculator show
 * the chosen models, their average tokens and the input / output / cache /
 * cache-write split when the credit is opened in the product.
 * `modelId` names the model the same way a usage signal's `usage.model` does
 * (`modelId` from GET /api/v1/models).
 */
type BundleEntry = {
  modelId: string;
  modelName: string;
  /** The line's token count — `averageTokensPerLLMCall` on the wire. */
  averageTokensPerLLMCall: number;
  input: number;
  output: number;
  cache: number;
  cacheWrite: number;
  /** Tool key → average quantity per response; only on a line with tools. */
  tools?: Record<string, number>;
};

/**
 * Turn a mixer into the `modelBundle` the server prices from, checking it
 * against the org's LIVE models first so the agent gets an actionable message:
 * a model that isn't enabled / is turned off, a split that doesn't total 100,
 * or a cache-write share on a model with no cache-write price are refused here.
 * Also works out the base price (USD) the server will arrive at, so a bundle
 * that would price at $0 is caught before it is sent.
 */
async function computeMixerBase(
  cnk: ClocknextApi,
  lines: readonly MixerLine[],
): Promise<
  | { ok: true; basePrice: number; bundle: BundleEntry[] }
  | { ok: false; error: string }
> {
  let models;
  try {
    models = await cnk.workspace.models({});
  } catch (err) {
    return { ok: false, error: `Could not load models to price against: ${errMsg(err)}` };
  }
  const byId = new Map(models.map((m) => [m.modelId.toLowerCase(), m]));

  let basePrice = 0;
  const bundle: BundleEntry[] = [];
  for (const line of lines) {
    const m = byId.get(line.model.toLowerCase());
    if (!m) {
      return {
        ok: false,
        error: `Model "${line.model}" isn't enabled in this workspace — enable it with clocknext_add_model, or check clocknext_list_models for the exact id.`,
      };
    }
    if (!m.isActive) {
      return {
        ok: false,
        error: `Model "${line.model}" is turned off — re-enable it before pricing against it.`,
      };
    }
    const cachePct = line.cachePct ?? 0;
    const cacheWritePct = line.cacheWritePct ?? 0;
    const total = line.inputPct + line.outputPct + cachePct + cacheWritePct;
    if (total !== 100) {
      return {
        ok: false,
        error: `For model "${line.model}", inputPct + outputPct + cachePct + cacheWritePct must total 100 (got ${total}).`,
      };
    }
    const cacheWritePrice = typeof m.cacheWritePrice === "number" ? m.cacheWritePrice : null;
    if (cacheWritePct > 0 && cacheWritePrice === null) {
      return {
        ok: false,
        error: `Model "${line.model}" has no cache-write price, so its cacheWritePct must be 0.`,
      };
    }
    // Prices are USD per 1,000,000 tokens (same basis as the pricing engine).
    const perToken =
      (line.inputPct / 100) * m.inputPrice +
      (line.outputPct / 100) * m.outputPrice +
      (cachePct / 100) * m.cachePrice +
      (cacheWritePct / 100) * (cacheWritePrice ?? 0);
    basePrice += (line.avgTokens * perToken) / 1_000_000;

    bundle.push({
      // The model's stored id, not the agent's spelling (the lookup ignores case).
      modelId: m.modelId,
      modelName: typeof m.modelName === "string" ? m.modelName : line.model,
      averageTokensPerLLMCall: line.avgTokens,
      input: line.inputPct,
      output: line.outputPct,
      cache: cachePct,
      cacheWrite: cacheWritePct,
      // Sent as given; an empty map is no tools, so no key. The server prices
      // them (GET /api/v1/models has no tool prices, so `basePrice` here is
      // the token part only) and refuses a key the model has no price for.
      ...(line.tools && Object.keys(line.tools).length > 0 ? { tools: { ...line.tools } } : {}),
    });
  }
  return { ok: true, basePrice, bundle };
}

// Plan component: flattened discriminated union. Every optional id / amount /
// quantity field also takes null, because that is how clocknext_get_plan reads
// them back (rollover always reads back as a boolean) — so a
// plan's entitlements can be sent straight back to clocknext_update_plan; the
// server counts null, a missing field and `rollover: false` as not sent.
// The per-type rules below are
// enforced by the server, not here: a field that doesn't fit the line's type
// and billingMode, an id that resolves to nothing, or an archived item newly
// added are all a 400 ValidationError naming the line and the field
// ("entitlements[0].quantity: required for ADVANCE CREDIT lines"), surfaced
// through errMsg with the status intact, so the field notes only have to guide
// the agent, not gate it.
const planComponent = z
  .object({
    id: z
      .string()
      .optional()
      .describe(
        "UPDATE only: the id of a saved line on this plan (from clocknext_get_plan), to update that line. Leave it out to match the saved line of the same type and item, or to add a new line. Ignored on create. Line ids stay the same across updates until the line is removed.",
      ),
    type: z
      .enum(["WALLET", "FLAT", "CREDIT", "OUTCOME", "UNIT", "COMPOSITE"])
      .describe(
        "The meter type of this entitlement line. COMPOSITE sells a composite: set compositeId.",
      ),
    billingMode: z
      .enum(["ADVANCE", "ARREAR"])
      .describe(
        "ADVANCE bills up-front for the cycle (grants amount/quantity); ARREAR meters and bills what was consumed.",
      ),
    amount: z
      .number()
      .nullish()
      .describe(
        "USD. REQUIRED on a FLAT line (one-off fee, above 0) and on an ADVANCE WALLET line (prepaid balance granted each cycle; send 0 for an empty wallet, e.g. one carried only to fund metering). Not allowed on any other line. Plain wallet signals debit the wallet at raw model cost — no margin; ARREAR usage paid from the wallet (useWalletForArrear) debits it at customer price, margin included.",
      ),
    creditId: z
      .string()
      .nullish()
      .describe("CREDIT only: id of an existing, active credit (clocknext_list_credits)."),
    outcomeId: z
      .string()
      .nullish()
      .describe("OUTCOME only: id of an existing, active outcome (clocknext_list_outcomes)."),
    unitId: z
      .string()
      .nullish()
      .describe("UNIT only: id of an existing, active unit (clocknext_list_units)."),
    compositeId: z
      .string()
      .nullish()
      .describe(
        "COMPOSITE only: id of an existing, active composite (clocknext_list_composites). Plans read back with this same field, so a get_plan → update_plan round-trip keeps it. This line is the ONLY thing that makes a composite bill — the catalogue entry alone charges nobody.",
      ),
    quantity: z
      .number()
      .nullish()
      .describe(
        "REQUIRED on an ADVANCE CREDIT/OUTCOME/UNIT/COMPOSITE line: the quantity granted each cycle (whole number; 0 is allowed — the entitlement exists and can be topped up by hand). Not allowed on any other line (leave it out for ARREAR). For COMPOSITE + ADVANCE it is a prepaid POOL of composite-occurrence slots shared across the wrapped items: each distinct tag value claims one slot on completion, repeats reuse it; running past the pool is allowed and carries as debt into the next cycle.",
      ),
    rollover: z
      .boolean()
      .optional()
      .describe(
        "RECURRING ADVANCE CREDIT/OUTCOME/UNIT/COMPOSITE/WALLET only: carry what's left this cycle into the next one instead of resetting. Default false. `true` on a FLAT, ARREAR or ONE_TIME line, or on any line of a FREE plan, is refused (400).",
      ),
    term: z
      .enum(["RECURRING", "ONE_TIME"])
      .optional()
      .describe(
        "ADVANCE CREDIT/OUTCOME/UNIT/COMPOSITE lines of a paid plan only. RECURRING (default): billed and granted every cycle. ONE_TIME: billed and granted once, on the first invoice, never again; its balance carries over, and it has no rollover. ONE_TIME on an ARREAR, WALLET or FLAT line, or on a FREE plan, is refused (400). Plans read it back on every line.",
      ),
  })
  .describe("One entitlement line in the plan.");

const unitTier = z.object({
  id: z
    .string()
    .optional()
    .describe(
      "UPDATE only: the id of a saved tier (from clocknext_get_unit), to update it. Leave it out to match the saved tier at the same position, or to add a new tier. Tier ids stay the same across updates until the tier is removed.",
    ),
  upTo: z
    .number()
    .nullable()
    .describe(
      "Upper bound of this tier (whole number, rising tier by tier). The LAST tier must be null ('and above'), and only the last.",
    ),
  price: z.number().describe("Price for this tier."),
});

// ---------- per-resource create input shapes ----------
// The update tools take the same fields, every one optional (see
// `partialShape`), because every update is a partial update.

const planInput: z.ZodRawShape = {
  name: z.string().describe("Plan name."),
  description: z.string().nullish().describe("Optional description."),
  billingCycle: z
    .enum(["MONTHLY", "QUARTERLY", "SEMI_ANNUAL", "YEARLY", "FREE"])
    .describe(
      "Billing cadence. FREE is a one-time grant with no invoice. On update it can't change while the plan has customers (409 BILLING_CYCLE_LOCKED).",
    ),
  carryForward: z
    .boolean()
    .optional()
    .describe(
      "DEPRECATED — still accepted for back-compat but no longer read by the backend; setting it has no effect (carry-forward is fixed policy now: wallet money carries, allowances reset).",
    ),
  useWalletForArrear: z
    .boolean()
    .optional()
    .describe(
      "Pay metered usage from the wallet. Default false. On update it can't change while the plan has customers (409 WALLET_FUNDING_LOCKED). When true, every metered (ARREAR) CREDIT/OUTCOME/UNIT/COMPOSITE line is paid FROM the customer's prepaid WALLET as usage happens — one invoice per cycle — instead of a separate arrear invoice at cycle end. The wallet may go negative mid-cycle; the next cycle's wallet top-up absorbs the overdraft. Backend rejects it (400) unless ALL THREE hold: (1) the plan has at least one ARREAR credit/outcome/unit/composite component; (2) the plan has a WALLET component; (3) that WALLET component is billingMode ADVANCE (a metered/ARREAR wallet is refused as double-billing). Margin is PRESERVED: wallet-funded ARREAR usage debits the wallet at the CUSTOMER price (margin included) — only plain type:'wallet' signals debit at raw model cost with no margin.",
    ),
  cost: z
    .number()
    .min(0)
    .optional()
    .describe(
      "The plan's total price per billing cycle (USD). Leave it out to price the plan at the sum of its ADVANCE lines; send it only when the user wants a different headline price (e.g. 299 instead of 300.42) — the server stores the difference as the read-only `priceAdjustment`. Must be left out (or 0) on a FREE plan or a plan with nothing paid in advance. On update: without `cost` the plan keeps its saved price, unless the entitlements you send really change (a line added or removed, or a line's billingMode, quantity, amount or rollover changed) — then it resets to the sum of the new ADVANCE lines at today's prices.",
    ),
  entitlements: z
    .array(planComponent)
    .min(1)
    .describe(
      "At least one entitlement line. CREDIT/OUTCOME/UNIT lines reference an existing resource by id, and COMPOSITE references an existing composite by compositeId — create those first. The plan's currency is the workspace's primary currency; it isn't set here.",
    ),
};

const creditInput: z.ZodRawShape = {
  name: z.string().min(1).describe("Credit name."),
  agentKey: z
    .string()
    .min(1)
    .describe(
      "Stable key you report credit usage against (sent as `agentKey` when recording usage), saved and matched exactly as sent (case included). The credit's durable identity — chars [A-Za-z0-9._-]; a rename never changes it.",
    ),
  models: z
    .array(mixerLine)
    .min(1)
    .describe(
      "Model mixer that GROUNDS the price — one or more enabled catalog models with avg tokens + input/output/cache split. The tool reads live prices and computes the base cost; never type a raw price.",
    ),
  marginPercent: z
    .number()
    .min(-100)
    .describe(
      "Markup over the computed base cost, as a percent (100 = double the base = pricePerCredit; negative discounts, down to -100 = free).",
    ),
  description: z.string().nullish().describe("Optional human-readable description."),
};

const outcomeStep = z.object({
  id: z
    .string()
    .optional()
    .describe(
      "UPDATE only: the existing step's id (from clocknext_get_outcome). Leave it out for a new step. A step sent without an id but with an existing step's agentKey is matched to that step anyway.",
    ),
  name: z.string().min(1).describe("Step name (unique within the outcome)."),
  agentKey: z
    .string()
    .min(1)
    .describe(
      "Stable key you report this outcome step against (sent as `agentKey` when recording usage), saved and matched exactly as sent (case included). Chars [A-Za-z0-9._-].",
    ),
  models: z
    .array(mixerLine)
    .min(1)
    .optional()
    .describe(
      "Model mixer grounding THIS step's price — REQUIRED for a new step. On update, leave it out to keep an existing step's current price. Every outcome step is an LLM step — a non-LLM, fixed-cost event is a UNIT, not an outcome step.",
    ),
});

const outcomeInput: z.ZodRawShape = {
  name: z.string().min(1).describe("Outcome name."),
  agentKey: z
    .string()
    .min(1)
    .describe(
      "The OUTCOME's own stable key — REQUIRED, unique org-wide, matched exactly (case included), chars [A-Za-z0-9._-]. Distinct from a step's agentKey and in a separate namespace: usage is still reported against a STEP's key, never this one. This identifies the outcome itself (mirrors a credit's agentKey); a rename never changes it.",
    ),
  description: z.string().nullish().describe("Optional human-readable description."),
  marginPercent: z
    .number()
    .min(-100)
    .describe(
      "Markup over the summed step base costs, as a percent (100 = double = pricePerOutcome; negative discounts, down to -100).",
    ),
  steps: z
    .array(outcomeStep)
    .min(1)
    .max(50)
    .describe("1–50 steps, each grounded by its own model mixer. Step names and agent keys must each be unique."),
};

const unitInput: z.ZodRawShape = {
  name: z.string().min(1).describe("Unit name."),
  agentKey: z
    .string()
    .min(1)
    .describe(
      "Stable key consumption is reported against (sent as `agentKey` when recording unit usage), saved and matched exactly as sent (case included). The unit's durable identity — unique org-wide, chars [A-Za-z0-9._-]; a rename never changes it.",
    ),
  pricingType: z
    .enum(["FLAT", "SLAB", "VOLUME"])
    .describe("FLAT = a single per-event price. SLAB/VOLUME = tiered pricing."),
  flatPrice: z.number().min(0).optional().describe("FLAT only: price per event. Default 0."),
  tiers: z
    .array(unitTier)
    .min(1)
    .max(50)
    .optional()
    .describe("SLAB/VOLUME only: 1–50 tiers, ordered by rising upTo; the last one (and only it) has upTo:null."),
  description: z.string().nullish().describe("Optional human-readable description."),
};

// ---------- the CRUD factory ----------

interface Api {
  /** One cursor page (`GET <base>`), newest first; always sends `limit`. */
  page: (params: { active?: boolean; limit?: number; cursor?: string }) => Promise<{ items: unknown[]; nextCursor: string | null }>;
  get: (id: string) => Promise<unknown>;
  create: (input: unknown) => Promise<unknown>;
  update: (id: string, input: unknown) => Promise<unknown>;
  setActive: (id: string, active: boolean) => Promise<unknown>;
  /** A create with `customer` (SE-622): answers the whole result, so the
   *  `purchase` and `invoice` reach the agent next to the item. */
  createWithCustomer?: (input: unknown) => Promise<Record<string, unknown>>;
}

/** Transforms tool args into the API create / update payload — used by credit /
 *  outcome to turn a `models` mixer into a `modelBundle`. Returns an error
 *  string (surfaced to the caller) instead of throwing. */
type PriceInput = (
  args: Record<string, unknown>,
) => Promise<Record<string, unknown> | { error: string }>;

/** The update tools take the create fields with every one optional: an update
 *  is partial, so only the fields the agent sends change. */
function partialShape(shape: z.ZodRawShape): z.ZodRawShape {
  const partial: z.ZodRawShape = {};
  for (const [key, field] of Object.entries(shape)) {
    partial[key] = (field as z.ZodTypeAny).optional();
  }
  return partial;
}

/** The arguments the agent actually sent — `undefined` fields dropped, so a
 *  left-out field is left out of the PATCH body too. */
function definedOnly(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function registerCrud(
  server: McpServer,
  opts: {
    resource: string; // singular, e.g. "plan"
    plural: string; // e.g. "plans"
    api: Api;
    input: z.ZodRawShape;
    desc: { list: string; get: string; create: string; update: string; archive: string };
    /** Builds the create body from the tool args. */
    priceCreate?: PriceInput;
    /** Builds the (partial) update body from the tool args. */
    priceUpdate?: PriceInput;
    /** Takes `private` and `customer` on create (SE-622) — credit, outcome,
     *  unit. Never on update: `private` can't change after the create. */
    privateOnCreate?: boolean;
  },
): void {
  const { resource, plural, api, input, desc, priceCreate, priceUpdate, privateOnCreate } = opts;

  server.registerTool(
    `clocknext_list_${plural}`,
    {
      title: `Clocknext: list ${plural}`,
      description: [desc.list, "", "Paging:", listPageRules(plural)].join("\n"),
      inputSchema: listPageArgs(
        plural,
        `Filter by active state: true = only active ${plural}, false = only archived ${plural}, omit = both.`,
      ),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ active, limit, cursor }) => {
      try {
        const page = await api.page({ active, limit, cursor });
        // The server filters `active` strictly (SE-194); the check here only
        // guards against an older server that ignored `active=false`.
        const filtered =
          active === undefined
            ? page.items
            : (page.items as { isActive?: boolean }[]).filter((r) => r.isActive === active);
        return jsonResult({
          count: filtered.length,
          [plural]: filtered,
          nextCursor: page.nextCursor,
        });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    `clocknext_get_${resource}`,
    {
      title: `Clocknext: get ${resource}`,
      description: desc.get,
      inputSchema: { id: z.string().describe(`The ${resource} id.`) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        return jsonResult(await api.get(id));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    `clocknext_create_${resource}`,
    {
      title: `Clocknext: create ${resource}`,
      description: desc.create,
      inputSchema: privateOnCreate ? { ...input, ...privateCreateShape } : input,
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        // Checked before pricing, so a bad `private` / `customer` sends nothing.
        let extra: Record<string, unknown> = {};
        if (privateOnCreate) {
          const fields = privateCreateFields(args);
          if ("error" in fields) return errorResult(fields.error);
          extra = fields.fields;
        }
        const { private: _private, customer: _customer, ...rest } = args as Record<string, unknown>;
        let payload: Record<string, unknown> = definedOnly(rest);
        if (priceCreate) {
          const priced = await priceCreate(rest);
          if ("error" in priced) return errorResult(priced.error as string);
          payload = priced;
        }
        payload = { ...payload, ...extra };
        if (payload.customer !== undefined && api.createWithCustomer) {
          return jsonResult(await api.createWithCustomer(payload));
        }
        const res = await api.create(payload);
        return jsonResult(res ?? { ok: true });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    `clocknext_update_${resource}`,
    {
      title: `Clocknext: update ${resource}`,
      description: desc.update,
      inputSchema: {
        id: z.string().describe(`The ${resource} id to update.`),
        ...partialShape(input),
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const { id, ...rest } = args as { id: string } & Record<string, unknown>;
        let payload: Record<string, unknown> = definedOnly(rest);
        if (priceUpdate) {
          const priced = await priceUpdate(payload);
          if ("error" in priced) return errorResult(priced.error as string);
          payload = priced;
        }
        if (Object.keys(payload).length === 0) {
          return errorResult(`Nothing to update — pass the ${resource} id plus at least one field to change.`);
        }
        const res = await api.update(id, payload);
        return jsonResult(res ?? { ok: true });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    `clocknext_archive_${resource}`,
    {
      title: `Clocknext: archive ${resource}`,
      description: desc.archive,
      inputSchema: { id: z.string().describe(`The ${resource} id to deactivate (soft-archive — reversible, not a delete).`) },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ id }) => {
      try {
        const res = await api.setActive(id, false);
        return jsonResult(res ?? { ok: true, archived: id });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    `clocknext_unarchive_${resource}`,
    {
      title: `Clocknext: unarchive ${resource}`,
      description: [
        `Reactivate an archived ${resource} (sets isActive→true) — the reverse of clocknext_archive_${resource}. Same identity, same definition; nothing is re-priced or rewritten.`,
        "",
        "Rules:",
        `- This and clocknext_archive_${resource} are the only way to change active state — no update tool takes isActive.`,
        `- Prefer this over creating a replacement: agentKeys/identities are unique org-wide, so a parked ${resource} must be revived, never duplicated.`,
        resource === "plan"
          ? "- Refused with 409 `INCLUDES_ARCHIVED_ENTITLEMENT` (nothing is restored) while the plan includes an archived credit, outcome, unit or composite. The error lists every one (`archivedEntitlements`): unarchive them first, then unarchive the plan."
          : `- A private ${resource} that a customer holds: their line opens again — at once on their running plan (Advance: at 0 with its own invoice; paying it adds the quantity), when the renewal is paid if the plan is on hold, or as \`NO_PLAN\` until their next paid plan.`,
      ].join("\n"),
      inputSchema: { id: z.string().describe(`The ${resource} id to reactivate.`) },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ id }) => {
      try {
        const res = await api.setActive(id, true);
        return jsonResult(res ?? { ok: true, unarchived: id });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );
}

// ---------- credit / outcome payload builders ----------

/** The plain fields a credit body carries besides its pricing. */
const CREDIT_FIELDS = ["name", "agentKey", "marginPercent", "description"] as const;

/** Copies `keys` from `args` when present (an update leaves the rest out). */
function pick(args: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out;
}

/** A credit body: its fields plus, when a mixer was given, the `modelBundle`
 *  the server prices it from. `requireModels` is true for create. */
async function creditBody(
  cnk: ClocknextApi,
  args: Record<string, unknown>,
  requireModels: boolean,
): Promise<Record<string, unknown> | { error: string }> {
  const body = pick(args, CREDIT_FIELDS);
  const models = args.models as MixerLine[] | undefined;
  if (models === undefined) {
    if (requireModels) return { error: "Pass `models` — a credit is priced from a model mixer." };
    return body;
  }
  const priced = await computeMixerBase(cnk, models);
  if (!priced.ok) return { error: priced.error };
  if (priced.basePrice <= 0) {
    return {
      error:
        "Credit priced to $0 — the mixer's model(s) have no catalog price, so usage would meter at zero revenue. Set their pricing on the Models page first, then retry.",
    };
  }
  return { ...body, modelBundle: priced.bundle };
}

/** The plain fields an outcome body carries besides its steps. */
const OUTCOME_FIELDS = ["name", "agentKey", "marginPercent", "description"] as const;

type StepArgs = { id?: string; name: string; agentKey: string; models?: MixerLine[] };

/** An outcome body: its fields plus, when `steps` was given, every step with
 *  its `modelBundle`. A step with no `models` is only allowed on update, where
 *  it keeps that existing step's price (`requireModels` is true for create). */
async function outcomeBody(
  cnk: ClocknextApi,
  args: Record<string, unknown>,
  requireModels: boolean,
): Promise<Record<string, unknown> | { error: string }> {
  const body = pick(args, OUTCOME_FIELDS);
  const steps = args.steps as StepArgs[] | undefined;
  if (steps === undefined) {
    if (requireModels) return { error: "Pass `steps` — an outcome needs at least one step." };
    return body;
  }
  const outSteps: Record<string, unknown>[] = [];
  for (const step of steps) {
    const outStep: Record<string, unknown> = { name: step.name, agentKey: step.agentKey };
    if (step.id !== undefined) outStep.id = step.id;
    if (step.models === undefined) {
      if (requireModels) {
        return { error: `Step "${step.name}": pass \`models\` — a new step is priced from a model mixer.` };
      }
      outSteps.push(outStep);
      continue;
    }
    const priced = await computeMixerBase(cnk, step.models);
    if (!priced.ok) return { error: `Step "${step.name}": ${priced.error}` };
    if (priced.basePrice <= 0) {
      return {
        error: `Step "${step.name}" priced to $0 — give it real token usage, or model a fixed-cost/non-LLM event as a UNIT instead of an outcome step.`,
      };
    }
    outStep.modelBundle = priced.bundle;
    outSteps.push(outStep);
  }
  return { ...body, steps: outSteps };
}

// ---------- shared rule text ----------

/** SE-694: the refusal message the server sends for a slab or volume unit paid in advance. */
const SLAB_TEXT = "Slab and volume units are billed in arrear";

const PARTIAL_UPDATE_RULE =
  "- Partial update: pass the id plus ONLY the fields to change; everything you leave out keeps its stored value. Lists you do send (steps, tiers, entitlements) are the complete new list. Active state isn't an update field — use the archive / unarchive tools.";

// ---------- wire the four resources ----------

export function registerCatalogueTools(server: McpServer, cnk: ClocknextApi): void {
  registerCrud(server, {
    resource: "plan",
    plural: "plans",
    api: {
      page: (p) => cnk.plans.page(p),
      get: (id) => cnk.plans.get(id),
      create: (i) => cnk.plans.create(i as never),
      update: (id, i) => cnk.plans.update(id, i as never),
      setActive: (id, a) => cnk.plans.setActive(id, a),
    },
    input: planInput,
    desc: {
      list: "List the organisation's billing plans (id, name, billing cycle, cost, currency, active, entitlements). Find a plan id, or see what's on offer. Pass active=true for only sellable plans, active=false for only archived ones.",
      get: "Get one plan's configuration by id — its `entitlements` (wallet/credit/outcome/unit/flat/composite lines, each with its id, quantity/amount, rollover and term: RECURRING or ONE_TIME), billing cycle, cost (the first invoice), recurringCost (each renewal: cost less the ONE_TIME lines), priceAdjustment, useWalletForArrear, currency and active state. A composite line reads back as type COMPOSITE with its compositeId, so a read→edit→update round-trip keeps it.",
      create: [
        "Create a billing plan bundling one or more `entitlements`: WALLET (prepaid USD balance, debited at raw model cost — no margin), FLAT (one-off fee), CREDIT/OUTCOME/UNIT entitlements referencing an existing resource by id, or COMPOSITE referencing an existing composite by compositeId.",
        "",
        "Rules:",
        "- Create referenced credits/outcomes/units first (clocknext_create_credit / _outcome / _unit), then pass their ids. Every item referenced must be active.",
        "- To SELL a composite, add a COMPOSITE entitlement with the composite's id as compositeId (clocknext_list_composites). This is the only thing that makes a composite bill — the catalogue entry alone charges nobody, errors nowhere, and looks configured. For ADVANCE, its quantity is a prepaid POOL of occurrence slots shared across the wrapped items.",
        "- Each entitlement's billingMode is ADVANCE (up-front grant) or ARREAR (metered). An ADVANCE credit/outcome/unit/composite line needs `quantity` (0 is allowed); an ADVANCE WALLET line needs `amount` (0 is allowed); a FLAT line needs `amount` above 0. A field that doesn't fit the line is refused (400), never dropped.",
        "- Set rollover:true on an ADVANCE credit/outcome/unit/composite/wallet line to carry what's left into the next cycle.",
        "- Set term:'ONE_TIME' on an ADVANCE credit/outcome/unit/composite line to bill and grant it once, on the first invoice, never again (no rollover on it). Leave term out for RECURRING (every cycle). A paid plan may be all ONE_TIME.",
        `- ${SLAB_TEXT}: a SLAB or VOLUME unit can only be an ARREAR line (ADVANCE is refused, 400).`,
        "- The price (`cost`) is the first invoice: the sum of the ADVANCE lines. Send `cost` only to set a different total. The plan answers `recurringCost`: what each renewal costs (cost less the ONE_TIME lines).",
        "- Set useWalletForArrear:true to pay metered (ARREAR) usage from the plan's prepaid WALLET as it happens (one invoice/cycle, wallet may go negative) instead of a separate cycle-end arrear invoice. Requires >=1 ARREAR credit/outcome/unit/composite AND an ADVANCE WALLET component, or the backend rejects it (400).",
        "- FREE plans must be ADVANCE-only with no FLAT component, and never roll over.",
        "- A plan name already in use is refused (409). The currency is the workspace's primary currency (Settings → Organization → Currencies); it can't be chosen here.",
        "- Creates a real, sellable plan — get pricing right first. Prefer the plan builder in the Clocknext product (https://billing.clocknext.com/plans); this is the fallback.",
      ].join("\n"),
      update: [
        "Update a plan by id.",
        "",
        "Rules:",
        PARTIAL_UPDATE_RULE,
        "- `entitlements`, if sent, replaces ALL lines: re-send every line you want to keep, COMPOSITE lines included — dropping one unsells that composite. Easiest: read it with clocknext_get_plan, edit the list, send it back as-is (ids, compositeId and rollover included).",
        "- Line ids stay the same: a line sent with its `id` updates that line; one sent without an `id` updates the saved line of the same type and item. Only a new line gets a new id; a saved line left out is removed. An unknown `id`, the same `id` twice, or an `id` sent with a different type or item is a 400.",
        "- ONE_TIME and RECURRING lines, `recurringCost` and the slab/volume rule are as in clocknext_create_plan.",
        "- Price: without `cost` the plan keeps its saved price, unless the lines really change (added, removed, or a billingMode/quantity/amount/rollover/term changed) — then it resets to the sum of the new ADVANCE lines at today's prices. Sending the same lines back keeps the price.",
        "- An item already on the plan may stay even if since archived; a newly added one must be active.",
        "- Changes apply to new purchases. A customer who already has the plan keeps their own copy of it until it is synced: no tool here does that. For one customer: `planSyncs.create()` of the Clocknext SDK (POST /api/v1/plan-syncs), or Sync Plan in the customer's menu in the Clocknext product. For every customer of the plan: `planSyncs.createBulk()` (POST /api/v1/plan-syncs/bulk), or Sync All Customers in the plan's menu. It can bill the customers, and the bulk one has no preview, so preview a customer first.",
        "- A plan with customers keeps its billingCycle and its useWalletForArrear: another value is refused with 409 BILLING_CYCLE_LOCKED or WALLET_FUNDING_LOCKED, and nothing of the update is saved. Create a new plan with the new value instead.",
        "- carryForward is deprecated and ignored.",
      ].join("\n"),
      archive: [
        "Archive a plan (isActive→false) — the API never deletes; this is how a plan is retired.",
        "",
        "Rules:",
        "- History is kept and customers already on it are unaffected; it just becomes unsellable and drops out of active lists.",
        "- Reversible: reactivate with clocknext_unarchive_plan.",
        "- Unrelated to cancelling a customer's purchase or ending a subscription.",
      ].join("\n"),
    },
  });

  registerCrud(server, {
    resource: "credit",
    plural: "credits",
    api: {
      page: (p) => cnk.credits.page(p),
      get: (id) => cnk.credits.get(id),
      create: (i) => cnk.credits.create(i as never),
      update: (id, i) => cnk.credits.update(id, i as never),
      setActive: (id, a) => cnk.credits.setActive(id, a),
      createWithCustomer: (i) => cnk.credits.createWithCustomer(i),
    },
    privateOnCreate: true,
    input: creditInput,
    priceCreate: (args) => creditBody(cnk, args, true),
    priceUpdate: (args) => creditBody(cnk, args, false),
    desc: {
      list: "List the organisation's credit types (id, name, agentKey, price, model bundle, active). Find a credit id to reference from a plan's CREDIT component.",
      get: "Get one credit type's configuration by id — name, agentKey, description, pricing (base price, margin, price per credit, model bundle), active state, and `private` with `customer` (who holds a private one, or null). Usage figures aren't returned.",
      create: [
        "Create a credit — a token-metered entitlement your product draws down against its `agentKey`.",
        "",
        "Rules:",
        "- Price is model-grounded: give the `models` mixer + `marginPercent`. The mixer is saved as the credit's model bundle and the server works out the base price and price-per-credit from the models' live prices. Never hand-typed.",
        "- Each mixer line's input/output/cache/cacheWrite shares must total 100; cacheWritePct only on a model with a cache-write price.",
        "- A mixer line may add `tools`: the provider tools one call uses on average (e.g. { web_search: 2 }). Their cost is in the base price. A key the model has no price for is refused (400), nothing saved.",
        "- Enable the models you price against first (clocknext_add_model / _list_models).",
        "- Prefer the credits builder in the Clocknext product (https://billing.clocknext.com/credits) — its live preview shows the price as you build it. This tool saves the same per-model mix, so the credit opens with its calculator filled in.",
        "- A plan grants the credit via a CREDIT component referencing its id. A name or agentKey already in use is refused (409).",
        ...PRIVATE_CREATE_RULES,
      ].join("\n"),
      update: [
        "Update a credit by id.",
        "",
        "Rules:",
        PARTIAL_UPDATE_RULE,
        "- Send `models` to re-price from a new mixer; leave it out to keep the current price (a new marginPercent is applied on top of the stored base price).",
        "- `models` sent is the complete new mixer: a line sent without `tools` has none, so re-pricing without `tools` removes the tools the credit had (read them with clocknext_get_credit first).",
        "- Changing `agentKey` re-points which runtime signals map here — do it deliberately.",
      ].join("\n"),
      archive: [
        "Archive a credit TYPE (isActive→false) — the API never deletes; this is how it is retired.",
        "",
        "Rules:",
        "- Recorded usage is kept; it just can't be added to new plans or composites and drops out of active lists.",
        "- Refused with 409 `ENTITLEMENT_IN_USE` (nothing is archived) while an active plan, package or composite includes it — unless it is private. The error lists every one (`usedBy`): archive them, or update them to drop this credit, then archive it.",
        "- Reversible: reactivate with clocknext_unarchive_credit.",
        "- A private credit that a customer holds: their line ends now (Advance: what is left is written off, an unpaid add invoice is voided; Metered: the use so far is billed at the cycle end). The customer keeps it (`customer.status` `ARCHIVED`); clocknext_unarchive_credit opens their line again.",
        "- Unrelated to archiving a customer, ending a purchase, or clearing a balance.",
      ].join("\n"),
    },
  });

  registerCrud(server, {
    resource: "outcome",
    plural: "outcomes",
    api: {
      page: (p) => cnk.outcomes.page(p),
      get: (id) => cnk.outcomes.get(id),
      create: (i) => cnk.outcomes.create(i as never),
      update: (id, i) => cnk.outcomes.update(id, i as never),
      setActive: (id, a) => cnk.outcomes.setActive(id, a),
      createWithCustomer: (i) => cnk.outcomes.createWithCustomer(i),
    },
    privateOnCreate: true,
    input: outcomeInput,
    priceCreate: (args) => outcomeBody(cnk, args, true),
    priceUpdate: (args) => outcomeBody(cnk, args, false),
    desc: {
      list: "List the organisation's outcome types (id, name, base price, price, active). Find an outcome id to reference from a plan's OUTCOME component.",
      get: "Get one outcome type's configuration by id — name, agentKey, pricing, active state, every step (id, name, agentKey, order, base price, model bundle), and `private` with `customer` (who holds a private one, or null). Usage figures aren't returned.",
      create: [
        "Create an outcome — a multi-step LLM deliverable billed per COMPLETED outcome. Each of the 1–50 `steps` has its own `agentKey` and model mixer.",
        "",
        "Rules:",
        "- TWO kinds of agent key, both required and both unique org-wide, in separate namespaces: the outcome's own top-level `agentKey` (its identity), and each step's `agentKey` (what usage is reported against). Never reuse one as the other.",
        "- Price is model-grounded: each step's mixer is saved as its model bundle; the server works out each step's base cost from live model prices, sums them, then applies `marginPercent`. Never hand-typed.",
        "- A step's mixer line may add `tools`: the provider tools one call uses on average. Their cost is in the step's base price. A key the model has no price for is refused (400), nothing saved.",
        "- Every step is an LLM step. A fixed-cost / non-LLM event (an upload, an export) is a UNIT, not an outcome step.",
        "- Prefer the outcomes builder in the Clocknext product (https://billing.clocknext.com/outcomes); this is the fallback.",
        "- A plan grants it via an OUTCOME component referencing its id.",
        ...PRIVATE_CREATE_RULES,
      ].join("\n"),
      update: [
        "Update an outcome by id.",
        "",
        "Rules:",
        PARTIAL_UPDATE_RULE,
        "- Leave `steps` out and the steps are untouched. If you send it, it is the complete step list: an existing step keeps its id when you pass that `id` (from clocknext_get_outcome) or the same agentKey; leave `models` out on an existing step to keep its price; stored steps you leave out are removed. A step's `models` sent is its complete new mixer: a line without `tools` has none, so this removes tools the step had.",
        "- Step agent keys are the runtime binding — change them deliberately.",
      ].join("\n"),
      archive: [
        "Deactivate an outcome TYPE (sets isActive→false) — Clocknext's soft archive, NOT a delete.",
        "",
        "Rules:",
        "- Steps and any in-flight/completed history are kept, and in-progress outcomes finish; it just can't be added to new plans or composites and drops out of active lists.",
        "- Refused with 409 `ENTITLEMENT_IN_USE` (nothing is archived) while an active plan, package or composite includes it — unless it is private. The error lists every one (`usedBy`): archive them, or update them to drop this outcome, then archive it.",
        "- Reversible: reactivate with clocknext_unarchive_outcome.",
        "- A private outcome that a customer holds: their line ends now (Advance: what is left is written off, an unpaid add invoice is voided; Metered: the use so far is billed at the cycle end). The customer keeps it (`customer.status` `ARCHIVED`); clocknext_unarchive_outcome opens their line again.",
        "- Unrelated to archiving a customer or ending a purchase.",
      ].join("\n"),
    },
  });

  registerCrud(server, {
    resource: "unit",
    plural: "units",
    api: {
      page: (p) => cnk.units.page(p),
      get: (id) => cnk.units.get(id),
      create: (i) => cnk.units.create(i as never),
      update: (id, i) => cnk.units.update(id, i as never),
      setActive: (id, a) => cnk.units.setActive(id, a),
      createWithCustomer: (i) => cnk.units.createWithCustomer(i),
    },
    privateOnCreate: true,
    input: unitInput,
    desc: {
      list: "List the organisation's unit types (id, name, pricing type, active). Find a unit id to reference from a plan's UNIT component.",
      get: "Get one unit type's configuration by id — name, agentKey, pricing type, flat price or tiers, active state, and `private` with `customer` (who holds a private one, or null). Usage figures aren't returned.",
      create: [
        "Create a unit — a metered usage unit for FIXED-COST / non-LLM events (an upload, an export, a seat): one event = one unit, no tokens.",
        "",
        "Rules:",
        "- Price it FLAT (single `flatPrice` per event, default 0) or tiered (pricingType SLAB or VOLUME with `tiers` — limits rising, and the last tier upTo:null).",
        "- Only a FLAT unit can go inside a composite.",
        "- Reported against a stable `agentKey`, matched exactly (case included) — its durable identity, unique org-wide (409 if taken).",
        "- Prefer the units builder in the Clocknext product (https://billing.clocknext.com/units); this is the fallback.",
        "- A plan meters it via a UNIT component referencing its id.",
        ...PRIVATE_CREATE_RULES,
      ].join("\n"),
      update: [
        "Update a unit by id.",
        "",
        "Rules:",
        PARTIAL_UPDATE_RULE,
        "- Changing `agentKey` re-points which runtime signals map here — do it deliberately.",
      ].join("\n"),
      archive: [
        "Archive a unit TYPE (isActive→false) — the API never deletes; this is how it is retired.",
        "",
        "Rules:",
        "- Recorded usage is kept; it just can't be added to new plans or composites and drops out of active lists.",
        "- Refused with 409 `ENTITLEMENT_IN_USE` (nothing is archived) while an active plan, package or composite includes it — unless it is private. The error lists every one (`usedBy`): archive them, or update them to drop this unit, then archive it.",
        "- Reversible: reactivate with clocknext_unarchive_unit.",
        "- A private unit that a customer holds: their line ends now (Advance: what is left is written off, an unpaid add invoice is voided; Metered: the use so far is billed at the cycle end). The customer keeps it (`customer.status` `ARCHIVED`); clocknext_unarchive_unit opens their line again.",
        "- Unrelated to archiving a customer or ending a purchase.",
      ].join("\n"),
    },
  });
}
