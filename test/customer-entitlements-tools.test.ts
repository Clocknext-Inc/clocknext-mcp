/**
 * BEHAVIOUR SPEC — customer entitlements on the Public API v1 (SE-622, 2026-12-04).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * A PRIVATE entitlement (credit, outcome, unit or composite) is made for one customer only and never goes on a plan.
 * Giving it to a customer adds one line to that customer's running subscription: ADVANCE (quantity × price at the start
 * of each cycle; the first invoice is raised at once) or ARREAR (metered, billed at cycle end). Removing it ends it at
 * once: metered usage so far is still billed, an advance line's unused balance is written off (no refund), and a
 * still-unpaid advance add has its invoice voided.
 *
 *   POST /api/v1/{credits|outcomes|units|composites}                 takes `private?` and `customer?`
 *        → 201 { created, <item>, purchase?, invoice? } (purchase / invoice only with `customer`)
 *   POST /api/v1/{kind}/:id/customer        { customerId | externalId, billingMode, quantity?, rollover? }
 *        → 201 { entitlement, purchase, invoice }   (invoice null when metered)
 *   POST /api/v1/{kind}/:id/customer/remove  (no body) → 200 { entitlement, subscription }
 *
 * Rules:
 *   C1 8 tools: clocknext_add_customer_to_{credit,outcome,unit,composite} and
 *      clocknext_remove_customer_from_{credit,outcome,unit,composite}.
 *   C2 add POSTs to <base>/:id/customer; the id goes in the path, never in the body; the body is the fields sent.
 *      It returns entitlement, purchase and invoice.
 *   C3 The customer can be named by externalId alone.
 *   C4 Refused before any request: no customerId and no externalId; ADVANCE without quantity; ARREAR with quantity;
 *      ARREAR with rollover. The schema refuses quantity 0 or 1.5 and an unknown billingMode.
 *   C5 remove POSTs to <base>/:id/customer/remove with no body and returns entitlement and subscription. remove is
 *      marked destructive; add is not.
 *   C6 A refusal (409) is an error result with the status and the API's message.
 *   C7 create_credit / _outcome / _unit / _composite take `private` and `customer` and send them in the POST body; a
 *      create with `customer` returns purchase and invoice next to the item; `customer` without `private: true` is an
 *      error result and nothing is sent. The update tools take neither (`private` can't change after the create).
 *   C8 The texts tell the agent: an ADVANCE add raises a real invoice and is asked alone (⛔); remove ends the line at
 *      once, writes off an advance line's unused balance with no refund; `customer` needs `private: true`; ADVANCE
 *      needs quantity.
 *   C9 The skill's entitlements.md explains private entitlements and names the add / remove tools.
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`, and reads back the requests.
 *
 *   npx tsx test/customer-entitlements-tools.test.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerCatalogueTools } from "../src/tools/catalogue";
import { registerCompositeTools } from "../src/tools/composites";
import { registerCustomerEntitlementTools } from "../src/tools/customer-entitlements";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type Tool = {
  config: { description?: string; inputSchema?: z.ZodRawShape; annotations?: Record<string, boolean> };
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
const MODELS = [
  { modelId: "gpt-5.4", modelName: "GPT-5.4", isActive: true, inputPrice: 2.5, outputPrice: 15, cachePrice: 0.25, cacheWritePrice: null },
];
const envelope = (status: number, result: unknown, message = "ok", ok = true, code?: string) => ({
  status,
  json: { statusCode: status, statusDetail: { status: ok ? "SUCCESS" : "ERROR", message, ...(code ? { code } : {}) }, result },
});

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  const url = String(input);
  sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  const r = method === "GET" && url.includes("/api/v1/models") ? envelope(200, { models: MODELS }) : reply;
  return new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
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
const text = (r: Awaited<ReturnType<typeof call>>) => ("result" in r && r.result ? r.result.content[0]?.text ?? "" : "");
const isError = (r: Awaited<ReturnType<typeof call>>) => "result" in r && r.result?.isError === true;
/** A tool's description plus every field's description (nested objects included). */
const allText = (name: string) =>
  [tool(name).config.description ?? "", JSON.stringify(Object.fromEntries(Object.entries(tool(name).config.inputSchema ?? {}).map(([k, s]) => [k, (s as z.ZodTypeAny).description ?? ""]))), JSON.stringify(tool(name).config.inputSchema?.customer ?? {})].join("\n");

const KINDS = [
  { kind: "credit", plural: "credits", type: "CREDIT" },
  { kind: "outcome", plural: "outcomes", type: "OUTCOME" },
  { kind: "unit", plural: "units", type: "UNIT" },
  { kind: "composite", plural: "composites", type: "COMPOSITE" },
] as const;

const addAnswer = (type: string) => ({
  entitlement: { entitlementId: "ent_1", type, customerId: "cus_1", billingMode: "ADVANCE", quantity: 500, rollover: true, status: "PENDING" },
  purchase: { id: "pur_1", purchaseNumber: "PUR-0042", kind: "CUSTOMER_ENTITLEMENT", status: "PENDING" },
  invoice: { id: "inv_1", invoiceNumber: "INV-0101", status: "OPEN", subtotal: 10, taxAmount: 0, amount: 10 },
});
const removeAnswer = (type: string) => ({
  entitlement: { entitlementId: "ent_1", type, customerId: "cus_1", billingMode: "ARREAR", quantity: null, rollover: false, status: "REMOVED" },
  subscription: { id: "sub_1", status: "ACTIVE", purchaseId: "pur_0" },
});

const mixer = [{ model: "gpt-5.4", avgTokens: 1000, inputPct: 80, outputPct: 20 }];
const CREATE_ARGS: Record<string, Record<string, unknown>> = {
  credit: { name: "Acme chat", agentKey: "acme.chat", models: mixer, marginPercent: 50 },
  outcome: { name: "Acme report", agentKey: "acme.report", marginPercent: 50, steps: [{ name: "Draft", agentKey: "acme.report.draft", models: mixer }] },
  unit: { name: "Acme export", agentKey: "acme.export", pricingType: "FLAT", flatPrice: 0.5 },
  composite: { name: "Acme call", refId: "acme_call", price: 2, creditIds: ["cr_1"] },
};

async function main(): Promise<void> {
  console.log("C1 tools");
  for (const { kind } of KINDS) {
    check(`clocknext_add_customer_to_${kind} is registered`, tools.has(`clocknext_add_customer_to_${kind}`));
    check(`clocknext_remove_customer_from_${kind} is registered`, tools.has(`clocknext_remove_customer_from_${kind}`));
  }
  if (KINDS.some(({ kind }) => !tools.has(`clocknext_add_customer_to_${kind}`) || !tools.has(`clocknext_remove_customer_from_${kind}`))) {
    console.log(`\n${failures} FAILED (tools missing — later checks skipped)`);
    process.exit(1);
  }

  for (const { kind, plural, type } of KINDS) {
    const add = `clocknext_add_customer_to_${kind}`;
    const remove = `clocknext_remove_customer_from_${kind}`;

    console.log(`C2 add (${kind})`);
    reply = envelope(201, addAnswer(type));
    const added = await call(add, { id: "ent_1", customerId: "cus_1", billingMode: "ADVANCE", quantity: 500, rollover: true });
    check(`${kind}: add sends POST /api/v1/${plural}/ent_1/customer`, added.request?.method === "POST" && added.request.url === `${BASE}/api/v1/${plural}/ent_1/customer`, JSON.stringify(added.request));
    check(
      `${kind}: add body is the fields sent, no id`,
      JSON.stringify(added.request?.body) === JSON.stringify({ customerId: "cus_1", billingMode: "ADVANCE", quantity: 500, rollover: true }),
      JSON.stringify(added.request?.body),
    );
    check(`${kind}: add returns entitlement, purchase and invoice`, ["\"entitlement\"", "\"PUR-0042\"", "\"INV-0101\""].every((s) => text(added).includes(s)), text(added));

    console.log(`C3 externalId (${kind})`);
    reply = envelope(201, { ...addAnswer(type), invoice: null });
    const byExternal = await call(add, { id: "ent_1", externalId: "acme-42", billingMode: "ARREAR" });
    check(`${kind}: add by externalId sends only externalId + billingMode`, JSON.stringify(byExternal.request?.body) === JSON.stringify({ externalId: "acme-42", billingMode: "ARREAR" }), JSON.stringify(byExternal.request?.body));

    console.log(`C4 refused before a request (${kind})`);
    for (const [label, args] of [
      ["no customer named", { id: "ent_1", billingMode: "ARREAR" }],
      ["ADVANCE without quantity", { id: "ent_1", customerId: "cus_1", billingMode: "ADVANCE" }],
      ["ARREAR with quantity", { id: "ent_1", customerId: "cus_1", billingMode: "ARREAR", quantity: 5 }],
      ["ARREAR with rollover", { id: "ent_1", customerId: "cus_1", billingMode: "ARREAR", rollover: false }],
    ] as const) {
      const r = await call(add, args as Record<string, unknown>);
      check(`${kind}: ${label} → error, nothing sent`, ("parseError" in r || isError(r)) && r.writes.length === 0, JSON.stringify(r));
    }
    check(`${kind}: schema refuses quantity 0`, !parses(add, { id: "ent_1", customerId: "cus_1", billingMode: "ADVANCE", quantity: 0 }));
    check(`${kind}: schema refuses quantity 1.5`, !parses(add, { id: "ent_1", customerId: "cus_1", billingMode: "ADVANCE", quantity: 1.5 }));
    check(`${kind}: schema refuses billingMode OTHER`, !parses(add, { id: "ent_1", customerId: "cus_1", billingMode: "OTHER" }));

    console.log(`C5 remove (${kind})`);
    reply = envelope(200, removeAnswer(type));
    const removed = await call(remove, { id: "ent_1" });
    check(`${kind}: remove sends POST /api/v1/${plural}/ent_1/customer/remove`, removed.request?.method === "POST" && removed.request.url === `${BASE}/api/v1/${plural}/ent_1/customer/remove`, JSON.stringify(removed.request));
    check(`${kind}: remove sends no body`, removed.request?.body === undefined, JSON.stringify(removed.request?.body));
    check(`${kind}: remove returns entitlement and subscription`, text(removed).includes("\"REMOVED\"") && text(removed).includes("\"subscription\""), text(removed));
    check(`${kind}: remove is marked destructive`, tool(remove).config.annotations?.destructiveHint === true, JSON.stringify(tool(remove).config.annotations));
    check(`${kind}: add is not marked destructive`, tool(add).config.annotations?.destructiveHint !== true, JSON.stringify(tool(add).config.annotations));

    console.log(`C6 refusal (${kind})`);
    reply = envelope(409, {}, "Acme already holds \"Acme chat\". Remove Acme first.", false, "ENTITLEMENT_HAS_CUSTOMER");
    const refusedAdd = await call(add, { id: "ent_1", customerId: "cus_2", billingMode: "ARREAR" });
    check(`${kind}: a 409 is an error result with the status and message`, isError(refusedAdd) && /409/.test(text(refusedAdd)) && text(refusedAdd).includes("already holds"), text(refusedAdd));

    console.log(`C7 create with private + customer (${kind})`);
    const create = `clocknext_create_${kind}`;
    reply = envelope(201, {
      created: true,
      [kind]: { id: "ent_9", private: true, customer: { customerId: "cus_1", billingMode: "ADVANCE", quantity: 10, rollover: false, status: "PENDING" } },
      ...addAnswer(type),
    });
    const customer = { customerId: "cus_1", billingMode: "ADVANCE", quantity: 10 };
    const made = await call(create, { ...CREATE_ARGS[kind], private: true, customer });
    const body = (made.request?.body ?? {}) as Record<string, unknown>;
    check(`${kind}: create POSTs /api/v1/${plural}`, made.request?.method === "POST" && made.request.url === `${BASE}/api/v1/${plural}`, JSON.stringify(made.request));
    check(`${kind}: create body has private: true`, body.private === true, JSON.stringify(body));
    check(`${kind}: create body has the customer as sent`, JSON.stringify(body.customer) === JSON.stringify(customer), JSON.stringify(body));
    check(`${kind}: create with customer returns purchase and invoice next to the ${kind}`, ["\"ent_9\"", "\"PUR-0042\"", "\"INV-0101\""].every((s) => text(made).includes(s)), text(made));

    reply = envelope(201, { created: true, [kind]: { id: "ent_8", private: true, customer: null } });
    const privOnly = await call(create, { ...CREATE_ARGS[kind], private: true });
    const privBody = (privOnly.request?.body ?? {}) as Record<string, unknown>;
    check(`${kind}: private alone is sent, no customer key`, privBody.private === true && !("customer" in privBody), JSON.stringify(privBody));

    const noPriv = await call(create, { ...CREATE_ARGS[kind], customer });
    check(`${kind}: customer without private:true → error, nothing sent`, ("parseError" in noPriv || isError(noPriv)) && noPriv.writes.length === 0, JSON.stringify(noPriv));
    const badLine = await call(create, { ...CREATE_ARGS[kind], private: true, customer: { customerId: "cus_1", billingMode: "ADVANCE" } });
    check(`${kind}: create with an ADVANCE customer and no quantity → error, nothing sent`, ("parseError" in badLine || isError(badLine)) && badLine.writes.length === 0, JSON.stringify(badLine));

    const updateShape = tool(`clocknext_update_${kind}`).config.inputSchema ?? {};
    check(`${kind}: update takes no private / customer`, !("private" in updateShape) && !("customer" in updateShape), Object.keys(updateShape).join(", "));

    console.log(`C8 texts (${kind})`);
    const addText = allText(add);
    check(`${kind}: add says ADVANCE raises a real invoice`, /real/i.test(addText) && /invoice/i.test(addText), addText);
    check(`${kind}: add says the question is asked alone (⛔)`, addText.includes("⛔") && /alone/i.test(addText), addText);
    check(`${kind}: add says ADVANCE needs quantity`, /ADVANCE[^\n]*quantity|quantity[^\n]*ADVANCE/.test(addText), addText);
    const removeText = allText(remove);
    check(`${kind}: remove says it ends at once`, /at once/i.test(removeText), removeText);
    check(`${kind}: remove says unused advance balance is written off, no refund`, /written off/i.test(removeText) && /no refund/i.test(removeText), removeText);
    const createText = allText(create);
    check(`${kind}: create says customer needs private: true`, /private: ?true/.test(createText) && /customer/.test(createText), createText);
    check(`${kind}: create says ADVANCE needs quantity`, /ADVANCE[^\n]*quantity|quantity[^\n]*ADVANCE/.test(createText), createText);
  }

  console.log("C9 skill");
  const skill = readFileSync("skills/clocknext-onboarding/references/entitlements.md", "utf8");
  check("entitlements.md explains private entitlements", /private/i.test(skill) && /one customer/i.test(skill), "");
  check("entitlements.md names the add and remove tools", /clocknext_add_customer_to_/.test(skill) && /clocknext_remove_customer_from_/.test(skill), "");

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
