/**
 * BEHAVIOUR SPEC — unit rule tools (SE-696, 2026-12-11). Built from the credit rule tools' spec.
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * A unit rule counts a matching unit signal as a fixed number of units
 * (`quantity`, a whole number, 0 or more) instead of the quantity it sent.
 * The Public API v1 has 4 unit rule routes, by the unit's id:
 *   GET   /api/v1/units/:unitId/rules           → { rules }
 *   GET   /api/v1/units/:unitId/rules/:ruleId   → { rule }
 *   POST  /api/v1/units/:unitId/rules           → 201 { created, rule, moved }
 *   PATCH /api/v1/units/:unitId/rules/:ruleId   → { updated, rule, moved }
 *
 * Rules:
 *   U1 4 tools: clocknext_list_unit_rules, _get_unit_rule, _create_unit_rule,
 *      _update_unit_rule. No delete tool.
 *   U2 list / get call the GET routes and return the rules / the rule.
 *   U3 create POSTs the rule; unitId goes in the path, never in the body. It
 *      returns the rule and `moved`.
 *   U4 update PATCHes only the fields sent; `priority: null` is sent as null.
 *   U5 The schema refuses what the API refuses: a quantity of 2.5 or -1, no
 *      quantity on create, priority 0, an unknown operator, no conditions.
 *      It accepts quantity 0.
 *   U6 A refusal is an error result with the status and the API's message.
 *   U7 The texts tell the agent: the fields a condition reads (quantity,
 *      providerCostUsd, customerId, custom.<key> with valueType); priority 1
 *      runs first; quantity 0 makes the signal free; conditions on update
 *      replace the whole list.
 *
 * Needs no server: it registers the tools on a stand-in server, stubs
 * `fetch`, and reads back the requests the tools send.
 *
 *   npx tsx test/unit-rules-tools.test.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerUnitRuleTools } from "../src/tools/unit-rules";

type Handler = (args: Record<string, unknown>) => Promise<{
  content: { type: string; text: string }[];
  isError?: boolean;
}>;
type Tool = { config: { description?: string; inputSchema?: z.ZodRawShape }; handler: Handler };

const tools = new Map<string, Tool>();
const fakeServer = {
  registerTool(name: string, config: Tool["config"], handler: Handler) {
    tools.set(name, { config, handler });
  },
};

type Sent = { method: string; url: string; body: unknown };
const sent: Sent[] = [];
let reply: { status: number; json: unknown } = { status: 200, json: {} };

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  sent.push({
    method: init?.method ?? "GET",
    url: String(input),
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  });
  return new Response(JSON.stringify(reply.json), {
    status: reply.status,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

const success = (result: unknown, status = 200) => ({
  status,
  json: { statusCode: status, statusDetail: { status: "SUCCESS", message: "ok" }, result },
});
const refused = (status: number, code: string, message: string) => ({
  status,
  json: { statusCode: status, statusDetail: { status: "ERROR", message, code }, result: {} },
});

const BASE = "http://localhost:0";
const cnk = new ClocknextApi({ apiKey: "cnk_test", baseUrl: BASE });
registerUnitRuleTools(fakeServer as never, cnk);

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${cond ? "" : `  <-- ${detail}`}`);
}

function tool(name: string): Tool {
  const found = tools.get(name);
  if (!found) throw new Error(`${name} is not registered`);
  return found;
}

async function call(name: string, args: Record<string, unknown>) {
  const parsed = z.object(tool(name).config.inputSchema ?? {}).safeParse(args);
  if (!parsed.success) return { parseError: parsed.error.issues.map((i) => i.message).join("; ") };
  sent.length = 0;
  const result = await tool(name).handler(parsed.data);
  return { result, request: sent[sent.length - 1] };
}

const parses = (name: string, args: Record<string, unknown>) =>
  z.object(tool(name).config.inputSchema ?? {}).safeParse(args).success;

const text = (r: Awaited<ReturnType<typeof call>>) => ("result" in r && r.result ? r.result.content[0]?.text ?? "" : "");

const rule = { id: "urule_1", unitId: "un_1", name: "Cap", quantity: 100, priority: 1, conditions: [] };
const baseCreate = {
  unitId: "un_1",
  name: "Cap",
  quantity: 100,
  conditions: [{ fieldPath: "quantity", operator: "GT", value: "100" }],
};

async function main(): Promise<void> {
  console.log("U1 tools");
  for (const name of ["clocknext_list_unit_rules", "clocknext_get_unit_rule", "clocknext_create_unit_rule", "clocknext_update_unit_rule"]) {
    check(`${name} is registered`, tools.has(name));
  }
  check("no delete tool", ![...tools.keys()].some((n) => n.includes("delete")), [...tools.keys()].join(", "));

  console.log("U2 reads");
  reply = success({ rules: [rule] });
  const listed = await call("clocknext_list_unit_rules", { unitId: "un_1" });
  check("list sends GET /api/v1/units/un_1/rules", listed.request?.method === "GET" && listed.request.url === `${BASE}/api/v1/units/un_1/rules`, JSON.stringify(listed.request));
  check("list returns the rules", text(listed).includes('"urule_1"'), text(listed));

  reply = success({ rule });
  const got = await call("clocknext_get_unit_rule", { unitId: "un_1", ruleId: "urule_1" });
  check("get sends GET /api/v1/units/un_1/rules/urule_1", got.request?.method === "GET" && got.request.url === `${BASE}/api/v1/units/un_1/rules/urule_1`, JSON.stringify(got.request));
  check("get returns the rule", text(got).includes('"urule_1"'), text(got));

  console.log("U3 create");
  reply = success({ created: true, rule, moved: [{ id: "urule_0", priority: 2 }] }, 201);
  const created = await call("clocknext_create_unit_rule", { ...baseCreate, priority: 1 });
  const createBody = (created.request?.body ?? {}) as Record<string, unknown>;
  check("create sends POST /api/v1/units/un_1/rules", created.request?.method === "POST" && created.request.url === `${BASE}/api/v1/units/un_1/rules`, JSON.stringify(created.request));
  check("create body has no unitId", !("unitId" in createBody), JSON.stringify(createBody));
  check(
    "create body is the rule as sent",
    JSON.stringify(createBody) === JSON.stringify({ name: "Cap", quantity: 100, priority: 1, conditions: baseCreate.conditions }),
    JSON.stringify(createBody),
  );
  check("create returns the rule and moved", text(created).includes('"urule_1"') && text(created).includes('"moved"') && text(created).includes('"urule_0"'), text(created));

  console.log("U4 update");
  reply = success({ updated: true, rule, moved: [] });
  const updated = await call("clocknext_update_unit_rule", { unitId: "un_1", ruleId: "urule_1", quantity: 150, priority: null });
  const updateBody = (updated.request?.body ?? {}) as Record<string, unknown>;
  check("update sends PATCH /api/v1/units/un_1/rules/urule_1", updated.request?.method === "PATCH" && updated.request.url === `${BASE}/api/v1/units/un_1/rules/urule_1`, JSON.stringify(updated.request));
  check("update body is only the fields sent, null priority kept", JSON.stringify(updateBody) === JSON.stringify({ quantity: 150, priority: null }), JSON.stringify(updateBody));

  console.log("U5 schema");
  check("create accepts quantity 0", parses("clocknext_create_unit_rule", { ...baseCreate, quantity: 0 }));
  check("create refuses quantity 2.5", !parses("clocknext_create_unit_rule", { ...baseCreate, quantity: 2.5 }));
  check("create refuses quantity -1", !parses("clocknext_create_unit_rule", { ...baseCreate, quantity: -1 }));
  const { quantity: _q, ...noQuantity } = baseCreate;
  check("create refuses no quantity", !parses("clocknext_create_unit_rule", noQuantity));
  check("create refuses priority 0", !parses("clocknext_create_unit_rule", { ...baseCreate, priority: 0 }));
  check("create refuses operator LIKE", !parses("clocknext_create_unit_rule", { ...baseCreate, conditions: [{ fieldPath: "quantity", operator: "LIKE", value: "x" }] }));
  check("create refuses no conditions", !parses("clocknext_create_unit_rule", { ...baseCreate, conditions: [] }));
  check("update refuses quantity 2.5", !parses("clocknext_update_unit_rule", { unitId: "un_1", ruleId: "urule_1", quantity: 2.5 }));

  console.log("U6 refusal");
  reply = refused(409, "UNIT_RULE_DUPLICATE", "This unit already has a rule for Quantity > 100.");
  const dup = await call("clocknext_create_unit_rule", baseCreate);
  check("a 409 is an error result", "result" in dup && dup.result?.isError === true, JSON.stringify(dup));
  check("the error names the status and the message", /409/.test(text(dup)) && text(dup).includes("already has a rule"), text(dup));

  console.log("U7 texts");
  const createText = [
    tool("clocknext_create_unit_rule").config.description ?? "",
    ...Object.values(tool("clocknext_create_unit_rule").config.inputSchema ?? {}).map((s) => String((s as z.ZodTypeAny).description ?? "")),
    JSON.stringify(tool("clocknext_create_unit_rule").config.inputSchema?.conditions ?? {}),
  ].join("\n");
  check("names the condition fields", ["quantity", "providerCostUsd", "customerId", "custom.<key>"].every((f) => createText.includes(f)), "");
  check("custom.<key> needs valueType", /valueType/.test(createText), "");
  check("priority 1 runs first", /1 runs first/i.test(createText), "");
  check("quantity 0 makes the signal free", /0[^.]*free/i.test(createText), "");
  const updateText = tool("clocknext_update_unit_rule").config.description ?? "";
  check("update says conditions replace the whole list", /replace/i.test(updateText) && /conditions/.test(updateText), updateText);
  console.log("SE-698 private unit");
  check("the texts say customerId is refused on a private unit", /private unit/i.test(createText) && /customerId/.test(createText), "");
  const privSkill = readFileSync(new URL("../skills/clocknext-onboarding/references/unit.md", import.meta.url), "utf8");
  check("the skill's unit page says a private unit's rule can't have a customerId condition", /private unit/i.test(privSkill) && /customerId/.test(privSkill) && /can't|cannot/i.test(privSkill), "");

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
