import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ClocknextApi, SignalRetryBulkInput } from "../api";
import { errMsg, errorResult, jsonResult } from "./util";

/**
 * Bulk retry tools (SE-704):
 *
 * - `clocknext_retry_pending_signals`: `POST /api/v1/signal/retry/bulk` sends every pending signal of one customer
 *   again, in the background. It records no new signal: the edge processes the stored ones once more.
 * - `clocknext_get_signal_retry_job`: `GET /api/v1/signal/retry/bulk/:jobId`, the job with its counts. Read only.
 *
 * The schema refuses what the route refuses, with the route's 400 texts (the edge's `background-job.schema.ts`); the
 * route still checks again.
 */

const SIGNAL_TYPES = ["WALLET", "CREDIT", "UNIT", "OUTCOME", "COMPOSITE"] as const;
const NAMED_FILTERS = ["type", "from", "to", "agentKey"];
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CUSTOM_KEY_PATTERN = /^custom\.[A-Za-z0-9_.-]{1,64}$/;

const filters = z
  .record(z.string(), z.string())
  .superRefine((entries, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    for (const [key, value] of Object.entries(entries)) {
      if (!NAMED_FILTERS.includes(key) && !CUSTOM_KEY_PATTERN.test(key)) return issue(`Unknown filter \`${key}\`.`);
      if (key === "type" && !(SIGNAL_TYPES as readonly string[]).includes(value.toUpperCase())) {
        return issue(`\`type\` must be one of ${SIGNAL_TYPES.join(", ")}.`);
      }
      if ((key === "from" || key === "to") && !DAY_PATTERN.test(value)) return issue(`\`${key}\` must be a day, YYYY-MM-DD.`);
    }
  })
  .optional()
  .describe(
    [
      "Optional. Every filter given must match; leave one out to take every value.",
      `type: ${SIGNAL_TYPES.join(" / ")} (any case; OUTCOME takes the steps and completions).`,
      "from / to: received UTC days, YYYY-MM-DD, `to` included; with neither, every day.",
      "agentKey: exactly, case included.",
      '"custom.<key>": a custom field of the signal, exactly (e.g. { "custom.region": "eu" }).',
    ].join(" "),
  );

export function registerSignalRetryTools(server: McpServer, cnk: ClocknextApi): void {
  server.registerTool(
    "clocknext_retry_pending_signals",
    {
      description: [
        "Send every PENDING signal of one customer through processing again, in the background (POST /api/v1/signal/retry/bulk).",
        "Use it after fixing why the signals were pending: the customer was created, given a plan, a model enabled, a price set.",
        "It records no new signal: the stored ones are processed once more, and a signal is never counted twice.",
        "Only the pending signals received before the call are retried, each once. A signal at its last attempt (11) is counted in attemptLimitReached and not sent.",
        "Name the customer by customerId or externalId (customerId wins when both are sent). With externalId, the signals sent before the customer existed are retried too.",
        "Answers { job } at once, QUEUED. Follow it with clocknext_get_signal_retry_job until DONE or FAILED.",
        "One bulk retry per customer runs at a time: a second call is a 409 that names the running job.",
      ].join("\n"),
      inputSchema: {
        customerId: z.string().min(1).optional().describe("The Clocknext customer id. Send this or externalId."),
        externalId: z.string().min(1).optional().describe("Your own id for the customer, in place of customerId."),
        filters,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      if (!args.customerId && !args.externalId) return errorResult("Send customerId or externalId.");
      try {
        return jsonResult(await cnk.signals.retryBulk(args as SignalRetryBulkInput));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_get_signal_retry_job",
    {
      description: [
        "Read one bulk retry job by id (GET /api/v1/signal/retry/bulk/:jobId). Read only.",
        "status: QUEUED → RUNNING → SENT (every matched signal sent again) → DONE (every sent signal has a result, or 15 minutes after SENT), or FAILED (error says why).",
        "counts: matched = every pending signal found; sent + attemptLimitReached is at most matched. success, pending, rejected and waiting = what the sent signals came to.",
        "A signal that is pending again shows its reason in clocknext_list_signals.",
      ].join("\n"),
      inputSchema: {
        jobId: z.string().min(1).describe("The job id, job_…, from clocknext_retry_pending_signals."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ jobId }) => {
      try {
        return jsonResult(await cnk.signals.getRetryBulkJob(jobId));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );
}
