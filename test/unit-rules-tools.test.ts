/**
 * BEHAVIOUR SPEC — unit rule tools (SE-696, 2026-12-11). Built from the credit rule tools' spec.
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * A unit rule charges the units of a matching unit signal at its own price
 * (`pricePerUnit`, USD, 0 to 1,000,000) instead of the unit's price; the
 * quantity is not changed (changed 2026-12-13: it replaced `quantity`).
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
 *   U5 The schema refuses what the API refuses: a price of -1 or 1,000,001,
 *      no price on create, priority 0, an unknown operator, no conditions.
 *      It accepts a price of 0 and decimals (0.0025). It has no `quantity`.
 *   U6 A refusal is an error result with the status and the API's message.
 *   U7 The texts tell the agent: the fields a condition reads (quantity,
 *      customerId, custom.<key> with valueType; never providerCostUsd);
 *      priority 1 runs first; a price of 0 makes the signal free; the price
 *      replaces the unit's price and the quantity is not changed; conditions on
 *      update replace the whole list.
 *   M1 (2026-12-14, added) A rule charges a PRICE (pricePerUnit) or a MARGIN
 *      (marginPercent, -100 to 1,000,000,000, on the unit's basePrice). create
 *      and update take `mode` (PRICE | MARGIN) and `marginPercent` and send
 *      them as given. *Changed U5:* create no longer needs pricePerUnit in the
 *      schema (a MARGIN rule has none); a create with neither value, or with
 *      both, is an error result that sends nothing.
 *   M2 The schema refuses a margin of -101 or 1,000,000,001 and an unknown mode.
 *   M3 The texts tell the agent: a MARGIN rule charges basePrice × (1 + margin
 *      / 100) and needs a unit with a provider cost per unit above 0; a mode
 *      change drops the old value, so send the new mode's value with it.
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

const rule = { id: "urule_1", unitId: "un_1", name: "Bulk", pricePerUnit: 0.25, priority: 1, conditions: [] };
const baseCreate = {
  unitId: "un_1",
  name: "Bulk",
  pricePerUnit: 0.25,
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
    JSON.stringify(createBody) === JSON.stringify({ name: "Bulk", pricePerUnit: 0.25, priority: 1, conditions: baseCreate.conditions }),
    JSON.stringify(createBody),
  );
  check("create returns the rule and moved", text(created).includes('"urule_1"') && text(created).includes('"moved"') && text(created).includes('"urule_0"'), text(created));

  console.log("U4 update");
  reply = success({ updated: true, rule, moved: [] });
  const updated = await call("clocknext_update_unit_rule", { unitId: "un_1", ruleId: "urule_1", pricePerUnit: 0.2, priority: null });
  const updateBody = (updated.request?.body ?? {}) as Record<string, unknown>;
  check("update sends PATCH /api/v1/units/un_1/rules/urule_1", updated.request?.method === "PATCH" && updated.request.url === `${BASE}/api/v1/units/un_1/rules/urule_1`, JSON.stringify(updated.request));
  check("update body is only the fields sent, null priority kept", JSON.stringify(updateBody) === JSON.stringify({ pricePerUnit: 0.2, priority: null }), JSON.stringify(updateBody));

  console.log("U5 schema");
  check("create accepts price 0", parses("clocknext_create_unit_rule", { ...baseCreate, pricePerUnit: 0 }));
  check("create accepts price 0.0025", parses("clocknext_create_unit_rule", { ...baseCreate, pricePerUnit: 0.0025 }));
  check("create refuses price -1", !parses("clocknext_create_unit_rule", { ...baseCreate, pricePerUnit: -1 }));
  check("create refuses price 1,000,001", !parses("clocknext_create_unit_rule", { ...baseCreate, pricePerUnit: 1_000_001 }));
  const { pricePerUnit: _p, ...noPrice } = baseCreate;
  // Changed 2026-12-14 (M1): a MARGIN rule has no price, so the schema takes a create without one; the handler refuses it.
  sent.length = 0;
  const noValue = await call("clocknext_create_unit_rule", noPrice);
  check("create with no price and no margin is an error result", "result" in noValue && noValue.result?.isError === true, JSON.stringify(noValue));
  check("create with no price and no margin sends nothing", sent.length === 0, JSON.stringify(sent));
  check("create has no quantity field", !("quantity" in (tool("clocknext_create_unit_rule").config.inputSchema ?? {})));
  check("update has no quantity field", !("quantity" in (tool("clocknext_update_unit_rule").config.inputSchema ?? {})));
  check("create refuses priority 0", !parses("clocknext_create_unit_rule", { ...baseCreate, priority: 0 }));
  check("create refuses operator LIKE", !parses("clocknext_create_unit_rule", { ...baseCreate, conditions: [{ fieldPath: "quantity", operator: "LIKE", value: "x" }] }));
  check("create refuses no conditions", !parses("clocknext_create_unit_rule", { ...baseCreate, conditions: [] }));
  check("update refuses price -1", !parses("clocknext_update_unit_rule", { unitId: "un_1", ruleId: "urule_1", pricePerUnit: -1 }));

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
  check("names the condition fields", ["quantity", "customerId", "custom.<key>"].every((f) => createText.includes(f)), "");
  check("never offers providerCostUsd", !createText.includes("providerCostUsd"), "");
  check("says the price replaces the unit's price and the quantity is not changed", /instead of the unit's price/i.test(createText) && /quantity is not changed/i.test(createText), "");
  check("custom.<key> needs valueType", /valueType/.test(createText), "");
  check("priority 1 runs first", /1 runs first/i.test(createText), "");
  check("a price of 0 makes the signal free", /0[^.]*free/i.test(createText), "");
  const updateText = tool("clocknext_update_unit_rule").config.description ?? "";
  check("update says conditions replace the whole list", /replace/i.test(updateText) && /conditions/.test(updateText), updateText);
  console.log("SE-698 private unit");
  check("the texts say customerId is refused on a private unit", /private unit/i.test(createText) && /customerId/.test(createText), "");
  const privSkill = readFileSync(new URL("../skills/clocknext-onboarding/references/unit.md", import.meta.url), "utf8");
  check("the skill's unit page says a private unit's rule can't have a customerId condition", /private unit/i.test(privSkill) && /customerId/.test(privSkill) && /can't|cannot/i.test(privSkill), "");
  check("the skill's unit page says a rule sets a price per unit, and never names providerCostUsd as a rule field", /pricePerUnit/.test(privSkill) && !/providerCostUsd`, `customerId/.test(privSkill), "");

  console.log("M1 margin rules");
  const marginCreate = { unitId: "un_1", name: "Bulk margin", mode: "MARGIN", marginPercent: 25, conditions: baseCreate.conditions };
  reply = success({ created: true, rule: { ...rule, mode: "MARGIN", pricePerUnit: null, marginPercent: 25 }, moved: [] }, 201);
  const madeMargin = await call("clocknext_create_unit_rule", marginCreate);
  check(
    "create sends a MARGIN rule as given",
    JSON.stringify(madeMargin.request?.body) === JSON.stringify({ name: "Bulk margin", mode: "MARGIN", marginPercent: 25, conditions: baseCreate.conditions }),
    JSON.stringify(madeMargin),
  );
  check("create returns the margin rule", text(madeMargin).includes('"marginPercent":25') || text(madeMargin).includes('"marginPercent": 25'), text(madeMargin));
  sent.length = 0;
  const both = await call("clocknext_create_unit_rule", { ...marginCreate, pricePerUnit: 0.2 });
  check("create with a price and a margin is an error result", "result" in both && both.result?.isError === true, JSON.stringify(both));
  check("create with a price and a margin sends nothing", sent.length === 0, JSON.stringify(sent));
  sent.length = 0;
  const marginNoValue = await call("clocknext_create_unit_rule", { ...marginCreate, marginPercent: undefined });
  check("create MARGIN with no margin is an error result that sends nothing", "result" in marginNoValue && marginNoValue.result?.isError === true && sent.length === 0, JSON.stringify(marginNoValue));
  reply = success({ updated: true, rule, moved: [] });
  const switched = await call("clocknext_update_unit_rule", { unitId: "un_1", ruleId: "urule_1", mode: "MARGIN", marginPercent: 40 });
  check("update sends a mode switch with its margin", JSON.stringify(switched.request?.body) === JSON.stringify({ mode: "MARGIN", marginPercent: 40 }), JSON.stringify(switched.request));
  const marginOnly = await call("clocknext_update_unit_rule", { unitId: "un_1", ruleId: "urule_1", marginPercent: 10 });
  check("update sends a margin alone", JSON.stringify(marginOnly.request?.body) === JSON.stringify({ marginPercent: 10 }), JSON.stringify(marginOnly.request));

  console.log("M2 schema");
  check("create accepts margin -100", parses("clocknext_create_unit_rule", { ...marginCreate, marginPercent: -100 }));
  check("create accepts margin 1,000,000,000", parses("clocknext_create_unit_rule", { ...marginCreate, marginPercent: 1_000_000_000 }));
  check("create refuses margin -101", !parses("clocknext_create_unit_rule", { ...marginCreate, marginPercent: -101 }));
  check("create refuses margin 1,000,000,001", !parses("clocknext_create_unit_rule", { ...marginCreate, marginPercent: 1_000_000_001 }));
  check("create refuses mode PERCENT", !parses("clocknext_create_unit_rule", { ...marginCreate, mode: "PERCENT" }));
  check("update refuses margin -101", !parses("clocknext_update_unit_rule", { unitId: "un_1", ruleId: "urule_1", marginPercent: -101 }));

  console.log("M3 texts");
  check("create says a margin is on the unit's provider cost", /MARGIN/.test(createText) && /basePrice/.test(createText) && /1 \+ marginPercent \/ 100/.test(createText), "");
  check("create says a margin rule needs a provider cost above 0", /above 0/.test(createText), "");
  const updateAll = [updateText, ...Object.values(tool("clocknext_update_unit_rule").config.inputSchema ?? {}).map((s) => String((s as z.ZodTypeAny).description ?? ""))].join("\n");
  check("update says a mode change needs the new mode's value", /mode/.test(updateAll) && /drops/.test(updateAll), updateText);
  check("the skill's unit page names the margin rule", /MARGIN/.test(privSkill) && /marginPercent/.test(privSkill) && /above 0/.test(privSkill), "");

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
