import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ClocknextApi, SignalQueryInput } from "../api";
import { errMsg, errorResult, jsonResult } from "./util";

/**
 * Signal tools (SE-561), both read only — they never send a signal:
 *
 * - `clocknext_list_signals`: a page of the Signal Log through
 *   `GET /api/v1/signal/list`, with custom.<key> filters. No grouping.
 * - `clocknext_query_signals`: groups of Success signals with aggregated
 *   fields through `POST /api/v1/signal/query` (decided 2026-12-03), so an
 *   agent can answer questions like "which workforce cost the most last month".
 *
 * The schemas refuse what the routes refuse, with the routes' 400 texts word
 * for word (the edge's `group-by.params.ts` and `signal-query.schema.ts`); the
 * routes still check again.
 */

const BUILT_IN_TERMS = ["customer", "member", "model", "provider", "credit", "outcome", "unit", "composite"] as const;
/** SE-692: one at most; UTC buckets by when the signal was received. */
const TIME_TERMS = ["time.hour", "time.day", "time.week", "time.month"] as const;
const isTimeTerm = (term: string) => (TIME_TERMS as readonly string[]).includes(term);
const CUSTOM_PREFIX = "custom.";
const CUSTOM_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_TERMS = 3;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SIGNAL_TYPES = ["WALLET", "CREDIT", "UNIT", "OUTCOME", "COMPOSITE"] as const;
const QUERY_FIELDS = [
  "signals",
  "providerCost",
  "customerCost",
  "creditsUsed",
  "unitsUsed",
  "outcomesUsed",
  "compositesUsed",
  "mainWalletCost",
  "reservedWalletCost",
] as const;
const QUERY_FUNCTIONS = ["SUM", "AVG", "MIN", "MAX"] as const;
const QUERY_FILTER_KEYS = ["customerId", "externalId", "type", "from", "to"];

const keyRule = (key: string) => `custom key "${key}" must be 1–64 letters, digits, _ . or -.`;
const orList = (items: readonly string[]) => `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
const issue = (ctx: z.RefinementCtx, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });

/** The route's refusal for one term, or null when the term is fine. */
function termRefusal(term: string): string | null {
  if (term.startsWith(CUSTOM_PREFIX)) {
    const key = term.slice(CUSTOM_PREFIX.length);
    return CUSTOM_KEY_PATTERN.test(key) ? null : keyRule(key);
  }
  if (!(BUILT_IN_TERMS as readonly string[]).includes(term) && !isTimeTerm(term)) {
    return `groupBy term "${term}" is not known. Use customer, member, model, provider, credit, outcome, unit, composite, time.hour, time.day, time.week, time.month or custom.<key>.`;
  }
  return null;
}

const groupBy = z
  .array(z.string())
  .superRefine((terms, ctx) => {
    if (terms.length > MAX_TERMS) return issue(ctx, `groupBy takes at most ${MAX_TERMS} terms.`);
    const seen = new Set<string>();
    for (const term of terms) {
      const refusal = termRefusal(term);
      if (refusal !== null) return issue(ctx, refusal);
      if (seen.has(term)) return issue(ctx, `groupBy term "${term}" is sent twice.`);
      seen.add(term);
    }
    if (terms.filter(isTimeTerm).length > 1) return issue(ctx, "groupBy takes one time term at most.");
  })
  .optional()
  .describe(
    [
      "0–3 group-by terms. Built in: customer, member, model, provider, credit, outcome, unit, composite.",
      "A custom field: custom.<key>, a key the signals send in their `custom` block (e.g. custom.workforce).",
      "One time term at most: time.hour (period of 31 days or less), time.day (1 year or less), time.week (from Monday) or time.month; UTC buckets by when the signal was received.",
      "Left out or []: no grouping — one entry with `group: {}` and the totals of every matching signal.",
    ].join(" "),
  );

const fields = z
  .array(z.union([z.string(), z.record(z.string(), z.string())]))
  .min(1, "`fields` must be a list of 1 or more fields.")
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (const entry of entries) {
      let name: string;
      let fn = "SUM";
      if (typeof entry === "string") {
        name = entry;
      } else if (Object.keys(entry).length === 1) {
        [name] = Object.keys(entry) as [string];
        fn = entry[name] as string;
      } else {
        return issue(ctx, 'Each entry of `fields` must be a field name, or one field with its function, e.g. { "creditsUsed": "AVG" }.');
      }
      if (!(QUERY_FIELDS as readonly string[]).includes(name)) {
        return issue(ctx, `Field "${name}" cannot be aggregated. Use ${orList(QUERY_FIELDS)}.`);
      }
      if (!(QUERY_FUNCTIONS as readonly string[]).includes(fn)) {
        return issue(ctx, `Function "${fn}" of ${name} is not known. Use ${orList(QUERY_FUNCTIONS)}.`);
      }
      if (seen.has(name)) return issue(ctx, `Field "${name}" is sent twice.`);
      seen.add(name);
    }
  })
  .optional()
  .describe(
    [
      `The fields to aggregate, in the order they come back. Each entry is a field name (its SUM) or an object with exactly one field and its function, e.g. { "creditsUsed": "AVG" }.`,
      `Fields: ${QUERY_FIELDS.join(", ")}. Functions: ${QUERY_FUNCTIONS.join(", ")} (upper case). Each field at most once.`,
      "Left out: signals, providerCost, customerCost, creditsUsed, unitsUsed, outcomesUsed and compositesUsed, each with SUM (not mainWalletCost / reservedWalletCost: ask for those by name).",
    ].join(" "),
  );

const day = (which: string) =>
  z
    .string()
    .regex(DAY_PATTERN, `\`${which}\` must be a date in the form YYYY-MM-DD.`)
    .optional();

const queryFilters = z
  .object({
    customerId: z.string().optional().describe("Only this customer's signals (Clocknext customer id)."),
    externalId: z
      .string()
      .optional()
      .describe("Only this customer's signals, by your own external id. Ignored when customerId is sent. One no customer holds gives no groups."),
    type: z
      .preprocess((value) => (typeof value === "string" ? value.toUpperCase() : value), z.enum(SIGNAL_TYPES))
      .optional()
      .describe("Only signals of this meter, any case: WALLET, CREDIT, UNIT, OUTCOME, COMPOSITE. OUTCOME is an outcome's steps and their completions."),
    from: day("from").describe("First UTC day, YYYY-MM-DD. Default: 30 days ago."),
    to: day("to").describe("Last UTC day, YYYY-MM-DD, included."),
  })
  .catchall(z.unknown())
  .superRefine((filters, ctx) => {
    for (const [name, value] of Object.entries(filters)) {
      if (QUERY_FILTER_KEYS.includes(name)) continue;
      if (!name.startsWith(CUSTOM_PREFIX)) return issue(ctx, `Unknown filter \`${name}\`.`);
      const key = name.slice(CUSTOM_PREFIX.length);
      if (!CUSTOM_KEY_PATTERN.test(key)) return issue(ctx, keyRule(key));
      if (value !== undefined && value !== null && typeof value !== "string") {
        return issue(ctx, `Filter \`${name}\` must be a text.`);
      }
    }
  })
  // An empty custom value counts as not sent (as the route reads it): drop it.
  .transform((filters) =>
    Object.fromEntries(
      Object.entries(filters).filter(([name, value]) => !(name.startsWith(CUSTOM_PREFIX) && (value === "" || value === null || value === undefined))),
    ),
  )
  .optional()
  .describe(
    [
      'Applied before grouping. Besides the keys below, any number of "custom.<key>": "<value>" entries, e.g. { "custom.region": "eu" }:',
      "exact and case-sensitive, not trimmed, all must match; the value is a text (a number or true/false as text: \"5\", \"true\"); an empty value counts as not sent.",
      "A signal that did not send the key never matches. No status filter: Success signals only.",
    ].join(" "),
  );

const customFilters = z
  .record(z.string(), z.string())
  .superRefine((filters, ctx) => {
    for (const key of Object.keys(filters)) {
      if (!CUSTOM_KEY_PATTERN.test(key)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: keyRule(key) });
        return;
      }
    }
  })
  .optional()
  .describe(
    [
      'Custom field key (without "custom.") → the value it must equal, e.g. { "region": "eu", "workforce": "support" }.',
      "Sent as custom.<key>=<value>. Exact and case-sensitive, not trimmed; all must match.",
      'A number or true/false is matched as text ("5", "true"). An empty value counts as not sent.',
      "Only Success signals ever match; a signal that did not send the key never matches.",
    ].join(" "),
  );

export function registerSignalTools(server: McpServer, cnk: ClocknextApi): void {
  server.registerTool(
    "clocknext_list_signals",
    {
      title: "Clocknext: list signals",
      description: [
        "Read the Signal Log (GET /api/v1/signal/list): the signals the product sent, newest first, 50 per page.",
        "It never sends a signal and never changes a balance. It does not group: for totals per customer, model, custom field, … use clocknext_query_signals.",
        "",
        "Answer: `{ signals, nextCursor }`; each signal has id, createdAt, status (SUCCESS / PENDING / REJECTED), type, payload, and on PENDING / REJECTED rows `error` and `attempts`. Page on with `nextCursor`.",
        "",
        "Window: from / to are UTC days (YYYY-MM-DD, `to` included) on the time the signal was received; without them, the last 30 days.",
      ].join("\n"),
      inputSchema: {
        customFilters,
        status: z.enum(["SUCCESS", "PENDING", "REJECTED"]).optional().describe("Only signals with this status."),
        type: z
          .enum(SIGNAL_TYPES)
          .optional()
          .describe("Only signals of this meter. OUTCOME is an outcome's steps and their completions."),
        customerId: z.string().optional().describe("Only this customer's signals (Clocknext customer id)."),
        externalId: z
          .string()
          .optional()
          .describe("Only this customer's signals, by your own external id. Ignored when customerId is sent."),
        from: day("from").describe("First UTC day, YYYY-MM-DD. Default: 30 days ago."),
        to: day("to").describe("Last UTC day, YYYY-MM-DD, included. Default: no end."),
        cursor: z.string().optional().describe("`nextCursor` of the previous page."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return jsonResult(await cnk.signals.list(args));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_query_signals",
    {
      title: "Clocknext: query signals",
      description: [
        "Group the Signal Log and aggregate it (POST /api/v1/signal/query): totals per customer, model, custom field, … of the signals the product sent.",
        "It never sends a signal and never changes a balance. Success signals only (no status filter).",
        "",
        "- groupBy: 0–3 terms (customer, member, model, provider, credit, outcome, unit, composite, custom.<key>). None: one entry with `group: {}` and the totals of every matching signal.",
        "  One of them may be a time term: time.hour, time.day, time.week (weeks start on Monday) or time.month, in UTC, by when the signal was received. Its value is the bucket's start, e.g. \"2026-12-07T00:00:00.000Z\"; buckets with no signals are left out and the oldest bucket comes first. time.hour takes a period of 31 days or less and time.day 1 year or less (a longer one is a 400). Any query takes a period of 3 years or less.",
        "- fields: each a field name (its SUM) or one field with its function, e.g. { \"creditsUsed\": \"AVG\" }. Functions SUM, AVG, MIN, MAX. Left out: signals, providerCost, customerCost, creditsUsed, unitsUsed, outcomesUsed and compositesUsed, each with SUM.",
        "  signals = number of signals; providerCost = provider cost; customerCost = customer cost; creditsUsed; unitsUsed; outcomesUsed = outcome completions; compositesUsed = composite completions.",
        "  mainWalletCost and reservedWalletCost split the money a wallet paid: mainWalletCost is what came from the Main wallet (the wallet charge less its Reserved part) and reservedWalletCost what came from the Reserved wallet (USD). Ask for them by name: they are not in the default fields. A signal a plan or a composite paid for has no wallet charge, so the two can add up to less than customerCost. Without the Reserved wallet, reservedWalletCost is 0.",
        "  AVG / MIN / MAX count only the signals of that kind: providerCost the wallet, credit, outcome-step and unit signals; creditsUsed the credit signals; unitsUsed the unit signals; outcomesUsed and compositesUsed the completions (each 1); signals and customerCost every signal; mainWalletCost and reservedWalletCost only the signals that took from that wallet (a signal paid wholly from the Reserved wallet is not counted for mainWalletCost; a refund, a negative charge, is). A group with no such signal gives 0.",
        "- filters: customerId / externalId, type, from / to and \"custom.<key>\" equals filters, applied before grouping.",
        "- Up to 50 groups a page, sorted by customerCost, highest first (as asked when customerCost is in fields, e.g. its MAX; else the total customer cost), then by the terms. A group with no value for a term (null) always comes last, term by term. Page on with `cursor` = `nextCursor`.",
        "",
        "Answer: `{ groups, nextCursor }`; each entry is `group`, then the asked fields in the asked order:",
        '  { "group": { "customer": { "id": "cus_123", "name": "Grok" }, "custom.chat_mode": "ask" }, "signals": 41, "providerCost": 0.35, "creditsUsed": 8.49, "customerCost": 0.02 }',
        "`group` has exactly the requested terms, keyed as sent. customer, model, provider, credit, outcome, unit, composite → { id, name } (name null when Clocknext no longer has it; the whole term null when the signal had none). member → the member's email or null. custom.<key> → the value as text, null when the signal did not send the key.",
        "",
        "Window: from / to are UTC days (YYYY-MM-DD, `to` included) on the time the signal was received; without them, the last 30 days.",
        'Example — "which workforce cost the most last month": groupBy ["custom.workforce"], filters from / to = the first and last day of last month; the first entry is the answer.',
      ].join("\n"),
      inputSchema: {
        groupBy,
        fields,
        filters: queryFilters,
        cursor: z.string().optional().describe("`nextCursor` of the previous page."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return jsonResult(await cnk.signals.query(args as SignalQueryInput));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );
}
