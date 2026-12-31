/**
 * BEHAVIOUR SPEC — read-only API keys (SE-730, 2026-12-27).
 *
 * Written BEFORE the code. If a check fails, the code is wrong.
 *
 * An organisation can make read-only keys (`cnk_ro_…`) next to its one full-access key. A read-only key reads
 * everything and changes nothing: a write is refused with HTTP 403, `statusDetail.code` `API_KEY_READ_ONLY`, message
 * "This API key is read-only. It can read data but cannot make changes." `GET /api/v1/me` says which kind the key is
 * in `apiKey.access` (`FULL_ACCESS` or `READ_ONLY`).
 *
 * Rules:
 *   K1 The 403 code makes a `ReadOnlyKeyError`: a `ForbiddenError`, status 403, code `API_KEY_READ_ONLY`, never retryable.
 *   K2 Other 403s are unchanged: a lock stays a lock, no code or an unknown code stays a plain `ForbiddenError`.
 *   K3 A write tool whose call is refused answers an error that names the kind (`ReadOnlyKeyError (403)`), says a retry
 *      fails the same way, and says to use the full-access key. The request is sent once.
 *   K4 No other error gets that hint: a lock and a plain 403 read as before.
 *   K5 A read tool with the same key works as before.
 *   K6 clocknext_whoami says its answer tells whether the key is full-access or read-only, and what that means for the
 *      tools that change data; it still returns the answer as sent (`apiKey.access` included).
 *   K7 The onboarding skill's environment step (S1) says what to do with a read-only key: report it, start no step
 *      that changes data, ask for the full-access key.
 *   K8 The README and CLAUDE.md say it. No text we ship uses the word "dashboard" for it.
 *   K9 The version is 0.27.0 in package.json, server.json (both), .claude-plugin/plugin.json and src/index.ts.
 *   K10 dist/ is rebuilt: the committed bundle carries the error class and the version (the plugin runs dist/ directly).
 *
 * Needs no server: it registers the tools on a stand-in server, stubs `fetch`, and reads back the requests they send.
 *
 *   npx tsx test/read-only-key-tools.test.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { ClocknextApi, FeatureLockedError, ForbiddenError, ReadOnlyKeyError, errorFromResponse } from "../src/api";
import { registerCustomerTools } from "../src/tools/customers";
import { registerWhoami } from "../src/tools/whoami";

type Handler = (args: Record<string, unknown>) => Promise<{
  content: { type: string; text: string }[];
  isError?: boolean;
}>;
type Tool = { config: { description?: string; inputSchema?: z.ZodRawShape }; handler: Handler };

const tools = new Map<string, Tool>();
const fakeServer = {
  registerTool(name: string, config: Tool["config"], handler: Handler) {
    tools.set(name, { config, handler });
  },
};

type Sent = { method: string; url: string };
const sent: Sent[] = [];
let reply: { status: number; json: unknown } = { status: 200, json: {} };

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  sent.push({ method: init?.method ?? "GET", url: String(input) });
  return new Response(JSON.stringify(reply.json), {
    status: reply.status,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

const success = (result: unknown, status = 200) => ({
  status,
  json: { statusCode: status, statusDetail: { status: "SUCCESS", message: "ok" }, result },
});
const refusal = (message: string, code?: string, extra: Record<string, unknown> = {}) => ({
  status: 403,
  json: { statusCode: 403, statusDetail: { status: "ERROR", message, ...(code ? { code } : {}) }, result: extra },
});

const READ_ONLY_MESSAGE = "This API key is read-only. It can read data but cannot make changes.";
const cnk = new ClocknextApi({ apiKey: "cnk_ro_test", baseUrl: "http://localhost:0" });
registerCustomerTools(fakeServer as never, cnk);
registerWhoami(fakeServer as never, cnk);

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
  if (!cond) failures += 1;
  console.log(`  [${cond ? "PASS" : "FAIL"}] ${label}${cond ? "" : `  <-- ${detail}`}`);
}
function tool(name: string): Tool {
  const found = tools.get(name);
  if (!found) throw new Error(`${name} is not registered`);
  return found;
}
async function call(name: string, args: Record<string, unknown>) {
  const parsed = z.object(tool(name).config.inputSchema ?? {}).parse(args);
  sent.length = 0;
  return tool(name).handler(parsed);
}
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

async function main(): Promise<void> {
  console.log("K1 the code makes a ReadOnlyKeyError");
  const e1 = errorFromResponse(403, READ_ONLY_MESSAGE, undefined, { code: "API_KEY_READ_ONLY" });
  check("is a ReadOnlyKeyError", e1 instanceof ReadOnlyKeyError, String(e1));
  check("is a ForbiddenError", e1 instanceof ForbiddenError);
  check("status 403, code, not retryable", e1.status === 403 && e1.code === "API_KEY_READ_ONLY" && e1.retryable === false, JSON.stringify({ s: e1.status, c: e1.code, r: e1.retryable }));
  check("keeps the message", e1.message === READ_ONLY_MESSAGE, e1.message);

  console.log("K2 other 403s are unchanged");
  const lock = errorFromResponse(403, "locked", undefined, { code: "FEATURE_LOCKED", feature: "INVOICES" });
  check("a feature lock is not a ReadOnlyKeyError", lock instanceof FeatureLockedError && !(lock instanceof ReadOnlyKeyError));
  for (const code of [undefined, "SOMETHING_NEW"]) {
    const plain = errorFromResponse(403, "nope", undefined, { code });
    check(`403 with ${code ?? "no code"} is a plain ForbiddenError`, plain instanceof ForbiddenError && !(plain instanceof ReadOnlyKeyError));
  }
  check("the status decides first (400 with the code)", !(errorFromResponse(400, "bad", undefined, { code: "API_KEY_READ_ONLY" }) instanceof ReadOnlyKeyError));

  console.log("K3 a refused write tool says why");
  reply = refusal(READ_ONLY_MESSAGE, "API_KEY_READ_ONLY");
  const w = await call("clocknext_create_customer", { name: "Acme", email: "ops@acme.com" });
  const wt = w.content[0]?.text ?? "";
  check("isError", w.isError === true);
  check("names the kind and status", wt.includes("ReadOnlyKeyError (403)"), wt);
  check("keeps the server's message", wt.includes(READ_ONLY_MESSAGE), wt);
  check("says a retry fails the same way", /retry/i.test(wt) && /same way/i.test(wt), wt);
  check("says to use the full-access key", wt.includes("full-access key"), wt);
  check("sent once", sent.length === 1, String(sent.length));

  console.log("K4 no other error gets the hint");
  reply = refusal("Invoices is not included in your Clocknext plan.", "FEATURE_LOCKED", { feature: "INVOICES" });
  const l = (await call("clocknext_create_customer", { name: "Acme", email: "ops@acme.com" })).content[0]?.text ?? "";
  check("a feature lock reads as before", l.startsWith("Clocknext FeatureLockedError (403):") && l.includes("[feature: INVOICES]") && !l.includes("full-access"), l);
  reply = refusal("organizationId does not match this API key.");
  const p = (await call("clocknext_create_customer", { name: "Acme", email: "ops@acme.com" })).content[0]?.text ?? "";
  check("a plain 403 reads as before", p === "Clocknext ForbiddenError (403): organizationId does not match this API key.", p);

  console.log("K5 a read tool still works");
  reply = success({ customer: { id: "cus_1", name: "Acme" } });
  const r = await call("clocknext_get_customer", { id: "cus_1" });
  check("get_customer answers", !r.isError && (r.content[0]?.text ?? "").includes("cus_1"));

  console.log("K6 whoami");
  const d = tool("clocknext_whoami").config.description ?? "";
  check("says the answer tells the key's access", /apiKey\.access/.test(d) && d.includes("FULL_ACCESS") && d.includes("READ_ONLY"), d);
  check("says a read-only key cannot change data", /read-only/i.test(d) && /(cannot|can't|refused)/i.test(d), d);
  check("says to tell the user and ask for the full-access key", /full-access key/.test(d), d);
  reply = success({ organization: { id: "org_1", mode: "sandbox" }, apiKey: { prefix: "cnk_ro_", lastFour: "abcd", access: "READ_ONLY" } });
  const me = await call("clocknext_whoami", {});
  const meJson = JSON.parse(me.content[0]?.text ?? "{}");
  check("returns the answer as sent, access included", meJson.apiKey?.access === "READ_ONLY" && sent[0]?.url.endsWith("/api/v1/me"), me.content[0]?.text);

  console.log("K7 the onboarding skill");
  const skill = read("skills/clocknext-onboarding/SKILL.md");
  const s1 = skill.slice(skill.indexOf("### S1–S2"), skill.indexOf("### S1–S2") + 2500);
  check("S1 mentions a read-only key", /read-only key/i.test(s1), s1.slice(0, 200));
  check("S1 says to report it and start no step that changes data", /(no|not|never)[^.]*(change|write)/i.test(s1) || /change[^.]*(stop|do not|don't)/i.test(s1), s1);
  check("S1 says to ask for the full-access key", /full-access key/.test(s1));

  console.log("K8 README, CLAUDE.md, wording");
  const readme = read("README.md");
  const claude = read("CLAUDE.md");
  check("README says read-only keys", /read-only key/i.test(readme) && readme.includes("cnk_ro_") && readme.includes("full-access key"));
  check("README's whoami row says access", /clocknext_whoami.*(full-access|read-only)/i.test(readme));
  check("CLAUDE.md lists the 403 code", claude.includes("API_KEY_READ_ONLY") && claude.includes("ReadOnlyKeyError"));
  const shipped = [d, skill, readme, tool("clocknext_whoami").config.description ?? ""].join("\n");
  const newText = [d, s1].join("\n");
  check("the new text does not use the banned word", !/dashboard/i.test(newText), "dashboard");
  check("no customer or team is named", !/facilio/i.test(shipped));

  console.log("K9 version 0.27.0");
  const pkg = JSON.parse(read("package.json"));
  const serverJson = JSON.parse(read("server.json"));
  const plugin = JSON.parse(read(".claude-plugin/plugin.json"));
  const pkgLock = JSON.parse(read("package-lock.json"));
  check("package.json", pkg.version === "0.27.0", pkg.version);
  check("package-lock.json", pkgLock.version === "0.27.0" && pkgLock.packages[""].version === "0.27.0", pkgLock.version);
  check("server.json (both)", serverJson.version === "0.27.0" && (serverJson.packages ?? []).length > 0 && (serverJson.packages ?? []).every((x: { version?: string }) => x.version === "0.27.0"), JSON.stringify(serverJson.packages));
  check(".claude-plugin/plugin.json", plugin.version === "0.27.0", plugin.version);
  check("src/index.ts", /version: "0\.27\.0"/.test(read("src/index.ts")));

  console.log("K10 dist is rebuilt");
  const dist = existsSync(new URL("../dist/index.js", import.meta.url)) ? read("dist/index.js") : "";
  check("dist/index.js has ReadOnlyKeyError, the code and 0.27.0", dist.includes("ReadOnlyKeyError") && dist.includes("API_KEY_READ_ONLY") && dist.includes('"0.27.0"'), "run npm run build");

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
main();
