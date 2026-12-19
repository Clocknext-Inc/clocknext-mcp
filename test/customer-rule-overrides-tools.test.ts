/**
 * BEHAVIOUR SPEC — a customer's credit and unit rule overrides (SE-703, 2026-12-19).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * The Public API v1 has 12 routes, by the customer's id or by its externalId:
 *   GET    /api/v1/customers/:id/credit-rules                    → { rules }
 *   PUT    /api/v1/customers/:id/credit-rules/:ruleId/override   → { updated, rule }
 *   DELETE /api/v1/customers/:id/credit-rules/:ruleId/override   → { reset, rule }
 *   the same for unit-rules, and all six again under /api/v1/customers/ext/:externalId/…
 *
 * Rules:
 *   C1 6 tools: clocknext_{list,set,reset}_customer_{credit,unit}_rule(s|_override). No bulk tool.
 *   C2 Each takes customerId OR externalId: the customerId uses /customers/:id/…, the externalId
 *      /customers/ext/:externalId/…. Both or neither is an error result that sends nothing.
 *      Ids are URL-encoded.
 *   C3 list is a GET and returns { count, rules }; set is a PUT and reset is a DELETE and they
 *      return { updated: true, rule } / { reset: true, rule }.
 *   C4 set sends only the fields given (enabled always). creditsOverride: 0 or more, no upper
 *      bound. Unit: pricePerUnitOverride 0 to 1,000,000, marginOverride -100 to 1,000,000,000.
 *      A credit set has no pricePerUnitOverride, a unit set has no creditsOverride.
 *      enabled is required.
 *   C5 A refusal is an error result with the status and the API's message.
 *   C6 The texts tell the agent: the list shows only rules of credits the customer holds / units
 *      on the subscription, `override` null = none; enabled false = off for this customer only
 *      (not the rule's isActive); enabled true with no value = reset; a value of the wrong mode
 *      is a 400; reset is safe to repeat; the 403 feature names; never the word "dashboard".
 *   C7 The version is 0.21.0 everywhere, and the docs list the six tools.
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`, and reads back the
 * requests the tools send.
 *
 *   npx tsx test/customer-rule-overrides-tools.test.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerCustomerRuleOverrideTools } from "../src/tools/customer-rule-overrides";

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
registerCustomerRuleOverrideTools(fakeServer as never, cnk);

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
  return { result, request: sent[sent.length - 1], count: sent.length };
}

const parses = (name: string, args: Record<string, unknown>) =>
  z.object(tool(name).config.inputSchema ?? {}).safeParse(args).success;

const text = (r: Awaited<ReturnType<typeof call>>) => ("result" in r && r.result ? r.result.content[0]?.text ?? "" : "");
const isError = (r: Awaited<ReturnType<typeof call>>) => "result" in r && r.result?.isError === true;

/** The tool's description and every field description, in one string. */
function allText(name: string): string {
  const t = tool(name);
  const fields = Object.values(t.config.inputSchema ?? {}).map((s) => String((s as z.ZodTypeAny).description ?? ""));
  return [t.config.description ?? "", ...fields].join("\n");
}

const creditRule = { id: "crule_1", creditId: "cr_1", name: "Margin", mode: "MARGIN", override: null };
const unitRule = { id: "urule_1", unitId: "un_1", name: "Bulk", mode: "PRICE", override: null };

const KINDS = [
  { kind: "credit", seg: "credit-rules", rule: creditRule, ruleId: "crule_1" },
  { kind: "unit", seg: "unit-rules", rule: unitRule, ruleId: "urule_1" },
] as const;

async function main(): Promise<void> {
  console.log("C1 tools");
  const names = [
    "clocknext_list_customer_credit_rules",
    "clocknext_set_customer_credit_rule_override",
    "clocknext_reset_customer_credit_rule_override",
    "clocknext_list_customer_unit_rules",
    "clocknext_set_customer_unit_rule_override",
    "clocknext_reset_customer_unit_rule_override",
  ];
  for (const n of names) check(`${n} is registered`, tools.has(n));
  check("exactly 6 tools", tools.size === 6, [...tools.keys()].join(", "));
  check("no bulk or delete tool", ![...tools.keys()].some((n) => /bulk|delete/.test(n)));

  for (const { kind, seg, rule, ruleId } of KINDS) {
    const list = `clocknext_list_customer_${kind}_rules`;
    const set = `clocknext_set_customer_${kind}_rule_override`;
    const reset = `clocknext_reset_customer_${kind}_rule_override`;

    console.log(`C2/C3 ${kind}: list`);
    reply = success({ rules: [rule] });
    const byId = await call(list, { customerId: "cus_1" });
    check("list by customerId: GET /customers/cus_1/…", byId.request?.method === "GET" && byId.request.url === `${BASE}/api/v1/customers/cus_1/${seg}`, JSON.stringify(byId.request));
    check("list returns count and rules", text(byId).includes('"count": 1') && text(byId).includes(`"${ruleId}"`), text(byId));
    const byExt = await call(list, { externalId: "acme/1 2" });
    check("list by externalId: GET /customers/ext/<encoded>/…", byExt.request?.url === `${BASE}/api/v1/customers/ext/${encodeURIComponent("acme/1 2")}/${seg}`, JSON.stringify(byExt.request));
    const idEnc = await call(list, { customerId: "a/b" });
    check("customerId is URL-encoded", idEnc.request?.url === `${BASE}/api/v1/customers/a%2Fb/${seg}`, JSON.stringify(idEnc.request));

    console.log(`C2 ${kind}: one of customerId / externalId`);
    for (const name of [list, set, reset]) {
      const base = name === set ? { ruleId, enabled: false } : name === reset ? { ruleId } : {};
      const both = await call(name, { ...base, customerId: "c", externalId: "e" });
      check(`${name}: both ids → error result, nothing sent`, isError(both) && both.count === 0, JSON.stringify(both));
      const neither = await call(name, base);
      check(`${name}: neither id → error result, nothing sent`, isError(neither) && neither.count === 0, JSON.stringify(neither));
    }

    console.log(`C3 ${kind}: set and reset`);
    reply = success({ updated: true, rule });
    const off = await call(set, { customerId: "cus_1", ruleId, enabled: false });
    check("set: PUT …/override", off.request?.method === "PUT" && off.request.url === `${BASE}/api/v1/customers/cus_1/${seg}/${ruleId}/override`, JSON.stringify(off.request));
    check("set off sends only { enabled: false }", JSON.stringify(off.request?.body) === JSON.stringify({ enabled: false }), JSON.stringify(off.request?.body));
    check("set returns { updated: true, rule }", text(off).includes('"updated": true') && text(off).includes(`"${ruleId}"`), text(off));
    const extSet = await call(set, { externalId: "ext_1", ruleId, enabled: true });
    check("set by externalId: PUT /customers/ext/ext_1/…", extSet.request?.url === `${BASE}/api/v1/customers/ext/ext_1/${seg}/${ruleId}/override`, JSON.stringify(extSet.request));
    check("set on with no value sends only { enabled: true }", JSON.stringify(extSet.request?.body) === JSON.stringify({ enabled: true }), JSON.stringify(extSet.request?.body));
    const ruleEnc = await call(set, { customerId: "c", ruleId: "r/1", enabled: false });
    check("ruleId is URL-encoded", ruleEnc.request?.url.endsWith(`/${seg}/r%2F1/override`) === true, JSON.stringify(ruleEnc.request));

    reply = success({ reset: true, rule });
    const rs = await call(reset, { customerId: "cus_1", ruleId });
    check("reset: DELETE …/override, no body", rs.request?.method === "DELETE" && rs.request.url === `${BASE}/api/v1/customers/cus_1/${seg}/${ruleId}/override` && rs.request.body === undefined, JSON.stringify(rs.request));
    check("reset returns { reset: true, rule }", text(rs).includes('"reset": true') && text(rs).includes(`"${ruleId}"`), text(rs));
    const rsExt = await call(reset, { externalId: "ext_1", ruleId });
    check("reset by externalId: DELETE /customers/ext/ext_1/…", rsExt.request?.method === "DELETE" && rsExt.request.url === `${BASE}/api/v1/customers/ext/ext_1/${seg}/${ruleId}/override`, JSON.stringify(rsExt.request));

    console.log(`C5 ${kind}: refusals`);
    reply = refused(404, "CUSTOMER_NOT_FOUND", "Customer not found.");
    const nf = await call(list, { customerId: "nope" });
    check("404 → error result with status and message", isError(nf) && /404/.test(text(nf)) && /Customer not found/.test(text(nf)), text(nf));
    reply = refused(400, "INVALID_REQUEST", "Set what this rule charges.");
    const bad = await call(set, { customerId: "c", ruleId, enabled: true, marginOverride: 10 });
    check("400 on set → error result with the API's message", isError(bad) && /400/.test(text(bad)) && /Set what this rule charges/.test(text(bad)), text(bad));
    reply = refused(403, "FEATURE_LOCKED", "Locked.");
    const lock = await call(reset, { customerId: "c", ruleId });
    check("403 FEATURE_LOCKED → error result", isError(lock) && /403/.test(text(lock)), text(lock));

    console.log(`C6 ${kind}: texts and annotations`);
    const all = names.filter((n) => n.includes(`_${kind}_`)).map(allText).join("\n");
    check("never says dashboard", !/dashboard/i.test(all));
    check("list tool is read-only", tool(list).config.annotations?.readOnlyHint === true);
    check("set is not read-only and idempotent", tool(set).config.annotations?.readOnlyHint === false && tool(set).config.annotations?.idempotentHint === true);
    check("reset is idempotent and not destructive", tool(reset).config.annotations?.idempotentHint === true && tool(reset).config.annotations?.destructiveHint === false);
    const listText = allText(list);
    const setText = allText(set);
    const resetText = allText(reset);
    check("list says only held credits / subscription units are listed", kind === "credit" ? /credits the customer holds/.test(listText) : /units on the customer's subscription/.test(listText), listText);
    check("list says override is null when there is none", /override/.test(listText) && /null/.test(listText), listText);
    check("list names the 403 feature", new RegExp(kind === "credit" ? "CREDIT_RULES" : "UNIT_RULES").test(listText), listText);
    check("set says enabled false is off for this customer only, not isActive", /enabled: false/.test(setText) && /this customer only/.test(setText) && /isActive/.test(setText), setText);
    check("set says enabled true with no value resets", /enabled: true/.test(setText) && /reset/i.test(setText), setText);
    check("set says a value of the other mode is a 400", /400/.test(setText), setText);
    check("set says any rule of the workspace can be set", /held by the customer or not|any rule/i.test(setText), setText);
    check("reset says it is safe to repeat", /again|repeat|nothing to reset|no override/i.test(resetText), resetText);
    check("reset says it does not touch the rule itself", /rule itself|rule's own/i.test(resetText), resetText);
  }

  console.log("C4 set schema — credit");
  const cSet = "clocknext_set_customer_credit_rule_override";
  const cBase = { customerId: "c", ruleId: "crule_1", enabled: true };
  check("accepts creditsOverride 0", parses(cSet, { ...cBase, creditsOverride: 0 }));
  check("accepts creditsOverride 12.5", parses(cSet, { ...cBase, creditsOverride: 12.5 }));
  check("accepts a very large creditsOverride (no upper bound)", parses(cSet, { ...cBase, creditsOverride: 5_000_000_000 }));
  check("refuses creditsOverride -1", !parses(cSet, { ...cBase, creditsOverride: -1 }));
  check("accepts marginOverride -100 and 1,000,000,000", parses(cSet, { ...cBase, marginOverride: -100 }) && parses(cSet, { ...cBase, marginOverride: 1_000_000_000 }));
  check("refuses marginOverride -101 and 1,000,000,001", !parses(cSet, { ...cBase, marginOverride: -101 }) && !parses(cSet, { ...cBase, marginOverride: 1_000_000_001 }));
  check("refuses no enabled", !parses(cSet, { customerId: "c", ruleId: "crule_1" }));
  check("refuses a non-boolean enabled", !parses(cSet, { ...cBase, enabled: "false" }));
  check("has no pricePerUnitOverride field", !("pricePerUnitOverride" in (tool(cSet).config.inputSchema ?? {})));
  reply = success({ updated: true, rule: creditRule });
  const credSend = await call(cSet, { ...cBase, creditsOverride: 80 });
  check("sends enabled and creditsOverride", JSON.stringify(credSend.request?.body) === JSON.stringify({ enabled: true, creditsOverride: 80 }), JSON.stringify(credSend.request?.body));
  const credZero = await call(cSet, { ...cBase, creditsOverride: 0 });
  check("sends creditsOverride 0 (not dropped)", JSON.stringify(credZero.request?.body) === JSON.stringify({ enabled: true, creditsOverride: 0 }), JSON.stringify(credZero.request?.body));
  const credMargin = await call(cSet, { ...cBase, marginOverride: 300 });
  check("sends marginOverride", JSON.stringify(credMargin.request?.body) === JSON.stringify({ enabled: true, marginOverride: 300 }), JSON.stringify(credMargin.request?.body));
  check("credit set text names creditsOverride and marginOverride", /creditsOverride/.test(allText(cSet)) && /marginOverride/.test(allText(cSet)) && /CREDIT rule/.test(allText(cSet)) && /MARGIN rule/.test(allText(cSet)));

  console.log("C4 set schema — unit");
  const uSet = "clocknext_set_customer_unit_rule_override";
  const uBase = { customerId: "c", ruleId: "urule_1", enabled: true };
  check("accepts pricePerUnitOverride 0 and 0.0025 and 1,000,000", parses(uSet, { ...uBase, pricePerUnitOverride: 0 }) && parses(uSet, { ...uBase, pricePerUnitOverride: 0.0025 }) && parses(uSet, { ...uBase, pricePerUnitOverride: 1_000_000 }));
  check("refuses pricePerUnitOverride -1 and 1,000,001", !parses(uSet, { ...uBase, pricePerUnitOverride: -1 }) && !parses(uSet, { ...uBase, pricePerUnitOverride: 1_000_001 }));
  check("accepts marginOverride -100 and 1,000,000,000", parses(uSet, { ...uBase, marginOverride: -100 }) && parses(uSet, { ...uBase, marginOverride: 1_000_000_000 }));
  check("refuses marginOverride -101 and 1,000,000,001", !parses(uSet, { ...uBase, marginOverride: -101 }) && !parses(uSet, { ...uBase, marginOverride: 1_000_000_001 }));
  check("refuses no enabled", !parses(uSet, { customerId: "c", ruleId: "urule_1" }));
  check("has no creditsOverride field", !("creditsOverride" in (tool(uSet).config.inputSchema ?? {})));
  reply = success({ updated: true, rule: unitRule });
  const priceSend = await call(uSet, { ...uBase, pricePerUnitOverride: 0.2 });
  check("sends enabled and pricePerUnitOverride", JSON.stringify(priceSend.request?.body) === JSON.stringify({ enabled: true, pricePerUnitOverride: 0.2 }), JSON.stringify(priceSend.request?.body));
  const priceZero = await call(uSet, { ...uBase, pricePerUnitOverride: 0 });
  check("sends pricePerUnitOverride 0 (not dropped)", JSON.stringify(priceZero.request?.body) === JSON.stringify({ enabled: true, pricePerUnitOverride: 0 }), JSON.stringify(priceZero.request?.body));
  const unitMargin = await call(uSet, { ...uBase, marginOverride: 300 });
  check("sends marginOverride", JSON.stringify(unitMargin.request?.body) === JSON.stringify({ enabled: true, marginOverride: 300 }), JSON.stringify(unitMargin.request?.body));
  check("unit set text names pricePerUnitOverride and marginOverride", /pricePerUnitOverride/.test(allText(uSet)) && /marginOverride/.test(allText(uSet)) && /PRICE rule/.test(allText(uSet)) && /MARGIN rule/.test(allText(uSet)));

  console.log("C7 version and docs");
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const serverJson = JSON.parse(readFileSync("server.json", "utf8"));
  const plugin = JSON.parse(readFileSync(".claude-plugin/plugin.json", "utf8"));
  const indexSrc = readFileSync("src/index.ts", "utf8");
  check("package.json 0.21.0", pkg.version === "0.21.0", pkg.version);
  check("server.json 0.21.0", serverJson.version === "0.21.0" && (serverJson.packages ?? []).length > 0 && (serverJson.packages ?? []).every((p: { version?: string }) => p.version === "0.21.0"), JSON.stringify(serverJson));
  check("plugin.json 0.21.0", plugin.version === "0.21.0", plugin.version);
  check("src/index.ts 0.21.0 and registers the tools", /version: "0\.21\.0"/.test(indexSrc) && /registerCustomerRuleOverrideTools\(server, cnk\)/.test(indexSrc));
  const readme = readFileSync("README.md", "utf8");
  check("README lists the six tools", ["list_customer_credit_rules", "set_customer_credit_rule_override", "reset_customer_credit_rule_override", "list_customer_unit_rules", "set_customer_unit_rule_override", "reset_customer_unit_rule_override"].every((n) => readme.includes(n)));
  const creditSkill = readFileSync("skills/clocknext-onboarding/references/credit.md", "utf8");
  const unitSkill = readFileSync("skills/clocknext-onboarding/references/unit.md", "utf8");
  check("credit.md names the customer credit rule tools", /clocknext_set_customer_credit_rule_override/.test(creditSkill) && /clocknext_list_customer_credit_rules/.test(creditSkill) && /clocknext_reset_customer_credit_rule_override/.test(creditSkill));
  check("unit.md names the customer unit rule tools", /clocknext_set_customer_unit_rule_override/.test(unitSkill) && /clocknext_list_customer_unit_rules/.test(unitSkill) && /clocknext_reset_customer_unit_rule_override/.test(unitSkill));
  check("the skill pages never say dashboard in the new text", !/dashboard/i.test(creditSkill + unitSkill));

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
