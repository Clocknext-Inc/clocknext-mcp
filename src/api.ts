/**
 * The MCP's own Clocknext API client — plain `fetch`, no `@clocknext/sdk`.
 *
 * Why this exists: the MCP stays self-contained rather than depending on
 * `@clocknext/sdk`. The catalogue calls here (credits / outcomes / units /
 * composites / plans) ARE public — documented in the API reference and in the
 * SDK since 2026-10-01 — and must match that contract; enabling models is the
 * one thing that stays MCP-only. All `/api/v1` calls go through this client.
 *
 * It behaves the way the SDK's own transport did, so tool results and error
 * messages stay the same:
 *
 *   - sends the org's `cnk_…` key as `Authorization: Bearer …`;
 *   - enforces a timeout (10s by default);
 *   - unwraps both response envelopes the server uses —
 *       new: { statusCode, statusDetail: { status, message }, result }
 *       old: { ok: boolean, error?, ...payload };
 *   - turns a failure into a typed error (AuthError, NotFoundError, …) whose
 *     class name `errMsg` shows to the agent;
 *   - retries transient failures (network, 408, 409, 429, 5xx) with backoff,
 *     but ONLY for replay-safe requests (GET / PUT / DELETE). A POST or PATCH
 *     is never retried automatically, so a timeout can't create something twice.
 *
 * The method names below (`cnk.credits.page`, `cnk.plans.update`, …) mirror the
 * SDK's on purpose, so the tool files read the same as before.
 */

const DEFAULT_BASE_URL = "https://billing.clocknext.com";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 5;
/** The page size a catalogue list asks for when the caller gives none — the
 *  server's own default, sent explicitly so every list call is paged. */
const DEFAULT_PAGE_LIMIT = 50;
const BASE_DELAY_MS = 200;
const MAX_DELAY_MS = 10_000;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** An item named by an archive or unarchive refusal (SE-680). */
export type BlockingItem = { type: string; id: string; name: string };

/** Base class for every failure this client raises. `status` is the HTTP
 *  status when the server answered, and undefined when the request never
 *  completed (network error / timeout). */
export class ClocknextError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  /** `statusDetail.code`, when the API names the reason. */
  readonly code?: string;
  /** 409 `ENTITLEMENT_IN_USE`: every active plan, package and composite that includes the entitlement. */
  readonly usedBy?: BlockingItem[];
  /** 409 `INCLUDES_ARCHIVED_ENTITLEMENT`: every archived entitlement that the plan, package or composite includes. */
  readonly archivedEntitlements?: BlockingItem[];
  /** 409 of a bulk retry (SE-704): the job of this customer that still runs. */
  readonly job?: { id: string; status: string };

  constructor(
    message: string,
    opts: {
      status?: number;
      retryable?: boolean;
      code?: string;
      usedBy?: BlockingItem[];
      archivedEntitlements?: BlockingItem[];
      job?: { id: string; status: string };
    } = {},
  ) {
    super(message);
    this.name = new.target.name;
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.code = opts.code;
    this.usedBy = opts.usedBy;
    this.archivedEntitlements = opts.archivedEntitlements;
    this.job = opts.job;
    // Keep `instanceof` working after transpiling.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** 401 — the API key is missing or wrong (keys never expire). */
export class AuthError extends ClocknextError {}
/** 400 — the request body or query failed validation. */
export class ValidationError extends ClocknextError {}
/** 403 — the key may not do this. The two lock refusals below are the
 *  common cases; a plain ForbiddenError is any other 403 (for example an
 *  `organizationId` on `/portal/token` that is not the key's organisation). */
export class ForbiddenError extends ClocknextError {}
/** 403 `FEATURE_LOCKED` — the organisation's Clocknext plan does not include
 *  this feature. `feature` names it (e.g. `COMPOSITES`, `PURCHASES`). */
export class FeatureLockedError extends ForbiddenError {
  readonly feature?: string;
  constructor(message: string, opts: { feature?: string } = {}) {
    super(message, { status: 403 });
    this.feature = opts.feature;
  }
}
/** 403 `WORKSPACE_LOCKED` — the whole workspace is locked (an unpaid
 *  Clocknext bill); every API call is refused until it is paid. */
export class WorkspaceLockedError extends ForbiddenError {}
/** 404 — the resource doesn't exist (or belongs to another organisation). */
export class NotFoundError extends ClocknextError {}
/** 422 — valid request, but the account state doesn't allow it. */
export class PlanError extends ClocknextError {}
/** 422 with "insufficient" — an allowance ran out. */
export class AllowanceError extends ClocknextError {}
/** 409 — conflicts with the current state. */
export class ConflictError extends ClocknextError {}
/** 429 — rate limited. `retryAfterMs` is how long the server asked us to wait. */
export class RateLimitError extends ClocknextError {
  readonly retryAfterMs?: number;
  constructor(message: string, opts: { retryAfterMs?: number } = {}) {
    super(message, { status: 429, retryable: true });
    this.retryAfterMs = opts.retryAfterMs;
  }
}
/** 5xx — something failed on the server. */
export class ServerError extends ClocknextError {}
/** The request never got an answer: network failure or timeout. */
export class NetworkError extends ClocknextError {
  constructor(message: string) {
    super(message, { retryable: true });
  }
}

/** The `{ type, id, name }` items of a refusal list; undefined when it is not a list. */
function blockingItems(value: unknown): BlockingItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null)
    .map((v) => ({ type: String(v.type ?? ""), id: String(v.id ?? ""), name: String(v.name ?? "") }));
}

/** Pick the right error class for an HTTP status. */
function errorFromResponse(
  status: number,
  message: string,
  retryAfterMs: number | undefined,
  lock: {
    code?: string;
    feature?: string;
    usedBy?: BlockingItem[];
    archivedEntitlements?: BlockingItem[];
    job?: { id: string; status: string };
  } = {},
): ClocknextError {
  const text = message || `Request failed with status ${status}.`;

  if (status === 400) {
    return new ValidationError(text, { status });
  }
  if (status === 401) {
    return new AuthError(text, { status });
  }
  if (status === 403) {
    if (lock.code === "FEATURE_LOCKED") {
      return new FeatureLockedError(text, { feature: lock.feature });
    }
    if (lock.code === "WORKSPACE_LOCKED") {
      return new WorkspaceLockedError(text, { status });
    }
    return new ForbiddenError(text, { status });
  }
  if (status === 404) {
    return new NotFoundError(text, { status });
  }
  if (status === 408) {
    return new ClocknextError(text, { status, retryable: true });
  }
  if (status === 409) {
    return new ConflictError(text, {
      status,
      retryable: true,
      code: lock.code,
      usedBy: lock.usedBy,
      archivedEntitlements: lock.archivedEntitlements,
      job: lock.job,
    });
  }
  if (status === 422) {
    if (/insufficient/i.test(text)) {
      return new AllowanceError(text, { status });
    }
    return new PlanError(text, { status });
  }
  if (status === 429) {
    return new RateLimitError(text, { retryAfterMs });
  }
  if (status >= 500) {
    return new ServerError(text, { status, retryable: true });
  }
  return new ClocknextError(text, { status });
}

// ---------------------------------------------------------------------------
// Retry helpers
// ---------------------------------------------------------------------------

/** Read `retry-after-ms` or `Retry-After` (seconds or an HTTP date). */
function parseRetryAfter(headers: Headers): number | undefined {
  const milliseconds = headers.get("retry-after-ms");
  if (milliseconds) {
    const value = Number(milliseconds);
    if (Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) {
      return Math.max(0, seconds * 1000);
    }
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) {
      return Math.max(0, date - Date.now());
    }
  }
  return undefined;
}

/** Delay before retry number `attempt` (1-based): 200ms, 400ms, 800ms, …
 *  capped at 10s, with jitter between 50% and 100% of that value. A server
 *  `Retry-After` wins over the computed delay. */
function backoffDelay(attempt: number, retryAfterMs: number | undefined): number {
  if (retryAfterMs !== undefined) {
    return Math.min(retryAfterMs, MAX_DELAY_MS);
  }
  const exponential = BASE_DELAY_MS * Math.pow(2, attempt - 1);
  const capped = Math.min(exponential, MAX_DELAY_MS);
  const jitter = 0.5 + Math.random() * 0.5;
  return Math.round(capped * jitter);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Response shapes the tools actually read
// ---------------------------------------------------------------------------

/** One enabled model (`GET /api/v1/models`). Prices are USD per 1,000,000 tokens. */
export interface Model {
  /** This workspace's own row id for the model (newer servers only). */
  id?: string;
  modelName?: string;
  modelId: string;
  isActive: boolean;
  inputPrice: number;
  outputPrice: number;
  cachePrice: number;
  /** Per-1M-token cache-WRITE price, or null when the model has none. */
  cacheWritePrice?: number | null;
  [key: string]: unknown;
}

/** Body of `POST /api/v1/composites` (and, every field optional, of
 *  `PATCH /api/v1/composites/:id`). */
export interface CreateCompositeInput {
  name: string;
  refId: string;
  price: number;
  description?: string;
  entitlements: {
    creditIds?: string[];
    outcomeIds?: string[];
    unitIds?: string[];
  };
}

/** Query of `GET /api/v1/signal/list` (SE-561). Every field is optional.
 *  It takes no `groupBy` (grouping is `POST /api/v1/signal/query`). */
export interface SignalListParams {
  /** Custom field key (without `custom.`) → the exact value it must equal. */
  customFilters?: Record<string, string>;
  status?: "SUCCESS" | "PENDING" | "REJECTED";
  type?: "WALLET" | "CREDIT" | "UNIT" | "OUTCOME" | "COMPOSITE";
  customerId?: string;
  externalId?: string;
  /** `YYYY-MM-DD`, a UTC day. */
  from?: string;
  /** `YYYY-MM-DD`, a UTC day, included. */
  to?: string;
  /** `nextCursor` of the previous page. */
  cursor?: string;
}

/** Body of `POST /api/v1/signal/retry/bulk` (SE-704). customerId or externalId; `filters` takes type, from, to,
 *  agentKey and custom.<key>. */
export interface SignalRetryBulkInput {
  customerId?: string;
  externalId?: string;
  filters?: Record<string, string>;
}

/** A field `POST /api/v1/signal/query` can aggregate. */
export type SignalQueryField =
  | "signals"
  | "providerCost"
  | "customerCost"
  | "creditsUsed"
  | "unitsUsed"
  | "outcomesUsed"
  | "compositesUsed";

/** How a field is aggregated. Upper case only. */
export type SignalQueryFunction = "SUM" | "AVG" | "MIN" | "MAX";

/** Body of `POST /api/v1/signal/query` (SE-561). Every key is optional. */
export interface SignalQueryInput {
  /** 0–3 terms: customer, member, model, provider, credit, outcome, unit,
   *  composite, `custom.<key>`, or one time term (`time.hour`, `time.day`,
   *  `time.week`, `time.month`, UTC). Left out or `[]` = one group of every signal. */
  groupBy?: string[];
  /** Each entry: a field name (its SUM) or `{ field: function }` with exactly
   *  one key. Left out = every field with SUM. */
  fields?: (SignalQueryField | Partial<Record<SignalQueryField, SignalQueryFunction>>)[];
  /** customerId / externalId, type, from / to (`YYYY-MM-DD`, UTC days) and any
   *  number of `"custom.<key>": "<value>"` equals filters (text only). */
  filters?: Record<string, string | undefined>;
  /** `nextCursor` of the previous page. */
  cursor?: string;
}

/** Body of `POST /api/v1/invoices/query` (SE-709). Only `groupBy` is required. */
export interface InvoiceQueryInput {
  /** 1–3 terms: customer, plan, status, or one time term (`time.hour`,
   *  `time.day`, `time.week`, `time.month`, UTC, by the issued date). */
  groupBy: string[];
  /** Each entry: `invoices` (the count), `amount`, or `{ amount: function }`
   *  (SUM, AVG, MIN, MAX). Left out = both, with SUM. */
  fields?: ("invoices" | "amount" | { amount: "SUM" | "AVG" | "MIN" | "MAX" })[];
  /** customerId / externalId, status, from / to (`YYYY-MM-DD`, UTC days). */
  filters?: Record<string, string>;
  /** `nextCursor` of the previous page. */
  cursor?: string;
}

type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface RequestOptions {
  method: HttpMethod;
  /** Path under the base URL, e.g. `/api/v1/credits`. */
  path: string;
  /** Query parameters. `undefined` and `""` values are left out. */
  query?: Record<string, string | number | undefined>;
  /** JSON body. Omit for bodyless requests. */
  body?: unknown;
  /** Retry a transient failure like a GET, for a POST that changes nothing
   *  (`POST /api/v1/signal/query`). Leave unset on every write. */
  replaySafe?: boolean;
  /** Overrides the default 10s timeout (e.g. a slow bulk import). */
  timeoutMs?: number;
}

/** `{ active: true }` → `"true"`, omitted → not sent. */
function activeQuery(params: { active?: boolean }): Record<string, string | undefined> {
  if (params.active === undefined) {
    return { active: undefined };
  }
  return { active: String(params.active) };
}

/** `result.job` of a bulk retry 409 (SE-704), when it has an id and a status. */
function runningJob(value: unknown): { id: string; status: string } | undefined {
  const job = value as { id?: unknown; status?: unknown } | null | undefined;
  return typeof job?.id === "string" && typeof job.status === "string" ? { id: job.id, status: job.status } : undefined;
}

function idPath(base: string, id: string): string {
  return `${base}/${encodeURIComponent(id)}`;
}

/** A customer, named by its Clocknext id or by the externalId the product gave it. */
export type CustomerRef = { customerId: string; externalId?: undefined } | { externalId: string; customerId?: undefined };

/** `/api/v1/customers/:id`, or `/api/v1/customers/ext/:externalId`. */
function customerPath(customer: CustomerRef): string {
  return customer.externalId !== undefined
    ? idPath("/api/v1/customers/ext", customer.externalId)
    : idPath("/api/v1/customers", customer.customerId);
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

export class ClocknextApi {
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: { apiKey: string; baseUrl?: string }) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  /** The origin every request goes to, without a trailing slash. */
  get origin(): string {
    return this.baseUrl;
  }

  /**
   * Send one request, retrying transient failures when the method is
   * replay-safe (GET / PUT / DELETE) or the request says so (`replaySafe`). Returns the unwrapped `result`.
   */
  async request<T = unknown>(options: RequestOptions): Promise<T> {
    const url = this.buildUrl(options.path, options.query);

    const replaySafe =
      options.replaySafe === true ||
      options.method === "GET" ||
      options.method === "PUT" ||
      options.method === "DELETE";
    const maxAttempts = replaySafe ? MAX_ATTEMPTS : 1;

    let attempt = 0;
    while (true) {
      attempt = attempt + 1;
      try {
        return await this.sendOnce<T>(url, options);
      } catch (error) {
        const isRetryable = error instanceof ClocknextError && error.retryable;
        if (attempt >= maxAttempts || !isRetryable) {
          throw error;
        }
        let retryAfterMs: number | undefined = undefined;
        if (error instanceof RateLimitError) {
          retryAfterMs = error.retryAfterMs;
        }
        await sleep(backoffDelay(attempt, retryAfterMs));
      }
    }
  }

  /** One attempt: fetch with a timeout, then unwrap the envelope. */
  private async sendOnce<T>(url: string, options: RequestOptions): Promise<T> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      accept: "application/json",
    };
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: options.method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        throw new NetworkError(`Request to ${options.path} timed out after ${timeoutMs}ms.`);
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new NetworkError(`Network error calling ${options.path}: ${reason}`);
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let json: unknown = undefined;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        // Not JSON — only a problem if the status is also bad (handled below).
      }
    }
    const body = (json ?? {}) as Record<string, unknown>;
    const retryAfterMs = parseRetryAfter(response.headers);

    // New envelope: { statusCode, statusDetail: { status, message, code? }, result }
    if (typeof body === "object" && body !== null && "statusDetail" in body) {
      const detail = body.statusDetail as
        | { status?: string; message?: string; code?: string }
        | undefined;
      if (response.ok && detail?.status === "SUCCESS") {
        return (body.result as T | undefined) ?? ({} as T);
      }
      const message = detail?.message ?? `Request failed with status ${response.status}.`;
      // A locked feature names itself in `result.feature` and in the
      // X-Feature-Locked header (SE-61).
      const result = body.result as
        | { feature?: unknown; usedBy?: unknown; archivedEntitlements?: unknown; job?: unknown }
        | undefined;
      const feature =
        typeof result?.feature === "string"
          ? result.feature
          : (response.headers.get("x-feature-locked") ?? undefined);
      throw errorFromResponse(response.status, message, retryAfterMs, {
        code: detail?.code,
        feature,
        usedBy: blockingItems(result?.usedBy),
        archivedEntitlements: blockingItems(result?.archivedEntitlements),
        job: runningJob(result?.job),
      });
    }

    // Old envelope: { ok, error?, ...payload }
    const oldEnvelope = body as { ok?: boolean; error?: string };
    if (response.ok && oldEnvelope.ok !== false) {
      return oldEnvelope as T;
    }
    const message = oldEnvelope.error ?? (text || `Request failed with status ${response.status}.`);
    throw errorFromResponse(response.status, message, retryAfterMs);
  }

  private buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
    let url = `${this.baseUrl}${path}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== "") {
          params.set(key, String(value));
        }
      }
      const queryString = params.toString();
      if (queryString) {
        url = `${url}?${queryString}`;
      }
    }
    return url;
  }

  // --- Workspace -----------------------------------------------------------

  readonly workspace = {
    /** `GET /api/v1/me` — the organisation behind the key, sandbox or live. */
    me: (): Promise<unknown> => {
      return this.request({ method: "GET", path: "/api/v1/me" });
    },

    /** `GET /api/v1/models` — the organisation's enabled models with prices. */
    models: async (params: { active?: boolean } = {}): Promise<Model[]> => {
      const result = await this.request<{ models: Model[] }>({
        method: "GET",
        path: "/api/v1/models",
        query: activeQuery(params),
      });
      return result.models;
    },

    /** `POST /api/v1/models` — enable a catalog model, autopriced. */
    addModel: (input: { provider: string; modelId: string; pricingMode: "AUTO" }): Promise<unknown> => {
      return this.request({ method: "POST", path: "/api/v1/models", body: input });
    },
  };

  // --- Catalogue: credits / outcomes / units / plans / composites ----------

  readonly credits = { ...this.catalogue("/api/v1/credits", "credits", "credit"), ...this.privateEntitlement("/api/v1/credits") };
  readonly outcomes = { ...this.catalogue("/api/v1/outcomes", "outcomes", "outcome"), ...this.privateEntitlement("/api/v1/outcomes") };
  readonly units = { ...this.catalogue("/api/v1/units", "units", "unit"), ...this.privateEntitlement("/api/v1/units") };
  readonly plans = this.catalogue("/api/v1/plans", "plans", "plan");
  /** Composites have no DELETE on the API — retire one by archiving it. */
  readonly composites = {
    ...this.catalogue("/api/v1/composites", "composites", "composite"),
    ...this.privateEntitlement("/api/v1/composites"),
  };

  /**
   * Credit rules of one credit (SE-562), by the credit's id. No DELETE: a rule
   * is turned off with `isActive: false`. `create` / `update` answer the rule
   * and `moved` (the other rules whose priority changed).
   */
  readonly creditRules = {
    /** `GET /api/v1/credits/:creditId/rules` — in priority order (1 first). */
    list: async (creditId: string): Promise<unknown[]> => {
      const result = await this.request<{ rules: unknown[] }>({
        method: "GET",
        path: `${idPath("/api/v1/credits", creditId)}/rules`,
      });
      return result.rules ?? [];
    },

    /** `GET /api/v1/credits/:creditId/rules/:ruleId`. */
    get: async (creditId: string, ruleId: string): Promise<unknown> => {
      const result = await this.request<{ rule: unknown }>({
        method: "GET",
        path: idPath(`${idPath("/api/v1/credits", creditId)}/rules`, ruleId),
      });
      return result.rule;
    },

    /** `POST /api/v1/credits/:creditId/rules`. */
    create: async (creditId: string, input: unknown): Promise<{ rule: unknown; moved: unknown[] }> => {
      const result = await this.request<{ rule: unknown; moved: unknown[] }>({
        method: "POST",
        path: `${idPath("/api/v1/credits", creditId)}/rules`,
        body: input,
      });
      return { rule: result.rule, moved: result.moved ?? [] };
    },

    /** `PATCH /api/v1/credits/:creditId/rules/:ruleId` — partial. */
    update: async (creditId: string, ruleId: string, input: unknown): Promise<{ rule: unknown; moved: unknown[] }> => {
      const result = await this.request<{ rule: unknown; moved: unknown[] }>({
        method: "PATCH",
        path: idPath(`${idPath("/api/v1/credits", creditId)}/rules`, ruleId),
        body: input,
      });
      return { rule: result.rule, moved: result.moved ?? [] };
    },
  };

  /**
   * Unit rules of one unit (SE-696), by the unit's id. No DELETE: a rule is
   * turned off with `isActive: false`. `create` / `update` answer the rule and
   * `moved` (the other rules whose priority changed).
   */
  readonly unitRules = {
    /** `GET /api/v1/units/:unitId/rules` — in priority order (1 first). */
    list: async (unitId: string): Promise<unknown[]> => {
      const result = await this.request<{ rules: unknown[] }>({
        method: "GET",
        path: `${idPath("/api/v1/units", unitId)}/rules`,
      });
      return result.rules ?? [];
    },

    /** `GET /api/v1/units/:unitId/rules/:ruleId`. */
    get: async (unitId: string, ruleId: string): Promise<unknown> => {
      const result = await this.request<{ rule: unknown }>({
        method: "GET",
        path: idPath(`${idPath("/api/v1/units", unitId)}/rules`, ruleId),
      });
      return result.rule;
    },

    /** `POST /api/v1/units/:unitId/rules`. */
    create: async (unitId: string, input: unknown): Promise<{ rule: unknown; moved: unknown[] }> => {
      const result = await this.request<{ rule: unknown; moved: unknown[] }>({
        method: "POST",
        path: `${idPath("/api/v1/units", unitId)}/rules`,
        body: input,
      });
      return { rule: result.rule, moved: result.moved ?? [] };
    },

    /** `PATCH /api/v1/units/:unitId/rules/:ruleId` — partial. */
    update: async (unitId: string, ruleId: string, input: unknown): Promise<{ rule: unknown; moved: unknown[] }> => {
      const result = await this.request<{ rule: unknown; moved: unknown[] }>({
        method: "PATCH",
        path: idPath(`${idPath("/api/v1/units", unitId)}/rules`, ruleId),
        body: input,
      });
      return { rule: result.rule, moved: result.moved ?? [] };
    },
  };

  /**
   * A customer's overrides of credit and unit rules (SE-703), by the customer's
   * id or its externalId. The list shows the rules of the credits the customer
   * holds / the units on its subscription, each with `override` (null: none).
   * `set` is a PUT and `reset` a DELETE, so both retry; they answer the rule as
   * the customer has it after the write.
   */
  readonly customerRuleOverrides = {
    credit: this.customerRuleKind("credit-rules"),
    unit: this.customerRuleKind("unit-rules"),
  };

  private customerRuleKind(segment: "credit-rules" | "unit-rules") {
    const base = (customer: CustomerRef) => `${customerPath(customer)}/${segment}`;
    const overridePath = (customer: CustomerRef, ruleId: string) => `${idPath(base(customer), ruleId)}/override`;
    return {
      /** `GET /api/v1/customers/:id/<segment>` (or `/ext/:externalId/`). */
      list: async (customer: CustomerRef): Promise<unknown[]> => {
        const result = await this.request<{ rules: unknown[] }>({ method: "GET", path: base(customer) });
        return result.rules ?? [];
      },

      /** `PUT …/<segment>/:ruleId/override` — body `{ enabled, <value>? }`. */
      set: async (customer: CustomerRef, ruleId: string, input: unknown): Promise<unknown> => {
        const result = await this.request<{ rule: unknown }>({ method: "PUT", path: overridePath(customer, ruleId), body: input });
        return result.rule;
      },

      /** `DELETE …/<segment>/:ruleId/override` — back to the rule's own values; 200 when there was none. */
      reset: async (customer: CustomerRef, ruleId: string): Promise<unknown> => {
        const result = await this.request<{ rule: unknown }>({ method: "DELETE", path: overridePath(customer, ruleId) });
        return result.rule;
      },
    };
  }

  /**
   * The same five calls for every catalogue resource. `listKey` / `itemKey`
   * are the fields the server nests the result under, e.g. `{ credits: [...] }`
   * for a list and `{ credit: {...} }` for one item.
   */
  private catalogue(basePath: string, listKey: string, itemKey: string) {
    return {
      /**
       * `GET <base>` — ONE cursor page, newest first (`createdAt` desc, then
       * `id` desc). `active: true` = active only, `false` = archived only,
       * left out = both. Always sends `limit` (default 50, max 200): a
       * request with neither `limit` nor `cursor` gets the deprecated unpaged
       * answer until 2027-03-01 and a 50-item page after it, so sending it
       * keeps this call on one contract. Pass `nextCursor` back as `cursor`
       * for the next page; it is `null` on the last page.
       */
      page: async (
        params: { active?: boolean; limit?: number; cursor?: string } = {},
      ): Promise<{ items: unknown[]; nextCursor: string | null }> => {
        const result = await this.request<Record<string, unknown>>({
          method: "GET",
          path: basePath,
          query: {
            ...activeQuery(params),
            limit: params.limit ?? DEFAULT_PAGE_LIMIT,
            cursor: params.cursor,
          },
        });
        const items = result[listKey];
        const nextCursor = result.nextCursor;
        return {
          items: Array.isArray(items) ? items : [],
          nextCursor: typeof nextCursor === "string" ? nextCursor : null,
        };
      },

      /** `GET <base>/:id`. */
      get: async (id: string): Promise<unknown> => {
        const result = await this.request<Record<string, unknown>>({
          method: "GET",
          path: idPath(basePath, id),
        });
        return result[itemKey];
      },

      /** `POST <base>`. */
      create: async (input: unknown): Promise<unknown> => {
        const result = await this.request<Record<string, unknown>>({
          method: "POST",
          path: basePath,
          body: input,
        });
        return result[itemKey];
      },

      /** `PATCH <base>/:id` — a partial update: only the fields sent change. */
      update: async (id: string, input: unknown): Promise<unknown> => {
        const result = await this.request<Record<string, unknown>>({
          method: "PATCH",
          path: idPath(basePath, id),
          body: input,
        });
        return result[itemKey];
      },

      /** `POST <base>/:id/archive` (false) or `POST <base>/:id/unarchive`
       *  (true) — the only way to change an item's active state; nothing is
       *  ever deleted through the API. */
      setActive: async (id: string, isActive: boolean): Promise<unknown> => {
        const action = isActive ? "unarchive" : "archive";
        const result = await this.request<Record<string, unknown>>({
          method: "POST",
          path: `${idPath(basePath, id)}/${action}`,
        });
        return result[itemKey];
      },
    };
  }

  /**
   * Customer entitlements (SE-622): a PRIVATE credit / outcome / unit /
   * composite given to one customer. Every call here can raise or void an
   * invoice and may charge a saved card, so it gets the same 60s headroom as a
   * purchase: a timeout would report failure for a write that DID go through.
   * None is retried (all POST).
   */
  private privateEntitlement(basePath: string) {
    const timeoutMs = 60_000;
    return {
      /** `POST <base>` with `customer` — answers the whole result:
       *  `{ created, <item>, purchase, invoice }` (not only the item). */
      createWithCustomer: (input: unknown): Promise<Record<string, unknown>> => {
        return this.request<Record<string, unknown>>({ method: "POST", path: basePath, body: input, timeoutMs });
      },

      /** `POST <base>/:id/customer` → `{ entitlement, purchase, invoice }`
       *  (`invoice` null for a metered add). */
      addCustomer: (id: string, input: Record<string, unknown>): Promise<unknown> => {
        return this.request({ method: "POST", path: `${idPath(basePath, id)}/customer`, body: input, timeoutMs });
      },
    };
  }

  // --- Customers ------------------------------------------------------------

  readonly customers = {
    /** `POST /api/v1/customers`. */
    create: async (input: Record<string, unknown>): Promise<unknown> => {
      const result = await this.request<{ customer: unknown }>({
        method: "POST",
        path: "/api/v1/customers",
        body: input,
      });
      return result.customer;
    },

    /** `GET /api/v1/customers/:id`. */
    get: async (id: string): Promise<unknown> => {
      const result = await this.request<{ customer: unknown }>({
        method: "GET",
        path: idPath("/api/v1/customers", id),
      });
      return result.customer;
    },

    /** `GET /api/v1/customers` — one cursor page. */
    list: async (
      params: { limit?: number; q?: string; cursor?: string } = {},
    ): Promise<{ customers: unknown[]; nextCursor: string | null }> => {
      const result = await this.request<{ customers: unknown[]; nextCursor: string | null }>({
        method: "GET",
        path: "/api/v1/customers",
        query: { limit: params.limit, q: params.q, cursor: params.cursor },
      });
      return { customers: result.customers, nextCursor: result.nextCursor };
    },

    /** `GET /api/v1/customers/:id/balances`. */
    balances: (id: string): Promise<unknown> => {
      return this.request({ method: "GET", path: `${idPath("/api/v1/customers", id)}/balances` });
    },

    /** `GET /api/v1/customers/:id/plan`. */
    plan: (id: string): Promise<unknown> => {
      return this.request({ method: "GET", path: `${idPath("/api/v1/customers", id)}/plan` });
    },

    /** `POST /api/v1/customers/bulk` — up to 200 customers, one result per row. */
    bulkCreate: (customers: unknown[]): Promise<unknown> => {
      return this.request({
        method: "POST",
        path: "/api/v1/customers/bulk",
        body: { customers },
        timeoutMs: 60_000, // one batch request; allow headroom
      });
    },
  };

  // --- Signals (read only) ---------------------------------------------------

  readonly signals = {
    /**
     * `GET /api/v1/signal/list` — one page of the Signal Log (SE-561). The
     * edge serves it; the Payments host forwards it. Returns the API's
     * `{ signals, nextCursor }` as is. Each `customFilters` entry is sent as
     * its own `custom.<key>=<value>` parameter. An empty value is not sent.
     */
    list: (params: SignalListParams = {}): Promise<unknown> => {
      const query: Record<string, string | undefined> = {
        status: params.status,
        type: params.type,
        customerId: params.customerId,
        externalId: params.externalId,
        from: params.from,
        to: params.to,
        cursor: params.cursor,
      };
      for (const [key, value] of Object.entries(params.customFilters ?? {})) {
        query[`custom.${key}`] = value;
      }
      return this.request({ method: "GET", path: "/api/v1/signal/list", query });
    },
    /**
     * `POST /api/v1/signal/query` — one page (50) of groups of Success signals
     * with the asked fields aggregated (SE-561). Same host and key as `list`.
     * Returns the API's `{ groups, nextCursor }` as is. A POST that changes
     * nothing, so a transient failure is retried like a GET.
     */
    query: (input: SignalQueryInput = {}): Promise<unknown> =>
      this.request({ method: "POST", path: "/api/v1/signal/query", body: input, replaySafe: true }),
    /**
     * `POST /api/v1/signal/retry/bulk` — send every pending signal of one customer again, in the background (SE-704).
     * Returns the API's `{ job }` as is. Not retried: a second call is a 409 while the first job runs.
     */
    retryBulk: (input: SignalRetryBulkInput): Promise<unknown> =>
      this.request({ method: "POST", path: "/api/v1/signal/retry/bulk", body: input }),
    /** `GET /api/v1/signal/retry/bulk/:jobId` — one bulk retry job with its counts. Returns `{ job }` as is. */
    getRetryBulkJob: (jobId: string): Promise<unknown> =>
      this.request({ method: "GET", path: idPath("/api/v1/signal/retry/bulk", jobId) }),
  };

  // --- Invoices --------------------------------------------------------------

  readonly invoices = {
    /**
     * `POST /api/v1/invoices/query` — one page (50) of groups of the org's
     * invoices with the count and the amount aggregated (SE-709). Returns the
     * API's `{ groups, nextCursor }` as is. A POST that changes nothing, so a
     * transient failure is retried like a GET.
     */
    query: (input: InvoiceQueryInput): Promise<unknown> =>
      this.request({ method: "POST", path: "/api/v1/invoices/query", body: input, replaySafe: true }),
  };

  // --- Purchases -------------------------------------------------------------

  readonly purchases = {
    /** `POST /api/v1/purchases` — subscribe a customer to a plan. */
    create: async (input: Record<string, unknown>): Promise<unknown> => {
      const result = await this.request<{ purchase: unknown }>({
        method: "POST",
        path: "/api/v1/purchases",
        body: input,
        // Creating a purchase raises the first invoice and can take ~10s. A
        // timeout here would report failure for a purchase that DID go
        // through, inviting a retry that bills twice — so allow headroom.
        timeoutMs: 60_000,
      });
      return result.purchase;
    },
  };
}
