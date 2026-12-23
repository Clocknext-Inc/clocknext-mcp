/**
 * BEHAVIOUR SPEC — a rule's default status, `enableByDefault` (SE-714, 2026-12-23).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * Public API v1 addition (nothing breaks): a credit rule and a unit rule are Enabled or Disabled by default for the
 * customers that have no override of their own. A Disabled rule applies to no customer until it is turned on for one.
 * Every rule read has `enableByDefault`; a customer's rule also has `enabled` (the override's `enabled`, else the rule's
 * `enableByDefault`).
 *
 * Rules:
 *   E1 clocknext_create_credit_rule and clocknext_create_unit_rule take `enableByDefault` (boolean) and send it as given
 *      (`false` stays `false`); left out, no such key is sent (the server takes true).
 *   E2 clocknext_update_credit_rule and clocknext_update_unit_rule take it, and `{ enableByDefault }` alone is a valid
 *      update (not "Nothing to update").
 *   E3 The schema refuses a non-boolean.
 *   E4 The texts: every rule tool says what `enableByDefault` is; create says true when left out and false applies to no
 *      customer until turned on for one; update says it is not retroactive for a customer on an active plan, and that
 *      isActive is the switch for everyone; list and get say each rule carries it.
 *   E5 The customer rule tools: list says each rule has `enabled` next to `override`; set no longer says "enabled: true
 *      with no value is a reset" but that the state the rule has by default, with no value, is a reset; the `enabled`
 *      input says so; set still sends `enabled` as given.
 *   E6 The onboarding skill's credit and unit pages say the same, and keep no old "enabled: true with no value" line.
 *   E7 The version is 0.24.0 in package.json, server.json (both), .claude-plugin/plugin.json and src/index.ts, and the
 *      README still lists the rule tools.
 *   E8 dist/ is rebuilt: the committed bundle carries the new field and version (the plugin runs dist/ directly).
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`, and reads back the requests the tools send.
 *
 *   npx tsx test/rule-enable-by-default-tools.test.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerCreditRuleTools } from "../src/tools/credit-rules";
import { registerCustomerRuleOverrideTools } from "../src/tools/customer-rule-overrides";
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

const BASE = "http://localhost:0";
const cnk = new ClocknextApi({ apiKey: "cnk_test", baseUrl: BASE });
registerCreditRuleTools(fakeServer as never, cnk);
registerUnitRuleTools(fakeServer as never, cnk);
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
const description = (name: string) => tool(name).config.description ?? "";
const shape = (name: string) => tool(name).config.inputSchema ?? {};
const fieldText = (name: string, field: string) => {
  const f = shape(name)[field];
  return f ? ((f as z.ZodTypeAny).description ?? "") : "";
};

async function call(name: string, args: Record<string, unknown>) {
  const parsed = z.object(shape(name)).safeParse(args);
  if (!parsed.success) return { parseError: parsed.error.issues.map((i) => i.message).join("; ") };
  sent.length = 0;
  const result = await tool(name).handler(parsed.data);
  return { result, request: sent[sent.length - 1] };
}
const parses = (name: string, args: Record<string, unknown>) => z.object(shape(name)).safeParse(args).success;
const text = (r: Awaited<ReturnType<typeof call>>) => ("result" in r && r.result ? r.result.content[0]?.text ?? "" : "");

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const creditRule = { id: "rule_1", creditId: "cr_1", name: "n", priority: 1, enableByDefault: false, conditions: [] };
const unitRule = { id: "urule_1", unitId: "un_1", name: "n", priority: 1, enableByDefault: false, conditions: [] };
const creditCreate = {
  creditId: "cr_1",
  name: "Enterprise only",
  mode: "CREDIT",
  creditsValue: 5,
  conditions: [{ fieldPath: "modelName", operator: "EQ", value: "gpt-4o" }],
};
const unitCreate = {
  unitId: "un_1",
  name: "Partner price",
  pricePerUnit: 0.1,
  conditions: [{ fieldPath: "quantity", operator: "GT", value: "0" }],
};

async function main(): Promise<void> {
  console.log("E1 create sends enableByDefault as given");
  for (const [kind, id, create, fixture] of [
    ["credit", "creditId", creditCreate, creditRule],
    ["unit", "unitId", unitCreate, unitRule],
  ] as const) {
    const name = `clocknext_create_${kind}_rule`;
    reply = success({ created: true, rule: fixture, moved: [] }, 201);
    const off = await call(name, { ...create, enableByDefault: false });
    const body = (off.request?.body ?? {}) as Record<string, unknown>;
    check(`${kind}: enableByDefault false is sent as false`, body.enableByDefault === false, JSON.stringify(off.request));
    check(`${kind}: ${id} goes in the path, not the body`, !(id in body), JSON.stringify(body));
    check(`${kind}: the answer carries the rule`, text(off).includes(`"enableByDefault": false`) || text(off).includes(`"enableByDefault":false`), text(off));
    const on = await call(name, { ...create, enableByDefault: true });
    check(`${kind}: enableByDefault true is sent as true`, (on.request?.body as Record<string, unknown>)?.enableByDefault === true);
    const left = await call(name, { ...create });
    check(`${kind}: left out, no enableByDefault key is sent`, !("enableByDefault" in ((left.request?.body ?? {}) as object)), JSON.stringify(left.request?.body));
  }

  console.log("E2 update takes enableByDefault, alone too");
  for (const [kind, ids, fixture, path] of [
    ["credit", { creditId: "cr_1", ruleId: "rule_1" }, creditRule, "/api/v1/credits/cr_1/rules/rule_1"],
    ["unit", { unitId: "un_1", ruleId: "urule_1" }, unitRule, "/api/v1/units/un_1/rules/urule_1"],
  ] as const) {
    const name = `clocknext_update_${kind}_rule`;
    reply = success({ updated: true, rule: { ...fixture, enableByDefault: true }, moved: [] });
    const only = await call(name, { ...ids, enableByDefault: true });
    check(`${kind}: { enableByDefault } alone PATCHes that field only`, only.request?.method === "PATCH" && only.request.url === `${BASE}${path}` && JSON.stringify(only.request.body) === '{"enableByDefault":true}', JSON.stringify(only.request));
    check(`${kind}: it is not refused as nothing to update`, !text(only).includes("Nothing to update"), text(only));
    const both = await call(name, { ...ids, enableByDefault: false, isActive: false });
    check(`${kind}: sent together with isActive, both are sent`, JSON.stringify(both.request?.body) === '{"isActive":false,"enableByDefault":false}' || JSON.stringify(both.request?.body) === '{"enableByDefault":false,"isActive":false}', JSON.stringify(both.request?.body));
    const none = await call(name, { ...ids });
    check(`${kind}: no field at all is still "Nothing to update"`, text(none).includes("Nothing to update"), text(none));
  }

  console.log("E3 the schema refuses a non-boolean");
  check("credit create refuses 'no'", !parses("clocknext_create_credit_rule", { ...creditCreate, enableByDefault: "no" }));
  check("unit create refuses 1", !parses("clocknext_create_unit_rule", { ...unitCreate, enableByDefault: 1 }));
  check("credit update refuses 'false'", !parses("clocknext_update_credit_rule", { creditId: "cr_1", ruleId: "r", enableByDefault: "false" }));
  check("unit update refuses null", !parses("clocknext_update_unit_rule", { unitId: "un_1", ruleId: "r", enableByDefault: null }));
  check("credit create accepts true and false", parses("clocknext_create_credit_rule", { ...creditCreate, enableByDefault: true }) && parses("clocknext_create_credit_rule", { ...creditCreate, enableByDefault: false }));

  console.log("E4 the texts");
  for (const kind of ["credit", "unit"] as const) {
    const create = description(`clocknext_create_${kind}_rule`);
    const update = description(`clocknext_update_${kind}_rule`);
    check(`${kind} create names enableByDefault, true when left out, false applies to none until turned on`, /enableByDefault/.test(create) && /true/.test(create) && /no customer|none|nobody/i.test(create) && /turn(ed)? on|override/i.test(create), create);
    check(`${kind} update says it is not retroactive for a customer on an active plan`, /enableByDefault/.test(update) && /not retroactive/i.test(update) && /active plan/i.test(update), update);
    check(`${kind} update says isActive is the switch for everyone`, /isActive/.test(update) && /everyone|everybody|every customer/i.test(update), update);
    check(`${kind} create's enableByDefault field is described`, fieldText(`clocknext_create_${kind}_rule`, "enableByDefault").length > 30, fieldText(`clocknext_create_${kind}_rule`, "enableByDefault"));
    check(`${kind} update's enableByDefault field is described and says it is not retroactive`, /not retroactive|keep/i.test(fieldText(`clocknext_update_${kind}_rule`, "enableByDefault")), fieldText(`clocknext_update_${kind}_rule`, "enableByDefault"));
    check(`${kind} list says each rule carries enableByDefault`, /enableByDefault/.test(description(`clocknext_list_${kind}_rules`)), description(`clocknext_list_${kind}_rules`));
    check(`${kind} get says the rule carries enableByDefault`, /enableByDefault/.test(description(`clocknext_get_${kind}_rule`)), description(`clocknext_get_${kind}_rule`));
  }

  console.log("E5 the customer rule tools");
  for (const kind of ["credit", "unit"] as const) {
    const list = description(`clocknext_list_customer_${kind}_rules`);
    const set = description(`clocknext_set_customer_${kind}_rule_override`);
    check(`${kind} list says each rule has enabled next to override`, /`enabled`/.test(list) && /override/.test(list) && /enableByDefault/.test(list), list);
    check(`${kind} set no longer says "enabled: true with no value is a reset"`, !/enabled: true with no value is a reset/i.test(set), set);
    check(`${kind} set says the state the rule has by default, with no value, is a reset`, /by default/i.test(set) && /reset/i.test(set) && /enableByDefault/.test(set), set);
    check(`${kind} set says enabled: true turns a Disabled-by-default rule on for this customer`, /enabled: true/.test(set) && /turn(s)? (it|the rule) on/i.test(set), set);
    check(`${kind} the enabled input says the same`, /by default/i.test(fieldText(`clocknext_set_customer_${kind}_rule_override`, "enabled")), fieldText(`clocknext_set_customer_${kind}_rule_override`, "enabled"));
  }
  reply = success({ updated: true, rule: { ...creditRule, override: { enabled: true, creditsOverride: null, marginOverride: null }, enabled: true } });
  const setOn = await call("clocknext_set_customer_credit_rule_override", { customerId: "cus_1", ruleId: "rule_1", enabled: true });
  check("set still sends { enabled: true } as given", JSON.stringify(setOn.request?.body) === '{"enabled":true}' && setOn.request?.method === "PUT", JSON.stringify(setOn.request));
  check("set returns the rule with enabled", text(setOn).includes('"enabled": true') || text(setOn).includes('"enabled":true'), text(setOn));

  console.log("E6 the onboarding skill");
  for (const page of ["credit", "unit"] as const) {
    const md = read(`skills/clocknext-onboarding/references/${page}.md`);
    check(`${page}.md names enableByDefault, not retroactive, active plan`, /enableByDefault/.test(md) && /not retroactive/i.test(md) && /active plan/i.test(md));
    check(`${page}.md says a customer's rule has enabled`, /`enabled`/.test(md) && /override/.test(md));
    check(`${page}.md keeps no old "enabled: true with no value is a reset"`, !/`enabled: true` with no value is a reset/.test(md));
    check(`${page}.md says the default state with no value is a reset`, /by default[^.]*with no value[^.]*reset|reset[^.]*by default/i.test(md));
  }

  console.log("E7 version 0.24.0 and the README");
  const pkg = JSON.parse(read("package.json")) as { version: string };
  const serverJson = JSON.parse(read("server.json")) as { version: string; packages?: { version?: string }[] };
  const plugin = JSON.parse(read(".claude-plugin/plugin.json")) as { version: string };
  const indexSrc = read("src/index.ts");
  check("package.json", pkg.version === "0.24.0", pkg.version);
  check("server.json (both)", serverJson.version === "0.24.0" && (serverJson.packages ?? []).length > 0 && (serverJson.packages ?? []).every((p) => p.version === "0.24.0"), JSON.stringify(serverJson));
  check("plugin.json", plugin.version === "0.24.0", plugin.version);
  check("src/index.ts", /version: "0\.24\.0"/.test(indexSrc));
  check("README still lists the rule tools", /create_credit_rule/.test(read("README.md")) && /set_customer_unit_rule_override/.test(read("README.md")));

  console.log("E8 dist is rebuilt");
  check("dist/index.js exists", existsSync(new URL("../dist/index.js", import.meta.url)));
  const dist = existsSync(new URL("../dist/index.js", import.meta.url)) ? read("dist/index.js") : "";
  check("dist/index.js has enableByDefault and 0.24.0", dist.includes("enableByDefault") && dist.includes('"0.24.0"'), "run npm run build");
}

main()
  .then(() => {
    if (failures > 0) {
      console.error(`\n${failures} check(s) failed.`);
      process.exit(1);
    }
    console.log("\nAll checks passed.");
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
