/**
 * BEHAVIOUR SPEC — the bulk retry tools (SE-704, 2026-12-21).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * POST /api/v1/signal/retry/bulk sends every pending signal of one customer again, in the background, and answers 202
 * with a job; GET /api/v1/signal/retry/bulk/:jobId reads the job with its counts. The edge serves both; the Billing host
 * forwards them.
 *
 *   B1 Two tools: clocknext_retry_pending_signals (a write, not destructive, not idempotent) and
 *      clocknext_get_signal_retry_job (read only).
 *   B2 The retry tool POSTs the body { customerId | externalId, filters } as sent, once (a POST is not retried), and
 *      returns the API's { job } as is.
 *   B3 The handler asks for customerId or externalId (nothing sent without one); the schema takes the filters type, from, to, agentKey and custom.<key>, and
 *      refuses what the route refuses: an unknown type, a day not YYYY-MM-DD, an unknown filter key.
 *   B4 A 409 is an error result that names the running job's id and status, so the agent can read it.
 *   B5 The job tool GETs /api/v1/signal/retry/bulk/<jobId> (encoded) and returns the API's { job } as is.
 *   B6 A refusal is an error result with the status and the API's message.
 *   B7 The descriptions say it records no new signal and that only signals received before the call are retried; the
 *      skill and the README name both tools.
 *   B8 The version is 0.23.0 in package.json, server.json (both), .claude-plugin/plugin.json and src/index.ts, and
 *      index.ts registers the tools.
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`, and reads back the requests sent.
 *
 *   npx tsx test/signal-retry-bulk-tools.test.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerSignalRetryTools } from "../src/tools/signal-retry";

type Handler = (args: Record<string, unknown>) => Promise<{
  content: { type: string; text: string }[];
  isError?: boolean;
}>;
type Tool = {
  config: { description?: string; inputSchema?: z.ZodRawShape; annotations?: Record<string, unknown> };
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
let replies: { status: number; json: unknown }[] = [];

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  sent.push({ method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
  const reply = replies.shift() ?? { status: 200, json: {} };
  return new Response(JSON.stringify(reply.json), { status: reply.status, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const envelope = (status: number, message: string, result: unknown) => ({
  status,
  json: { statusCode: status, statusDetail: { status: status < 400 ? "SUCCESS" : "ERROR", message }, result },
});

const BASE = "http://localhost:0";
const cnk = new ClocknextApi({ apiKey: "cnk_test", baseUrl: BASE });
registerSignalRetryTools(fakeServer as never, cnk);

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${cond ? "" : `  <-- ${detail}`}`);
}

const RETRY = "clocknext_retry_pending_signals";
const GET = "clocknext_get_signal_retry_job";
const JOB_ID = "job_0123456789abcdef0123456789abcdef";
const QUEUED = { id: JOB_ID, status: "QUEUED", customerId: "cus_1", externalId: "acme-42", filters: {}, createdAt: "2026-12-21T10:00:00.000Z" };

const tool = (name: string): Tool => {
  const found = tools.get(name);
  if (!found) throw new Error(`${name} is not registered`);
  return found;
};
const refusal = (name: string, args: Record<string, unknown>) => {
  const parsed = z.object(tool(name).config.inputSchema ?? {}).safeParse(args);
  return parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("; ");
};
async function call(name: string, args: Record<string, unknown>) {
  const parsed = z.object(tool(name).config.inputSchema ?? {}).safeParse(args);
  if (!parsed.success) throw new Error(`refused: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  sent.length = 0;
  const result = await tool(name).handler(parsed.data);
  return { result, text: result.content[0]?.text ?? "" };
}

async function main(): Promise<void> {
  console.log("B1 tools");
  check(`${RETRY} is registered`, tools.has(RETRY), [...tools.keys()].join(", "));
  check(`${GET} is registered`, tools.has(GET), [...tools.keys()].join(", "));
  const ra = tool(RETRY).config.annotations ?? {};
  check("the retry tool is a write, not destructive, not idempotent", ra.readOnlyHint === false && ra.destructiveHint === false && ra.idempotentHint === false && ra.openWorldHint === true, JSON.stringify(ra));
  check("the job tool is read only", tool(GET).config.annotations?.readOnlyHint === true, JSON.stringify(tool(GET).config.annotations));

  console.log("B2 the POST");
  const filters = { type: "CREDIT", from: "2026-12-01", to: "2026-12-18", agentKey: "gpt-summary", "custom.region": "eu" };
  replies = [envelope(202, "Signal retry queued.", { job: QUEUED })];
  const posted = await call(RETRY, { externalId: "acme-42", filters });
  check("POST /api/v1/signal/retry/bulk", sent[0]?.method === "POST" && sent[0]?.url === `${BASE}/api/v1/signal/retry/bulk`, JSON.stringify(sent[0]));
  check("the body is the input as sent", JSON.stringify(sent[0]?.body) === JSON.stringify({ externalId: "acme-42", filters }), JSON.stringify(sent[0]?.body));
  check("the answer is { job } as is", JSON.stringify(JSON.parse(posted.text)) === JSON.stringify({ job: QUEUED }), posted.text);
  replies = [envelope(202, "Signal retry queued.", { job: QUEUED })];
  await call(RETRY, { customerId: "cus_1" });
  check("customerId alone: no filters key", JSON.stringify(sent[0]?.body) === JSON.stringify({ customerId: "cus_1" }), JSON.stringify(sent[0]?.body));
  replies = [envelope(503, "The signal retry could not be queued. Try again.", {}), envelope(202, "Signal retry queued.", { job: QUEUED })];
  const failed = await call(RETRY, { customerId: "cus_1" });
  check("a 503 is not retried", sent.length === 1 && failed.result.isError === true, String(sent.length));

  console.log("B3 schema");
  // A cross-field rule: the flat schema cannot hold it, so the handler refuses (CLAUDE.md, "Shared conventions").
  const neither = await call(RETRY, { filters: { type: "CREDIT" } });
  check("customerId or externalId is needed; nothing is sent", neither.result.isError === true && sent.length === 0 && neither.text === "Send customerId or externalId.", neither.text);
  check("an unknown type is refused", refusal(RETRY, { customerId: "c", filters: { type: "SEAT" } }) !== "");
  check("a day not YYYY-MM-DD is refused", refusal(RETRY, { customerId: "c", filters: { from: "1 Dec" } }) !== "");
  check("an unknown filter key is refused", /Unknown filter `status`/.test(refusal(RETRY, { customerId: "c", filters: { status: "PENDING" } })), refusal(RETRY, { customerId: "c", filters: { status: "PENDING" } }));
  check("custom.<key> is taken", refusal(RETRY, { customerId: "c", filters: { "custom.region": "eu" } }) === "", refusal(RETRY, { customerId: "c", filters: { "custom.region": "eu" } }));
  check("a lowercase type is taken", refusal(RETRY, { customerId: "c", filters: { type: "credit" } }) === "");

  console.log("B4 409");
  replies = [envelope(409, "A bulk retry is already running for this customer.", { job: { id: JOB_ID, status: "RUNNING" } })];
  const conflict = await call(RETRY, { customerId: "cus_1" });
  check("an error result", conflict.result.isError === true);
  check("it names the running job", conflict.text.includes("A bulk retry is already running for this customer.") && conflict.text.includes(JOB_ID) && conflict.text.includes("RUNNING"), conflict.text);

  console.log("B5 the GET");
  const SENT = { ...QUEUED, status: "SENT", counts: { matched: 3, sent: 2, attemptLimitReached: 1, success: 1, pending: 0, rejected: 0, waiting: 1 } };
  replies = [envelope(200, "Signal retry loaded.", { job: SENT })];
  const read = await call(GET, { jobId: JOB_ID });
  check("GET /api/v1/signal/retry/bulk/<jobId>", sent[0]?.method === "GET" && sent[0]?.url === `${BASE}/api/v1/signal/retry/bulk/${JOB_ID}`, JSON.stringify(sent[0]));
  check("the answer is { job } as is", JSON.stringify(JSON.parse(read.text)) === JSON.stringify({ job: SENT }), read.text);
  replies = [envelope(404, 'No signal retry job with id "a/b".', {})];
  await call(GET, { jobId: "a/b" });
  check("the id is encoded", sent[0]?.url === `${BASE}/api/v1/signal/retry/bulk/a%2Fb`, String(sent[0]?.url));

  console.log("B6 refusals");
  replies = [envelope(404, 'No customer with external id "nobody".', {})];
  const missing = await call(RETRY, { externalId: "nobody" });
  check("404 → error result with status and message", missing.result.isError === true && missing.text.includes("(404)") && missing.text.includes('No customer with external id "nobody".'), missing.text);

  console.log("B7 texts");
  const retryText = tool(RETRY).config.description ?? "";
  check("it records no new signal", /no new signal/i.test(retryText), retryText);
  check("only signals received before the call", /received before/i.test(retryText), retryText);
  check("it points to the job tool", retryText.includes(GET), retryText);
  check("no 'dashboard'", !/dashboard/i.test(retryText + (tool(GET).config.description ?? "")));
  const skill = [
    readFileSync("skills/clocknext-onboarding/SKILL.md", "utf8"),
    readFileSync("skills/clocknext-onboarding/references/code-metering.md", "utf8"),
  ].join("\n");
  check("the skill names both tools", skill.includes(RETRY) && skill.includes(GET));
  const readme = readFileSync("README.md", "utf8");
  check("the README names both tools", readme.includes(`\`${RETRY}\``) && readme.includes(`\`${GET}\``));

  console.log("B8 version 0.23.0");
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const serverJson = JSON.parse(readFileSync("server.json", "utf8"));
  const plugin = JSON.parse(readFileSync(".claude-plugin/plugin.json", "utf8"));
  const index = readFileSync("src/index.ts", "utf8");
  check("package.json", pkg.version === "0.23.0", pkg.version);
  check("server.json", serverJson.version === "0.23.0" && (serverJson.packages ?? []).length > 0 && (serverJson.packages ?? []).every((p: { version?: string }) => p.version === "0.23.0"), JSON.stringify(serverJson));
  check(".claude-plugin/plugin.json", plugin.version === "0.23.0", plugin.version);
  check("src/index.ts version and registration", /version: "0\.23\.0"/.test(index) && /registerSignalRetryTools\(server, cnk\)/.test(index));

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
