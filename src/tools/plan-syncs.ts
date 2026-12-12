import { z } from "zod";
import type { ClocknextApi } from "../api";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errMsg, errorResult, jsonResult } from "./util";

/**
 * Plan sync tools: push a plan edit to the existing customers of that plan.
 * Editing a plan (clocknext_update_plan) never changes an existing customer;
 * a plan sync does, NOW (mid-cycle) or at each customer's NEXT_RENEWAL.
 */

const MEANING = [
  "Editing a plan (clocknext_update_plan) never changes an existing customer. A plan sync pushes the plan AS IT IS NOW to the existing customers of that plan.",
  "- `timing` NOW applies every change of the edit now, mid-cycle: it can raise invoices (prorated adds and increases, One-time lines, the usage so far of removed metered lines) and credit notes (the unused part of removed or lowered advance lines) for real customers, and end packages that no longer fit. NEXT_RENEWAL applies every change at each customer's next renewal: no extra invoice, no credit note, no proration. Never mixed, with one exception: `useWalletForArrear` on/off always waits for the next renewal, even with NOW (the preview lists it in `waitsForRenewal`).",
  "- Only running subscriptions of the plan are synced. Subscriptions on the original lifecycle (ORIGINAL_LIFECYCLE), on another billing cycle than the plan (BILLING_CYCLE_DIFFERS: the plan's cycle changed after they bought it) or with a plan change in progress (PLAN_CHANGE_IN_PROGRESS) are skipped and listed in `skipped`. A slab or volume unit paid in advance on an old plan keeps its line (`skippedLines`).",
  "- A NOW sync does not change a customer whose subscription is on hold (an unpaid renewal invoice) and does not wait for them: they get the plan at their next renewal, when their unpaid renewal invoice is settled. They are still counted in `customerCount`.",
  "- A customer's own recurring grant change is overwritten: the plan's value wins.",
];

const timing = z
  .enum(["NOW", "NEXT_RENEWAL"])
  .describe("NOW = apply the edit now, mid-cycle (can invoice and credit real customers). NEXT_RENEWAL = apply it at each customer's next renewal (safer: no extra invoice, no credit note).");

const syncFields = {
  planId: z.string().min(1).describe("The plan whose current lines are pushed to its existing customers (clocknext_list_plans)."),
  timing,
  closeAdvanceInvoices: z
    .boolean()
    .optional()
    .describe("NOW only (ignored with NEXT_RENEWAL). true = close the advance Recurring invoices the sync raises automatically (AUTO_CLOSED: applied as paid, no money collected). Left out = false: the invoice stays OPEN and is paid the usual way."),
  closeOneTimeInvoices: z
    .boolean()
    .optional()
    .describe("NOW only (ignored with NEXT_RENEWAL). true = close the One-time invoices the sync raises automatically. Left out = false (OPEN)."),
  closeArrearInvoices: z
    .boolean()
    .optional()
    .describe("NOW only (ignored with NEXT_RENEWAL). true = close the arrear usage invoices (usage so far of removed metered lines) automatically. Left out = false (OPEN)."),
} satisfies z.ZodRawShape;

type SyncArgs = {
  planId: string;
  timing: "NOW" | "NEXT_RENEWAL";
  closeAdvanceInvoices?: boolean;
  closeOneTimeInvoices?: boolean;
  closeArrearInvoices?: boolean;
};

/** The API body: `closeInvoices` only with NOW (the server reads it only then, and its body is strict). */
function syncBody(args: SyncArgs): Record<string, unknown> {
  const body: Record<string, unknown> = { planId: args.planId, timing: args.timing };
  if (args.timing === "NOW") {
    body.closeInvoices = {
      advance: args.closeAdvanceInvoices ?? false,
      oneTime: args.closeOneTimeInvoices ?? false,
      arrear: args.closeArrearInvoices ?? false,
    };
  }
  return body;
}

export function registerPlanSyncs(server: McpServer, cnk: ClocknextApi): void {
  server.registerTool(
    "clocknext_preview_plan_sync",
    {
      title: "Clocknext: preview plan sync",
      description: [
        "Show what a plan sync would do, without doing it. Read only: it changes nothing and bills nobody.",
        "",
        ...MEANING,
        "",
        "Returns `{ preview }`: `customerCount` (the customers that would be synced), `skipped` (customerId + reason), `onHold` (NOW only, customerId: the customers on hold, changed at their next renewal; empty for NEXT_RENEWAL), `changes` (each line change: entitlementType, entitlementId or null for a plan-level change, name, change, from, to), `invoices` and `creditNotes` (`count` and `subtotalUsd`, all customers together), `packagesEnding`, `skippedLines` and `waitsForRenewal`.",
        "- The credit note total is always 0 in the preview (`creditNotes` `subtotalUsd`), and arrear usage invoices add 0 to `invoices.subtotalUsd`: those amounts are known only when the sync runs.",
        "- Show the preview to the user in plain words before clocknext_create_plan_sync.",
        "- 404 PLAN_NOT_FOUND: no such plan.",
      ].join("\n"),
      inputSchema: syncFields,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return jsonResult(await cnk.planSyncs.preview(syncBody(args)));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_create_plan_sync",
    {
      title: "Clocknext: create plan sync",
      description: [
        "Start a plan sync. This acts FOR REAL on live customers: with NOW it can raise invoices, make credit notes and end packages for every running subscription of the plan, mid-cycle.",
        "",
        ...MEANING,
        "",
        "Rules:",
        "- ALWAYS call clocknext_preview_plan_sync first with the same arguments, show the preview to the user, and get the user's yes before this call. Ask that question alone.",
        "- NEXT_RENEWAL is the safer choice: nothing is billed or credited now. Recommend it unless the user wants the change now.",
        "- A NOW sync runs in the background: read it again with clocknext_get_plan_sync until `status` is DONE or FAILED (`failureReason`). A NEXT_RENEWAL sync is DONE once every subscription is marked; each one changes at its renewal.",
        "- Returns `{ planSync, replayed }`. Send an `idempotencyKey` to make a retry safe: a repeated key answers the first sync with `replayed: true` and starts nothing new; the same key with a different body is a 422 IDEMPOTENCY_KEY_REUSED.",
        "- 409 PLAN_SYNC_IN_PROGRESS: a NOW sync of this plan is still running. Wait for it (clocknext_get_plan_sync), then try again. 404 PLAN_NOT_FOUND: no such plan.",
      ].join("\n"),
      inputSchema: {
        ...syncFields,
        idempotencyKey: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .optional()
          .describe("Optional, 1 to 255 characters. Repeat the same key to retry safely: the first sync is returned with `replayed: true`."),
      },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ idempotencyKey, ...args }) => {
      try {
        const body = syncBody(args);
        if (idempotencyKey !== undefined) body.idempotencyKey = idempotencyKey;
        return jsonResult(await cnk.planSyncs.create(body));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_get_plan_sync",
    {
      title: "Clocknext: get plan sync",
      description: [
        "Read one plan sync by id. Returns `{ planSync }`: id, planId, timing, closeInvoices, status (IN_PROGRESS, DONE or FAILED), customerCount, pendingCount (subscriptions still waiting), onHoldCount (NOW: the customers on hold, left for their next renewal; 0 for NEXT_RENEWAL), failureReason, createdAt and finishedAt.",
        "- A NOW sync runs in the background: call this again until `status` is DONE or FAILED.",
        "- A NOW sync can be DONE with customers on hold still waiting (`onHoldCount` above 0; one whose hold ran out is cancelled and leaves it): every other customer is synced. Tell the user \"Synced N customers. M on hold get the changes at their next renewal.\", with N = customerCount - pendingCount.",
        "- 404 PLAN_SYNC_NOT_FOUND: no such plan sync.",
      ].join("\n"),
      inputSchema: { planSyncId: z.string().min(1).describe("The plan sync id (`planSync.id` from clocknext_create_plan_sync).") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ planSyncId }) => {
      try {
        return jsonResult(await cnk.planSyncs.get(planSyncId));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );
}
