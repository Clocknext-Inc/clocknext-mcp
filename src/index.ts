import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { makeClient } from "./client";
import { registerAddModel } from "./tools/add-model";
import { registerCatalogueTools } from "./tools/catalogue";
import { registerCompositeTools } from "./tools/composites";
import { registerCreditRuleTools } from "./tools/credit-rules";
import { registerUnitRuleTools } from "./tools/unit-rules";
import { registerCustomerRuleOverrideTools } from "./tools/customer-rule-overrides";
import { registerCustomerEntitlementTools } from "./tools/customer-entitlements";
import { registerCustomerTools } from "./tools/customers";
import { registerGetDoc } from "./tools/get-doc";
import { registerListModels } from "./tools/list-models";
import { registerSearchDocs } from "./tools/search-docs";
import { registerSignalTools } from "./tools/signals";
import { registerSignalRetryTools } from "./tools/signal-retry";
import { registerInvoiceTools } from "./tools/invoices";
import { registerWhoami } from "./tools/whoami";
import { registerWriteEnv } from "./tools/write-env";

/**
 * Clocknext MCP server (stdio).
 *
 * Exposes usage-based billing to AI coding tools (Claude Code, Cursor, Codex,
 * Antigravity). The customer's `cnk_…` key is read from the environment and
 * never enters the model's context. All output goes on the JSON-RPC stdio
 * channel; logs go to stderr so they can't corrupt the protocol.
 */
async function main(): Promise<void> {
  const cnk = makeClient(); // throws with a clear message if the key is missing

  const server = new McpServer({ name: "clocknext", version: "0.25.0" });

  registerWhoami(server, cnk);
  registerListModels(server, cnk);
  registerSearchDocs(server); // docs are public — no API key needed
  registerGetDoc(server); // reads a full docs page; also no API key needed
  registerCatalogueTools(server, cnk); // CRUD for plans/credits/outcomes/units
  registerCompositeTools(server, cnk); // list/get/create/update/archive composites (no delete on the public API)
  registerCreditRuleTools(server, cnk); // list/get/create/update a credit's rules (no delete on the public API)
  registerUnitRuleTools(server, cnk); // list/get/create/update a unit's rules (no delete on the public API)
  registerCustomerRuleOverrideTools(server, cnk); // list / set / reset one customer's credit and unit rule overrides, by customerId or externalId
  registerCustomerEntitlementTools(server, cnk); // give a private credit/outcome/unit/composite to one customer, and remove it
  registerCustomerTools(server, cnk); // customers, purchases, bulk import
  registerSignalTools(server, cnk); // list the Signal Log and query groups of it (SE-561); never sends a signal
  registerSignalRetryTools(server, cnk); // retry a customer's pending signals in bulk (SE-704); records no new signal
  registerInvoiceTools(server, cnk); // query groups of invoices (SE-709); read only, never creates, pays or voids
  registerAddModel(server, cnk); // enable a model (autopriced); reads price back to warn on $0
  registerWriteEnv(server); // writes the cnk_ key into a project .env server-side — key never enters context

  await server.connect(new StdioServerTransport());
  console.error("[clocknext-mcp] ready on stdio");
}

main().catch((err: unknown) => {
  console.error(
    `[clocknext-mcp] fatal: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
