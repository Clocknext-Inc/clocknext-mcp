/**
 * BEHAVIOUR SPEC — SE-253: billing.clocknext.com is the default host; payments.clocknext.com stays an alias.
 *
 * Written BEFORE the code changes. If a check fails, the code is wrong.
 *
 * Rules (agreed with the user, 2026-12-01):
 *   M1 With no CLOCKNEXT_BASE_URL, API calls go to https://billing.clocknext.com.
 *   M2 CLOCKNEXT_BASE_URL=https://payments.clocknext.com still works unchanged.
 *   M3 The Clocknext UI links in the tool texts, the onboarding skill and the built dist/
 *      use billing.clocknext.com, not payments.clocknext.com.
 *
 * Needs no server:
 *
 *   npx tsx test/billing-host.test.ts
 */
import { readFileSync } from "node:fs";
import { ClocknextApi } from "../src/api.js";

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  if (!ok) failures += 1;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}${ok ? "" : `  <-- ${detail}`}`);
}

const byDefault = new ClocknextApi({ apiKey: "cnk_test" }).origin;
check("M1 default origin is https://billing.clocknext.com", byDefault === "https://billing.clocknext.com", byDefault);

const payments = new ClocknextApi({ apiKey: "cnk_test", baseUrl: "https://payments.clocknext.com/" }).origin;
check("M2 payments baseUrl still works", payments === "https://payments.clocknext.com", payments);

const OLD = "payments" + ".clocknext.com"; // split so this file does not match itself
const files = ["src/tools/catalogue.ts", "skills/clocknext-onboarding/references/ui-links.md", "dist/index.js"];
for (const file of files) {
  const text = readFileSync(file, "utf8");
  const lines = text
    .split("\n")
    .map((line, i) => (line.includes(OLD) ? `${file}:${i + 1}` : ""))
    .filter(Boolean);
  check(`M3 no ${OLD} in ${file}`, lines.length === 0, lines.slice(0, 5).join(", "));
}

// M3 also: the skill and tool texts name billing at least once, so the links did not just vanish.
const skill = readFileSync("skills/clocknext-onboarding/references/ui-links.md", "utf8");
check("M3 onboarding skill names https://billing.clocknext.com", skill.includes("https://billing.clocknext.com"));
const catalogue = readFileSync("src/tools/catalogue.ts", "utf8");
check("M3 catalogue links to https://billing.clocknext.com/plans", catalogue.includes("https://billing.clocknext.com/plans"));

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
