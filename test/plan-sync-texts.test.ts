/**
 * REGRESSION — plan sync (Payments API change of 2026-12-17).
 *
 * - A plan with customers refuses another billing cycle or wallet funding (409). The update tool says so.
 * - A customer who already has the plan is brought up to date with a plan sync. No text says "until they re-purchase".
 * - This MCP makes no plan sync, so the texts name where it is made: the SDK, or Sync Plan in the Clocknext product.
 *
 * Needs no server: it reads the tool descriptions back from a stand-in server, and the skill files.
 *
 *   npx tsx test/plan-sync-texts.test.ts
 */
import { readFileSync } from "node:fs";
import { ClocknextApi } from "../src/api";
import { registerCatalogueTools } from "../src/tools/catalogue";

const descriptions = new Map<string, string>();
const fakeServer = {
  registerTool(name: string, config: { description?: string }) {
    descriptions.set(name, config.description ?? "");
  },
};
registerCatalogueTools(fakeServer as never, new ClocknextApi({ apiKey: "cnk_test", baseUrl: "http://localhost:0" }));

let failures = 0;
function check(label: string, cond: boolean): void {
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}`);
}

const plansMd = readFileSync(new URL("../skills/clocknext-onboarding/references/plans.md", import.meta.url), "utf8");
for (const [where, text] of [
  ["clocknext_update_plan", descriptions.get("clocknext_update_plan") ?? ""],
  ["references/plans.md", plansMd],
] as const) {
  check(`${where} names the billing cycle lock`, text.includes("BILLING_CYCLE_LOCKED"));
  check(`${where} names the wallet funding lock`, text.includes("WALLET_FUNDING_LOCKED"));
  check(`${where} says how to bring a customer up to date`, /planSyncs\.create/.test(text) && /Sync Plan/.test(text));
  check(`${where} does not say the customer must buy again`, !/re-purchase|keep their terms/.test(text));
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll checks passed");
