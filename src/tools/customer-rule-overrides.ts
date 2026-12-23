import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ClocknextApi, CustomerRef } from "../api";
import { errMsg, errorResult, jsonResult } from "./util";

/**
 * A customer's credit and unit rule overrides (SE-703) — list the rules a customer has, turn one
 * off for this customer only, change what it charges them, or put it back.
 *
 * The rules themselves (the credit's or unit's own list) are in credit-rules.ts and unit-rules.ts;
 * these tools change nothing there. Each tool names the customer by its Clocknext `customerId` or by
 * the `externalId` the product gave it. There is no bulk tool.
 */

const customerId = z
  .string()
  .min(1)
  .optional()
  .describe("The customer's Clocknext id (from clocknext_create_customer / clocknext_list_customers). Send this or externalId, not both.");

const externalId = z
  .string()
  .min(1)
  .optional()
  .describe("The id your own product gave the customer. Send this or customerId, not both.");

const ruleId = (list: string) => z.string().min(1).describe(`The rule's id (from ${list}).`);

const enabled = z
  .boolean()
  .describe(
    "false turns the rule off for this customer only: the next matching rule applies to them, and the rule's own isActive is not changed. true turns it on for this customer, also when the rule is Disabled by default (enableByDefault false). The state the rule has by default, sent with no value, is the same as a reset: no override is kept.",
  );

/** Names the customer, or says why it cannot be done. */
function customerRef(args: { customerId?: string; externalId?: string }): CustomerRef | string {
  const hasId = args.customerId !== undefined;
  const hasExt = args.externalId !== undefined;
  if (hasId && hasExt) return "Name the customer by customerId or by externalId, not both.";
  if (args.customerId !== undefined) return { customerId: args.customerId };
  if (args.externalId !== undefined) return { externalId: args.externalId };
  return "Name the customer: send customerId (the Clocknext id) or externalId (the id your product gave it).";
}

/** Drops the fields left out; keeps `null` and 0. */
function sentOnly(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
}

const TWO_IDS = "The customer is named by customerId or by externalId (one of the two).";

export function registerCustomerRuleOverrideTools(server: McpServer, cnk: ClocknextApi): void {
  // ---------------------------------------------------------------- credit rules

  server.registerTool(
    "clocknext_list_customer_credit_rules",
    {
      title: "Clocknext: list a customer's credit rules",
      description: [
        "List the credit rules a customer has, each with their `override` (null when they have none). Read this before setting or resetting one.",
        "",
        "Rules:",
        `- ${TWO_IDS}`,
        "- Only rules of credits the customer holds are listed (a private credit only for its holder). A customer on a plan that bills in arrears may hold no credit yet, and then the list is empty. Setting an override works on any rule of the workspace, listed or not.",
        "- Each rule is the credit rule (conditions, mode CREDIT or MARGIN, priority, isActive, enableByDefault) plus `override`: { enabled, creditsOverride, marginOverride } or null, and `enabled`: the state that counts for this customer (the override's enabled, else the rule's enableByDefault).",
        "- Needs the Credit rules feature; a locked feature is a 403 naming CREDIT_RULES. An unknown customer is a 404.",
      ].join("\n"),
      inputSchema: { customerId, externalId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const customer = customerRef(args);
        if (typeof customer === "string") return errorResult(customer);
        const rules = await cnk.customerRuleOverrides.credit.list(customer);
        return jsonResult({ count: rules.length, rules });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_set_customer_credit_rule_override",
    {
      title: "Clocknext: set a customer's credit rule override",
      description: [
        "Turn a credit rule off for one customer, or change what it charges them. Only this customer is affected; the rule and every other customer stay as they are.",
        "",
        "Rules:",
        `- ${TWO_IDS}`,
        "- enabled: false turns the rule off for this customer only (the next matching rule applies to them); it is not the rule's own isActive, which clocknext_update_credit_rule changes for everyone.",
        "- A CREDIT rule takes creditsOverride (0 or more credits). A MARGIN rule takes marginOverride (percent, -100 to 1,000,000,000). A value of the other mode is refused (400): read the rule's mode with clocknext_list_customer_credit_rules first.",
        "- enabled: true turns the rule on for this customer; on a rule that is Disabled by default (enableByDefault false) that is a real override and stays. The state the rule has by default (enableByDefault), sent with no value, is a reset: the override is removed. Setting again replaces the earlier override, so it is safe to repeat.",
        "- Works on any rule of the workspace, held by the customer or not.",
        "- It changes what the customer pays on the next signal. Tell the user which customer and rule, and what it will charge.",
        "- Needs the Credit rules feature (403 naming CREDIT_RULES). An unknown customer or rule is a 404.",
        "- The answer is { updated: true, rule }: the rule as the customer has it now, with `override` and `enabled`.",
      ].join("\n"),
      inputSchema: {
        customerId,
        externalId,
        ruleId: ruleId("clocknext_list_customer_credit_rules"),
        enabled,
        creditsOverride: z
          .number()
          .min(0)
          .optional()
          .describe("CREDIT rule only: the credits to charge this customer instead, 0 or more (decimals allowed)."),
        marginOverride: z
          .number()
          .min(-100)
          .max(1_000_000_000)
          .optional()
          .describe("MARGIN rule only: the margin in percent for this customer instead, -100 to 1,000,000,000."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const { customerId: cid, externalId: ext, ruleId: rid, ...body } = args as Record<string, unknown> & { ruleId: string };
        const customer = customerRef({ customerId: cid as string | undefined, externalId: ext as string | undefined });
        if (typeof customer === "string") return errorResult(customer);
        const rule = await cnk.customerRuleOverrides.credit.set(customer, rid, sentOnly(body));
        return jsonResult({ updated: true, rule });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_reset_customer_credit_rule_override",
    {
      title: "Clocknext: reset a customer's credit rule override",
      description: [
        "Put a credit rule back to its own values for one customer: removes their override, whether it turned the rule off or on or changed what it charges. The customer then follows the rule's default status (enableByDefault) again.",
        "",
        "Rules:",
        `- ${TWO_IDS}`,
        "- The rule itself and every other customer are not changed.",
        "- Safe to repeat: when the customer has no override there is nothing to reset and it still succeeds.",
        "- Needs the Credit rules feature (403 naming CREDIT_RULES). An unknown customer or rule is a 404.",
        "- The answer is { reset: true, rule }, with `override` null and `enabled` back to the rule's enableByDefault.",
      ].join("\n"),
      inputSchema: { customerId, externalId, ruleId: ruleId("clocknext_list_customer_credit_rules") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const customer = customerRef(args);
        if (typeof customer === "string") return errorResult(customer);
        const rule = await cnk.customerRuleOverrides.credit.reset(customer, args.ruleId);
        return jsonResult({ reset: true, rule });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  // ----------------------------------------------------------------- unit rules

  server.registerTool(
    "clocknext_list_customer_unit_rules",
    {
      title: "Clocknext: list a customer's unit rules",
      description: [
        "List the unit rules a customer has, each with their `override` (null when they have none). Read this before setting or resetting one.",
        "",
        "Rules:",
        `- ${TWO_IDS}`,
        "- Only rules of units on the customer's subscription are listed (a private unit only for its holder). Setting an override works on any rule of the workspace, listed or not.",
        "- Each rule is the unit rule (conditions, mode PRICE or MARGIN, priority, isActive, enableByDefault) plus `override`: { enabled, pricePerUnitOverride, marginOverride } or null, and `enabled`: the state that counts for this customer (the override's enabled, else the rule's enableByDefault).",
        "- Needs the Unit rules feature; a locked feature is a 403 naming UNIT_RULES. An unknown customer is a 404.",
      ].join("\n"),
      inputSchema: { customerId, externalId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const customer = customerRef(args);
        if (typeof customer === "string") return errorResult(customer);
        const rules = await cnk.customerRuleOverrides.unit.list(customer);
        return jsonResult({ count: rules.length, rules });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_set_customer_unit_rule_override",
    {
      title: "Clocknext: set a customer's unit rule override",
      description: [
        "Turn a unit rule off for one customer, or change what it charges them. Only this customer is affected; the rule and every other customer stay as they are.",
        "",
        "Rules:",
        `- ${TWO_IDS}`,
        "- enabled: false turns the rule off for this customer only (the next matching rule, or the unit's own price, applies to them); it is not the rule's own isActive, which clocknext_update_unit_rule changes for everyone.",
        "- A PRICE rule takes pricePerUnitOverride (USD per unit, 0 to 1,000,000; 0 makes it free). A MARGIN rule takes marginOverride (percent on the unit's provider cost per unit, -100 to 1,000,000,000). A value of the other mode is refused (400): read the rule's mode with clocknext_list_customer_unit_rules first.",
        "- enabled: true turns the rule on for this customer; on a rule that is Disabled by default (enableByDefault false) that is a real override and stays. The state the rule has by default (enableByDefault), sent with no value, is a reset: the override is removed. Setting again replaces the earlier override, so it is safe to repeat.",
        "- Works on any rule of the workspace, held by the customer or not.",
        "- It changes what the customer pays on the next signal. Tell the user which customer and rule, and what it will charge.",
        "- Needs the Unit rules feature (403 naming UNIT_RULES). An unknown customer or rule is a 404.",
        "- The answer is { updated: true, rule }: the rule as the customer has it now, with `override` and `enabled`.",
      ].join("\n"),
      inputSchema: {
        customerId,
        externalId,
        ruleId: ruleId("clocknext_list_customer_unit_rules"),
        enabled,
        pricePerUnitOverride: z
          .number()
          .min(0)
          .max(1_000_000)
          .optional()
          .describe("PRICE rule only: USD per unit to charge this customer instead, 0 to 1,000,000 (decimals allowed)."),
        marginOverride: z
          .number()
          .min(-100)
          .max(1_000_000_000)
          .optional()
          .describe("MARGIN rule only: the margin in percent for this customer instead, -100 to 1,000,000,000."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const { customerId: cid, externalId: ext, ruleId: rid, ...body } = args as Record<string, unknown> & { ruleId: string };
        const customer = customerRef({ customerId: cid as string | undefined, externalId: ext as string | undefined });
        if (typeof customer === "string") return errorResult(customer);
        const rule = await cnk.customerRuleOverrides.unit.set(customer, rid, sentOnly(body));
        return jsonResult({ updated: true, rule });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_reset_customer_unit_rule_override",
    {
      title: "Clocknext: reset a customer's unit rule override",
      description: [
        "Put a unit rule back to its own values for one customer: removes their override, whether it turned the rule off or on or changed what it charges. The customer then follows the rule's default status (enableByDefault) again.",
        "",
        "Rules:",
        `- ${TWO_IDS}`,
        "- The rule itself and every other customer are not changed.",
        "- Safe to repeat: when the customer has no override there is nothing to reset and it still succeeds.",
        "- Needs the Unit rules feature (403 naming UNIT_RULES). An unknown customer or rule is a 404.",
        "- The answer is { reset: true, rule }, with `override` null and `enabled` back to the rule's enableByDefault.",
      ].join("\n"),
      inputSchema: { customerId, externalId, ruleId: ruleId("clocknext_list_customer_unit_rules") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const customer = customerRef(args);
        if (typeof customer === "string") return errorResult(customer);
        const rule = await cnk.customerRuleOverrides.unit.reset(customer, args.ruleId);
        return jsonResult({ reset: true, rule });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );
}
