import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ClocknextApi } from "../api";
import { errMsg, errorResult, jsonResult } from "./util";

/**
 * Customer entitlements (SE-622) — a PRIVATE credit / outcome / unit /
 * composite, made for ONE customer only and never put on a plan, given to that
 * customer as one more line on their running subscription:
 *
 *   ADVANCE  the customer pays quantity × the entitlement's price at the start
 *            of each cycle. The first invoice is raised at once (paid from the
 *            invoice balance, or the saved card when auto-payment is on); the
 *            line starts when it is paid.
 *   ARREAR   metered: billed at the end of each cycle for what was used.
 *
 * One tool per type (`clocknext_add_customer_to_credit`, …), like every other
 * catalogue operation in this MCP (`clocknext_archive_credit`, …): the routes
 * are per type, and a per-type tool name tells the agent which id it needs.
 *
 * The same customer-line shape is used by the create tools (`customer`, with
 * `private: true`), so they share `customerLineShape` / `checkCustomerLine`.
 */

export type PrivateKind = "credit" | "outcome" | "unit" | "composite";

/** The customer part of a body: who, and how the line is billed. */
export const customerLineShape = {
  customerId: z
    .string()
    .min(1)
    .optional()
    .describe("The Clocknext customer id (from clocknext_list_customers). Pass this or externalId."),
  externalId: z
    .string()
    .min(1)
    .optional()
    .describe("Your own id for the customer (the customer's externalId), instead of customerId."),
  billingMode: z
    .enum(["ADVANCE", "ARREAR"])
    .describe(
      "ADVANCE: the customer pays quantity × the entitlement's price at the start of each cycle (an invoice is raised at once). ARREAR (Metered): billed at the end of each cycle for what was used.",
    ),
  quantity: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("REQUIRED for ADVANCE: the quantity granted each cycle, a whole number above 0. Not allowed for ARREAR."),
  rollover: z
    .boolean()
    .optional()
    .describe("ADVANCE only: carry what's left this cycle into the next one. Default false. Not allowed for ARREAR or ONE_TIME."),
  term: z
    .enum(["RECURRING", "ONE_TIME"])
    .optional()
    .describe(
      "ADVANCE only. RECURRING (default): billed every cycle. ONE_TIME: billed once, on the first invoice, never again (no rollover). Not allowed for ARREAR.",
    ),
} satisfies z.ZodRawShape;

type CustomerLine = {
  customerId?: string;
  externalId?: string;
  billingMode: "ADVANCE" | "ARREAR";
  quantity?: number;
  rollover?: boolean;
  term?: "RECURRING" | "ONE_TIME";
};

/** The cross-field rules of a customer line, checked before anything is sent.
 *  Returns the message, or null when the line is fine. */
export function checkCustomerLine(line: CustomerLine): string | null {
  if (!line.customerId && !line.externalId) {
    return "Name the customer: pass customerId (from clocknext_list_customers) or externalId.";
  }
  if (line.billingMode === "ADVANCE") {
    if (line.quantity === undefined) {
      return "An ADVANCE line needs `quantity`: the quantity granted each cycle, a whole number above 0.";
    }
    if (line.term === "ONE_TIME" && line.rollover === true) return "A ONE_TIME line has no `rollover`. Leave it out.";
    return null;
  }
  if (line.quantity !== undefined) return "A metered (ARREAR) line has no `quantity`. Leave it out.";
  if (line.rollover !== undefined) return "A metered (ARREAR) line has no `rollover`. Leave it out.";
  if (line.term === "ONE_TIME") return "A metered (ARREAR) line can't be ONE_TIME. Leave `term` out.";
  return null;
}

/** The fields sent, `undefined` dropped. */
function lineBody(line: CustomerLine): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(line)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

// ---------- the create tools' `private` and `customer` ----------

/** Extra inputs of clocknext_create_credit / _outcome / _unit / _composite.
 *  Create only: `private` can't change after the create. */
export const privateCreateShape = {
  private: z
    .boolean()
    .optional()
    .describe(
      "true makes this a PRIVATE entitlement: for ONE customer only, never on a plan. Default false. `private: true` needs `customer`. Can't be changed after the create.",
    ),
  customer: z
    .object(customerLineShape)
    .optional()
    .describe(
      "Required with `private: true`, and only with it: gives the new private entitlement to its one customer at once. The customer must have a running subscription; if the customer can't be added, the whole create is refused and nothing is made. ADVANCE needs `quantity` and raises a real invoice at once (⛔ ask the user first, in a question of its own); ARREAR is metered.",
    ),
} satisfies z.ZodRawShape;

/** The rule lines the create tools' descriptions add. */
export const PRIVATE_CREATE_RULES = [
  "- `private: true` makes it for ONE customer only — it never goes on a plan, and it can't be made public later. Use it for a deal one customer has that the plans don't. `private: true` needs `customer`: the customer keeps it (there is no remove).",
  "- `customer` (needs `private: true`) gives it to that customer at once, as one more line on their running subscription: ADVANCE (needs `quantity`; the line is ACTIVE at once with 0, and a real invoice of quantity × price is raised at once — paying it adds the quantity; ⛔ ask the user first, in a question of its own) or ARREAR (metered). If the customer can't be added (e.g. no running subscription), nothing is made. The answer then also has `purchase` and `invoice` (null when metered).",
];

/**
 * `private` and `customer` of the create args → the body fields, or an error.
 * Checked before pricing so a bad combination sends nothing.
 */
export function privateCreateFields(
  args: Record<string, unknown>,
): { fields: Record<string, unknown> } | { error: string } {
  const isPrivate = args.private as boolean | undefined;
  const customer = args.customer as CustomerLine | undefined;
  const fields: Record<string, unknown> = {};
  if (isPrivate !== undefined) fields.private = isPrivate;
  if (isPrivate === true && customer === undefined) {
    return { error: "`private: true` needs `customer`. A private entitlement is made for one customer. Nothing was made." };
  }
  if (customer !== undefined) {
    if (isPrivate !== true) {
      return { error: "`customer` needs `private: true`. Only a private entitlement is given to one customer. Nothing was made." };
    }
    const wrong = checkCustomerLine(customer);
    if (wrong) return { error: `customer: ${wrong} Nothing was made.` };
    fields.customer = lineBody(customer);
  }
  return { fields };
}

// ---------- add ----------

type PrivateApi = {
  addCustomer: (id: string, input: Record<string, unknown>) => Promise<unknown>;
};

export function registerCustomerEntitlementTools(server: McpServer, cnk: ClocknextApi): void {
  const kinds: { kind: PrivateKind; label: string; list: string; api: PrivateApi }[] = [
    { kind: "credit", label: "credit", list: "clocknext_list_credits", api: cnk.credits },
    { kind: "outcome", label: "outcome", list: "clocknext_list_outcomes", api: cnk.outcomes },
    { kind: "unit", label: "unit", list: "clocknext_list_units", api: cnk.units },
    { kind: "composite", label: "composite", list: "clocknext_list_composites", api: cnk.composites },
  ];

  for (const { kind, label, list, api } of kinds) {
    server.registerTool(
      `clocknext_add_customer_to_${kind}`,
      {
        title: `Clocknext: give a private ${label} to a customer`,
        description: [
          `Give a PRIVATE ${label} to ONE customer: it is added to that customer's running subscription as one more line. Returns \`entitlement\` (status ACTIVE), \`purchase\` (kind CUSTOMER_ENTITLEMENT, status COMPLETED) and \`invoice\` (null when metered).`,
          "",
          "Rules:",
          "- ⛔ ADVANCE raises a REAL invoice of quantity × price at once (real money on a live org). It is paid from the customer's invoice balance first, then charged to their saved card when auto-payment is on. Only call this after the user approved this exact add (customer, billing mode, quantity, amount) in a question asked ALONE — never bundled, never inferred from an earlier yes.",
          "- ADVANCE needs `quantity` (whole, above 0) and may set `rollover`. The line is ACTIVE at once with 0 (the customer can use it, going below 0); paying the invoice adds the quantity, and each renewal bills and grants it like a plan line. ARREAR (metered) takes neither and bills what was used at the end of each cycle.",
          "- ADVANCE may set term:'ONE_TIME': billed and granted once, on the first invoice, never again (no rollover, no recurring grant). Leave term out for RECURRING. ARREAR can't be ONE_TIME.",
          ...(kind === "unit" ? ["- Slab and volume units are billed in arrear: a SLAB or VOLUME unit can only be added ARREAR (ADVANCE is refused, 400)."] : []),
          `- Only a private ${label} can be given (make one with clocknext_create_${kind} and \`private: true\`; ids from ${list}). It must not be archived, and only one customer can hold it — the customer keeps it (there is no remove; with no plan it waits for their next plan).`,
          "- The customer needs a running subscription (not on a free plan, not on hold, not ending).",
        ].join("\n"),
        inputSchema: {
          id: z.string().min(1).describe(`The private ${label}'s id (from ${list}).`),
          ...customerLineShape,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async ({ id, ...line }) => {
        const wrong = checkCustomerLine(line as CustomerLine);
        if (wrong) return errorResult(wrong);
        try {
          return jsonResult(await api.addCustomer(id as string, lineBody(line as CustomerLine)));
        } catch (err) {
          return errorResult(errMsg(err));
        }
      },
    );
  }
}
