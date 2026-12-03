/**
 * BEHAVIOUR SPEC — the Claude (Anthropic) tool keys of `usage.tools` (SE-585, part of SE-581).
 *
 * Written BEFORE the texts. If a check fails, the text is wrong.
 *
 * Every Anthropic model with an Automatic price (the Claude API itself; Bedrock and Vertex are other providers with
 * no tool prices) has 4 tool keys, USD per 1 unit:
 *   web_search      1 call    0.01         usage.server_tool_use.web_search_requests (a failed search is not billed)
 *   web_fetch       1 call    0 (free)     usage.server_tool_use.web_fetch_requests; a known key, so not Pending
 *   code_execution  1 minute  0.000833333  5 per request with code_execution_requests > 0; 0 when the request also had
 *                                          a web search or web fetch tool of version _20260209 or later; a caller that
 *                                          times its containers may send the measured minutes
 *   session_runtime 1 minute  0.001333333  Managed Agents only: the session's running time in minutes
 * Tools priced as tokens (bash, text editor, …) are not keys. The advisor is not a key: its tokens go in a second
 * signal with the advisor model. Another provider's key on a Claude model holds the whole signal Pending
 * (`error.type: "user_error"`, SE-599); the message lists `code_execution, session_runtime, web_fetch, web_search`.
 *
 * The MCP sends no signal, so the texts an agent reads must say it:
 *   C1 code-metering.md (the integration recipe) names the 4 Claude keys.
 *   C2 It gives the code execution rule: 5 per request with `code_execution_requests`, 0 with a `_20260209` search or
 *      fetch tool, measured minutes allowed.
 *   C3 It says `web_fetch` is free (price 0) and does not hold the signal Pending.
 *   C4 It says `session_runtime` is Managed Agents only, in minutes.
 *   C5 It says the tools priced as tokens are not keys, and the advisor goes in a second signal with its own model.
 *   C6 It says another provider's key on a Claude model holds the whole signal Pending (user_error) and gives the
 *      Claude key list.
 *   C7 credit.md, wallet.md and outcome.md name Claude among the providers with tool prices.
 *   C8 No skill or tool text still says OpenAI is the only provider with tool prices.
 *   C9 The mixer `tools` field names the Claude keys and gives the Claude bundle example (2.004166665).
 *
 * Needs no server: it registers the catalogue tools on a stand-in server and reads the texts back.
 *
 *   npx tsx test/claude-tool-keys-texts.test.ts
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ClocknextApi } from "../src/api";
import { registerCatalogueTools } from "../src/tools/catalogue";

type Tool = { description?: string; inputSchema?: z.ZodRawShape };
const tools = new Map<string, Tool>();
const fakeServer = {
  registerTool(name: string, config: Tool) {
    tools.set(name, config);
  },
};
registerCatalogueTools(fakeServer as never, new ClocknextApi({ apiKey: "cnk_test", baseUrl: "http://localhost:0" }));

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${cond ? "" : `  <-- ${detail}`}`);
}

/** The text with its line breaks and runs of spaces made one space, so a phrase wrapped over 2 lines still matches. */
const flat = (text: string) => text.replace(/\s+/g, " ");
const ref = (name: string) => flat(readFileSync(`skills/clocknext-onboarding/references/${name}`, "utf8"));

const metering = ref("code-metering.md");
const CLAUDE_KEYS = ["web_search", "web_fetch", "code_execution", "session_runtime"];

console.log("C1 code-metering.md names the Claude keys");
check("names Claude", /Claude/.test(metering), "");
for (const key of CLAUDE_KEYS) check(`names \`${key}\``, metering.includes(`\`${key}\``), "");

console.log("C2 the code execution rule");
check("5 for each request with code_execution_requests", /code_execution_requests/.test(metering) && /\b5\b[^.]*code_execution_requests|code_execution_requests[^.]*\b5\b/.test(metering), "");
check("0 with a _20260209 search or fetch tool", /_20260209/.test(metering) && /\b0\b[^.]*_20260209|_20260209[^.]*\b0\b/.test(metering), "");
check("measured minutes allowed", /measured minutes/i.test(metering), "");
check("says why: the response reports no execution time", /no (execution )?time/i.test(metering), "");

console.log("C3 web_fetch is free");
/** The 300 characters after each place the anchor appears. */
const windows = (text: string, anchor: string) => {
  const out: string[] = [];
  for (let at = text.indexOf(anchor); at >= 0; at = text.indexOf(anchor, at + 1)) out.push(text.slice(at, at + 300));
  return out;
};
const fetchWindows = windows(metering, "`web_fetch`");
check("web_fetch is free (price 0)", fetchWindows.some((w) => /free|price of 0/.test(w)), "");
check("web_fetch does not hold the signal Pending", fetchWindows.some((w) => /(not held|does not hold|never holds)[^.]*(PENDING|Pending)/.test(w)), "");

console.log("C4 session_runtime");
check("Managed Agents only, in minutes", /session_runtime[^.]*Managed Agents[^.]*minutes|session_runtime[^.]*minutes[^.]*Managed Agents/.test(metering), "");

console.log("C5 not keys");
check("tools priced as tokens are not keys (bash, text editor)", /bash/.test(metering) && /text editor/.test(metering) && /inputTokens/.test(metering), "");
check("the advisor goes in a second signal with the advisor model", /advisor/i.test(metering) && /second signal/i.test(metering) && /advisor_message/.test(metering), "");

console.log("C6 another provider's key on a Claude model");
check("holds the whole signal Pending (user_error)", /another provider's key[^.]*Claude[^.]*whole signal[^.]*error\.type: "user_error"/i.test(metering), "");
check("gives the Claude key list", metering.includes("code_execution, session_runtime, web_fetch, web_search"), "");

console.log("C7 credit.md, wallet.md and outcome.md name Claude");
for (const file of ["credit.md", "wallet.md", "outcome.md"]) {
  const text = ref(file);
  const para = /\*\*Provider tools \(`usage\.tools`\)\.\*\*.*?Tools a call used"?\.?/.exec(text)?.[0] ?? "";
  check(`${file}: the provider tools paragraph names Claude`, /Claude/.test(para), para);
}

console.log("C8 no text says OpenAI is the only provider with tool prices");
const OPENAI_ONLY = /OpenAI\)? only|only OpenAI|other providers have no tool prices/i;
function walk(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name), ext) : e.name.endsWith(ext) ? [join(dir, e.name)] : [],
  );
}
for (const file of [...walk("skills", ".md"), ...walk("src/tools", ".ts")]) {
  const hit = OPENAI_ONLY.exec(flat(readFileSync(file, "utf8")));
  check(`${file}: no "OpenAI only"`, !hit, hit?.[0] ?? "");
}

console.log("C9 the mixer tools field");
const models = tools.get("clocknext_create_credit")?.inputSchema?.models as z.ZodArray<z.ZodTypeAny> | undefined;
// The mixer line is an object with a refine (a ZodEffects in zod 3): read the object under it.
const lineDef = (models?.element as unknown as { _def?: { schema?: { shape?: Record<string, z.ZodTypeAny> } } })?._def;
const lineShape = lineDef?.schema?.shape ?? (models?.element as unknown as { shape?: Record<string, z.ZodTypeAny> })?.shape;
const toolsText = lineShape?.tools?.description ?? "";
check("the tools field names Claude", /Claude/.test(toolsText), toolsText);
for (const key of ["code_execution", "session_runtime", "web_fetch"]) check(`the tools field names ${key}`, toolsText.includes(key), toolsText);
check("the tools field gives the Claude bundle example", /claude-sonnet-5-5/.test(toolsText) && /2\.004166665/.test(toolsText), toolsText);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
