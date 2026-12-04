/**
 * BEHAVIOUR SPEC — `tools` on credit and outcome step model bundle lines (SE-580 part 2, Payments API change of
 * 2026-12-02, owner: additive).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * The Public API v1 takes an optional `tools` on each line of a credit's `modelBundle[]` and of an outcome step's
 * `modelBundle[]`: tool key → the average quantity per response, a number from 0 to 1,000,000,000, decimals
 * allowed. The base price includes Σ average × the model's tool price. A line without `tools` has no tools, so a
 * PATCH that sends a bundle without them removes them. A key the model has no price for is a 400, nothing saved.
 *
 * The MCP builds the bundle from its `models` mixer, so:
 *   M1 A mixer line's `tools` reaches the bundle line of the POST body unchanged (credit and outcome step).
 *   M2 A mixer line without `tools` (or with an empty map) sends no `tools` key, on create and update.
 *   M3 The schema refuses what the API refuses: a negative quantity, more than 1,000,000,000, an empty key. A
 *      decimal is accepted.
 *   M4 The 400 for a tool with no price is an error result with the status and the API's message.
 *   M5 The texts tell the agent: a mixer line can add `tools`; their cost is in the base price; a key with no price
 *      is refused (400); re-pricing with `models` lines without `tools` removes them.
 *   M6 The skill's credit.md and outcome.md, where the bundle and its base price are explained, say the same: a
 *      line can add `tools`, the base price includes Σ average × tool price, a key with no price is a 400.
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`, and reads back the requests.
 *
 *   npx tsx test/bundle-tools.test.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerCatalogueTools } from "../src/tools/catalogue";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type Tool = { config: { description?: string; inputSchema?: z.ZodRawShape }; handler: Handler };

const tools = new Map<string, Tool>();
const fakeServer = {
  registerTool(name: string, config: Tool["config"], handler: Handler) {
    tools.set(name, { config, handler });
  },
};

type Sent = { method: string; url: string; body: unknown };
const sent: Sent[] = [];
let writeReply: { status: number; json: unknown } = { status: 200, json: {} };
const envelope = (status: number, result: unknown, message = "ok", ok = true) => ({
  status,
  json: { statusCode: status, statusDetail: { status: ok ? "SUCCESS" : "ERROR", message }, result },
});
const MODELS = [
  { modelId: "gpt-5.4", modelName: "GPT-5.4", isActive: true, inputPrice: 2.5, outputPrice: 15, cachePrice: 0.25, cacheWritePrice: null },
];

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  const url = String(input);
  sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  const r = method === "GET" && url.includes("/api/v1/models") ? envelope(200, { models: MODELS }) : writeReply;
  return new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const cnk = new ClocknextApi({ apiKey: "cnk_test", baseUrl: "http://localhost:0" });
registerCatalogueTools(fakeServer as never, cnk);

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
const parses = (name: string, args: Record<string, unknown>) => z.object(tool(name).config.inputSchema ?? {}).safeParse(args).success;
async function call(name: string, args: Record<string, unknown>) {
  const parsed = z.object(tool(name).config.inputSchema ?? {}).safeParse(args);
  if (!parsed.success) return { parseError: parsed.error.issues.map((i) => i.message).join("; ") };
  sent.length = 0;
  const result = await tool(name).handler(parsed.data);
  const write = sent.filter((s) => s.method !== "GET").pop();
  return { result, write };
}
const text = (r: Awaited<ReturnType<typeof call>>) => ("result" in r && r.result ? r.result.content[0]?.text ?? "" : "");
const line = (r: Awaited<ReturnType<typeof call>>, path: (b: Record<string, any>) => unknown) =>
  "write" in r && r.write ? (path(r.write.body as Record<string, any>) as Record<string, unknown> | undefined) : undefined;

const mixer = { model: "gpt-5.4", avgTokens: 1_000_000, inputPct: 100, outputPct: 0 };
const credit = { name: "Web Research", agentKey: "web_research", marginPercent: 20 };
const outcome = { name: "Contract review", agentKey: "contract_review", marginPercent: 100 };

async function main(): Promise<void> {
  console.log("M1 tools reach the bundle line");
  writeReply = envelope(201, { created: true, credit: { id: "cr_1" } });
  const c1 = await call("clocknext_create_credit", { ...credit, models: [{ ...mixer, tools: { web_search: 2, file_search_storage: 0.35 } }] });
  const c1Line = line(c1, (b) => b.modelBundle?.[0]);
  check("create_credit sends the line's tools unchanged", JSON.stringify(c1Line?.tools) === JSON.stringify({ web_search: 2, file_search_storage: 0.35 }), JSON.stringify(c1));

  writeReply = envelope(201, { created: true, outcome: { id: "oc_1" } });
  const o1 = await call("clocknext_create_outcome", {
    ...outcome,
    steps: [{ name: "Search", agentKey: "contract_review.search", models: [{ ...mixer, tools: { web_search: 1 } }] }],
  });
  const o1Line = line(o1, (b) => b.steps?.[0]?.modelBundle?.[0]);
  check("create_outcome sends a step line's tools unchanged", JSON.stringify(o1Line?.tools) === JSON.stringify({ web_search: 1 }), JSON.stringify(o1));

  console.log("M2 no tools → no tools key");
  writeReply = envelope(201, { created: true, credit: { id: "cr_1" } });
  const c2 = await call("clocknext_create_credit", { ...credit, models: [mixer] });
  check("a line without tools has no tools key", !!line(c2, (b) => b.modelBundle?.[0]) && !("tools" in (line(c2, (b) => b.modelBundle?.[0]) ?? {})), JSON.stringify(c2));
  const c3 = await call("clocknext_create_credit", { ...credit, models: [{ ...mixer, tools: {} }] });
  check("an empty tools map sends no tools key", !!line(c3, (b) => b.modelBundle?.[0]) && !("tools" in (line(c3, (b) => b.modelBundle?.[0]) ?? {})), JSON.stringify(c3));
  writeReply = envelope(200, { updated: true, credit: { id: "cr_1" } });
  const u1 = await call("clocknext_update_credit", { id: "cr_1", models: [mixer] });
  check("update_credit re-pricing without tools sends no tools key", !!line(u1, (b) => b.modelBundle?.[0]) && !("tools" in (line(u1, (b) => b.modelBundle?.[0]) ?? {})), JSON.stringify(u1));

  console.log("M3 schema");
  check("refuses a negative quantity", !parses("clocknext_create_credit", { ...credit, models: [{ ...mixer, tools: { web_search: -1 } }] }));
  check("refuses more than 1,000,000,000", !parses("clocknext_create_credit", { ...credit, models: [{ ...mixer, tools: { web_search: 1_000_000_001 } }] }));
  check("refuses an empty key", !parses("clocknext_create_credit", { ...credit, models: [{ ...mixer, tools: { "": 1 } }] }));
  check("accepts a decimal", parses("clocknext_create_credit", { ...credit, models: [{ ...mixer, tools: { file_search_storage: 0.35 } }] }));
  check("accepts tools on an outcome step line", parses("clocknext_update_outcome", { id: "oc_1", steps: [{ name: "S", agentKey: "k", models: [{ ...mixer, tools: { web_search: 2 } }] }] }));

  console.log("M4 refusal");
  const message = 'The model "GPT-5.4" has no price for the tool "websearch". Remove the tool from the pricing.';
  writeReply = envelope(400, {}, message, false);
  const bad = await call("clocknext_create_credit", { ...credit, models: [{ ...mixer, tools: { websearch: 1 } }] });
  check("a 400 is an error result", "result" in bad && bad.result?.isError === true, JSON.stringify(bad));
  check("the error names the status and the message", /400/.test(text(bad)) && text(bad).includes(message), text(bad));

  console.log("M5 texts");
  const shape = tool("clocknext_create_credit").config.inputSchema?.models as z.ZodArray<z.ZodTypeAny> | undefined;
  const lineSchema = shape?.element as z.ZodTypeAny | undefined;
  const inner = (lineSchema && "innerType" in (lineSchema as any)._def ? (lineSchema as any)._def.schema ?? (lineSchema as any)._def.innerType : lineSchema) as any;
  const objectSchema = inner?._def?.schema ?? inner;
  const toolsField = objectSchema?.shape?.tools as z.ZodTypeAny | undefined;
  const toolsText = toolsField?.description ?? "";
  check("a mixer line has a tools field", !!toolsField, "");
  check("the tools field says the cost is in the base price", /base price/i.test(toolsText), toolsText);
  check("the tools field says a key with no price is refused (400)", /400/.test(toolsText) && /no price/i.test(toolsText), toolsText);
  const createText = tool("clocknext_create_credit").config.description ?? "";
  check("create_credit text mentions tools", /tools/.test(createText), createText);
  const updateText = tool("clocknext_update_credit").config.description ?? "";
  check("update_credit text says re-pricing without tools removes them", /without `?tools`?/.test(updateText) && /remov/i.test(updateText), updateText);
  const outcomeText = tool("clocknext_create_outcome").config.description ?? "";
  check("create_outcome text mentions tools", /tools/.test(outcomeText), outcomeText);

  console.log("M6 skill texts");
  for (const file of ["credit.md", "outcome.md"]) {
    const skill = readFileSync(`skills/clocknext-onboarding/references/${file}`, "utf8").replace(/\s+/g, " ");
    const at = skill.search(/Bundle tools|tools` on a (mixer|bundle) line/i);
    const section = at < 0 ? "" : skill.slice(at, at + 900);
    check(`${file}: explains tools on a bundle line`, at >= 0, "");
    check(`${file}: the base price includes average × tool price`, /average × the model's tool price/.test(section) && /base ?price|basePrice/i.test(section), section);
    check(`${file}: a key with no price is a 400, nothing saved`, /400/.test(section) && /nothing (is )?saved/i.test(section), section);
  }

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
