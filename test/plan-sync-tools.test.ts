/**
 * BEHAVIOUR SPEC — plan sync on the Public API v1 (approved 2026-12-11).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * A plan edit never changes an existing customer. A plan sync pushes the plan as it is now to the existing customers
 * of that plan, NOW (mid-cycle) or at each customer's NEXT_RENEWAL.
 *
 *   POST /api/v1/plan-syncs/preview  { planId, timing, closeInvoices? }                   → 200 { preview }
 *   POST /api/v1/plan-syncs          { planId, timing, closeInvoices?, idempotencyKey? }  → 201 { planSync, replayed: false }
 *                                                                                           200 { planSync, replayed: true }
 *                                                                                           409 PLAN_SYNC_IN_PROGRESS
 *   GET  /api/v1/plan-syncs/:id                                                           → 200 { planSync }
 *
 * Rules:
 *   P1 3 tools: clocknext_preview_plan_sync (read only), clocknext_create_plan_sync (not read only, not idempotent,
 *      never marked "not destructive"), clocknext_get_plan_sync (read only).
 *   P2 preview POSTs to /api/v1/plan-syncs/preview with exactly { planId, timing, closeInvoices } (NOW) or
 *      { planId, timing } (NEXT_RENEWAL); it takes no idempotencyKey and never sends one.
 *   P3 closeInvoices is built from closeAdvanceInvoices / closeOneTimeInvoices / closeArrearInvoices, each missing
 *      value false, and is sent only with NOW (the server body is strict: no flat close field is ever sent).
 *   P4 create POSTs to /api/v1/plan-syncs, passes idempotencyKey when given, and returns planSync and replayed
 *      (201 and the 200 replay). It is sent once (a POST is never retried).
 *   P5 get GETs /api/v1/plan-syncs/<id> and returns planSync.
 *   P6 An API refusal (409 PLAN_SYNC_IN_PROGRESS) is an error result with the status and the message, not a throw.
 *   P7 The texts: create tells the agent to call the preview first, show it, get the user's yes, says NEXT_RENEWAL is
 *      the safer choice, mentions replayed and the 409; the preview says its credit note total is always 0; no tool
 *      text says "dashboard". clocknext_update_plan says an edit does not reach existing customers (names the plan
 *      sync tools) and names BILLING_CYCLE_LOCKED and PLAN_SYNC_IN_PROGRESS.
 *   P8 The skill's plans.md has the plan sync section and names the 3 tools; SKILL.md names them.
 *   P9 (2026-12-12) The preview text names `onHold` (customers on hold, changed at their next renewal) and the skip
 *      reason BILLING_CYCLE_DIFFERS; the get text names `onHoldCount` and says a DONE sync can still have customers on
 *      hold; create says a NOW sync leaves them for their next renewal; clocknext_update_plan gives the Sunset date
 *      2027-03-15 of BILLING_CYCLE_LOCKED; plans.md explains all of it.
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`, and reads back the requests.
 *
 *   npx tsx test/plan-sync-tools.test.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerCatalogueTools } from "../src/tools/catalogue";
import { registerPlanSyncs } from "../src/tools/plan-syncs";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type Tool = {
  config: { description?: string; inputSchema?: z.ZodRawShape; annotations?: Record<string, boolean> };
  handler: Handler;
};

const tools = new Map<string, Tool>();
const fakeServer = {
  registerTool(name: string, config: Tool["config"], handler: Handler) {
    tools.set(name, { config, handler });
  },
};

type Sent = { method: string; url: string; body: unknown };
const sent: Sent[] = [];
let reply: { status: number; json: unknown } = { status: 200, json: {} };
const envelope = (status: number, result: unknown, message = "ok", ok = true, code?: string) => ({
  status,
  json: { statusCode: status, statusDetail: { status: ok ? "SUCCESS" : "ERROR", message, ...(code ? { code } : {}) }, result },
});

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  sent.push({ method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
  return new Response(JSON.stringify(reply.json), { status: reply.status, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const BASE = "http://localhost:0";
const cnk = new ClocknextApi({ apiKey: "cnk_test", baseUrl: BASE });
registerCatalogueTools(fakeServer as never, cnk);
registerPlanSyncs(fakeServer as never, cnk);

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${cond ? "" : `  <-- ${detail}`}`);
}
const tool = (name: string): Tool => {
  const found = tools.get(name);
  if (!found) throw new Error(`${name} is not registered`);
  return found;
};
const schema = (name: string) => z.object(tool(name).config.inputSchema ?? {});
async function call(name: string, args: Record<string, unknown>) {
  const parsed = schema(name).safeParse(args);
  if (!parsed.success) throw new Error(`${name}: args refused: ${parsed.error.message}`);
  sent.length = 0;
  const result = await tool(name).handler(parsed.data);
  return { result, text: result.content[0]?.text ?? "", isError: result.isError === true, requests: [...sent] };
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** A tool's description plus every field's description. */
const allText = (name: string) =>
  [
    tool(name).config.description ?? "",
    ...Object.values(tool(name).config.inputSchema ?? {}).map((s) => (s as z.ZodTypeAny).description ?? ""),
  ].join("\n");

const PREVIEW = "clocknext_preview_plan_sync";
const CREATE = "clocknext_create_plan_sync";
const GET = "clocknext_get_plan_sync";

const planSync = {
  id: "ps_1",
  planId: "plan_1",
  timing: "NOW",
  closeInvoices: { advance: true, oneTime: false, arrear: false },
  status: "IN_PROGRESS",
  customerCount: 3,
  pendingCount: 3,
  failureReason: null,
  createdAt: "2026-12-12T10:00:00.000Z",
  finishedAt: null,
};
const preview = {
  planId: "plan_1",
  timing: "NOW",
  customerCount: 3,
  skipped: [{ customerId: "cus_9", reason: "ORIGINAL_LIFECYCLE" }],
  changes: [{ entitlementType: "CREDIT", entitlementId: "cr_1", name: "Chat", change: "QUANTITY_INCREASED", from: 100, to: 200 }],
  invoices: { count: 3, subtotalUsd: 30 },
  creditNotes: { count: 0, subtotalUsd: 0 },
  packagesEnding: [],
  skippedLines: [],
  waitsForRenewal: [],
};

async function main(): Promise<void> {
  console.log("P1 tools and annotations");
  for (const name of [PREVIEW, CREATE, GET]) check(`${name} is registered`, tools.has(name));
  if (![PREVIEW, CREATE, GET].every((n) => tools.has(n))) {
    console.log(`\n${failures} FAILED (tools missing — later checks skipped)`);
    process.exit(1);
  }
  const ann = (n: string) => tool(n).config.annotations ?? {};
  check("preview is read only", ann(PREVIEW).readOnlyHint === true, JSON.stringify(ann(PREVIEW)));
  check("get is read only", ann(GET).readOnlyHint === true, JSON.stringify(ann(GET)));
  check("create is not read only", ann(CREATE).readOnlyHint === false, JSON.stringify(ann(CREATE)));
  check("create is not idempotent", ann(CREATE).idempotentHint === false, JSON.stringify(ann(CREATE)));
  check("create is never marked not destructive", ann(CREATE).destructiveHint !== false, JSON.stringify(ann(CREATE)));
  check("preview takes no idempotencyKey", !("idempotencyKey" in (tool(PREVIEW).config.inputSchema ?? {})));
  check("create takes idempotencyKey", "idempotencyKey" in (tool(CREATE).config.inputSchema ?? {}));
  check("get takes planSyncId", "planSyncId" in (tool(GET).config.inputSchema ?? {}));
  check("timing is NOW or NEXT_RENEWAL only", !schema(PREVIEW).safeParse({ planId: "plan_1", timing: "LATER" }).success);
  check("create refuses an empty idempotencyKey", !schema(CREATE).safeParse({ planId: "plan_1", timing: "NOW", idempotencyKey: "" }).success);
  check(
    "create refuses an idempotencyKey over 255 characters",
    !schema(CREATE).safeParse({ planId: "plan_1", timing: "NOW", idempotencyKey: "k".repeat(256) }).success,
  );

  console.log("P2/P3 preview");
  reply = envelope(200, { preview });
  let r = await call(PREVIEW, { planId: "plan_1", timing: "NOW", closeAdvanceInvoices: true });
  check("preview sends one POST /api/v1/plan-syncs/preview", r.requests.length === 1 && r.requests[0].method === "POST" && r.requests[0].url === `${BASE}/api/v1/plan-syncs/preview`, JSON.stringify(r.requests));
  check(
    "preview NOW body is { planId, timing, closeInvoices } with each missing value false",
    same(r.requests[0]?.body, { planId: "plan_1", timing: "NOW", closeInvoices: { advance: true, oneTime: false, arrear: false } }),
    JSON.stringify(r.requests[0]?.body),
  );
  check("preview returns the preview", !r.isError && same(JSON.parse(r.text).preview ?? JSON.parse(r.text), preview), r.text);

  r = await call(PREVIEW, { planId: "plan_1", timing: "NOW" });
  check("preview NOW with no switch sends closeInvoices all false", same(r.requests[0]?.body, { planId: "plan_1", timing: "NOW", closeInvoices: { advance: false, oneTime: false, arrear: false } }), JSON.stringify(r.requests[0]?.body));

  r = await call(PREVIEW, { planId: "plan_1", timing: "NEXT_RENEWAL", closeArrearInvoices: true, idempotencyKey: "k1" });
  check("preview NEXT_RENEWAL body is { planId, timing } only (no closeInvoices, no idempotencyKey)", same(r.requests[0]?.body, { planId: "plan_1", timing: "NEXT_RENEWAL" }), JSON.stringify(r.requests[0]?.body));

  console.log("P4 create");
  reply = envelope(201, { planSync, replayed: false });
  r = await call(CREATE, { planId: "plan_1", timing: "NOW", closeAdvanceInvoices: true, idempotencyKey: "sync-1" });
  check("create sends one POST /api/v1/plan-syncs", r.requests.length === 1 && r.requests[0].method === "POST" && r.requests[0].url === `${BASE}/api/v1/plan-syncs`, JSON.stringify(r.requests));
  check(
    "create NOW body carries closeInvoices and the idempotencyKey",
    same(r.requests[0]?.body, { planId: "plan_1", timing: "NOW", closeInvoices: { advance: true, oneTime: false, arrear: false }, idempotencyKey: "sync-1" }),
    JSON.stringify(r.requests[0]?.body),
  );
  check("create returns planSync and replayed: false", !r.isError && same(JSON.parse(r.text), { planSync, replayed: false }), r.text);

  reply = envelope(200, { planSync, replayed: true });
  r = await call(CREATE, { planId: "plan_1", timing: "NOW", closeAdvanceInvoices: true, idempotencyKey: "sync-1" });
  check("a repeated key returns planSync and replayed: true", !r.isError && same(JSON.parse(r.text), { planSync, replayed: true }), r.text);

  reply = envelope(201, { planSync: { ...planSync, timing: "NEXT_RENEWAL" }, replayed: false });
  r = await call(CREATE, { planId: "plan_1", timing: "NEXT_RENEWAL", closeOneTimeInvoices: true });
  check("create NEXT_RENEWAL body is { planId, timing } only", same(r.requests[0]?.body, { planId: "plan_1", timing: "NEXT_RENEWAL" }), JSON.stringify(r.requests[0]?.body));

  console.log("P5 get");
  reply = envelope(200, { planSync: { ...planSync, status: "DONE", pendingCount: 0 } });
  r = await call(GET, { planSyncId: "ps 1" });
  check("get sends one GET /api/v1/plan-syncs/<id>", r.requests.length === 1 && r.requests[0].method === "GET" && r.requests[0].url === `${BASE}/api/v1/plan-syncs/ps%201`, JSON.stringify(r.requests));
  check("get returns planSync", !r.isError && JSON.stringify(JSON.parse(r.text)).includes('"status":"DONE"'), r.text);

  console.log("P6 refusals are error results");
  reply = envelope(409, null, "A NOW sync of this plan is still running.", false, "PLAN_SYNC_IN_PROGRESS");
  let threw = false;
  try {
    r = await call(CREATE, { planId: "plan_1", timing: "NOW" });
  } catch {
    threw = true;
  }
  check("a 409 does not throw", !threw);
  check("a 409 is an error result with the status and the message", r.isError && r.text.includes("409") && r.text.includes("A NOW sync of this plan is still running."), r.text);
  check("the 409 create is sent once (not retried)", r.requests.length === 1, String(r.requests.length));
  reply = envelope(404, null, "Plan sync not found.", false, "PLAN_SYNC_NOT_FOUND");
  r = await call(GET, { planSyncId: "missing" });
  check("a 404 on get is an error result", r.isError && r.text.includes("404"), r.text);

  console.log("P7 texts");
  const create = allText(CREATE);
  check("create says to call the preview first", create.includes(PREVIEW), create);
  check("create says to get the user's yes", /user'?s yes|user confirms|user says yes/i.test(create), create);
  check("create says NEXT_RENEWAL is the safer choice", /NEXT_RENEWAL[^.]*safer/i.test(create), create);
  check("create mentions replayed", create.includes("replayed"), create);
  check("create mentions the 409 PLAN_SYNC_IN_PROGRESS", create.includes("409") && create.includes("PLAN_SYNC_IN_PROGRESS"), create);
  check("create says to read it again with the get tool", create.includes(GET), create);
  check("preview says the credit note total is always 0", /credit ?notes?[^.]*always 0/i.test(allText(PREVIEW)), allText(PREVIEW));
  for (const name of [PREVIEW, CREATE, GET]) check(`${name} never says "dashboard"`, !/dashboard/i.test(allText(name)));
  const update = allText("clocknext_update_plan");
  check("update_plan names the plan sync tools", update.includes(PREVIEW) && update.includes(CREATE), update);
  check("update_plan names BILLING_CYCLE_LOCKED", update.includes("BILLING_CYCLE_LOCKED"), update);
  check("update_plan names PLAN_SYNC_IN_PROGRESS", update.includes("PLAN_SYNC_IN_PROGRESS"), update);
  check("update_plan no longer says customers keep their terms until they re-purchase", !update.includes("re-purchase"), update);

  console.log("P8 skill");
  const plans = readFileSync("skills/clocknext-onboarding/references/plans.md", "utf8");
  const skill = readFileSync("skills/clocknext-onboarding/SKILL.md", "utf8");
  check("plans.md has the plan sync section", plans.includes("Push a plan edit to existing customers (plan sync)"));
  for (const name of [PREVIEW, CREATE, GET]) {
    check(`plans.md names ${name}`, plans.includes(name));
    check(`SKILL.md names ${name}`, skill.includes(name));
  }
  check("plans.md names BILLING_CYCLE_LOCKED", plans.includes("BILLING_CYCLE_LOCKED"));
  check("no skill text says dashboard", !/dashboard/i.test(plans) && !/dashboard/i.test(skill));

  // P9 (2026-12-12): customers on hold, BILLING_CYCLE_DIFFERS, and BILLING_CYCLE_LOCKED as a dated deprecation.
  console.log("P9 on hold, BILLING_CYCLE_DIFFERS, the billing cycle lock dates");
  const previewText = allText(PREVIEW);
  check("preview names onHold and the next renewal", previewText.includes("onHold") && /next renewal/i.test(previewText), previewText);
  check("preview names BILLING_CYCLE_DIFFERS", previewText.includes("BILLING_CYCLE_DIFFERS"), previewText);
  const getText = allText(GET);
  check("get names onHoldCount and says DONE can still have customers on hold", getText.includes("onHoldCount") && /DONE[^.]*on hold/.test(getText), getText);
  check("create says a NOW sync leaves customers on hold for their next renewal", /on hold[^.]*next renewal/i.test(allText(CREATE)), allText(CREATE));
  check("update_plan gives the Sunset date 2027-03-15 of BILLING_CYCLE_LOCKED", update.includes("2027-03-15"), update);
  check("plans.md explains customers on hold (onHold, onHoldCount)", plans.includes("onHold") && plans.includes("onHoldCount"));
  check("plans.md names BILLING_CYCLE_DIFFERS and the date 2027-03-15", plans.includes("BILLING_CYCLE_DIFFERS") && plans.includes("2027-03-15"));

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
