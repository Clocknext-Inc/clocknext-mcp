# Metering the codebase

## SDK vs API (decide first, by inspecting the codebase)
- **JS / TS codebase → `@clocknext/sdk`** — typed, with buffering, retries, and idempotency
  built in.
- **Any other language → the REST API** — one route per meter:
  `POST /api/v1/signal/credit`, `/signal/outcome`, `/signal/wallet` for token-priced
  signals, `POST /api/v1/signal/unit` for unit events, and
  `POST /api/v1/signal/composite/complete` to close a composite. The meter is the PATH,
  not a `type` field in the body. (`POST /api/v1/usage` and `POST /api/v1/units` are the
  deprecated predecessors — every response from them carries `Deprecation: true`.)
Ground the exact call shapes in the docs first: call `clocknext_search_docs`, then
`clocknext_get_doc` for the matching result. Every endpoint page has a Node.js SDK example
(use it for JS/TS) and a cURL example (use it for any other language).

## The metering recipe — WRITE THIS, don't hand-roll a wrapper

Credit, outcome, and wallet signals use the async buffered integration below. Unit signals
are different: `signals.unit()` sends immediately and returns a Promise, so handle its
rejection at the product's server boundary. Do not pretend Unit events are buffered. Do NOT
invent a `mode:"sync"` + `try/catch` wrapper for buffered signals.

### 1. One singleton client — **async mode + `onError`**
Async is the default: fire-and-forget, non-blocking, retried, and it routes failures to
`onError` — **never to the caller**. So there is nothing to `try/catch`, and no blocking hop.

```ts
// clocknext.ts
import { Clocknext } from "@clocknext/sdk";
declare const logger: { warn: (context: unknown, message: string) => void };
let client: Clocknext | undefined;
export const meteringEnabled = Boolean(process.env.CLOCKNEXT_API_KEY);
export function clocknext(): Clocknext | undefined {
  if (!meteringEnabled) return undefined;
  client ??= new Clocknext({
    apiKey: process.env.CLOCKNEXT_API_KEY!,
    onError: (err, signal) => logger.warn({ err, type: signal?.type }, "clocknext metering failed"),
  });
  return client;
}
export const shutdownMetering = () => client?.close().catch(() => {}); // call on SIGTERM
```

### 2. Thin, domain-named helpers — one per meter, agentKeys as constants
No `await`-blocking, no `try/catch`. Address each meter by the **exact agentKey** (see the
agentKey rule below). One line each:

```ts
// These keys are placeholders only. Replace them only with the exact entitlement keys
// selected by the user in the mapping state; never copy or invent them.
type TokenCounts = { input: number; output: number; cache?: number; cacheWrite?: number; cacheWriteLong?: number };
export const meterChat  = (customerId: string, model: string, t: TokenCounts, agentKey: string, idempotencyKey: string) => clocknext()?.signals.credit({ customerId, model, agentKey, tokens: t, idempotencyKey });
export const meterStep  = (customerId: string, model: string, t: TokenCounts, runId: string, agentKey: string, idempotencyKey: string, complete = false) => clocknext()?.signals.outcome({ customerId, model, agentKey, tokens: t, runId, complete, idempotencyKey }); // outcome = the STEP key; runId groups one run; complete:true on the LAST step bills it
export const meterWallet= (customerId: string, model: string, t: TokenCounts, idempotencyKey: string) => clocknext()?.signals.wallet({ customerId, model, tokens: t, idempotencyKey }); // USD at cost, no margin
export const meterSeat  = async (customerId: string, agentKey: string) => {
  await clocknext()?.signals.unit({ customerId, agentKey });
}; // one immediate event, no tokens; catch/log at the product's server boundary
```

Call them on the **server**, at the billable boundary, **after** the work succeeds.
**Cache writes.** Send each token once: `cacheWrite` is the tokens written to the prompt cache for the
short time, `cacheWriteLong` those written for the long time (1 hour at Anthropic, 12 hours at OpenAI).
They have their own prices (`cacheWritePrice`, `cacheWriteLongPrice` in `clocknext_list_models`; a model
with no long price charges its cache-write price). For Claude, read `usage.cache_creation`:
`ephemeral_5m_input_tokens` → `cacheWrite`, `ephemeral_1h_input_tokens` → `cacheWriteLong`. Never send
`cache_creation_input_tokens` together with `cacheWriteLong`: it is the total of both. In REST the fields
are `usage.cacheWriteTokens` and `usage.cacheWriteLongTokens`.

When a call used provider tools (OpenAI web search, file search, containers; Claude web search,
code execution; OpenRouter web search, web fetch, shell), add `tools: { "<key>": quantity }` beside `tokens` on the credit, outcome or
wallet signal. A key the model has no price for (a typo such as `websearch` too) holds the whole
signal `PENDING` with `error.type: "user_error"`, and its `error.message` names the model and the
tool and lists the model's tool keys: see
[`credit.md`](credit.md).
The live tool keys and prices of each enabled model are in `clocknext_list_models` (`toolPrices`,
USD per 1 unit, with its `unit`; `null` when the model has none). The tables below are a copy.
A tool key has 1 to 64 characters, and only letters `A`–`Z` and `a`–`z`, digits, `_`, `-` and
`.`. Any other key is a `400` (an emoji, a non-Latin letter or a space, for example), and the
signal is not taken.

**Claude (Anthropic) tool keys.** Every Claude model, with an Automatic or a Manual price (the
Claude API; Bedrock and Vertex are other providers, with no tool prices), has 4 keys, USD per 1 unit:

| Key | 1 unit | USD | What to send |
|---|---|---|---|
| `web_search` | 1 call | 0.01 | `usage.server_tool_use.web_search_requests` (a search that fails with an error is not billed) |
| `web_fetch` | 1 call | 0 (free) | `usage.server_tool_use.web_fetch_requests` |
| `code_execution` | 1 minute | 0.000833333 | 5 for each request with `usage.server_tool_use.code_execution_requests` > 0 (rule below) |
| `session_runtime` | 1 minute | 0.001333333 | Managed Agents only: the session's `running` time in minutes, decimals allowed |

- `code_execution` costs $0.05 per container-hour with a 5-minute minimum, and Anthropic's
  response reports no execution time. So send 5 for each request whose
  `code_execution_requests` is above 0 (5 minutes = $0.004166665). Send 0 when that request also
  had a web search or web fetch tool of version `_20260209` or later: code execution is free
  then. A product that times its containers may send the measured minutes instead.
- `web_fetch` is free: a known key with a price of 0, so forwarding it is not held `PENDING`.
- `session_runtime` is for Managed Agents only: the minutes the session was `running`, at $0.08
  per session-hour.
- Tools priced as tokens are not keys: bash, text editor, computer use, memory, tool search, the
  MCP connector, tool definitions and results. Their tokens go in `inputTokens` / `outputTokens`.
- The advisor tool is not a key. Its tokens are in `usage.iterations[]`
  (`type: "advisor_message"`), not in the top-level `usage`: send them as a second signal with
  `model` = the advisor model.
- Another provider's key on a Claude model (`container_4g`, `web_search_preview`) holds the
  whole signal `PENDING` with `error.type: "user_error"`; the message lists
  `code_execution, session_runtime, web_fetch, web_search`.

Example, for a request with an older web search tool (before `_20260209`), so code execution is
billed: `tools: { web_search: 2, code_execution: 5 }` on `claude-opus-5-5` adds $0.02 +
$0.004166665 to the token cost.

**OpenRouter tool keys.** Models of the provider OpenRouter (such as `openai/gpt-5.6-luna`), with an
Automatic or a Manual price, have these keys, USD per 1 unit. OpenRouter prices a search or a fetch
by its engine, so send the key of the engine that ran:

| Key | 1 unit | USD | What to send |
|---|---|---|---|
| `web_search` | 1 call | the model's price | Native engine: `usage.server_tool_use_details.web_search_requests` |
| `web_search_parallel` | 1 call | 0.005 | Searches with Parallel, Basic or Advanced |
| `web_search_parallel_turbo` | 1 call | 0.001 | Searches with Parallel, Turbo or Fast |
| `web_search_exa` | 1 call | 0.007 | Searches with Exa, Instant, Fast or Auto |
| `web_search_exa_deep` | 1 call | 0.012 | Searches with Exa, Deep Lite or Deep |
| `web_search_exa_deep_reasoning` | 1 call | 0.015 | Searches with Exa, Deep Reasoning |
| `web_search_perplexity` | 1 call | 0.005 | Searches with Perplexity |
| `web_fetch` | 1 call | 0 (free) | Fetches with the OpenRouter engine |
| `web_fetch_exa` | 1 call | 0.001 | Fetches with Exa |
| `web_fetch_parallel` | 1 call | 0.001 | Fetches with Parallel |
| `web_fetch_firecrawl` | 1 call | 0.0025 | Fetches with Firecrawl |
| `shell` | 1 minute | 0.006 | OpenRouter sandbox: the billed minutes, decimals allowed |
| `bash` | 1 minute | 0.006 | OpenRouter sandbox: the billed minutes, decimals allowed |

- `web_search` is a price of the model: 0.01 on OpenAI and Claude models, 0.014 on Gemini 3 models.
  A model that OpenRouter publishes no search price for has no `web_search` key. Read it in
  `clocknext_list_models`.
- One model can use 2 engines: `tools: { web_search: 2, web_search_parallel: 3 }` on
  `openai/gpt-5.6-luna` adds $0.02 + $0.015 to the token cost.
- Exa and Parallel include 10 results in a search. OpenRouter charges $0.001 for each result over
  10, and the tool price does not include that charge.
- `shell` and `bash` cost $0.0001 per second. OpenRouter bills at least 30 seconds for a new or
  sleeping container: send at least 0.5 then.
- Not keys: Firecrawl search, PDF OCR, image generation, Fusion, Advisor and Subagent.

### 2b. If a composite is in play — tag every signal, then CLOSE it
A composite bills per completed occurrence, so tagging alone charges nothing. Pass the same
`composite` to every signal of one occurrence, and close it where the workflow ends:

```ts
const composite = { ref: "voice_ai", value: callId };   // callId = YOUR id for this occurrence
await clocknext()?.signals.credit({ customerId, model, agentKey, tokens: t, composite });
await clocknext()?.signals.unit({ customerId, agentKey: "minutes", quantity: 4, composite });
await clocknext()?.signals.completeComposite({ customerId, composite }); // ← this bills it
```

The close is a **declaration** — never inferred from which signals arrived — so it belongs on
the line before the workflow's own `return`. An OUTCOME is the exception: its `complete: true`
closes its run and the occurrence together. Details: `references/composite.md`.

### 3. When (and only when) to deviate
- **Gate a request on balance** (reject when out of allowance) → that call uses
  `{ wait: true }` and catches the typed `AllowanceError`. Do NOT gate on `res.usageLog`:
  ingestion is durable, so the server normally answers `202` and `usageLog` is `null` —
  `res.queued` tells you which answer you got. To read a balance directly, use
  `cnk.customers.balances(id)`. This is the ONLY reason to block on a send.
- **At-least-once** (queues/your own retries) → pass your own stable `idempotencyKey`.
  The key must identify the logical billable event (for example, a durable request or job
  id), not a fresh attempt number. Reuse the same key on every retry so an application retry
  cannot create a second charge; do not rely only on a newly generated SDK key when the
  application can replay the same logical event.

### 2c. Custom fields — flat values only
A signal may carry a `custom` block: your own keys and values to filter and group by later
(team, workforce, region, feature, …). It is the same on every signal route (`credit`,
`outcome`, `outcome/complete`, `wallet`, `unit`, `composite/complete`):

```ts
await clocknext()?.signals.credit({ customerId, model, agentKey, tokens: t, custom: { workforce: "support", region: "eu", seats: 5, trial: false } });
```

- Each value must be a **text, a number or true/false**. An object, an array or null is
  refused with 400: `custom.<key>: must be a text, number or true/false value. Objects, arrays and null are not accepted.`
  Flatten nested data into its own keys (`{ "team.name": "core" }`, not `{ team: { name: "core" } }`).
- Each key is 1–64 letters, digits, `_` `.` or `-`, else 400:
  `custom: key "<key>" must be 1–64 letters, digits, _ . or -.`
- An empty text `""` is allowed. The whole block stays capped at 16 KB.

To read them back (both tools are read only):
- `clocknext_list_signals` lists the signals, filtered on custom fields
  (`customFilters: { "region": "eu" }`). It does not group.
- `clocknext_query_signals` groups them and adds up their cost
  (`groupBy: ["custom.workforce"]`, `filters: { "custom.region": "eu" }`, and optional
  `fields` such as `["signals", { "customerCost": "MAX" }]`): up to 50 groups a page,
  highest `customerCost` first (a group with no value for a term last), Success signals only.
  Add one time term to see it over time: `groupBy: ["time.day", "custom.workforce"]` gives one
  group per UTC day (also `time.hour`, `time.week` from Monday, `time.month`), oldest day first.
  `time.hour` takes a period of 31 days or less, `time.day` 1 year or less, and any query 3 years or less.

That answers questions like "which workforce cost the most last month" without touching any code.

When signals stay `PENDING` (for example, they were sent before the customer existed or had a plan), fix the cause,
then send them all again with `clocknext_retry_pending_signals` (`customerId` or `externalId`, optional `filters`). It
records no new signal and never counts one twice; only the signals received before the call are retried. It answers a
job: read it with `clocknext_get_signal_retry_job` until `DONE`, and look at the `counts`.

## Getting the key into `.env` (the key never enters your context)
The recipe above reads `process.env.CLOCKNEXT_API_KEY` at runtime — you never need the
literal key to write the code. To get it into the project, offer the usual choice:
- **Manually in the Clocknext** — the user copies the same `cnk_…` key they configured for this MCP server
  into the project's `.env`.
- **Set it up using AI** — `clocknext_write_env { envFilePath }`: the server copies the
  key from its own environment into the file server-side and returns only `ok` — the key
  never appears in the conversation. It only accepts files named `.env`, `.env.local`, or
  `.env.development[.local]`, and refuses when the file is git-tracked or not gitignored
  (fix `.gitignore`, then retry).

Either way: add a `CLOCKNEXT_API_KEY=` **placeholder** to `.env.example` (never a real key),
confirm `.env` is gitignored during the separate environment-file preparation state, and
never ask the user to paste the key into the chat.

## The agentKey rule (human-in-the-loop — do NOT get this wrong)
Every credit/outcome signal carries an `agentKey` that must **exactly match** a created
entitlement. The mapping is the user's decision, never yours:
1. Pull the real keys: `clocknext_list_credits`, `clocknext_list_outcomes` (each **step** has
   its own key), `clocknext_list_units`. Each returns one page, newest first: follow
   `nextCursor` (pass it as `cursor`) until it is `null`, so no key is missed.
2. For **every** call site you're about to meter, show the candidate entitlements **by name**
   and **ask, in plain words, which one this call should charge against** — **one
   call site per question, one turn each (cadence)**, never a batched mapping table. The
   `agentKey` is what you wire internally, not what you ask the user for.
3. **Never invent, guess, or reuse a key without an explicit pick.** A wrong key silently
   meters against the wrong entitlement and corrupts billing.

## Units are not LLM calls
Meter units where the *event* happens in the customer's product — `signals.unit({ agentKey })`
(SDK) or `POST /api/v1/signal/unit` (REST). One call = one unit unless you pass `quantity`:
no tokens, no model. This is the
product's runtime job, **not** the MCP's — the MCP only builds the catalogue.

## Safety
- Keep the `cnk_` key **server-side** (env / secret store) — never client-side, never committed.
- Meter on the **billable boundary** (the real model/API call), not on UI events.
- Send signals from the **server**, after the work succeeds.
- Wire `shutdownMetering()` into graceful shutdown so buffered signals aren't lost on deploy.
