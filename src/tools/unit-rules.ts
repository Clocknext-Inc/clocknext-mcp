import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ClocknextApi } from "../api";
import { errMsg, errorResult, jsonResult } from "./util";

/**
 * Unit rule tools (SE-696) — list, get, create and update the rules that
 * change what a unit signal's units cost. The public API has no delete: a rule
 * is turned off with `isActive: false`.
 *
 * A unit's rules run in `priority` order (1 first); the first active rule whose
 * conditions match a signal charges its units at the rule's `pricePerUnit`
 * (USD, 0 to 1,000,000) instead of the unit's price. The quantity is not
 * changed (since 2026-12-13; a rule set a quantity before). The unit is named
 * by its id.
 */

const unitId = z.string().min(1).describe("The unit's id (from clocknext_list_units) — not its agentKey.");

const condition = z.object({
  fieldPath: z
    .string()
    .min(1)
    .describe(
      [
        "The unit signal field the condition reads:",
        "quantity — the quantity the signal sent (a number).",
        "customerId — a customer id of this workspace (EQ or NEQ only; archived customers are allowed). Refused (400) on a private unit: it has one customer.",
        "custom.<key> — a key of the signal's `custom` object; needs valueType.",
      ].join(" "),
    ),
  operator: z
    .enum(["EQ", "NEQ", "GT", "GTE", "LT", "LTE", "CONTAINS", "STARTS_WITH", "ENDS_WITH"])
    .describe("How the signal's value is compared with `value`."),
  valueType: z
    .enum(["STRING", "NUMBER", "BOOLEAN"])
    .optional()
    .describe("Required for a custom.<key> field only; a built-in field knows its type."),
  value: z.string().min(1).describe("Always a string, also for a number ('100')."),
  joiner: z
    .enum(["AND", "OR"])
    .nullable()
    .optional()
    .describe("Joins this condition to the one before it. Ignored on the first. Default AND. AND binds tighter than OR."),
});

const pricePerUnit = z
  .number()
  .min(0)
  .max(1_000_000)
  .describe(
    "USD per unit a matching signal sent, instead of the unit's price: 0 to 1,000,000, decimals allowed. 0 makes the signal free. The quantity is not changed.",
  );

const ruleFields = {
  name: z.string().min(1).max(120).describe("Rule name, 1–120 characters."),
  description: z.string().max(500).nullable().optional().describe("Up to 500 characters; null clears it."),
  pricePerUnit,
  isActive: z.boolean().optional().describe("Default true. false turns the rule off without deleting it."),
  priority: z
    .number()
    .int()
    .min(1)
    .nullable()
    .optional()
    .describe(
      "1 runs first. A number puts the rule there and the rules from there on move down one (they come back in `moved`). Left out, null or past the end: last.",
    ),
  conditions: z
    .array(condition)
    .min(1)
    .describe("At least one. The same conditions as another rule of the unit are refused (409)."),
};

/** Drops the fields left out; keeps `null`, which the API reads as "clear" or "keep the place". */
function sentOnly(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
}

export function registerUnitRuleTools(server: McpServer, cnk: ClocknextApi): void {
  server.registerTool(
    "clocknext_list_unit_rules",
    {
      title: "Clocknext: list unit rules",
      description: [
        "List a unit's rules in priority order (1 runs first). Each rule has its conditions, its pricePerUnit and isActive.",
        "",
        "Rules:",
        "- The first ACTIVE rule whose conditions match a unit signal charges its units at the rule's pricePerUnit instead of the unit's price; only one rule applies. A signal no rule matches is priced on the unit. The quantity is never changed.",
        "- Needs the Unit rules feature; a locked feature is a 403 naming UNIT_RULES.",
      ].join("\n"),
      inputSchema: { unitId },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ unitId: id }) => {
      try {
        const rules = await cnk.unitRules.list(id);
        return jsonResult({ count: rules.length, rules });
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_get_unit_rule",
    {
      title: "Clocknext: get unit rule",
      description: "One rule of a unit, with its conditions, pricePerUnit and priority (1 runs first).",
      inputSchema: { unitId, ruleId: z.string().min(1).describe("The rule's id (from clocknext_list_unit_rules).") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ unitId: id, ruleId }) => {
      try {
        return jsonResult(await cnk.unitRules.get(id, ruleId));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_create_unit_rule",
    {
      title: "Clocknext: create unit rule",
      description: [
        "Create a rule that sets the price of a unit's matching signals — e.g. charge any upload over 100 pages $0.25 a page (a bulk price), or charge trial signals (custom.plan = trial) 0 (free).",
        "",
        "Rules:",
        "- pricePerUnit: USD, 0 to 1,000,000; 0 makes the signal free. The signal's units are charged at it instead of the unit's price (flat, slab or volume); the quantity is not changed.",
        "- It changes what the customer pays on a metered (arrear) plan line. On an advance line the units are already paid for: it changes only the signal's recorded cost.",
        "- priority: 1 runs first. A number inserts the rule there and moves the rules from there on down one; left out puts it last. The answer has the new rule and `moved` (the other rules whose priority changed).",
        "- Conditions read quantity, customerId (a customer id of this workspace) or custom.<key> (needs valueType). They are joined by each one's joiner (AND by default).",
        "- The same conditions as another rule of the unit are refused (409 UNIT_RULE_DUPLICATE): change that rule with clocknext_update_unit_rule instead.",
        "- It takes effect on the next signal. Tell the user which signals it changes and what they will cost.",
      ].join("\n"),
      inputSchema: { unitId, ...ruleFields },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const { unitId: id, ...rest } = args as { unitId: string } & Record<string, unknown>;
        return jsonResult(await cnk.unitRules.create(id, sentOnly(rest)));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );

  server.registerTool(
    "clocknext_update_unit_rule",
    {
      title: "Clocknext: update unit rule",
      description: [
        "Change a unit rule. PARTIAL: only the fields sent change.",
        "",
        "Rules:",
        "- `conditions`, if sent, replaces the whole list: re-send every condition you want to keep (read them with clocknext_get_unit_rule).",
        "- priority: a number moves the rule there and the rules in between shift one place; null or left out keeps its place. The answer has the rule and `moved` (the other rules whose priority changed).",
        "- isActive: false turns the rule off, true turns it back on. There is no delete.",
      ].join("\n"),
      inputSchema: {
        unitId,
        ruleId: z.string().min(1).describe("The rule's id (from clocknext_list_unit_rules)."),
        name: ruleFields.name.optional(),
        description: ruleFields.description,
        pricePerUnit: pricePerUnit.optional(),
        isActive: ruleFields.isActive,
        priority: ruleFields.priority.describe("1 runs first. A number moves the rule there; null or left out keeps its place."),
        conditions: ruleFields.conditions.optional(),
      },
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const { unitId: id, ruleId, ...rest } = args as { unitId: string; ruleId: string } & Record<string, unknown>;
        const payload = sentOnly(rest);
        if (Object.keys(payload).length === 0) {
          return errorResult("Nothing to update — pass the unitId, the ruleId and at least one field to change.");
        }
        return jsonResult(await cnk.unitRules.update(id, ruleId, payload));
      } catch (err) {
        return errorResult(errMsg(err));
      }
    },
  );
}
