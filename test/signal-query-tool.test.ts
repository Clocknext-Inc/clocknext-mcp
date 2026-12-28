/**
 * BEHAVIOUR SPEC — the signal query tool (SE-561, decided 2026-12-03).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * POST /api/v1/signal/query (served by the edge, forwarded by the Payments
 * host) groups the org's Success signals and aggregates the asked fields:
 *
 *   Q1 A read-only tool, clocknext_query_signals, next to clocknext_list_signals.
 *   Q2 No inputs: POST /api/v1/signal/query with the body {}; the API's
 *      `{ groups, nextCursor }` comes back as is.
 *   Q3 Every input goes into the JSON body as sent: groupBy, fields (names and
 *      one-key { field: fn } objects, in order), filters (customerId,
 *      externalId, type, from, to and "custom.<key>" entries), cursor. No
 *      query string, no other key, and the same `cnk_` bearer as the list.
 *   Q4 The schema refuses what the route refuses, with the route's 400 texts:
 *      groupBy — more than 3 terms, an unknown term, a term sent twice, a bad
 *      custom key; fields — an empty list, a field that cannot be aggregated,
 *      an unknown function (lower case too), an object with 2 fields, a field
 *      sent twice; filters — an unknown filter (e.g. status), a bad custom key,
 *      a value that is not a text; also an unknown type and a bad day.
 *      groupBy [] parses (no grouping).
 *   Q5 A refusal from the API is an error result with the status and message.
 *   Q6 The description names the route, Success signals only, 50 groups a
 *      page, the order (customerCost highest first), every field and
 *      function, and the reply keys groups / group / nextCursor.
 *   Q7 The clocknext-onboarding skill names clocknext_query_signals.
 *
 * Follow-ups decided 2026-12-03:
 *   Q8 The query changes nothing, so a temporary error (503) is retried like
 *      the list's GET: 503 then 200 → 2 POSTs and the groups come back. Other
 *      POSTs stay not retried (POST /api/v1/models: 503 → 1 attempt, an error).
 *   Q9 As the route: filters.type takes any case ("credit" parses and is sent
 *      as "CREDIT"); an empty "custom.<key>" value is dropped before sending.
 *   Q10 The version is 0.26.0 (sync all customers of a plan, 2026-12-22; was 0.22.0) in package.json, server.json (both), src/index.ts
 *      and .claude-plugin/plugin.json.
 *
 * SE-692 (decided 2026-12-10):
 *   Q11 groupBy takes one time term: time.hour, time.day, time.week or
 *      time.month (UTC, by when the signal was received). A second time term
 *      is refused with the route's text "groupBy takes one time term at most.";
 *      the unknown-term text lists the time terms. The period limits (31 days
 *      for time.hour, 1 year for time.day) are the route's: the tool passes
 *      its 400 on. The description and the onboarding skill name the terms.
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`,
 * and reads back the requests the tool sends.
 *
 *   npx tsx test/signal-query-tool.test.ts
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

type Sent = { method: string; url: string; headers: Record<string, string>; body: string | undefined };
const sent: Sent[] = [];
let reply: { status: number; json: unknown } = { status: 200, json: {} };
/** Replies used first, one per request, before `reply`. */
const queue: { status: number; json: unknown }[] = [];

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  sent.push({
    method: init?.method ?? "GET",
    url: String(input),
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: typeof init?.body === "string" ? init.body : undefined,
  });
  const next = queue.shift() ?? reply;
  return new Response(JSON.stringify(next.json), {
    status: next.status,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

const success = (result: unknown) => ({
  status: 200,
  json: { statusCode: 200, statusDetail: { status: "SUCCESS", message: "Signal groups loaded." }, result },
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

const NAME = "clocknext_query_signals";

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

const groups = {
  groups: [
    {
      group: { customer: { id: "cus_123", name: "Grok" }, "custom.chat_mode": "ask" },
      signals: 41,
      providerCost: 0.35,
      creditsUsed: 8.49,
      customerCost: 0.02,
    },
  ],
  nextCursor: "next_1",
};

async function main(): Promise<void> {
  console.log("Q1 tool");
  check(`${NAME} is registered`, tools.has(NAME), [...tools.keys()].join(", "));
  check("clocknext_list_signals is still registered", tools.has("clocknext_list_signals"), [...tools.keys()].join(", "));
  check("the file registers exactly these 2 tools", tools.size === 2, [...tools.keys()].join(", "));
  check("it is read-only", tools.has(NAME) && tool().config.annotations?.readOnlyHint === true, "");
  if (!tools.has(NAME)) {
    console.log(`\n${failures} FAILED`);
    process.exit(1);
  }

  console.log("Q2 no inputs");
  reply = success({ groups: [{ group: {}, signals: 3 }], nextCursor: null });
  const plain = await call({});
  check("POST /api/v1/signal/query", plain.request?.method === "POST" && plain.request.url === `${BASE}/api/v1/signal/query`, JSON.stringify(plain.request));
  check("the body is {}", plain.request?.body === "{}", String(plain.request?.body));
  check("returns the API's groups and nextCursor", JSON.parse(plain.text).nextCursor === null && JSON.parse(plain.text).groups[0].signals === 3, plain.text);

  console.log("Q3 every input");
  reply = success(groups);
  const input = {
    groupBy: ["customer", "custom.chat_mode"],
    fields: ["signals", "providerCost", { creditsUsed: "AVG" }, { customerCost: "MAX" }],
    filters: {
      customerId: "cus_1",
      externalId: "acct-1",
      type: "CREDIT",
      from: "2026-11-01",
      to: "2026-11-30",
      "custom.region": "eu",
      "custom.team.size": "5",
    },
    cursor: "cur_1",
  };
  const full = await call(input);
  const url = new URL(full.request?.url ?? "http://x/");
  check("path is /api/v1/signal/query", url.pathname === "/api/v1/signal/query", url.pathname);
  check("no query string", url.search === "", url.search);
  check("the cnk_ bearer", full.request?.headers.authorization === "Bearer cnk_test", JSON.stringify(full.request?.headers));
  check("a JSON body", full.request?.headers["content-type"] === "application/json", JSON.stringify(full.request?.headers));
  const body = JSON.parse(full.request?.body ?? "{}");
  check("the body is the input as sent", JSON.stringify(body) === JSON.stringify(input), JSON.stringify(body));
  check("returns the groups as is", JSON.stringify(JSON.parse(full.text)) === JSON.stringify(groups), full.text);

  console.log("Q4 schema refusals");
  const expect = (label: string, args: Record<string, unknown>, text: string) => {
    const got = refusal(args);
    check(label, got.includes(text), got || "(parsed)");
  };
  const refuses = (label: string, args: Record<string, unknown>) => check(label, refusal(args) !== "", "(parsed)");
  const parses = (label: string, args: Record<string, unknown>) => check(label, refusal(args) === "", refusal(args));

  expect("4 terms", { groupBy: ["customer", "member", "model", "provider"] }, "groupBy takes at most 3 terms.");
  expect("unknown term", { groupBy: ["foo"] }, 'groupBy term "foo" is not known. Use customer, member, model, provider, credit, outcome, unit, composite, time.hour, time.day, time.week, time.month or custom.<key>.');
  expect("term sent twice", { groupBy: ["model", "model"] }, 'groupBy term "model" is sent twice.');
  expect("bad custom key in groupBy", { groupBy: ["custom.team name"] }, 'custom key "team name" must be 1–64 letters, digits, _ . or -.');
  parses("groupBy [] (no grouping)", { groupBy: [] });
  parses("every built-in term", { groupBy: ["customer", "member", "model"] });
  parses("more built-in terms", { groupBy: ["provider", "credit", "outcome"] });
  parses("unit, composite and a 64-character custom key", { groupBy: ["unit", "composite", `custom.a_b.c-${"d".repeat(58)}`] });

  expect("fields []", { fields: [] }, "`fields` must be a list of 1 or more fields.");
  expect(
    "a field that cannot be aggregated",
    { fields: ["customer"] },
    'Field "customer" cannot be aggregated. Use signals, providerCost, customerCost, creditsUsed, unitsUsed, outcomesUsed, compositesUsed, mainWalletCost or reservedWalletCost.',
  );
  expect("an unknown function", { fields: [{ creditsUsed: "TOTAL" }] }, 'Function "TOTAL" of creditsUsed is not known. Use SUM, AVG, MIN or MAX.');
  expect("a lower-case function", { fields: [{ creditsUsed: "avg" }] }, 'Function "avg" of creditsUsed is not known. Use SUM, AVG, MIN or MAX.');
  expect(
    "an object with 2 fields",
    { fields: [{ creditsUsed: "AVG", unitsUsed: "SUM" }] },
    'Each entry of `fields` must be a field name, or one field with its function, e.g. { "creditsUsed": "AVG" }.',
  );
  expect("a field sent twice", { fields: ["creditsUsed", { creditsUsed: "MAX" }] }, 'Field "creditsUsed" is sent twice.');
  parses("every field and function", {
    fields: ["signals", { providerCost: "SUM" }, { customerCost: "AVG" }, { creditsUsed: "MIN" }, { unitsUsed: "MAX" }, "outcomesUsed", "compositesUsed"],
  });

  expect("an unknown filter", { filters: { status: "SUCCESS" } }, "Unknown filter `status`.");
  expect("a bad custom key in filters", { filters: { "custom.team name": "a" } }, 'custom key "team name" must be 1–64 letters, digits, _ . or -.');
  expect("a filter value that is not a text", { filters: { "custom.seats": 5 } }, "Filter `custom.seats` must be a text.");
  refuses("an unknown type", { filters: { type: "OUTCOME_COMPLETION" } });
  refuses("a bad from", { filters: { from: "2026-11-1" } });
  refuses("a bad to", { filters: { to: "Nov 30" } });
  parses("an empty custom value", { filters: { "custom.region": "" } });

  console.log("Q5 refusal");
  reply = refused(400, "Invalid `cursor`.");
  const bad = await call({ cursor: "nope" });
  check("a 400 is an error result", bad.result.isError === true, JSON.stringify(bad.result));
  check("the error names the status and the message", /400/.test(bad.text) && bad.text.includes("Invalid `cursor`."), bad.text);

  console.log("Q6 description");
  const description = tool().config.description ?? "";
  check("names the route", description.includes("POST /api/v1/signal/query"), description);
  check("Success signals only", /Success signals only/i.test(description), description);
  check("50 groups a page", /50 groups/.test(description), description);
  check("sorted by customerCost, highest first", /customerCost/.test(description) && /highest first/i.test(description), description);
  check("no old field names (providerCostUsd / customerCostUsd, renamed 2026-12-04)", !/CostUsd/.test(description), description);
  for (const word of [
    "groups",
    "group",
    "nextCursor",
    "signals",
    "providerCost",
    "customerCost",
    "creditsUsed",
    "unitsUsed",
    "outcomesUsed",
    "compositesUsed",
    "SUM",
    "AVG",
    "MIN",
    "MAX",
    "custom.<key>",
  ]) {
    check(`names ${word}`, description.includes(word), "");
  }

  console.log("Q7 skill text");
  const skill = [
    readFileSync("skills/clocknext-onboarding/SKILL.md", "utf8"),
    readFileSync("skills/clocknext-onboarding/references/code-metering.md", "utf8"),
  ].join("\n");
  check("the skill names clocknext_query_signals", skill.includes("clocknext_query_signals"), "");

  console.log("Q8 retry");
  queue.length = 0;
  queue.push(refused(503, "Try again."));
  reply = success(groups);
  const retried = await call({ groupBy: ["customer"] });
  check("503 then 200 → 2 POSTs", sent.length === 2 && sent.every((r) => r.method === "POST" && r.url.endsWith("/api/v1/signal/query")), JSON.stringify(sent.map((r) => r.method + " " + r.url)));
  check("the groups come back", retried.result.isError !== true && retried.text.includes('"nextCursor": "next_1"'), retried.text);
  check("both POSTs carry the same body", sent.length === 2 && sent[0]?.body === sent[1]?.body, JSON.stringify(sent.map((r) => r.body)));
  queue.length = 0;
  sent.length = 0;
  reply = refused(503, "Try again.");
  let otherFailed = false;
  try {
    await cnk.workspace.addModel({ provider: "openai", modelId: "gpt-4o", pricingMode: "AUTO" });
  } catch {
    otherFailed = true;
  }
  check("another POST (POST /api/v1/models) is tried once", otherFailed && sent.length === 1, `${sent.length} attempts`);

  console.log("Q9 as the route");
  parses("type in lower case", { filters: { type: "credit" } });
  parses("type in mixed case", { filters: { type: "Outcome" } });
  refuses("an unknown type in lower case", { filters: { type: "nope" } });
  reply = success(groups);
  const cased = await call({ filters: { type: "credit", "custom.region": "", "custom.team": "core" } });
  const casedBody = JSON.parse(cased.request?.body ?? "{}");
  check("type is sent as CREDIT", casedBody.filters?.type === "CREDIT", cased.request?.body ?? "");
  check("the empty custom.region is not sent", !("custom.region" in (casedBody.filters ?? {})), cased.request?.body ?? "");
  check("custom.team is sent", casedBody.filters?.["custom.team"] === "core", cased.request?.body ?? "");

  console.log("Q11 time terms (SE-692)");
  parses("time.hour", { groupBy: ["time.hour"] });
  parses("time.day with 2 other terms", { groupBy: ["time.day", "customer", "custom.chat_mode"] });
  parses("time.week", { groupBy: ["time.week"] });
  parses("time.month last", { groupBy: ["model", "time.month"] });
  expect("2 time terms", { groupBy: ["time.day", "time.month"] }, "groupBy takes one time term at most.");
  expect("an unknown time term", { groupBy: ["time.year"] }, 'groupBy term "time.year" is not known.');
  expect("4 terms with a time term", { groupBy: ["time.day", "customer", "member", "model"] }, "groupBy takes at most 3 terms.");
  reply = success(groups);
  const timed = await call({ groupBy: ["time.day", "customer"] });
  check("a time term is sent as given", timed.request?.body === JSON.stringify({ groupBy: ["time.day", "customer"] }), timed.request?.body ?? "");
  const hourText = "time.hour needs a period of 31 days or less. Pick a shorter period or use time.day.";
  reply = refused(400, hourText);
  const tooLong = await call({ groupBy: ["time.hour"], filters: { from: "2026-09-01", to: "2026-10-15" } });
  check("the route's period refusal comes back as an error", tooLong.result.isError === true && tooLong.text.includes(hourText), tooLong.text);
  const queryDescription = tools.get("clocknext_query_signals")?.config.description ?? "";
  check("the description names the time terms", ["time.hour", "time.day", "time.week", "time.month"].every((t) => queryDescription.includes(t)), queryDescription);
  const skillText = readFileSync("skills/clocknext-onboarding/references/code-metering.md", "utf8");
  check("the skill names a time term", skillText.includes("time.day"), "");

  console.log("Q10 version 0.26.0");
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const serverJson = JSON.parse(readFileSync("server.json", "utf8"));
  const plugin = JSON.parse(readFileSync(".claude-plugin/plugin.json", "utf8"));
  const index = readFileSync("src/index.ts", "utf8");
  check("package.json", pkg.version === "0.26.0", pkg.version);
  check("server.json version", serverJson.version === "0.26.0", serverJson.version);
  check("server.json package version", (serverJson.packages ?? []).every((p: { version?: string }) => p.version === "0.26.0") && (serverJson.packages ?? []).length > 0, JSON.stringify(serverJson.packages));
  check(".claude-plugin/plugin.json", plugin.version === "0.26.0", plugin.version);
  check("src/index.ts McpServer version", /version: "0\.26\.0"/.test(index), "");

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
