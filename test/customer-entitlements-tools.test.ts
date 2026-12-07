/**
 * BEHAVIOUR SPEC — customer entitlements on the Public API v1 (SE-622, 2026-12-04; SE-625, 2026-12-07: no remove,
 * ACTIVE at once, `private: true` needs `customer`).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * A PRIVATE entitlement (credit, outcome, unit or composite) is made for one customer only and never goes on a plan.
 * Giving it to a customer adds one line to that customer's running subscription: ADVANCE (quantity × price at the start
 * of each cycle; the line runs at once with 0, the first invoice is raised at once, and paying it adds the quantity) or
 * ARREAR (metered, billed at cycle end). The customer keeps it: there is no remove.
 *
 *   POST /api/v1/{credits|outcomes|units|composites}                 takes `private?` and `customer?`
 *        → 201 { created, <item>, purchase?, invoice? } (purchase / invoice only with `customer`)
 *   POST /api/v1/{kind}/:id/customer        { customerId | externalId, billingMode, quantity?, rollover? }
 *        → 201 { entitlement, purchase, invoice }   (invoice null when metered)
 *
 * Rules:
 *   C1 4 tools: clocknext_add_customer_to_{credit,outcome,unit,composite}. There is no
 *      clocknext_remove_customer_from_* tool.
 *   C2 add POSTs to <base>/:id/customer; the id goes in the path, never in the body; the body is the fields sent.
 *      It returns entitlement, purchase and invoice.
 *   C3 The customer can be named by externalId alone.
 *   C4 Refused before any request: no customerId and no externalId; ADVANCE without quantity; ARREAR with quantity;
 *      ARREAR with rollover. The schema refuses quantity 0 or 1.5 and an unknown billingMode.
 *   C5 add is not marked destructive.
 *   C6 A refusal (409) is an error result with the status and the API's message.
 *   C7 create_credit / _outcome / _unit / _composite take `private` and `customer` and send them in the POST body; a
 *      create with `customer` returns purchase and invoice next to the item; `customer` without `private: true`, and
 *      `private: true` without `customer`, are error results and nothing is sent. The update tools take neither (`private` can't change after the create).
 *   C8 The texts tell the agent: an ADVANCE add raises a real invoice and is asked alone (⛔); the line is ACTIVE at once
 *      and paying the invoice adds the quantity; `customer` needs `private: true` and `private: true` needs `customer`;
 *      ADVANCE needs quantity.
 *   C9 The skill's entitlements.md explains private entitlements, names the add tools, and names no remove tool.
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
  entitlement: { entitlementId: "ent_1", type, customerId: "cus_1", billingMode: "ADVANCE", quantity: 500, rollover: true, status: "ACTIVE" },
  purchase: { id: "pur_1", purchaseNumber: "PUR-0042", kind: "CUSTOMER_ENTITLEMENT", status: "COMPLETED" },
  invoice: { id: "inv_1", invoiceNumber: "INV-0101", status: "OPEN", subtotal: 10, taxAmount: 0, amount: 10 },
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
    check(`clocknext_remove_customer_from_${kind} is not registered`, !tools.has(`clocknext_remove_customer_from_${kind}`));
  }
  if (KINDS.some(({ kind }) => !tools.has(`clocknext_add_customer_to_${kind}`))) {
    console.log(`\n${failures} FAILED (tools missing — later checks skipped)`);
    process.exit(1);
  }

  for (const { kind, plural, type } of KINDS) {
    const add = `clocknext_add_customer_to_${kind}`;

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

    console.log(`C5 annotations (${kind})`);
    check(`${kind}: add is not marked destructive`, tool(add).config.annotations?.destructiveHint !== true, JSON.stringify(tool(add).config.annotations));

    console.log(`C6 refusal (${kind})`);
    reply = envelope(409, {}, "Acme already holds \"Acme chat\". A private entitlement has one customer.", false, "ENTITLEMENT_HAS_CUSTOMER");
    const refusedAdd = await call(add, { id: "ent_1", customerId: "cus_2", billingMode: "ARREAR" });
    check(`${kind}: a 409 is an error result with the status and message`, isError(refusedAdd) && /409/.test(text(refusedAdd)) && text(refusedAdd).includes("already holds"), text(refusedAdd));

    console.log(`C7 create with private + customer (${kind})`);
    const create = `clocknext_create_${kind}`;
    reply = envelope(201, {
      created: true,
      [kind]: { id: "ent_9", private: true, customer: { customerId: "cus_1", billingMode: "ADVANCE", quantity: 10, rollover: false, status: "ACTIVE" } },
      ...addAnswer(type),
    });
    const customer = { customerId: "cus_1", billingMode: "ADVANCE", quantity: 10 };
    const made = await call(create, { ...CREATE_ARGS[kind], private: true, customer });
    const body = (made.request?.body ?? {}) as Record<string, unknown>;
    check(`${kind}: create POSTs /api/v1/${plural}`, made.request?.method === "POST" && made.request.url === `${BASE}/api/v1/${plural}`, JSON.stringify(made.request));
    check(`${kind}: create body has private: true`, body.private === true, JSON.stringify(body));
    check(`${kind}: create body has the customer as sent`, JSON.stringify(body.customer) === JSON.stringify(customer), JSON.stringify(body));
    check(`${kind}: create with customer returns purchase and invoice next to the ${kind}`, ["\"ent_9\"", "\"PUR-0042\"", "\"INV-0101\""].every((s) => text(made).includes(s)), text(made));

    const privOnly = await call(create, { ...CREATE_ARGS[kind], private: true });
    check(`${kind}: private: true without customer → error, nothing sent`, ("parseError" in privOnly || isError(privOnly)) && privOnly.writes.length === 0, JSON.stringify(privOnly));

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
    check(`${kind}: add says the line is ACTIVE at once and paying adds the quantity`, /ACTIVE at once/.test(addText) && /paying[^\n]*adds/i.test(addText), addText);
    check(`${kind}: add names no remove tool`, !/remove_customer/.test(addText), addText);
    const createText = allText(create);
    check(`${kind}: create says customer needs private: true`, /private: ?true/.test(createText) && /customer/.test(createText), createText);
    check(`${kind}: create says private: true needs customer`, /`private: true` needs `customer`/.test(createText), createText);
    check(`${kind}: create says ADVANCE needs quantity`, /ADVANCE[^\n]*quantity|quantity[^\n]*ADVANCE/.test(createText), createText);
    // The archive rule (2026-12-07): archiving a held private one ends the customer's line; they keep it.
    const archiveText = allText(`clocknext_archive_${kind}`);
    check(`${kind}: archive says a held private one's line ends and the customer keeps it`, /private/i.test(archiveText) && /line ends/i.test(archiveText) && /keeps it/i.test(archiveText) && /ARCHIVED/.test(archiveText), archiveText);
    const unarchiveText = allText(`clocknext_unarchive_${kind}`);
    check(`${kind}: unarchive says a private one's line opens again`, /private/i.test(unarchiveText) && /opens again/i.test(unarchiveText), unarchiveText);
  }

  console.log("C9 skill");
  const skill = readFileSync("skills/clocknext-onboarding/references/entitlements.md", "utf8");
  check("entitlements.md explains private entitlements", /private/i.test(skill) && /one customer/i.test(skill), "");
  check("entitlements.md names the add tools", /clocknext_add_customer_to_/.test(skill), "");
  check("entitlements.md names no remove tool", !/clocknext_remove_customer_from_/.test(skill), "");
  check("entitlements.md says the customer keeps it with no plan", /no plan/i.test(skill) && /keeps/i.test(skill), "");
  check("entitlements.md says archiving ends the line and the customer keeps it (ARCHIVED)", /archiv[^\n]*line ends/i.test(skill) && /ARCHIVED/.test(skill), "");

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
