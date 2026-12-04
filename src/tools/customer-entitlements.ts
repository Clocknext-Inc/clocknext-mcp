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
    .describe("ADVANCE only: carry what's left this cycle into the next one. Default false. Not allowed for ARREAR."),
} satisfies z.ZodRawShape;

type CustomerLine = {
  customerId?: string;
  externalId?: string;
  billingMode: "ADVANCE" | "ARREAR";
  quantity?: number;
  rollover?: boolean;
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
    return null;
  }
  if (line.quantity !== undefined) return "A metered (ARREAR) line has no `quantity`. Leave it out.";
  if (line.rollover !== undefined) return "A metered (ARREAR) line has no `rollover`. Leave it out.";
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
      "true makes this a PRIVATE entitlement: for ONE customer only, never on a plan. Default false. Can't be changed after the create.",
    ),
  customer: z
    .object(customerLineShape)
    .optional()
    .describe(
      "Optional: give the new private entitlement to one customer at once. Needs `private: true` (else nothing is made). The customer must have a running subscription; if the customer can't be added, the whole create is refused and nothing is made. ADVANCE needs `quantity` and raises a real invoice at once (⛔ ask the user first, in a question of its own); ARREAR is metered. Leave it out to make the entitlement only, and give it later with clocknext_add_customer_to_<type>.",
    ),
} satisfies z.ZodRawShape;

/** The rule lines the create tools' descriptions add. */
export const PRIVATE_CREATE_RULES = [
  "- `private: true` makes it for ONE customer only — it never goes on a plan, and it can't be made public later. Use it for a deal one customer has that the plans don't.",
  "- `customer` (needs `private: true`) gives it to that customer at once, as one more line on their running subscription: ADVANCE (needs `quantity`; raises a real invoice of quantity × price at once — ⛔ ask the user first, in a question of its own) or ARREAR (metered). If the customer can't be added (e.g. no running subscription), nothing is made. The answer then also has `purchase` and `invoice` (null when metered).",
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

// ---------- add / remove ----------

type PrivateApi = {
  addCustomer: (id: string, input: Record<string, unknown>) => Promise<unknown>;
  removeCustomer: (id: string) => Promise<unknown>;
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
          `Give a PRIVATE ${label} to ONE customer: it is added to that customer's running subscription as one more line. Returns \`entitlement\` (status PENDING until an advance invoice is paid, else ACTIVE), \`purchase\` (kind CUSTOMER_ENTITLEMENT) and \`invoice\` (null when metered).`,
          "",
          "Rules:",
          "- ⛔ ADVANCE raises a REAL invoice of quantity × price at once (real money on a live org). It is paid from the customer's invoice balance first, then charged to their saved card when auto-payment is on. Only call this after the user approved this exact add (customer, billing mode, quantity, amount) in a question asked ALONE — never bundled, never inferred from an earlier yes.",
          "- ADVANCE needs `quantity` (whole, above 0) and may set `rollover`; ARREAR (metered) takes neither and bills what was used at the end of each cycle.",
          `- Only a private ${label} can be given (make one with clocknext_create_${kind} and \`private: true\`; ids from ${list}). It must not be archived, and only one customer at a time can hold it — remove the current holder first.`,
          "- The customer needs a running subscription (not on a free plan, not on hold, not ending).",
          `- To end it, use clocknext_remove_customer_from_${kind}.`,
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

    server.registerTool(
      `clocknext_remove_customer_from_${kind}`,
      {
        title: `Clocknext: remove the customer from a private ${label}`,
        description: [
          `Remove the customer who holds a private ${label}. It ends at once and the customer stops being billed for it. Returns \`entitlement\` (status REMOVED) and the customer's \`subscription\` (may be null).`,
          "",
          "Rules:",
          "- ⛔ Changes what a real customer is billed and can't be undone (giving it back is a new add, with a new invoice for ADVANCE). Only call this after the user approved removing this exact customer in a question asked ALONE.",
          "- Metered (ARREAR): the usage up to now is still billed at the end of the cycle.",
          "- ADVANCE: the unused balance is written off — no refund. If its invoice is still unpaid, that invoice is voided.",
          "- Refused (409) when nobody holds it, or (ADVANCE) when a package adds to the same entitlement for this customer — remove the package first.",
          `- The ${label} itself stays; give it to a customer again with clocknext_add_customer_to_${kind}.`,
        ].join("\n"),
        inputSchema: { id: z.string().min(1).describe(`The private ${label}'s id (from ${list}).`) },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      async ({ id }) => {
        try {
          return jsonResult(await api.removeCustomer(id as string));
        } catch (err) {
          return errorResult(errMsg(err));
        }
      },
    );
  }
}
