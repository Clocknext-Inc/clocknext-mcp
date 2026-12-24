import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ClocknextApi, InvoiceQueryInput } from "../api";
import { errMsg, errorResult, jsonResult } from "./util";

/**
 * Invoice tool (SE-709), read only — it never creates, pays or voids an invoice:
 *
 * - `clocknext_query_invoices`: groups of the org's invoices with the count and
 *   the amount aggregated, through `POST /api/v1/invoices/query`, so an agent
 *   can answer questions like "how much did each customer pay last quarter".
 *
 * The schema refuses what the route refuses, with the route's 400 texts word
 * for word (Payments `src/lib/invoices/group-by/query-body.ts`); the route still
 * checks again, and it checks what the schema cannot (a day that does not exist).
 */

const TERMS = ["customer", "plan", "status", "time.hour", "time.day", "time.week", "time.month"] as const;
const isTimeTerm = (term: string) => term.startsWith("time.");
const MAX_TERMS = 3;
const FIELDS = ["invoices", "amount"] as const;
const FUNCTIONS = ["SUM", "AVG", "MIN", "MAX"] as const;
const STATUSES = ["OPEN", "PAID", "VOID", "AUTO_CLOSED"] as const;
const FILTER_KEYS = ["customerId", "externalId", "status", "from", "to"];
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

const orList = (items: readonly string[]) => `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
const refuse = (ctx: z.RefinementCtx, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });

const groupBy = z
  .array(z.string())
  .min(1, `\`groupBy\` must be a list of 1 to ${MAX_TERMS} terms.`)
  .superRefine((terms, ctx) => {
    if (terms.length > MAX_TERMS) return refuse(ctx, `groupBy takes at most ${MAX_TERMS} terms.`);
    const seen = new Set<string>();
    for (const term of terms) {
      if (!(TERMS as readonly string[]).includes(term)) return refuse(ctx, `groupBy term "${term}" is not known. Use ${orList(TERMS)}.`);
      if (seen.has(term)) return refuse(ctx, `groupBy term "${term}" is sent twice.`);
      seen.add(term);
    }
    if (terms.filter(isTimeTerm).length > 1) return refuse(ctx, "groupBy takes one time term at most.");
  })
  .describe(
    [
      "Required. 1–3 group-by terms, each once: customer, plan, status.",
      "One time term at most: time.hour, time.day, time.week (weeks start on Monday) or time.month; UTC buckets by the invoice's issued date.",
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
      let withFunction = false;
      if (typeof entry === "string") {
        name = entry;
      } else if (Object.keys(entry).length === 1) {
        [name] = Object.keys(entry) as [string];
        fn = entry[name] as string;
        withFunction = true;
      } else {
        return refuse(ctx, 'Each entry of `fields` must be a field name, or one field with its function, e.g. { "amount": "AVG" }.');
      }
      if (!(FIELDS as readonly string[]).includes(name)) return refuse(ctx, `Field "${name}" cannot be aggregated. Use ${orList(FIELDS)}.`);
      if (name === "invoices" && withFunction) return refuse(ctx, 'Field "invoices" takes no function: it is always a count.');
      if (!(FUNCTIONS as readonly string[]).includes(fn)) return refuse(ctx, `Function "${fn}" of ${name} is not known. Use ${orList(FUNCTIONS)}.`);
      if (seen.has(name)) return refuse(ctx, `Field "${name}" is sent twice.`);
      seen.add(name);
    }
  })
  .optional()
  .describe(
    [
      `The fields to return, in this order. Each entry is a field name or an object with exactly one field and its function, e.g. { "amount": "AVG" }.`,
      `Fields: invoices (the count; takes no function) and amount (USD, with tax). Functions of amount: ${FUNCTIONS.join(", ")} (upper case); a name alone is its SUM. Each field at most once.`,
      "Left out: invoices and amount with SUM.",
    ].join(" "),
  );

const filters = z
  .record(z.string(), z.unknown())
  .superRefine((value, ctx) => {
    const texts: Record<string, string> = {};
    for (const [name, raw] of Object.entries(value)) {
      if (!FILTER_KEYS.includes(name)) return refuse(ctx, `Unknown filter \`${name}\`.`);
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== "string") return refuse(ctx, `Filter \`${name}\` must be a text.`);
      if (raw.trim() !== "") texts[name] = raw.trim();
    }
    if (texts.status !== undefined && !(STATUSES as readonly string[]).includes(texts.status.toUpperCase())) {
      return refuse(ctx, "`status` must be OPEN, PAID, VOID, or AUTO_CLOSED.");
    }
    if (texts.externalId !== undefined && !EXTERNAL_ID_PATTERN.test(texts.externalId)) {
      return refuse(ctx, 'externalId must be 1–64 characters: letters, numbers and "-" only.');
    }
    for (const key of ["from", "to"] as const) {
      if (texts[key] !== undefined && !DAY_PATTERN.test(texts[key])) return refuse(ctx, `\`${key}\` must be a date in the form YYYY-MM-DD.`);
    }
    if (texts.from && texts.to && texts.from > texts.to) return refuse(ctx, "`from` must not be after `to`.");
  })
  // As the route reads them: an empty value is not sent, status is upper case.
  .transform((value) => {
    const out: Record<string, string> = {};
    for (const [name, raw] of Object.entries(value)) {
      if (typeof raw !== "string" || raw.trim() === "") continue;
      out[name] = name === "status" ? raw.trim().toUpperCase() : raw.trim();
    }
    return Object.keys(out).length > 0 ? out : undefined;
  })
  .optional()
  .describe(
    [
      "Applied before grouping. Keys, all optional and all texts:",
      "customerId (Clocknext customer id) or externalId (your own id; customerId wins when both are sent; one no customer holds gives no groups);",
      "status (OPEN, PAID, VOID or AUTO_CLOSED, any case; without it every status counts, VOID and AUTO_CLOSED too);",
      "from / to (UTC days, YYYY-MM-DD, `to` included, by the invoice's issued date; without them every invoice counts). An empty value counts as not sent.",
    ].join(" "),
  );

export function registerInvoiceTools(server: McpServer, cnk: ClocknextApi): void {
  server.registerTool(
    "clocknext_query_invoices",
    {
      title: "Clocknext: query invoices",
      description: [
        "Group the org's invoices and aggregate them (POST /api/v1/invoices/query): how many invoices and how much, per customer, plan, status or period.",
        "It never creates, pays or voids an invoice and never changes a balance. Every status counts unless you filter one.",
        "",
        "- groupBy (required): 1–3 terms (customer, plan, status). One of them may be a time term: time.hour, time.day, time.week (weeks start on Monday) or time.month, in UTC, by the invoice's issued date. Its value is the bucket's start, e.g. \"2026-01-01T00:00:00.000Z\"; buckets with no invoices are left out and the oldest bucket comes first.",
        "- fields: each a field name or one field with its function, e.g. { \"amount\": \"AVG\" }. invoices = the number of invoices (takes no function); amount = the invoices' amount in USD, with tax; functions SUM, AVG, MIN, MAX. A name alone is its SUM. Left out: both, with SUM.",
        "- filters: customerId / externalId, status (OPEN, PAID, VOID, AUTO_CLOSED), from / to (UTC days, `to` included), applied before grouping.",
        "- Up to 50 groups a page, sorted by amount, highest first (by invoices when amount is not in fields), after the time bucket when there is one. Page on with `cursor` = `nextCursor`.",
        "",
        "Answer: `{ groups, nextCursor }`; each entry is `group`, then the asked fields:",
        '  { "group": { "customer": { "id": "cus_123", "name": "Grok" }, "time.month": "2026-01-01T00:00:00.000Z" }, "invoices": 3, "amount": 77.5 }',
        "`group` has exactly the requested terms, keyed as sent. customer and plan → { id, name } (name null when Clocknext no longer has it; the whole term null when the invoice has none, e.g. no plan). status → OPEN, PAID, VOID or AUTO_CLOSED. time.* → the bucket's start, an ISO instant in UTC.",
        "",
        'Example — "how much did each customer pay each month this year": groupBy ["customer", "time.month"], fields ["invoices", "amount"], filters { status: "PAID", from: "2026-01-01", to: "2026-12-31" }.',
      ].join("\n"),
      inputSchema: {
        groupBy,
        fields,
        filters,
        cursor: z.string().optional().describe("`nextCursor` of the previous page, with the same body."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return jsonResult(await cnk.invoices.query(args as InvoiceQueryInput));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );
}
