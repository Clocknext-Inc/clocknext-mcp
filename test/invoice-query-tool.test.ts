/**
 * BEHAVIOUR SPEC — the invoice query tool (SE-709, decided 2026-12-24).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * POST /api/v1/invoices/query (Payments, the billing host) groups the org's
 * invoices and aggregates the count and the amount:
 *
 *   I1 A read-only tool, clocknext_query_invoices, alone in src/tools/invoices.ts.
 *   I2 It needs a groupBy: with no groupBy the input is refused. The body that
 *      goes out is exactly the input; the API's `{ groups, nextCursor }` comes
 *      back as is.
 *   I3 Every input goes into the JSON body as sent: groupBy, fields (names and
 *      one-key { amount: fn } objects, in order), filters (customerId,
 *      externalId, status, from, to), cursor. POST /api/v1/invoices/query, no
 *      query string, the same `cnk_` bearer.
 *   I4 The schema refuses what the route refuses, with the route's 400 texts:
 *      groupBy — empty, more than 3 terms, an unknown term (also a signal term
 *      such as model or custom.x), a term sent twice, two time terms;
 *      fields — an empty list, a field that cannot be aggregated, `invoices`
 *      with a function, an unknown function (lower case too), an object with 2
 *      keys, a field sent twice; filters — an unknown filter, a value that is
 *      not a text, a bad status, a bad day, `from` after `to`.
 *   I5 As the route: filters.status takes any case (sent as upper case); an
 *      empty filter value is dropped before sending.
 *   I6 A refusal from the API is an error result with the status and message,
 *      a feature lock too.
 *   I7 The query changes nothing, so a temporary error (503) is retried like
 *      the signal query: 503 then 200 → 2 POSTs.
 *   I8 The description names the route, the terms, the fields and functions,
 *      the order (amount, highest first), 50 groups a page, every status
 *      counting, and the reply keys groups / group / nextCursor.
 *   I9 The README lists the tool.
 *   I10 The version is 0.25.0 in package.json, server.json (both), src/index.ts
 *      and .claude-plugin/plugin.json; src/index.ts registers the tool; the
 *      committed dist/index.js has it.
 *   I11 The name is never "dashboard" in the description.
 *
 * Needs no server: it registers the tool on a stand-in server, stubs `fetch`,
 * and reads back the requests the tool sends.
 *
 *   npx tsx test/invoice-query-tool.test.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerInvoiceTools } from "../src/tools/invoices";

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
  json: { statusCode: 200, statusDetail: { status: "SUCCESS", message: "Request processed successfully." }, result },
});
const refused = (status: number, message: string, code?: string) => ({
  status,
  json: { statusCode: status, statusDetail: { status: "ERROR", message, ...(code ? { code } : {}) }, result: {} },
});

const BASE = "http://localhost:0";
const cnk = new ClocknextApi({ apiKey: "cnk_test", baseUrl: BASE });
registerInvoiceTools(fakeServer as never, cnk);

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${cond ? "" : `  <-- ${detail}`}`);
}

const NAME = "clocknext_query_invoices";
const tool = (): Tool => {
  const found = tools.get(NAME);
  if (!found) throw new Error(`${NAME} is not registered`);
  return found;
};
const schema = () => z.object(tool().config.inputSchema ?? {});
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
      group: { customer: { id: "cus_123", name: "Grok" }, "time.month": "2026-01-01T00:00:00.000Z" },
      invoices: 3,
      amount: 77.5,
    },
  ],
  nextCursor: "next_1",
};

async function main(): Promise<void> {
  console.log("I1 tool");
  check(`${NAME} is registered`, tools.has(NAME), [...tools.keys()].join(", "));
  check("the file registers exactly this 1 tool", tools.size === 1, [...tools.keys()].join(", "));
  check("it is read-only", tools.has(NAME) && tool().config.annotations?.readOnlyHint === true, "");
  if (!tools.has(NAME)) {
    console.log(`\n${failures} FAILED`);
    process.exit(1);
  }

  console.log("I2 groupBy is needed");
  check("no input is refused", refusal({}) !== "", "(parsed)");
  reply = success({ groups: [{ group: { status: "PAID" }, invoices: 4, amount: 9 }], nextCursor: null });
  const plain = await call({ groupBy: ["status"] });
  check("POST /api/v1/invoices/query", plain.request?.method === "POST" && plain.request.url === `${BASE}/api/v1/invoices/query`, JSON.stringify(plain.request));
  check("the body is the input", plain.request?.body === JSON.stringify({ groupBy: ["status"] }), String(plain.request?.body));
  check("returns the API's groups and nextCursor", JSON.parse(plain.text).nextCursor === null && JSON.parse(plain.text).groups[0].invoices === 4, plain.text);

  console.log("I3 every input");
  reply = success(groups);
  const input = {
    groupBy: ["customer", "time.month"],
    fields: ["invoices", { amount: "AVG" }],
    filters: { customerId: "cus_1", externalId: "acct-1", status: "PAID", from: "2026-01-01", to: "2026-03-31" },
    cursor: "cur_1",
  };
  const full = await call(input);
  const url = new URL(full.request?.url ?? "http://x/");
  check("path is /api/v1/invoices/query", url.pathname === "/api/v1/invoices/query", url.pathname);
  check("no query string", url.search === "", url.search);
  check("the cnk_ bearer", full.request?.headers.authorization === "Bearer cnk_test", JSON.stringify(full.request?.headers));
  check("a JSON body", full.request?.headers["content-type"] === "application/json", JSON.stringify(full.request?.headers));
  check("the body is the input as sent", JSON.stringify(JSON.parse(full.request?.body ?? "{}")) === JSON.stringify(input), String(full.request?.body));
  check("returns the groups as is", JSON.stringify(JSON.parse(full.text)) === JSON.stringify(groups), full.text);
  const fieldsOrder = await call({ groupBy: ["plan"], fields: [{ amount: "MAX" }, "invoices"] });
  check("fields keep their order", JSON.parse(fieldsOrder.request?.body ?? "{}").fields?.[0]?.amount === "MAX", String(fieldsOrder.request?.body));

  console.log("I4 schema refusals");
  const expect = (label: string, args: Record<string, unknown>, text: string) => {
    const got = refusal(args);
    check(label, got.includes(text), got || "(parsed)");
  };
  const refuses = (label: string, args: Record<string, unknown>) => check(label, refusal(args) !== "", "(parsed)");
  const parses = (label: string, args: Record<string, unknown>) => check(label, refusal(args) === "", refusal(args));
  const g = { groupBy: ["customer"] };

  expect("groupBy []", { groupBy: [] }, "`groupBy` must be a list of 1 to 3 terms.");
  expect("4 terms", { groupBy: ["customer", "plan", "status", "time.day"] }, "groupBy takes at most 3 terms.");
  expect(
    "unknown term",
    { groupBy: ["foo"] },
    'groupBy term "foo" is not known. Use customer, plan, status, time.hour, time.day, time.week or time.month.',
  );
  expect("a signal term (model)", { groupBy: ["model"] }, 'groupBy term "model" is not known.');
  expect("a custom term", { groupBy: ["custom.region"] }, 'groupBy term "custom.region" is not known.');
  expect("term sent twice", { groupBy: ["status", "status"] }, 'groupBy term "status" is sent twice.');
  expect("2 time terms", { groupBy: ["time.day", "time.month"] }, "groupBy takes one time term at most.");
  parses("every term, 3 at most", { groupBy: ["customer", "plan", "time.week"] });
  parses("status and time.hour", { groupBy: ["status", "time.hour"] });
  parses("time.day alone", { groupBy: ["time.day"] });

  expect("fields []", { ...g, fields: [] }, "`fields` must be a list of 1 or more fields.");
  expect("a field that cannot be aggregated", { ...g, fields: ["total"] }, 'Field "total" cannot be aggregated. Use invoices or amount.');
  expect("invoices with a function", { ...g, fields: [{ invoices: "SUM" }] }, 'Field "invoices" takes no function: it is always a count.');
  expect("an unknown function", { ...g, fields: [{ amount: "MEDIAN" }] }, 'Function "MEDIAN" of amount is not known. Use SUM, AVG, MIN or MAX.');
  expect("a lower-case function", { ...g, fields: [{ amount: "avg" }] }, 'Function "avg" of amount is not known. Use SUM, AVG, MIN or MAX.');
  expect(
    "an object with 2 keys",
    { ...g, fields: [{ amount: "AVG", invoices: "SUM" }] },
    'Each entry of `fields` must be a field name, or one field with its function, e.g. { "amount": "AVG" }.',
  );
  expect("a field sent twice", { ...g, fields: ["amount", { amount: "MAX" }] }, 'Field "amount" is sent twice.');
  parses("every function", { ...g, fields: ["invoices", { amount: "SUM" }] });
  for (const fn of ["SUM", "AVG", "MIN", "MAX"]) parses(`amount ${fn}`, { ...g, fields: [{ amount: fn }] });

  expect("an unknown filter", { ...g, filters: { type: "PAID" } }, "Unknown filter `type`.");
  expect("a value that is not a text", { ...g, filters: { customerId: 5 } }, "Filter `customerId` must be a text.");
  expect("a bad status", { ...g, filters: { status: "DONE" } }, "`status` must be OPEN, PAID, VOID, or AUTO_CLOSED.");
  expect("a bad from", { ...g, filters: { from: "2026-1-01" } }, "`from` must be a date in the form YYYY-MM-DD.");
  expect("a bad to", { ...g, filters: { to: "Nov 30" } }, "`to` must be a date in the form YYYY-MM-DD.");
  expect("from after to", { ...g, filters: { from: "2026-03-31", to: "2026-01-01" } }, "`from` must not be after `to`.");
  parses("from equal to", { ...g, filters: { from: "2026-03-31", to: "2026-03-31" } });

  console.log("I5 as the route");
  parses("status in lower case", { ...g, filters: { status: "paid" } });
  parses("status AUTO_CLOSED", { ...g, filters: { status: "AUTO_CLOSED" } });
  reply = success(groups);
  const cased = await call({ ...g, filters: { status: "paid", customerId: "", externalId: "acct-1", from: "" } });
  const casedBody = JSON.parse(cased.request?.body ?? "{}");
  check("status is sent as PAID", casedBody.filters?.status === "PAID", cased.request?.body ?? "");
  check("empty values are not sent", !("customerId" in casedBody.filters) && !("from" in casedBody.filters), cased.request?.body ?? "");
  check("externalId is sent", casedBody.filters?.externalId === "acct-1", cased.request?.body ?? "");
  const onlyEmpty = await call({ ...g, filters: { customerId: "" } });
  check("filters that are all empty are not sent", !("filters" in JSON.parse(onlyEmpty.request?.body ?? "{}")), onlyEmpty.request?.body ?? "");

  console.log("I6 refusal");
  reply = refused(400, "Invalid `cursor`.");
  const bad = await call({ ...g, cursor: "nope" });
  check("a 400 is an error result", bad.result.isError === true, JSON.stringify(bad.result));
  check("the error names the status and the message", /400/.test(bad.text) && bad.text.includes("Invalid `cursor`."), bad.text);
  reply = refused(403, "Your plan does not include Invoices.", "FEATURE_LOCKED");
  const locked = await call(g);
  check("a feature lock is an error result", locked.result.isError === true && /403|Invoices/.test(locked.text), locked.text);

  console.log("I7 retry");
  queue.length = 0;
  queue.push(refused(503, "Try again."));
  reply = success(groups);
  const retried = await call(g);
  check("503 then 200 → 2 POSTs", sent.length === 2 && sent.every((r) => r.method === "POST" && r.url.endsWith("/api/v1/invoices/query")), JSON.stringify(sent.map((r) => r.method + " " + r.url)));
  check("the groups come back", retried.result.isError !== true && retried.text.includes('"nextCursor": "next_1"'), retried.text);
  check("both POSTs carry the same body", sent.length === 2 && sent[0]?.body === sent[1]?.body, JSON.stringify(sent.map((r) => r.body)));

  console.log("I8 description");
  const description = tool().config.description ?? "";
  check("names the route", description.includes("POST /api/v1/invoices/query"), description);
  check("50 groups a page", /50 groups/.test(description), description);
  check("every status counts", /every status/i.test(description), description);
  check("sorted by amount, highest first", /amount/.test(description) && /highest first/i.test(description), description);
  for (const word of [
    "groups", "group", "nextCursor", "customer", "plan", "status", "time.hour", "time.day", "time.week", "time.month",
    "invoices", "amount", "SUM", "AVG", "MIN", "MAX", "externalId", "AUTO_CLOSED", "UTC",
  ]) {
    check(`names ${word}`, description.includes(word), "");
  }
  check("never writes a signal or changes an invoice", /never (sends|changes|pays|voids)/i.test(description), description);

  console.log("I9 README");
  const readme = readFileSync("README.md", "utf8");
  check("the README lists the tool", readme.includes(`\`${NAME}\``), "");

  console.log("I10 version 0.25.0");
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const serverJson = JSON.parse(readFileSync("server.json", "utf8"));
  const plugin = JSON.parse(readFileSync(".claude-plugin/plugin.json", "utf8"));
  const index = readFileSync("src/index.ts", "utf8");
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  check("package.json", pkg.version === "0.25.0", pkg.version);
  check("package-lock.json", lock.version === "0.25.0" && lock.packages?.[""]?.version === "0.25.0", `${lock.version} ${lock.packages?.[""]?.version}`);
  check("server.json (both)", serverJson.version === "0.25.0" && (serverJson.packages ?? []).length > 0 && (serverJson.packages ?? []).every((p: { version?: string }) => p.version === "0.25.0"), JSON.stringify(serverJson));
  check(".claude-plugin/plugin.json", plugin.version === "0.25.0", plugin.version);
  check("src/index.ts version", /version: "0\.25\.0"/.test(index), "");
  check("src/index.ts registers the tool", /registerInvoiceTools\(server, cnk\)/.test(index), "");
  const dist = readFileSync("dist/index.js", "utf8");
  check("dist/index.js has the tool and 0.25.0", dist.includes(NAME) && dist.includes('"0.25.0"'), "run npm run build");

  console.log("I11 wording");
  check('no "dashboard" in the description', !/dashboard/i.test(description), description);
  const src = readFileSync("src/tools/invoices.ts", "utf8");
  check('no "dashboard" in the source', !/dashboard/i.test(src), "");

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
