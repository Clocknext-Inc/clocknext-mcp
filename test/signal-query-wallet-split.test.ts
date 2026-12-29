/**
 * BEHAVIOUR SPEC — the wallet split in clocknext_query_signals (SE-728, decided 2026-12-29).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * POST /api/v1/signal/query (the edge) can answer `mainWalletCost` and `reservedWalletCost`: the money a
 * wallet paid, split by wallet. The tool takes them like any other field:
 *
 *   W1 `fields` takes mainWalletCost and reservedWalletCost, by name (SUM) and with SUM, AVG, MIN and MAX,
 *      next to the other fields, in the order sent.
 *   W2 The body is sent as given (no key added); with `fields` left out, no wallet field is added: the
 *      answer is the API's, the same seven fields as before.
 *   W3 The schema still refuses what the route refuses: another name, a lower-case function, two fields in
 *      one object, a field sent twice. The refusal for a name lists the two new fields, as the route's 400
 *      does ("… compositesUsed, mainWalletCost or reservedWalletCost.").
 *   W4 The wallet numbers come back as the API sent them; a field not asked for is not there.
 *   W5 The descriptions (the tool's and `fields`') name both fields and say what they are: the money a
 *      wallet paid, Main and Reserved, that they are asked for by name (not in the default fields), that
 *      they can add up to less than customerCost, and that AVG / MIN / MAX count only the signals that took from that wallet.
 *   W6 The version is 0.26.0 in package.json, server.json (both), src/index.ts and .claude-plugin/plugin.json,
 *      and the built dist/index.js has the fields and the version.
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`, and reads back the requests
 * the tool sends.
 *
 *   npx tsx test/signal-query-wallet-split.test.ts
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

type Sent = { method: string; url: string; body: string | undefined };
const sent: Sent[] = [];
let reply: { status: number; json: unknown } = { status: 200, json: {} };

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  sent.push({
    method: init?.method ?? "GET",
    url: String(input),
    body: typeof init?.body === "string" ? init.body : undefined,
  });
  return new Response(JSON.stringify(reply.json), { status: reply.status, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const success = (result: unknown) => ({
  status: 200,
  json: { statusCode: 200, statusDetail: { status: "SUCCESS", message: "Signal groups loaded." }, result },
});

const cnk = new ClocknextApi({ apiKey: "cnk_test", baseUrl: "http://localhost:0" });
registerSignalTools(fakeServer as never, cnk);

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${cond ? "" : `  <-- ${detail}`}`);
}

const NAME = "clocknext_query_signals";
const tool = (): Tool => {
  const found = tools.get(NAME);
  if (!found) throw new Error(`${NAME} is not registered`);
  return found;
};
const schema = () => z.object(tool().config.inputSchema ?? {});
const refusal = (args: Record<string, unknown>): string => {
  const parsed = schema().safeParse(args);
  return parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("; ");
};
async function call(args: Record<string, unknown>) {
  const parsed = schema().safeParse(args);
  if (!parsed.success) throw new Error(`refused: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  sent.length = 0;
  const result = await tool().handler(parsed.data);
  return { result, request: sent[sent.length - 1], text: result.content[0]?.text ?? "" };
}

const FIELDS = ["mainWalletCost", "reservedWalletCost"] as const;
const FUNCTIONS = ["SUM", "AVG", "MIN", "MAX"] as const;

async function main(): Promise<void> {
  console.log("W1 the fields");
  let accepted = 0;
  for (const field of FIELDS) {
    check(`${field} by name`, refusal({ fields: [field] }) === "", refusal({ fields: [field] }));
    for (const fn of FUNCTIONS) {
      if (refusal({ fields: [{ [field]: fn }] }) === "") accepted += 1;
    }
  }
  check("every function of both fields (8)", accepted === 8, `${accepted} of 8`);
  check(
    "next to the other fields",
    refusal({ fields: ["signals", "customerCost", "mainWalletCost", { reservedWalletCost: "MAX" }, { creditsUsed: "AVG" }] }) === "",
    refusal({ fields: ["signals", "customerCost", "mainWalletCost", { reservedWalletCost: "MAX" }, { creditsUsed: "AVG" }] }),
  );

  console.log("W2 the body");
  reply = success({ groups: [], nextCursor: null });
  const input = { groupBy: ["customer"], fields: ["customerCost", "mainWalletCost", { reservedWalletCost: "AVG" }] };
  const asked = await call(input);
  check("POST /api/v1/signal/query", asked.request?.method === "POST" && asked.request.url === "http://localhost:0/api/v1/signal/query", JSON.stringify(asked.request));
  check("the body is the input as sent, in order", asked.request?.body === JSON.stringify(input), asked.request?.body ?? "");
  const bare = await call({});
  check("no fields: the body is {} (no wallet field added)", bare.request?.body === "{}", bare.request?.body ?? "");
  const other = await call({ fields: ["signals", "customerCost"] });
  check("other fields: nothing added", other.request?.body === JSON.stringify({ fields: ["signals", "customerCost"] }), other.request?.body ?? "");

  console.log("W3 refusals");
  const LIST = "signals, providerCost, customerCost, creditsUsed, unitsUsed, outcomesUsed, compositesUsed, mainWalletCost or reservedWalletCost";
  const name = refusal({ fields: ["walletCost"] });
  check("another name is refused with the route's text", name.includes(`Field "walletCost" cannot be aggregated. Use ${LIST}.`), name);
  const customer = refusal({ fields: ["customer"] });
  check("a group-by term is not a field", customer.includes(`Use ${LIST}.`), customer);
  const lower = refusal({ fields: [{ mainWalletCost: "avg" }] });
  check("a lower-case function", lower.includes('Function "avg" of mainWalletCost is not known. Use SUM, AVG, MIN or MAX.'), lower);
  const unknownFn = refusal({ fields: [{ reservedWalletCost: "TOTAL" }] });
  check("an unknown function", unknownFn.includes('Function "TOTAL" of reservedWalletCost is not known. Use SUM, AVG, MIN or MAX.'), unknownFn);
  const two = refusal({ fields: [{ mainWalletCost: "SUM", reservedWalletCost: "SUM" }] });
  check("an object with 2 fields", two.includes('Each entry of `fields` must be a field name, or one field with its function, e.g. { "creditsUsed": "AVG" }.'), two);
  const twice = refusal({ fields: ["mainWalletCost", { mainWalletCost: "MAX" }] });
  check("a field sent twice", twice.includes('Field "mainWalletCost" is sent twice.'), twice);

  console.log("W4 the answer");
  const answer = {
    groups: [
      { group: { customer: { id: "cus_1", name: "Acme" } }, customerCost: 18, mainWalletCost: 5, reservedWalletCost: 4 },
      { group: { customer: { id: "cus_2", name: null } }, signals: 2 },
    ],
    nextCursor: null,
  };
  reply = success(answer);
  const result = await call({ groupBy: ["customer"], fields: ["customerCost", "mainWalletCost", "reservedWalletCost"] });
  check("the API's groups come back as is", JSON.stringify(JSON.parse(result.text)) === JSON.stringify(answer), result.text);
  check("a field not asked for is not added", !("mainWalletCost" in (JSON.parse(result.text).groups[1] ?? {})), result.text);

  console.log("W5 descriptions");
  const description = tool().config.description ?? "";
  const fieldsDescription = (tool().config.inputSchema?.fields as { description?: string } | undefined)?.description ?? "";
  for (const [where, text] of [["the tool", description], ["`fields`", fieldsDescription]] as const) {
    check(`${where} names mainWalletCost`, text.includes("mainWalletCost"), text);
    check(`${where} names reservedWalletCost`, text.includes("reservedWalletCost"), text);
  }
  check("the tool says they are the money a wallet paid", /wallet paid/i.test(description), description);
  check("the tool says Main and Reserved wallet", /Main/.test(description) && /Reserved/.test(description), description);
  check("the tool says they can be less than customerCost", /less than customerCost/i.test(description), description);
  check("the tool says AVG / MIN / MAX count only the signals that took from that wallet", /AVG \/ MIN \/ MAX/.test(description) && /only the signals that took from that wallet/i.test(description), description);
  check("the tool says a refund counts for mainWalletCost", /refund/i.test(description), description);
  check("the tool says to ask for them by name, not in the default", /by name/i.test(description) && /not in the default/i.test(description), description);
  check("`fields` says the default leaves them out", /Left out:/.test(fieldsDescription) && /not mainWalletCost/.test(fieldsDescription), fieldsDescription);
  check("`fields` lists the fields", fieldsDescription.includes("Fields: signals, providerCost, customerCost, creditsUsed, unitsUsed, outcomesUsed, compositesUsed, mainWalletCost, reservedWalletCost."), fieldsDescription);

  console.log("W6 version 0.26.0");
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const serverJson = JSON.parse(readFileSync("server.json", "utf8"));
  const plugin = JSON.parse(readFileSync(".claude-plugin/plugin.json", "utf8"));
  const index = readFileSync("src/index.ts", "utf8");
  const dist = readFileSync("dist/index.js", "utf8");
  check("package.json", pkg.version === "0.26.0", pkg.version);
  check("package-lock.json (both)", lock.version === "0.26.0" && lock.packages[""].version === "0.26.0", `${lock.version} ${lock.packages[""].version}`);
  check("server.json version", serverJson.version === "0.26.0", serverJson.version);
  check("server.json package version", (serverJson.packages ?? []).length > 0 && (serverJson.packages ?? []).every((p: { version?: string }) => p.version === "0.26.0"), JSON.stringify(serverJson.packages));
  check(".claude-plugin/plugin.json", plugin.version === "0.26.0", plugin.version);
  check("src/index.ts McpServer version", /version: "0\.26\.0"/.test(index), "");
  check("dist/index.js has the version", /version: "0\.26\.0"/.test(dist), "");
  check("dist/index.js has both fields", dist.includes("mainWalletCost") && dist.includes("reservedWalletCost"), "");

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
