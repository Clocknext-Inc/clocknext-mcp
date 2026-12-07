/**
 * BEHAVIOUR SPEC — `usage.tools` on credit, outcome and wallet signals (SE-580, API change of 2026-12-02).
 *
 * Written BEFORE the texts. If a check fails, the text is wrong.
 *
 * The signal routes with a `usage` block (credit, outcome step, wallet) take an optional `usage.tools`: tool key →
 * quantity. The edge bills quantity × the model's tool price and adds it to the token cost, in `providedCost`. A
 * key the model has no price for (a typo such as `websearch` too) holds the WHOLE signal Pending (`error.type: "user_error"`,
 * owner 2026-12-03, SE-599); its message lists the model's tool keys. Only models with an
 * Automatic (AUTO) price have tool prices.
 *
 * The MCP sends no signal, so no tool input takes `tools`. The texts an agent reads must still say it:
 *   U1 The credit rule `providedCost` field says the tool cost is part of it.
 *   U2 credit.md, wallet.md and outcome.md show `tools` on the SDK line and `usage.tools` on the REST line, and add
 *      the tool cost to `providedCost`.
 *   U3 Each of those says that a key with no price, an unknown key (a typo) included, holds the whole signal Pending
 *      (`error.type: "user_error"`), and that the message lists the model's tool keys.
 *   U4 Each of those says that only models with an Automatic price have tool prices.
 *   U5 Each of those, and code-metering.md, says a tool key is 1 to 64 letters, digits, _ - and . and that any
 *      other key (an emoji, a non-Latin letter, a space) is a 400 (SE-595, owner 2026-12-03).
 *   U6 credit.md says an amount more than a balance can hold is Pending with `error.type: "user_error"`, nothing
 *      charged, not retried by itself, gives its message, and says what to do (SE-604; SE-599, owner 2026-12-03).
 *   U7 No skill text and no tool text names an internal refusal code: the public signal row has no code, so a caller
 *      reads `error.type` and `error.message` (SE-599, owner 2026-12-03).
 *
 * Needs no server: it registers the credit rule tools on a stand-in server and reads the texts back.
 *
 *   npx tsx test/usage-tools-texts.test.ts
 */
import { readFileSync, readdirSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerCreditRuleTools } from "../src/tools/credit-rules";

type Tool = { description?: string; inputSchema?: z.ZodRawShape };
const tools = new Map<string, Tool>();
const fakeServer = {
  registerTool(name: string, config: Tool) {
    tools.set(name, config);
  },
};
registerCreditRuleTools(fakeServer as never, new ClocknextApi({ apiKey: "cnk_test", baseUrl: "http://localhost:0" }));

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${cond ? "" : `  <-- ${detail}`}`);
}

const read = (name: string) => readFileSync(`skills/clocknext-onboarding/references/${name}`, "utf8");

console.log("U1 credit rule providedCost");
const conditions = tools.get("clocknext_create_credit_rule")?.inputSchema?.conditions as
  | z.ZodArray<z.ZodObject<{ fieldPath: z.ZodString }>>
  | undefined;
const fieldPath = conditions?.element.shape.fieldPath.description ?? "";
const providedCostLine = /providedCost[^.]*\./.exec(fieldPath)?.[0] ?? "";
check("providedCost says the tool cost is in it", /tool/i.test(providedCostLine), providedCostLine);

for (const [file, sdkCall, route] of [
  ["credit.md", "signals.credit(", "/api/v1/signal/credit"],
  ["wallet.md", "signals.wallet(", "/api/v1/signal/wallet"],
  ["outcome.md", "signals.outcome(", "/api/v1/signal/outcome"],
] as const) {
  console.log(`U2–U4 ${file}`);
  const text = read(file);
  const sdkLine = text.split("\n").find((l) => l.includes(sdkCall)) ?? "";
  check(`${file}: the SDK line sends tools`, /\btools\b/.test(sdkLine), sdkLine);
  const restAt = text.indexOf(`POST ${route} `);
  const restBlock = restAt < 0 ? "" : text.slice(restAt, text.indexOf("```", restAt));
  check(`${file}: the REST line sends usage.tools`, /usage: \{[^}]*\btools\b/.test(restBlock), restBlock);
  check(`${file}: a key with no price holds the whole signal Pending (user_error)`, /user_error/.test(text) && /whole signal/i.test(text) && /PENDING|Pending/.test(text), "");
  check(`${file}: an unknown key (a typo) is held the same way`, /typo/i.test(text) && /websearch/.test(text), "");
  check(`${file}: the message lists the model's tool keys`, /lists the model's (tool )?keys/i.test(text), "");
  check(`${file}: only Automatic-priced models have tool prices`, /Automatic/.test(text), "");
}

console.log("U5 the tool key rule");
for (const file of ["credit.md", "wallet.md", "outcome.md", "code-metering.md"]) {
  const text = read(file).replace(/\s+/g, " ");
  check(`${file}: a tool key is 1 to 64 characters`, /tool key has 1 to 64 characters/i.test(text), "");
  check(`${file}: letters, digits, _ - and . only`, /letters `A`–`Z` and `a`–`z`, digits, `_`, `-` and `\.`/.test(text), "");
  check(`${file}: any other key is a 400`, /any other key is a `?400`?/i.test(text), "");
}

console.log("U6 an amount more than a balance can hold");
{
  const text = read("credit.md").replace(/\s+/g, " ");
  check("credit.md: Pending with error.type user_error", /stays `PENDING` with `error\.type: "user_error"`/.test(text), "");
  check(
    "credit.md: gives its message",
    text.includes("The signal's amount is more than a balance can hold. Nothing was charged."),
    "",
  );
  check("credit.md: not retried by itself", /not retried by itself/i.test(text), "");
  check("credit.md: send a smaller amount or check the price", /smaller amount/i.test(text) && /price of the credit/i.test(text), "");
}

console.log("U7 no internal refusal code in the skill or the tool texts");
{
  const INTERNAL = /UNKNOWN_TOOL|AMOUNT_TOO_LARGE/;
  const skillFiles = [
    "skills/clocknext-onboarding/SKILL.md",
    ...readdirSync("skills/clocknext-onboarding/references").map((f) => `skills/clocknext-onboarding/references/${f}`),
  ];
  const toolFiles = readdirSync("src/tools").filter((f) => f.endsWith(".ts")).map((f) => `src/tools/${f}`);
  for (const file of [...skillFiles, ...toolFiles]) {
    const hit = readFileSync(file, "utf8").split("\n").find((l) => INTERNAL.test(l));
    check(`${file}: names no internal refusal code`, hit === undefined, hit ?? "");
  }
}

console.log("U2 providedCost formulas include the tool cost");
for (const file of ["credit.md", "wallet.md"]) {
  const formula = read(file).split("\n").find((l) => /providedCost = \(inputTokens/.test(l)) ?? "";
  check(`${file}: providedCost adds the tool cost`, /tool/i.test(formula), formula);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
