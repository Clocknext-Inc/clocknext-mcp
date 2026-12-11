/**
 * BEHAVIOUR SPEC — One-time plan lines and slab/volume units billed in arrear (SE-694, 2026-12-11).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * Public API v1:
 *   - A plan line takes `term`: RECURRING (default) or ONE_TIME. ONE_TIME only on an ADVANCE credit, outcome, unit or
 *     composite line of a paid plan, with no rollover. A ONE_TIME line is billed and granted once, on the first invoice.
 *   - A plan answers `recurringCost` (each renewal: `cost` less the ONE_TIME lines). `cost` is the first invoice.
 *   - A Recurring ADVANCE unit line may roll over now.
 *   - A SLAB or VOLUME unit is billed in arrear only: an ADVANCE line, an ADVANCE customer entitlement or a package with
 *     one is refused (400).
 *   - A customer entitlement add takes `term` too (ADVANCE only).
 *
 * Rules:
 *   T1 create_plan / update_plan: a line takes term RECURRING or ONE_TIME (schema), refuses any other value, and sends
 *      `term` in the POST / PATCH body as given.
 *   T2 The plan texts say: ONE_TIME is billed once on the first invoice, has no rollover, only on ADVANCE
 *      credit/outcome/unit/composite lines; `recurringCost` is each renewal; a UNIT line may roll over; slab and volume
 *      units are billed in arrear.
 *   T3 add_customer_to_*: `term` is in the schema and in the body. Refused before any request: ARREAR with
 *      term ONE_TIME; ONE_TIME with rollover true. create_* with `customer` sends `customer.term`.
 *   T4 The add texts say ONE_TIME bills once, and a slab or volume unit can't be added ADVANCE.
 *   T5 The skill's plans.md explains ONE_TIME, recurringCost, and that slab and volume units are billed in arrear.
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`, and reads back the requests.
 *
 *   npx tsx test/plan-line-term.test.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerCatalogueTools } from "../src/tools/catalogue";
import { registerCompositeTools } from "../src/tools/composites";
import { registerCustomerEntitlementTools } from "../src/tools/customer-entitlements";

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
const envelope = (status: number, result: unknown) => ({
  statusCode: status,
  statusDetail: { status: "SUCCESS", message: "ok" },
  result,
});
let reply: unknown = envelope(201, {});
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  sent.push({ method, url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
  return new Response(JSON.stringify(reply), { status: 201, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const BASE = "http://localhost:0";
const cnk = new ClocknextApi({ apiKey: "cnk_test", baseUrl: BASE });
registerCatalogueTools(fakeServer as never, cnk);
registerCompositeTools(fakeServer as never, cnk);
registerCustomerEntitlementTools(fakeServer as never, cnk);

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
  if (!parsed.success) return { parseError: parsed.error.issues.map((i) => i.message).join("; "), writes: [] as Sent[] };
  sent.length = 0;
  const result = await tool(name).handler(parsed.data);
  const writes = sent.filter((s) => s.method !== "GET");
  return { result, request: writes[writes.length - 1], writes };
}
const isError = (r: Awaited<ReturnType<typeof call>>) => "result" in r && r.result?.isError === true;
/** A tool's description plus every field's description, nested ones included. */
const allText = (name: string) => {
  const out: string[] = [tool(name).config.description ?? ""];
  const walk = (s: unknown): void => {
    if (!s || typeof s !== "object") return;
    const t = s as z.ZodTypeAny & { _def?: Record<string, unknown> };
    if (typeof t.description === "string") out.push(t.description);
    const def = t._def ?? {};
    for (const key of ["innerType", "type", "schema"]) walk(def[key]);
    const shape = typeof def.shape === "function" ? (def.shape as () => Record<string, unknown>)() : undefined;
    if (shape) Object.values(shape).forEach(walk);
  };
  Object.values(tool(name).config.inputSchema ?? {}).forEach(walk);
  return out.join("\n");
};

const line = (extra: Record<string, unknown> = {}) => ({ type: "CREDIT", billingMode: "ADVANCE", creditId: "cr_1", quantity: 100, ...extra });

async function main(): Promise<void> {
  console.log("T1 plan line term");
  for (const name of ["clocknext_create_plan", "clocknext_update_plan"]) {
    const base = name === "clocknext_create_plan" ? { name: "Pro", billingCycle: "MONTHLY" } : { id: "pl_1" };
    check(`${name}: term ONE_TIME parses`, parses(name, { ...base, entitlements: [line({ term: "ONE_TIME" })] }));
    check(`${name}: term RECURRING parses`, parses(name, { ...base, entitlements: [line({ term: "RECURRING" })] }));
    check(`${name}: term WEEKLY is refused`, !parses(name, { ...base, entitlements: [line({ term: "WEEKLY" })] }));
    reply = envelope(201, { created: true, updated: true, plan: { id: "pl_1" } });
    const r = await call(name, { ...base, entitlements: [line({ term: "ONE_TIME" }), line({ creditId: "cr_2" })] });
    const body = (r.request?.body ?? {}) as { entitlements?: Record<string, unknown>[] };
    check(`${name}: term is sent as given`, body.entitlements?.[0]?.term === "ONE_TIME", JSON.stringify(r));
    check(`${name}: a line without term sends no term`, body.entitlements?.[1] !== undefined && !("term" in body.entitlements[1]), JSON.stringify(body));
  }

  console.log("T2 plan texts");
  for (const name of ["clocknext_create_plan", "clocknext_update_plan", "clocknext_get_plan"]) {
    const t = allText(name);
    check(`${name}: names ONE_TIME`, t.includes("ONE_TIME"), t.slice(0, 200));
    check(`${name}: names recurringCost`, t.includes("recurringCost"), "");
  }
  const createText = allText("clocknext_create_plan");
  check("create_plan: ONE_TIME is billed once, on the first invoice", /once, on the first invoice/i.test(createText));
  check("create_plan: ONE_TIME has no rollover", /ONE_TIME[^.]*no rollover|rollover[^.]*not[^.]*ONE_TIME|ONE_TIME line[^.]*refused/i.test(createText), "");
  check("create_plan: no text says rollover on a UNIT line is refused", !/`true` on a UNIT/.test(createText), "");
  check("create_plan: slab and volume units are billed in arrear", createText.includes("Slab and volume units are billed in arrear"), "");

  console.log("T3 customer add term");
  for (const kind of ["credit", "outcome", "unit", "composite"]) {
    const add = `clocknext_add_customer_to_${kind}`;
    check(`${add}: term ONE_TIME parses`, parses(add, { id: "e_1", customerId: "c_1", billingMode: "ADVANCE", quantity: 5, term: "ONE_TIME" }));
    check(`${add}: term WEEKLY is refused`, !parses(add, { id: "e_1", customerId: "c_1", billingMode: "ADVANCE", quantity: 5, term: "WEEKLY" }));
    reply = envelope(201, { entitlement: {}, purchase: {}, invoice: null });
    const ok = await call(add, { id: "e_1", customerId: "c_1", billingMode: "ADVANCE", quantity: 5, term: "ONE_TIME" });
    check(`${add}: term is in the body`, (ok.request?.body as Record<string, unknown> | undefined)?.term === "ONE_TIME", JSON.stringify(ok));
    const metered = await call(add, { id: "e_1", customerId: "c_1", billingMode: "ARREAR", term: "ONE_TIME" });
    check(`${add}: ARREAR + ONE_TIME → error, nothing sent`, isError(metered) && metered.writes.length === 0, JSON.stringify(metered));
    const roll = await call(add, { id: "e_1", customerId: "c_1", billingMode: "ADVANCE", quantity: 5, term: "ONE_TIME", rollover: true });
    check(`${add}: ONE_TIME + rollover → error, nothing sent`, isError(roll) && roll.writes.length === 0, JSON.stringify(roll));
  }
  reply = envelope(201, { created: true, unit: { id: "u_1" }, purchase: {}, invoice: null });
  const made = await call("clocknext_create_unit", {
    name: "Seats", agentKey: "seats", pricingType: "FLAT", flatPrice: 1, private: true,
    customer: { customerId: "c_1", billingMode: "ADVANCE", quantity: 5, term: "ONE_TIME" },
  });
  const customer = ((made.request?.body ?? {}) as { customer?: Record<string, unknown> }).customer;
  check("create_unit: customer.term is sent", customer?.term === "ONE_TIME", JSON.stringify(made));

  console.log("T4 customer add texts");
  for (const kind of ["credit", "outcome", "unit", "composite"]) {
    const t = allText(`clocknext_add_customer_to_${kind}`);
    check(`add_customer_to_${kind}: names ONE_TIME`, t.includes("ONE_TIME"), "");
  }
  check("add_customer_to_unit: a slab or volume unit can't be ADVANCE", allText("clocknext_add_customer_to_unit").includes("Slab and volume units are billed in arrear"), "");

  console.log("T5 skill");
  const plans = readFileSync(new URL("../skills/clocknext-onboarding/references/plans.md", import.meta.url), "utf8");
  check("plans.md names ONE_TIME", plans.includes("ONE_TIME"));
  check("plans.md names recurringCost", plans.includes("recurringCost"));
  check("plans.md: slab and volume units are billed in arrear", plans.includes("Slab and volume units are billed in arrear"));

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
