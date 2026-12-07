/**
 * BEHAVIOUR SPEC — the signal list tool (SE-561, 2026-12-03).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * GET /api/v1/signal/list (served by the edge, forwarded by the Payments host)
 * takes custom.<key> filters. Decided 2026-12-03: it takes no `groupBy` any
 * more (grouping moved to POST /api/v1/signal/query, clocknext_query_signals,
 * see test/signal-query-tool.test.ts):
 *
 *   T1 A read-only tool, clocknext_list_signals.
 *   T2 No inputs: GET /api/v1/signal/list with no query; the API's JSON comes back.
 *   T3 Every input becomes the route's query parameter: each customFilters
 *      entry as custom.<key>=<value>, status, type, customerId, externalId,
 *      from, to, cursor.
 *   T4 The schema refuses what the route refuses, with the route's 400 texts:
 *      a bad custom key in customFilters; also an unknown status or type, a day
 *      not in the form YYYY-MM-DD.
 *   T5 An empty custom filter value is not sent (the route reads it as not sent).
 *   T6 A refusal is an error result with the status and the API's message.
 *   T7 No groupBy: the schema has no groupBy input, a groupBy argument is never
 *      sent, and the description does not offer grouping (it points to
 *      clocknext_query_signals).
 *   T8 The clocknext-onboarding skill names the tool and the flat `custom` rule.
 *
 * Needs no server: it registers the tool on a stand-in server, stubs `fetch`,
 * and reads back the requests the tool sends.
 *
 *   npx tsx test/signal-list-tool.test.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerSignalTools } from "../src/tools/signals";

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

const sent: { method: string; url: string }[] = [];
let reply: { status: number; json: unknown } = { status: 200, json: {} };

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  sent.push({ method: init?.method ?? "GET", url: String(input) });
  return new Response(JSON.stringify(reply.json), {
    status: reply.status,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

const success = (result: unknown) => ({
  status: 200,
  json: { statusCode: 200, statusDetail: { status: "SUCCESS", message: "Signals loaded." }, result },
});
const refused = (status: number, message: string) => ({
  status,
  json: { statusCode: status, statusDetail: { status: "ERROR", message }, result: {} },
});

const BASE = "http://localhost:0";
const cnk = new ClocknextApi({ apiKey: "cnk_test", baseUrl: BASE });
registerSignalTools(fakeServer as never, cnk);

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${cond ? "" : `  <-- ${detail}`}`);
}

const NAME = "clocknext_list_signals";

function tool(): Tool {
  const found = tools.get(NAME);
  if (!found) throw new Error(`${NAME} is not registered`);
  return found;
}

const schema = () => z.object(tool().config.inputSchema ?? {});

/** The refusal messages, or "" when the input parses. */
function refusal(args: Record<string, unknown>): string {
  const parsed = schema().safeParse(args);
  return parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("; ");
}

async function call(args: Record<string, unknown>) {
  const parsed = schema().safeParse(args);
  if (!parsed.success) throw new Error(`refused: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  sent.length = 0;
  const result = await tool().handler(parsed.data);
  return { result, request: sent[sent.length - 1], text: result.content[0]?.text ?? "" };
}

const signal = {
  id: "sig_1",
  createdAt: "2026-11-02T10:00:00.000Z",
  status: "SUCCESS",
  type: "CREDIT",
  payload: { custom: { workforce: "support" } },
};

async function main(): Promise<void> {
  console.log("T1 tool");
  check(`${NAME} is registered`, tools.has(NAME), [...tools.keys()].join(", "));
  check("it is read-only", tool().config.annotations?.readOnlyHint === true, JSON.stringify(tool().config.annotations));

  console.log("T2 no inputs");
  reply = success({ signals: [], nextCursor: null });
  const plain = await call({});
  check("GET /api/v1/signal/list with no query", plain.request?.method === "GET" && plain.request.url === `${BASE}/api/v1/signal/list`, JSON.stringify(plain.request));
  check("returns the API's JSON", JSON.parse(plain.text).nextCursor === null && Array.isArray(JSON.parse(plain.text).signals), plain.text);

  console.log("T3 every input");
  reply = success({ signals: [signal], nextCursor: "abc" });
  const full = await call({
    customFilters: { region: "eu", "team.size": "5" },
    status: "SUCCESS",
    type: "CREDIT",
    customerId: "cus_8f21",
    externalId: "acct-1",
    from: "2026-11-01",
    to: "2026-11-30",
    cursor: "cur_1",
  });
  const url = new URL(full.request?.url ?? "http://x/");
  const q = url.searchParams;
  check("path is /api/v1/signal/list", url.pathname === "/api/v1/signal/list", url.pathname);
  check("custom.region=eu", q.get("custom.region") === "eu", url.search);
  check("custom.team.size=5", q.get("custom.team.size") === "5", url.search);
  check("status, type", q.get("status") === "SUCCESS" && q.get("type") === "CREDIT", url.search);
  check("customerId, externalId", q.get("customerId") === "cus_8f21" && q.get("externalId") === "acct-1", url.search);
  check("from, to, cursor", q.get("from") === "2026-11-01" && q.get("to") === "2026-11-30" && q.get("cursor") === "cur_1", url.search);
  check("no other parameter", [...q.keys()].length === 9, url.search);
  check("returns the signals", full.text.includes('"workforce": "support"') && full.text.includes('"nextCursor": "abc"'), full.text);

  console.log("T4 schema refusals");
  check(
    "bad custom key in customFilters",
    refusal({ customFilters: { "team name": "a" } }).includes('custom key "team name" must be 1–64 letters, digits, _ . or -.'),
    refusal({ customFilters: { "team name": "a" } }),
  );
  check("custom key of 65 characters", refusal({ customFilters: { ["k".repeat(65)]: "a" } }) !== "", "");
  check("unknown status", refusal({ status: "FAILED" }) !== "", "");
  check("unknown type", refusal({ type: "OUTCOME_COMPLETION" }) !== "", "");
  check("bad from", refusal({ from: "2026-11-1" }) !== "", "");
  check("bad to", refusal({ to: "Nov 30" }) !== "", "");
  check("a custom key with _ . - and 64 characters parses", refusal({ customFilters: { [`a_b.c-${"d".repeat(58)}`]: "x" } }) === "", "");

  console.log("T5 empty custom filter value");
  reply = success({ signals: [], nextCursor: null });
  const empty = await call({ customFilters: { region: "", workforce: "support" } });
  const emptyQ = new URL(empty.request?.url ?? "http://x/").searchParams;
  check("custom.region is not sent", !emptyQ.has("custom.region"), empty.request?.url ?? "");
  check("custom.workforce is sent", emptyQ.get("custom.workforce") === "support", empty.request?.url ?? "");

  console.log("T6 refusal");
  reply = refused(400, "`from` must not be after `to`.");
  const bad = await call({ from: "2026-12-01", to: "2026-11-01" });
  check("a 400 is an error result", bad.result.isError === true, JSON.stringify(bad.result));
  check("the error names the status and the message", /400/.test(bad.text) && bad.text.includes("`from` must not be after `to`."), bad.text);

  console.log("T7 no groupBy");
  check("the schema has no groupBy input", !("groupBy" in (tool().config.inputSchema ?? {})), Object.keys(tool().config.inputSchema ?? {}).join(", "));
  reply = success({ signals: [], nextCursor: null });
  const withGroupBy = await call({ groupBy: ["customer"], status: "SUCCESS" });
  const withGroupByQ = new URL(withGroupBy.request?.url ?? "http://x/").searchParams;
  check("a groupBy argument is never sent", !withGroupByQ.has("groupBy") && withGroupByQ.get("status") === "SUCCESS", withGroupBy.request?.url ?? "");
  const description = tool().config.description ?? "";
  check("the description does not offer groupBy", !description.includes("groupBy"), description);
  check("the description points to clocknext_query_signals", description.includes("clocknext_query_signals"), description);
  check("the description names nextCursor", description.includes("nextCursor"), description);

  console.log("T8 skill text");
  const skill = [
    readFileSync("skills/clocknext-onboarding/SKILL.md", "utf8"),
    readFileSync("skills/clocknext-onboarding/references/code-metering.md", "utf8"),
  ].join("\n");
  check("the skill names clocknext_list_signals", skill.includes("clocknext_list_signals"), "");
  check(
    "the skill gives the flat custom rule",
    /text, (a )?number or true\/false/.test(skill) && /objects, arrays (and|or) null/i.test(skill) && /400/.test(skill),
    "",
  );

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
