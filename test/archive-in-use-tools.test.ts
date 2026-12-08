/**
 * BEHAVIOUR SPEC — SE-680 (product owner, 2026-12-08): an archive of a non-private credit, outcome, unit or composite
 * that an ACTIVE plan, package or composite includes is refused, and so is an unarchive of a plan, package or
 * composite that includes an archived credit, outcome, unit or composite.
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * The server answers both with 409:
 *   archive    statusDetail.code "ENTITLEMENT_IN_USE",            result.usedBy               [{ type, id, name }]
 *   unarchive  statusDetail.code "INCLUDES_ARCHIVED_ENTITLEMENT", result.archivedEntitlements [{ type, id, name }]
 *
 * Rules:
 *   M1 clocknext_archive_{credit,outcome,unit,composite}: the 409 is an error result with the status, the API's
 *      message, the code, and EVERY item of usedBy (type, name and id) — the message names only 3. Sent once.
 *   M2 clocknext_unarchive_{plan,composite}: the 409 is an error result with the code and every archived entitlement
 *      (type, name and id). Sent once.
 *   M3 Another error keeps its old text: no code and no list is added.
 *   M4 The archive tool texts of the 4 entitlements say an active plan, package or composite (a composite: plan or
 *      package) that includes it blocks the archive, name ENTITLEMENT_IN_USE, and no longer say plans keep it.
 *      The unarchive texts of plan and composite name INCLUDES_ARCHIVED_ENTITLEMENT.
 *   M5 The skill's plans.md, composite.md and entitlements.md name both codes.
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`, and reads back the requests.
 *
 *   npx tsx test/archive-in-use-tools.test.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerCatalogueTools } from "../src/tools/catalogue";
import { registerCompositeTools } from "../src/tools/composites";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
type Tool = { config: { description?: string; inputSchema?: z.ZodRawShape }; handler: Handler };

const tools = new Map<string, Tool>();
const fakeServer = {
  registerTool(name: string, config: Tool["config"], handler: Handler) {
    tools.set(name, { config, handler });
  },
};

const sent: { method: string; url: string }[] = [];
let reply: { status: number; json: unknown } = { status: 200, json: {} };
const refusal = (status: number, message: string, code: string | undefined, result: unknown) => ({
  status,
  json: { statusCode: status, statusDetail: { status: "ERROR", message, ...(code ? { code } : {}) }, result },
});

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  sent.push({ method: init?.method ?? "GET", url: String(input) });
  return new Response(JSON.stringify(reply.json), { status: reply.status, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const cnk = new ClocknextApi({ apiKey: "cnk_test", baseUrl: "http://localhost:0" });
registerCatalogueTools(fakeServer as never, cnk);
registerCompositeTools(fakeServer as never, cnk);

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
async function call(name: string, args: Record<string, unknown>) {
  sent.length = 0;
  const r = await tool(name).handler(args);
  return { text: r.content[0]?.text ?? "", isError: r.isError === true, requests: sent.length };
}

const USED_BY = [
  { type: "plan", id: "pl_1", name: "Alpha Plan" },
  { type: "plan", id: "pl_2", name: "Beta Plan" },
  { type: "package", id: "pk_1", name: "Boost Pack" },
  { type: "composite", id: "pm_1", name: "AI Bundle" },
];
const ARCHIVED = [
  { type: "credit", id: "cr_1", name: "GPT Tokens" },
  { type: "unit", id: "un_1", name: "Seats" },
];

async function main(): Promise<void> {
  for (const kind of ["credit", "outcome", "unit", "composite"]) {
    console.log(`M1 archive refusal (${kind})`);
    const message = `This ${kind} is used by Alpha Plan, Beta Plan, Boost Pack and 1 more. Archive them first, then archive this ${kind}.`;
    reply = refusal(409, message, "ENTITLEMENT_IN_USE", { usedBy: USED_BY });
    const r = await call(`clocknext_archive_${kind}`, { id: "x_1" });
    check(`${kind}: error result`, r.isError, r.text);
    check(`${kind}: status, message and code`, r.text.includes("409") && r.text.includes(message) && r.text.includes("ENTITLEMENT_IN_USE"), r.text);
    check(
      `${kind}: every item of usedBy, with type, name and id`,
      USED_BY.every((u) => r.text.includes(u.type) && r.text.includes(u.name) && r.text.includes(u.id)),
      r.text,
    );
    check(`${kind}: sent once`, r.requests === 1, String(r.requests));
  }

  for (const item of ["plan", "composite"]) {
    console.log(`M2 unarchive refusal (${item})`);
    const message = `Pro ${item} includes the archived entitlements GPT Tokens and Seats. Restore them first, then restore this ${item}.`;
    reply = refusal(409, message, "INCLUDES_ARCHIVED_ENTITLEMENT", { archivedEntitlements: ARCHIVED });
    const r = await call(`clocknext_unarchive_${item}`, { id: "x_1" });
    check(`${item}: error result with the code`, r.isError && r.text.includes("INCLUDES_ARCHIVED_ENTITLEMENT") && r.text.includes(message), r.text);
    check(
      `${item}: every archived entitlement, with type, name and id`,
      ARCHIVED.every((a) => r.text.includes(a.type) && r.text.includes(a.name) && r.text.includes(a.id)),
      r.text,
    );
    check(`${item}: sent once`, r.requests === 1, String(r.requests));
  }

  console.log("M3 other errors keep their text");
  reply = refusal(404, "Credit not found.", undefined, {});
  const notFound = await call("clocknext_archive_credit", { id: "missing" });
  check("404 text is unchanged", notFound.text === "Clocknext NotFoundError (404): Credit not found.", notFound.text);
  reply = refusal(409, "Acme already holds it.", "ENTITLEMENT_HAS_CUSTOMER", {});
  const other409 = await call("clocknext_archive_credit", { id: "x_1" });
  check("another 409 text is unchanged", other409.text === "Clocknext ConflictError (409): Acme already holds it.", other409.text);

  console.log("M4 tool texts");
  for (const kind of ["credit", "outcome", "unit", "composite"]) {
    const t = tool(`clocknext_archive_${kind}`).config.description ?? "";
    const blockers = kind === "composite" ? /active plan or package/ : /active plan, package or composite/;
    check(`archive ${kind} names its blockers and ENTITLEMENT_IN_USE`, blockers.test(t) && t.includes("ENTITLEMENT_IN_USE"), t);
    check(`archive ${kind} no longer says plans keep working`, !/keep working|are unaffected|existing plans/i.test(t), t);
  }
  for (const item of ["plan", "composite"]) {
    const t = tool(`clocknext_unarchive_${item}`).config.description ?? "";
    check(`unarchive ${item} names INCLUDES_ARCHIVED_ENTITLEMENT`, t.includes("INCLUDES_ARCHIVED_ENTITLEMENT"), t);
  }

  console.log("M5 skill text");
  for (const file of ["plans.md", "composite.md", "entitlements.md"]) {
    const t = readFileSync(new URL(`../skills/clocknext-onboarding/references/${file}`, import.meta.url), "utf8");
    check(`${file} names both codes`, t.includes("ENTITLEMENT_IN_USE") && t.includes("INCLUDES_ARCHIVED_ENTITLEMENT"));
  }

  console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
