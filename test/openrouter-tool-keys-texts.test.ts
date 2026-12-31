/**
 * The OpenRouter tool keys in the skill and tool texts (SE-732). Run: `npx tsx test/openrouter-tool-keys-texts.test.ts`
 *
 * Models of the provider OpenRouter have up to 13 tool keys, USD per 1 unit. `web_search` is the model's own price;
 * the other 12 are the same on every OpenRouter model. The server prices them; the MCP only explains them.
 *
 *   R1 code-metering.md has a row for each of the 13 keys, with its unit and price.
 *   R2 It says that a model can use 2 engines, that results over 10 are not included, and the 30 second minimum.
 *   R3 credit.md, wallet.md and outcome.md name OpenRouter among the providers with tool prices.
 *   R4 No skill or tool text still says that only OpenAI and Claude models have tool prices.
 *   R5 The `tools` field of a mixer line names the OpenRouter keys.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — ${detail.slice(0, 200)}`}`);
  if (!ok) failures += 1;
}
const flat = (text: string) => text.replace(/\s+/g, " ");
const ref = (name: string) => readFileSync(`skills/clocknext-onboarding/references/${name}`, "utf8");

const PRICES: [key: string, unit: string, usd: string][] = [
  ["web_search", "1 call", "the model's price"],
  ["web_search_parallel", "1 call", "0.005"],
  ["web_search_parallel_turbo", "1 call", "0.001"],
  ["web_search_exa", "1 call", "0.007"],
  ["web_search_exa_deep", "1 call", "0.012"],
  ["web_search_exa_deep_reasoning", "1 call", "0.015"],
  ["web_search_perplexity", "1 call", "0.005"],
  ["web_fetch", "1 call", "0 (free)"],
  ["web_fetch_exa", "1 call", "0.001"],
  ["web_fetch_parallel", "1 call", "0.001"],
  ["web_fetch_firecrawl", "1 call", "0.0025"],
  ["shell", "1 minute", "0.006"],
  ["bash", "1 minute", "0.006"],
];

const metering = ref("code-metering.md");
const start = metering.indexOf("**OpenRouter tool keys.**");
const section = start < 0 ? "" : metering.slice(start, metering.indexOf("\n### ", start));

console.log("R1 the 13 keys, units and prices");
for (const [key, unit, usd] of PRICES) check(key, section.includes(`| \`${key}\` | ${unit} | ${usd} |`), "no such row");

console.log("R2 the rules");
check("2 engines on one model", /web_search: 2, web_search_parallel: 3/.test(flat(section)));
check("results over 10 are not included", /over 10[^.]*not include/.test(flat(section)));
check("30 second minimum", /30 seconds/.test(flat(section)));

console.log("R3 credit.md, wallet.md and outcome.md");
for (const file of ["credit.md", "wallet.md", "outcome.md"])
  check(file, flat(ref(file)).includes("OpenAI, Claude and OpenRouter models have tool prices today"));

console.log("R4 no old text");
function walk(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name), ext) : e.name.endsWith(ext) ? [join(dir, e.name)] : [],
  );
}
for (const file of [...walk("skills", ".md"), ...walk("src/tools", ".ts")])
  check(file, !/OpenAI and Claude models have tool prices/.test(flat(readFileSync(file, "utf8"))));

console.log("R5 the mixer tools field");
const catalogue = readFileSync("src/tools/catalogue.ts", "utf8");
const field = catalogue.split("\n").find((l) => l.includes("Keys are those of the help docs'")) ?? "";
const list = /OpenRouter [^.]*/.exec(field)?.[0] ?? "";
for (const [key] of PRICES) check(key, new RegExp(`\\b${key}\\b`).test(list), list);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
