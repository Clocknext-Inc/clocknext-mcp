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
 * conditions match a signal charges its units at the rule's price instead of
 * the unit's price. The quantity is not changed (since 2026-12-13; a rule set
 * a quantity before). A PRICE rule (the default) charges `pricePerUnit` (USD,
 * 0 to 1,000,000); a MARGIN rule (2026-12-14) charges the unit's `basePrice` ×
 * (1 + `marginPercent` / 100). The unit is named by its id.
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

const mode = z
  .enum(["PRICE", "MARGIN"])
  .describe(
    "What the rule charges. PRICE (the default): pricePerUnit. MARGIN: the unit's provider cost per unit (basePrice) × (1 + marginPercent / 100); the unit needs a basePrice above 0.",
  );

const marginPercent = z
  .number()
  .min(-100)
  .max(1_000_000_000)
  .describe(
    "MARGIN rule only: the margin in percent on the unit's provider cost per unit (basePrice), -100 to 1,000,000,000. 25 charges each unit basePrice × 1.25.",
  );

const ruleFields = {
  name: z.string().min(1).max(120).describe("Rule name, 1–120 characters."),
  description: z.string().max(500).nullable().optional().describe("Up to 500 characters; null clears it."),
  mode: mode.optional(),
  pricePerUnit: pricePerUnit.optional().describe(`PRICE rule only (needed for it). ${pricePerUnit.description}`),
  marginPercent: marginPercent.optional(),
  isActive: z.boolean().optional().describe("Default true. false turns the rule off without deleting it."),
  enableByDefault: z
    .boolean()
    .optional()
    .describe(
      "Default true: the rule is Enabled for every customer that has no override of its own. false makes it Disabled by default: it applies to no customer until you turn it on for one (clocknext_set_customer_unit_rule_override with enabled: true). isActive still switches the rule off for everyone.",
    ),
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

/** A create sends the value of its mode, and only that one (the API refuses the rest with a 400). */
function ruleValueError(args: Record<string, unknown>): string | null {
  const margin = args.mode === "MARGIN";
  if (args.pricePerUnit !== undefined && args.marginPercent !== undefined) {
    return "A rule charges a price per unit or a margin, not both: send pricePerUnit (mode PRICE) or marginPercent (mode MARGIN).";
  }
  if (margin && args.marginPercent === undefined) return "A MARGIN rule needs marginPercent (-100 to 1,000,000,000).";
  if (!margin && args.pricePerUnit === undefined) {
    return "A PRICE rule needs pricePerUnit (USD, 0 to 1,000,000). For a margin on the unit's provider cost, send mode MARGIN with marginPercent.";
  }
  return null;
}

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
        "List a unit's rules in priority order (1 runs first). Each rule has its conditions, its mode (PRICE or MARGIN), its pricePerUnit (null on a MARGIN rule), its marginPercent (null on a PRICE rule), isActive and enableByDefault (the status customers with no override get: true Enabled, false Disabled).",
        "",
        "Rules:",
        "- The first ACTIVE rule whose conditions match a unit signal charges its units at the rule's price instead of the unit's price: pricePerUnit (PRICE) or the unit's basePrice × (1 + marginPercent / 100) (MARGIN). Only one rule applies. A signal no rule matches is priced on the unit. The quantity is never changed.",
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
      description: "One rule of a unit, with its conditions, mode (PRICE or MARGIN), pricePerUnit or marginPercent (the other is null), priority (1 runs first), isActive and enableByDefault (true: Enabled by default for customers with no override; false: Disabled).",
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
        "- mode PRICE (the default) with pricePerUnit: USD, 0 to 1,000,000; 0 makes the signal free. The signal's units are charged at it instead of the unit's price (flat, slab or volume); the quantity is not changed.",
        "- mode MARGIN with marginPercent (-100 to 1,000,000,000): each unit is charged the unit's provider cost per unit (basePrice) × (1 + marginPercent / 100). The unit needs a basePrice above 0 (read it with clocknext_get_unit; it is set on the unit in the Clocknext product), or the API refuses the rule (400).",
        "- Send the value of the rule's mode only: a price with a margin is refused.",
        "- It changes what the customer pays on a metered (arrear) plan line. On an advance line the units are already paid for: it changes only the signal's recorded cost.",
        "- priority: 1 runs first. A number inserts the rule there and moves the rules from there on down one; left out puts it last. The answer has the new rule and `moved` (the other rules whose priority changed).",
        "- Conditions read quantity, customerId (a customer id of this workspace) or custom.<key> (needs valueType). They are joined by each one's joiner (AND by default).",
        "- enableByDefault: true (the default) means the rule is Enabled for every customer that has no override of its own. false makes it Disabled by default: it applies to no customer until you turn it on for one (clocknext_set_customer_unit_rule_override with enabled: true). isActive is the master switch: an inactive rule applies to nobody.",
        "- The same conditions as another rule of the unit are refused (409 UNIT_RULE_DUPLICATE): change that rule with clocknext_update_unit_rule instead.",
        "- It takes effect on the next signal. Tell the user which signals it changes and what they will cost.",
      ].join("\n"),
      inputSchema: { unitId, ...ruleFields },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        const { unitId: id, ...rest } = args as { unitId: string } & Record<string, unknown>;
        const valueError = ruleValueError(rest);
        if (valueError) return errorResult(valueError);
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
        "- isActive: false turns the rule off for everyone, true turns it back on. There is no delete.",
        "- enableByDefault: changes the rule's default status for customers with no override. It is not retroactive: a customer that already has the unit on an active plan (a free or on-hold plan counts), through a package or as a private unit keeps the state it has now; every other customer follows the new value, also one that buys the plan later.",
        "- mode: a new mode drops the old mode's value, so send the new mode's value with it ({ mode: 'MARGIN', marginPercent: 25 } or { mode: 'PRICE', pricePerUnit: 0.2 }). A MARGIN rule needs a unit whose basePrice is above 0.",
      ].join("\n"),
      inputSchema: {
        unitId,
        ruleId: z.string().min(1).describe("The rule's id (from clocknext_list_unit_rules)."),
        name: ruleFields.name.optional(),
        description: ruleFields.description,
        mode: mode.optional(),
        pricePerUnit: pricePerUnit.optional().describe(`PRICE rule. ${pricePerUnit.description}`),
        marginPercent: marginPercent.optional(),
        isActive: ruleFields.isActive,
        enableByDefault: ruleFields.enableByDefault.describe(
          "true Enables, false Disables the rule by default for customers with no override. Not retroactive: a customer that has the unit on an active plan, through a package or as a private unit keeps the state it has now; every other customer follows the new value.",
        ),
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
