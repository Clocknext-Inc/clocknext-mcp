/**
 * END-TO-END — the built server, over stdio, against a REAL Clocknext server.
 *
 * Starts `node dist/index.js` the way Claude Code / Cursor / Codex do (an MCP
 * client over stdio, the key only in the server's env) and calls EVERY tool:
 *
 *   E1  The server lists exactly the expected tools.
 *   E2  whoami, list_models, add_model (already enabled → no-op; unknown → a
 *       clear refusal).
 *   E3  search_docs + get_doc against the public docs.
 *   E4  write_env writes the key into a .env and never returns it; it refuses a
 *       wrong file name and a .env that git would commit.
 *   E5  Credits / outcomes / units / plans / composites: list (all / active /
 *       archived), get, create, update, archive, unarchive.
 *   E6  Customers: create, get, list, a wrong cursor (400), balances, plan,
 *       purchase, bulk import. Balances after the purchase need a server with
 *       an edge (it reads usage from ClickHouse): set CN_TEST_EDGE=1 for it.
 *   E7  Errors: a wrong id is a NotFoundError (404); a wrong key is an
 *       AuthError (401).
 *   E8  (optional) Lock refusals: FEATURE_LOCKED → FeatureLockedError naming
 *       the feature, WORKSPACE_LOCKED → WorkspaceLockedError. Needs
 *       CN_TEST_DB_URL — the test sets and clears the lock in that database
 *       with psql, so point it at a THROWAWAY copy only.
 *   E9  Signals (SE-561): list_signals and query_signals answer (the edge
 *       serves both routes): set CN_TEST_EDGE=1 for it; without it the two
 *       tools are listed but not called.
 *
 * Creates rows prefixed `mcp-e2e-<run>` and raises a real invoice (the
 * purchase): run it against a throwaway workspace on a local server only.
 *
 *   npm run build
 *   CN_TEST_KEY=cnk_… CN_TEST_BASE=http://localhost:3000 \
 *     [CN_TEST_DB_URL=postgresql://…] \
 *     npx tsx test/e2e-stdio.test.ts
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const apiKey = process.env.CN_TEST_KEY ?? "";
const baseUrl = process.env.CN_TEST_BASE ?? "http://localhost:3000";
const dbUrl = process.env.CN_TEST_DB_URL ?? "";
if (!apiKey) throw new Error("Set CN_TEST_KEY.");

const EXPECTED_TOOLS = [
  "clocknext_whoami",
  "clocknext_list_models",
  "clocknext_add_model",
  "clocknext_search_docs",
  "clocknext_get_doc",
  "clocknext_write_env",
  ...["plan", "credit", "outcome", "unit"].flatMap((r) => [
    `clocknext_list_${r}s`,
    `clocknext_get_${r}`,
    `clocknext_create_${r}`,
    `clocknext_update_${r}`,
    `clocknext_archive_${r}`,
    `clocknext_unarchive_${r}`,
  ]),
  "clocknext_list_composites",
  "clocknext_get_composite",
  "clocknext_create_composite",
  "clocknext_update_composite",
  "clocknext_archive_composite",
  "clocknext_unarchive_composite",
  "clocknext_create_customer",
  "clocknext_get_customer",
  "clocknext_list_customers",
  "clocknext_get_customer_balances",
  "clocknext_get_customer_plan",
  "clocknext_create_purchase",
  "clocknext_bulk_import_customers",
  "clocknext_list_signals",
  "clocknext_query_signals",
  "clocknext_retry_pending_signals",
  "clocknext_get_signal_retry_job",
  "clocknext_query_invoices",
  "clocknext_list_unit_rules",
  "clocknext_get_unit_rule",
  "clocknext_create_unit_rule",
  "clocknext_update_unit_rule",
  "clocknext_list_customer_credit_rules",
  "clocknext_set_customer_credit_rule_override",
  "clocknext_reset_customer_credit_rule_override",
  "clocknext_list_customer_unit_rules",
  "clocknext_set_customer_unit_rule_override",
  "clocknext_reset_customer_unit_rule_override",
].sort();

/** Tools served by the edge: called only with CN_TEST_EDGE=1. */
const EDGE_ONLY_TOOLS = [
  "clocknext_list_signals",
  "clocknext_query_signals",
  "clocknext_retry_pending_signals",
  "clocknext_get_signal_retry_job",
];

// ---------- harness ----------

let checks = 0;
let failures = 0;
const called = new Set<string>();

function check(label: string, cond: boolean, detail = ""): void {
  checks += 1;
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${cond ? "" : `  <-- ${detail.slice(0, 400)}`}`);
}

type Json = Record<string, any>;
type Result = { ok: boolean; data: Json; text: string };

/** Start the built server as a stdio subprocess, with the key in its env. */
async function connect(key: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: {
      PATH: process.env.PATH ?? "",
      CLOCKNEXT_API_KEY: key,
      CLOCKNEXT_BASE_URL: baseUrl,
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "clocknext-e2e", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Result> {
  called.add(name);
  const res = (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as {
    content: { type: string; text?: string }[];
    isError?: boolean;
  };
  const text = res.content.map((c) => c.text ?? "").join("\n");
  let data: Json = {};
  try {
    data = JSON.parse(text);
  } catch {
    /* an error message, not JSON */
  }
  return { ok: !res.isError, data, text };
}

function psql(sql: string): void {
  execFileSync("psql", [dbUrl, "-At", "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: "pipe" });
}

// ---------- the run ----------

const run = Date.now().toString(36);
const P = `mcp-e2e-${run}`;
const K = `mcp_e2e_${run}`;

async function main(): Promise<void> {
  const client = await connect(apiKey);

  console.log("=== E1 · tool list ===");
  const listed = (await client.listTools()).tools.map((t) => t.name).sort();
  check(`server lists ${EXPECTED_TOOLS.length} tools`, listed.length === EXPECTED_TOOLS.length, `got ${listed.length}`);
  const missing = EXPECTED_TOOLS.filter((t) => !listed.includes(t));
  const extra = listed.filter((t) => !EXPECTED_TOOLS.includes(t));
  check("no tool missing", missing.length === 0, missing.join(", "));
  check("no unexpected tool", extra.length === 0, extra.join(", "));

  console.log("=== E2 · workspace and models ===");
  let r = await call(client, "clocknext_whoami");
  const orgId = r.data.organization?.id as string | undefined;
  check("whoami → organization id", r.ok && typeof orgId === "string", r.text);
  check("whoami → environment is live or sandbox", ["live", "sandbox"].includes(r.data.organization?.environment), r.text);
  check("whoami does not return the key", !r.text.includes(apiKey), "key in the result");

  r = await call(client, "clocknext_list_models");
  const models = (r.data.models ?? []) as Json[];
  check("list_models → models", r.ok && models.length > 0, r.text);
  r = await call(client, "clocknext_list_models", { active: true });
  const active = (r.data.models ?? []) as Json[];
  check("list_models active=true → only active", r.ok && active.length > 0 && active.every((m) => m.isActive === true), r.text);
  const priced = active.find((m) => m.inputPrice > 0 && m.outputPrice > 0);
  check("an active model with a price exists", priced !== undefined, JSON.stringify(active).slice(0, 300));
  const modelId = priced?.modelId as string;

  // A real catalog model (the catalog is models.dev): add it, then add it again.
  r = await call(client, "clocknext_add_model", { provider: "openai", model: "gpt-4o-mini" });
  check("add_model on a catalog model → ok, priced", r.ok && r.data.ok === true && r.data.priced === true, r.text);
  r = await call(client, "clocknext_add_model", { provider: "openai", model: "gpt-4o-mini" });
  check("add_model again → ok, alreadyEnabled", r.ok && r.data.alreadyEnabled === true, r.text);
  r = await call(client, "clocknext_add_model", { provider: "no-such-provider", model: "no-such-model" });
  check("add_model on an unknown model → clear refusal", !r.ok && /Couldn't add/.test(r.text), r.text);

  console.log("=== E3 · docs ===");
  r = await call(client, "clocknext_search_docs", { query: "create a plan", limit: 3 });
  const hit = (r.data.results ?? [])[0] as Json | undefined;
  check("search_docs → results", r.ok && hit !== undefined, r.text);
  r = await call(client, "clocknext_get_doc", { path: hit?.url ?? "/docs/api-reference/quickstart" });
  check("get_doc → markdown", r.ok && typeof r.data.markdown === "string" && r.data.markdown.length > 100, r.text);

  console.log("=== E4 · write_env ===");
  const dir = mkdtempSync(join(tmpdir(), "cn-e2e-"));
  try {
    const envFile = join(dir, ".env");
    r = await call(client, "clocknext_write_env", { envFilePath: envFile });
    check("write_env (new file) → created", r.ok && r.data.action === "created", r.text);
    check("…the result does not contain the key", !r.text.includes(apiKey), "key in the result");
    check("…the file holds the key", readFileSync(envFile, "utf8").includes(`CLOCKNEXT_API_KEY=${apiKey}`));
    check("…the file is owner-only (600)", (statSync(envFile).mode & 0o777) === 0o600, (statSync(envFile).mode & 0o777).toString(8));
    r = await call(client, "clocknext_write_env", { envFilePath: envFile });
    check("write_env again → replaced, one line", r.ok && r.data.action === "replaced" && readFileSync(envFile, "utf8").split("CLOCKNEXT_API_KEY=").length === 2, r.text);
    r = await call(client, "clocknext_write_env", { envFilePath: join(dir, "secrets.txt") });
    check("write_env to a wrong file name → refused", !r.ok, r.text);

    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", repo]);
    r = await call(client, "clocknext_write_env", { envFilePath: join(repo, ".env") });
    check("write_env to a .env git would commit → refused", !r.ok && /gitignore/.test(r.text), r.text);
    writeFileSync(join(repo, ".gitignore"), ".env\n");
    r = await call(client, "clocknext_write_env", { envFilePath: join(repo, ".env") });
    check("write_env to a gitignored .env → created", r.ok && r.data.action === "created", r.text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log("=== E5 · catalogue ===");
  const mixer = [{ model: modelId, avgTokens: 2000, inputPct: 60, outputPct: 40 }];

  r = await call(client, "clocknext_create_credit", { name: `${P} credit`, agentKey: `${K}_Credit`, models: mixer, marginPercent: 50 });
  const creditId = r.data.id as string;
  check("create_credit → id", r.ok && typeof creditId === "string", r.text);
  check("…agentKey kept as sent (case included)", r.data.agentKey === `${K}_Credit`, r.text);
  r = await call(client, "clocknext_get_credit", { id: creditId });
  check("get_credit → same credit", r.ok && r.data.id === creditId, r.text);
  r = await call(client, "clocknext_update_credit", { id: creditId, description: "e2e" });
  check("update_credit → description changed", r.ok && r.data.description === "e2e", r.text);

  r = await call(client, "clocknext_create_outcome", {
    name: `${P} outcome`,
    agentKey: `${K}_outcome`,
    marginPercent: 20,
    steps: [{ name: "draft", agentKey: `${K}_draft`, models: mixer }],
  });
  const outcomeId = r.data.id as string;
  check("create_outcome → id", r.ok && typeof outcomeId === "string", r.text);
  r = await call(client, "clocknext_get_outcome", { id: outcomeId });
  check("get_outcome → one step", r.ok && (r.data.steps ?? []).length === 1, r.text);
  r = await call(client, "clocknext_update_outcome", { id: outcomeId, description: "e2e" });
  check("update_outcome → description changed", r.ok && r.data.description === "e2e", r.text);

  r = await call(client, "clocknext_create_unit", { name: `${P} unit`, agentKey: `${K}_unit`, pricingType: "FLAT", flatPrice: 0.25 });
  const unitId = r.data.id as string;
  check("create_unit → id", r.ok && typeof unitId === "string", r.text);
  r = await call(client, "clocknext_create_unit", {
    name: `${P} tiered`,
    agentKey: `${K}_tiered`,
    pricingType: "SLAB",
    tiers: [{ upTo: 100, price: 1 }, { upTo: null, price: 0.5 }],
  });
  const tieredId = r.data.id as string;
  check("create_unit SLAB → id", r.ok && typeof tieredId === "string", r.text);
  r = await call(client, "clocknext_get_unit", { id: tieredId });
  const tiers = (r.data.tiers ?? []) as Json[];
  check("get_unit → two tiers with ids", r.ok && tiers.length === 2 && tiers.every((t) => typeof t.id === "string"), r.text);
  r = await call(client, "clocknext_update_unit", {
    id: tieredId,
    tiers: [{ id: tiers[0]?.id, upTo: 200, price: 1 }, { id: tiers[1]?.id, upTo: null, price: 0.4 }],
  });
  const tiersAfter = (r.data.tiers ?? []) as Json[];
  check(
    "update_unit with tier ids → ids stay the same",
    r.ok && tiersAfter.map((t) => t.id).join() === tiers.map((t) => t.id).join() && tiersAfter[0]?.upTo === 200,
    r.text,
  );

  // Unit rules (SE-696; Margin 2026-12-14): a PRICE rule, a MARGIN rule refused on a unit with no provider cost, then
  // accepted once the unit has one (set through the API: no tool writes basePrice), get, list, and a mode switch.
  const ruleBody = (extra: Json) => ({ unitId, name: `${P} rule ${Math.random().toString(36).slice(2, 7)}`, conditions: [{ fieldPath: "custom.case", operator: "EQ", valueType: "STRING", value: `${K}_${Math.random().toString(36).slice(2, 7)}` }], ...extra });
  const ruleOf = (res: Result) => (res.data.rule ?? res.data) as Json;
  r = await call(client, "clocknext_create_unit_rule", ruleBody({ pricePerUnit: 0.1 }));
  const priceRule = ruleOf(r);
  check("create_unit_rule PRICE → mode PRICE, pricePerUnit 0.1, marginPercent null", r.ok && priceRule.mode === "PRICE" && priceRule.pricePerUnit === 0.1 && priceRule.marginPercent === null, r.text);
  r = await call(client, "clocknext_create_unit_rule", ruleBody({ mode: "MARGIN", marginPercent: 25 }));
  check("create_unit_rule MARGIN on a unit with no provider cost → 400 naming the provider cost", !r.ok && /provider cost per unit/.test(r.text), r.text);
  const patched = await fetch(`${baseUrl}/api/v1/units/${unitId}`, { method: "PATCH", headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ basePrice: 0.4 }) });
  check("(setup) the unit gets a provider cost of 0.4", patched.status === 200, String(patched.status));
  r = await call(client, "clocknext_create_unit_rule", ruleBody({ mode: "MARGIN", marginPercent: 150 }));
  const marginRule = ruleOf(r);
  check("create_unit_rule MARGIN 150% → mode MARGIN, marginPercent 150, pricePerUnit null", r.ok && marginRule.mode === "MARGIN" && marginRule.marginPercent === 150 && marginRule.pricePerUnit === null, r.text);
  r = await call(client, "clocknext_get_unit_rule", { unitId, ruleId: marginRule.id });
  check("get_unit_rule → the same MARGIN rule", r.ok && ruleOf(r).id === marginRule.id && ruleOf(r).mode === "MARGIN", r.text);
  r = await call(client, "clocknext_list_unit_rules", { unitId });
  const listedRules = ((r.data.rules ?? r.data) as Json[]) ?? [];
  check("list_unit_rules → both rules, in priority order", r.ok && listedRules.map((x) => x.id).join() === [priceRule.id, marginRule.id].join(), r.text);
  r = await call(client, "clocknext_update_unit_rule", { unitId, ruleId: priceRule.id, mode: "MARGIN", marginPercent: -50 });
  check("update_unit_rule PRICE → MARGIN -50% → pricePerUnit dropped", r.ok && ruleOf(r).mode === "MARGIN" && ruleOf(r).marginPercent === -50 && ruleOf(r).pricePerUnit === null, r.text);

  r = await call(client, "clocknext_create_composite", { name: `${P} composite`, refId: `${K}_Call`, price: 2, creditIds: [creditId], unitIds: [unitId] });
  const compositeId = r.data.id as string;
  check("create_composite → id", r.ok && typeof compositeId === "string", r.text);
  check("…refId kept as sent (case included)", r.data.refId === `${K}_Call`, r.text);
  r = await call(client, "clocknext_get_composite", { id: compositeId });
  check("get_composite → same composite", r.ok && r.data.id === compositeId, r.text);
  r = await call(client, "clocknext_update_composite", { id: compositeId, price: 3 });
  check("update_composite → price 3", r.ok && Number(r.data.price) === 3, r.text);

  r = await call(client, "clocknext_create_plan", {
    name: `${P} plan`,
    billingCycle: "MONTHLY",
    useWalletForArrear: true,
    cost: 99,
    entitlements: [
      { type: "WALLET", billingMode: "ADVANCE", amount: 10 },
      { type: "CREDIT", billingMode: "ADVANCE", creditId, quantity: 100, rollover: true },
      { type: "OUTCOME", billingMode: "ARREAR", outcomeId },
      { type: "UNIT", billingMode: "ARREAR", unitId },
      { type: "COMPOSITE", billingMode: "ADVANCE", compositeId, quantity: 5 },
    ],
  });
  const planId = r.data.id as string;
  check("create_plan (5 line types) → id", r.ok && typeof planId === "string", r.text);
  check("…useWalletForArrear saved", r.data.useWalletForArrear === true, r.text);
  check("…cost saved", Number(r.data.cost) === 99, r.text);
  check("…composite line is COMPOSITE", (r.data.entitlements ?? []).some((e: Json) => e.type === "COMPOSITE" && e.compositeId === compositeId), r.text);
  r = await call(client, "clocknext_create_plan", {
    name: `${P} bad`,
    billingCycle: "MONTHLY",
    entitlements: [{ type: "CREDIT", billingMode: "ADVANCE", creditId }],
  });
  check("create_plan ADVANCE line without quantity → 400 naming the field", !r.ok && /ValidationError \(400\)/.test(r.text) && /quantity/.test(r.text), r.text);

  r = await call(client, "clocknext_get_plan", { id: planId });
  const lines = (r.data.entitlements ?? []) as Json[];
  check("get_plan → 5 lines", r.ok && lines.length === 5, r.text);
  r = await call(client, "clocknext_update_plan", { id: planId, entitlements: lines });
  const linesAfter = (r.data.entitlements ?? []) as Json[];
  const ids = (l: Json[]) => l.map((e) => e.id).sort().join();
  check("update_plan with the same lines → ok, ids and cost kept", r.ok && ids(linesAfter) === ids(lines) && Number(r.data.cost) === 99, r.text);

  for (const [resource, id] of [
    ["credit", creditId],
    ["outcome", outcomeId],
    ["unit", tieredId],
    ["plan", planId],
    ["composite", compositeId],
  ] as const) {
    const plural = `${resource}s`;
    r = await call(client, `clocknext_list_${plural}`);
    check(`list_${plural} → includes the new one`, r.ok && (r.data[plural] ?? []).some((x: Json) => x.id === id), r.text);
    r = await call(client, `clocknext_archive_${resource}`, { id });
    check(`archive_${resource} → isActive false`, r.ok && r.data.isActive === false, r.text);
    r = await call(client, `clocknext_list_${plural}`, { active: false });
    check(`list_${plural} active=false → only archived, includes it`, r.ok && (r.data[plural] ?? []).every((x: Json) => x.isActive === false) && (r.data[plural] ?? []).some((x: Json) => x.id === id), r.text);
    r = await call(client, `clocknext_unarchive_${resource}`, { id });
    check(`unarchive_${resource} → isActive true`, r.ok && r.data.isActive === true, r.text);
    r = await call(client, `clocknext_list_${plural}`, { active: true });
    check(`list_${plural} active=true → only active, includes it`, r.ok && (r.data[plural] ?? []).every((x: Json) => x.isActive === true) && (r.data[plural] ?? []).some((x: Json) => x.id === id), r.text);
  }

  console.log("=== E6 · customers and purchase ===");
  r = await call(client, "clocknext_create_customer", { name: `${P} customer`, email: `${run}@e2e.example.com` });
  const customerId = r.data.id as string;
  check("create_customer → id", r.ok && typeof customerId === "string", r.text);
  r = await call(client, "clocknext_get_customer", { id: customerId });
  check("get_customer → same customer", r.ok && r.data.id === customerId, r.text);
  r = await call(client, "clocknext_list_customers", { q: `${run}@e2e`, limit: 5 });
  check("list_customers q= → finds it", r.ok && (r.data.customers ?? []).some((c: Json) => c.id === customerId), r.text);
  r = await call(client, "clocknext_list_customers", { cursor: "no-such-customer" });
  check("list_customers with a wrong cursor → 400", !r.ok && /\(400\)/.test(r.text), r.text);
  r = await call(client, "clocknext_get_customer_plan", { id: customerId });
  check("get_customer_plan before a purchase → answers", r.ok, r.text);
  r = await call(client, "clocknext_get_customer_balances", { id: customerId });
  check("get_customer_balances before a purchase → answers", r.ok, r.text);
  r = await call(client, "clocknext_create_purchase", { customerId, planId });
  check("create_purchase → purchase id", r.ok && typeof r.data.id === "string", r.text);
  r = await call(client, "clocknext_get_customer_plan", { id: customerId });
  check("get_customer_plan after the purchase → answers", r.ok, r.text);
  console.log(`      plan: ${r.text.replace(/\s+/g, " ").slice(0, 200)}`);

  // A customer's rule overrides (SE-703). A unit rule exists from the unit rules block above; a credit rule is made
  // here. The list shows only rules the customer holds, so the checks on it only ask that it answers; set and reset
  // work on any rule of the workspace. No tool creates a customer with an externalId, so that route is checked with an
  // id nobody has (404).
  r = await call(client, "clocknext_create_credit_rule", { creditId, name: `${P} credit rule`, mode: "MARGIN", marginPercent: 40, conditions: [{ fieldPath: "modelName", operator: "EQ", value: modelId }] });
  const creditRule = ruleOf(r);
  check("create_credit_rule -> a MARGIN rule", r.ok && typeof creditRule.id === "string" && creditRule.mode === "MARGIN", r.text);
  r = await call(client, "clocknext_list_customer_credit_rules", { customerId });
  check("list_customer_credit_rules -> answers with count and rules", r.ok && Array.isArray(r.data.rules) && typeof r.data.count === "number", r.text);
  r = await call(client, "clocknext_set_customer_credit_rule_override", { customerId, ruleId: creditRule.id, enabled: true, marginOverride: 300 });
  check("set_customer_credit_rule_override marginOverride 300 -> override on the rule", r.ok && r.data.updated === true && r.data.rule?.override?.marginOverride === 300 && r.data.rule?.override?.enabled === true, r.text);
  r = await call(client, "clocknext_set_customer_credit_rule_override", { customerId, ruleId: creditRule.id, enabled: true, creditsOverride: 5 });
  check("set_customer_credit_rule_override credits on a MARGIN rule -> 400", !r.ok && /400/.test(r.text), r.text);
  r = await call(client, "clocknext_set_customer_credit_rule_override", { customerId, ruleId: creditRule.id, enabled: false });
  check("set_customer_credit_rule_override enabled false -> off for the customer", r.ok && r.data.rule?.override?.enabled === false, r.text);
  r = await call(client, "clocknext_reset_customer_credit_rule_override", { customerId, ruleId: creditRule.id });
  check("reset_customer_credit_rule_override -> override null", r.ok && r.data.reset === true && r.data.rule?.override === null, r.text);
  r = await call(client, "clocknext_reset_customer_credit_rule_override", { customerId, ruleId: creditRule.id });
  check("...a second reset still succeeds", r.ok && r.data.reset === true, r.text);
  r = await call(client, "clocknext_list_customer_credit_rules", { externalId: `${K}_nobody` });
  check("list by an unknown externalId -> 404", !r.ok && /404/.test(r.text), r.text);

  r = await call(client, "clocknext_list_customer_unit_rules", { customerId });
  check("list_customer_unit_rules -> answers with count and rules", r.ok && Array.isArray(r.data.rules) && typeof r.data.count === "number", r.text);
  r = await call(client, "clocknext_set_customer_unit_rule_override", { customerId, ruleId: marginRule.id, enabled: true, marginOverride: 300 });
  check("set_customer_unit_rule_override marginOverride 300 -> override on the rule", r.ok && r.data.updated === true && r.data.rule?.override?.marginOverride === 300, r.text);
  r = await call(client, "clocknext_set_customer_unit_rule_override", { customerId, ruleId: marginRule.id, enabled: true, pricePerUnitOverride: 0.2 });
  check("set_customer_unit_rule_override a price on a MARGIN rule -> 400", !r.ok && /400/.test(r.text), r.text);
  r = await call(client, "clocknext_set_customer_unit_rule_override", { customerId, ruleId: marginRule.id, enabled: false });
  check("set_customer_unit_rule_override enabled false -> off for the customer", r.ok && r.data.rule?.override?.enabled === false, r.text);
  r = await call(client, "clocknext_reset_customer_unit_rule_override", { customerId, ruleId: marginRule.id });
  check("reset_customer_unit_rule_override -> override null", r.ok && r.data.reset === true && r.data.rule?.override === null, r.text);
  r = await call(client, "clocknext_list_customer_unit_rules", { externalId: `${K}_nobody` });
  check("list unit rules by an unknown externalId -> 404", !r.ok && /404/.test(r.text), r.text);
  if (process.env.CN_TEST_EDGE === "1") {
    r = await call(client, "clocknext_get_customer_balances", { id: customerId });
    check("get_customer_balances after the purchase → answers", r.ok, r.text);
    console.log(`      balances: ${r.text.replace(/\s+/g, " ").slice(0, 200)}`);
  } else {
    // With a plan, the server reads usage through the edge (ClickHouse).
    console.log("  [SKIP] balances after the purchase: set CN_TEST_EDGE=1 when the server has an edge");
  }
  r = await call(client, "clocknext_bulk_import_customers", {
    customers: [
      { name: `${P} bulk 1`, email: `${run}-b1@e2e.example.com` },
      { name: `${P} bulk 2`, email: `${run}-b2@e2e.example.com` },
    ],
  });
  check("bulk_import_customers → a result per row", r.ok && JSON.stringify(r.data).includes(`${run}-b2@e2e.example.com`), r.text);

  console.log("=== E9 · signals ===");
  if (process.env.CN_TEST_EDGE === "1") {
    let s = await call(client, "clocknext_list_signals", {});
    check("list_signals → { signals, nextCursor }", s.ok && Array.isArray(s.data.signals), s.text);
    s = await call(client, "clocknext_query_signals", { groupBy: ["customer"], fields: ["signals", { customerCost: "MAX" }] });
    check("query_signals → { groups, nextCursor }", s.ok && Array.isArray(s.data.groups), s.text);
    s = await call(client, "clocknext_query_signals", { groupBy: ["foo"] });
    check("query_signals with an unknown term → refused", !s.ok, s.text);
    // Both change nothing: an unknown customer and an unknown job are 404s (SE-704).
    s = await call(client, "clocknext_retry_pending_signals", { externalId: `${run}-nobody` });
    check("retry_pending_signals for an unknown customer → 404", !s.ok && s.text.includes("(404)"), s.text);
    s = await call(client, "clocknext_get_signal_retry_job", { jobId: "job_00000000000000000000000000000000" });
    check("get_signal_retry_job for an unknown job → 404", !s.ok && s.text.includes("(404)"), s.text);
  } else {
    console.log("  [SKIP] signals: set CN_TEST_EDGE=1 when the server has an edge");
  }

  console.log("=== E10 · invoices (SE-709) ===");
  let q = await call(client, "clocknext_query_invoices", { groupBy: ["status"] });
  check("query_invoices → { groups, nextCursor }", q.ok && Array.isArray(q.data.groups) && "nextCursor" in q.data, q.text);
  q = await call(client, "clocknext_query_invoices", { groupBy: ["customer", "time.month"], fields: ["invoices", { amount: "AVG" }], filters: { status: "paid", from: "2020-01-01", to: "2099-12-31" } });
  check("query_invoices with every key → groups", q.ok && Array.isArray(q.data.groups), q.text);
  q = await call(client, "clocknext_query_invoices", { groupBy: ["customer"], filters: { externalId: `${run}-nobody` } });
  check("query_invoices for an unknown externalId → no groups", q.ok && q.data.groups.length === 0 && q.data.nextCursor === null, q.text);
  q = await call(client, "clocknext_query_invoices", { groupBy: ["foo"] });
  check("query_invoices with an unknown term → refused", !q.ok, q.text);
  q = await call(client, "clocknext_query_invoices", { groupBy: ["status"], cursor: "nope" });
  check("query_invoices with a wrong cursor → 400", !q.ok && q.text.includes("(400)"), q.text);

  console.log("=== E7 · errors ===");
  r = await call(client, "clocknext_get_credit", { id: "no-such-credit" });
  check("get_credit with a wrong id → NotFoundError (404)", !r.ok && /NotFoundError \(404\)/.test(r.text), r.text);
  await client.close();

  const wrongKey = await connect("cnk_wrong_key_for_e2e");
  r = await call(wrongKey, "clocknext_whoami");
  check("a wrong key → AuthError (401)", !r.ok && /AuthError \(401\)/.test(r.text), r.text);
  await wrongKey.close();

  console.log("=== E8 · lock refusals ===");
  if (!dbUrl || !orgId) {
    console.log("  [SKIP] set CN_TEST_DB_URL (a throwaway database) to run these");
  } else {
    const locked = await connect(apiKey);
    try {
      psql(`UPDATE "OrgFeatureAccess" SET "lockedFeatures" = ARRAY['COMPOSITES']::"PlatformFeature"[] WHERE "organizationId" = '${orgId}'`);
      r = await call(locked, "clocknext_list_composites");
      check("a locked feature → FeatureLockedError (403) naming COMPOSITES", !r.ok && /FeatureLockedError \(403\)/.test(r.text) && /COMPOSITES/.test(r.text), r.text);
      r = await call(locked, "clocknext_list_credits");
      check("…another feature still works", r.ok, r.text);
    } finally {
      psql(`UPDATE "OrgFeatureAccess" SET "lockedFeatures" = ARRAY[]::"PlatformFeature"[] WHERE "organizationId" = '${orgId}'`);
    }
    try {
      psql(`INSERT INTO "PlatformAccount" ("organizationId", "updatedAt", "frozenAt") VALUES ('${orgId}', now(), now())`);
      r = await call(locked, "clocknext_list_plans");
      check("a locked workspace → WorkspaceLockedError (403)", !r.ok && /WorkspaceLockedError \(403\)/.test(r.text), r.text);
    } finally {
      psql(`DELETE FROM "PlatformAccount" WHERE "organizationId" = '${orgId}'`);
    }
    r = await call(locked, "clocknext_list_plans");
    check("…unlocked again → works", r.ok, r.text);
    await locked.close();
  }

  const notCalled = EXPECTED_TOOLS.filter(
    (t) => !called.has(t) && !(process.env.CN_TEST_EDGE !== "1" && EDGE_ONLY_TOOLS.includes(t)),
  );
  check("every tool was called", notCalled.length === 0, notCalled.join(", "));

  console.log(`\nCreated with prefix ${P} (nothing deleted).`);
  console.log(`${checks - failures}/${checks} checks passed, ${failures} failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
