/**
 * CURSOR-TEAM-SETUP.md caps metered spend with a $1000 monthly per-key budget.
 * Once that budget is spent, the metered legs of the shared team combos must be
 * refused, and the flat-rate Claude legs must keep serving.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const costRules = await import("../../src/domain/costRules.ts");
const { checkMeteredBudgetForProvider } = await import(
  "../../src/lib/usage/meteredBudgetPolicy.ts"
);

const combos = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "docs/providers/cursor-team-combos.json"), "utf8")
);
const providers: string[] = [
  ...new Set<string>(
    combos.combos.flatMap((combo: { models: { providerId: string }[] }) =>
      combo.models.map((leg) => leg.providerId)
    )
  ),
];
const KEY = "team-key";

function monthlyBudget(spentUsd: number) {
  costRules.resetCostData();
  costRules.setBudget(KEY, { monthlyLimitUsd: 1000, resetInterval: "monthly" });
  if (spentUsd > 0) costRules.recordCost(KEY, spentUsd);
}

test.after(() => costRules.resetCostData());

test("under the cap every combo provider is eligible", () => {
  monthlyBudget(999);
  for (const providerId of providers) {
    assert.equal(checkMeteredBudgetForProvider(KEY, providerId).allowed, true, providerId);
  }
});

test("over the cap only the Claude subscription legs stay eligible", () => {
  monthlyBudget(1000.01);
  const allowed = providers.filter((p) => checkMeteredBudgetForProvider(KEY, p).allowed);
  assert.deepEqual(allowed, ["claude"]);
});

test("an unpriced metered call closes the month for metered legs only", () => {
  monthlyBudget(0);
  costRules.recordUnpricedBudgetUsage(KEY, { provider: "cursor", model: "unknown" });
  assert.equal(checkMeteredBudgetForProvider(KEY, "cursor").allowed, false);
  assert.equal(checkMeteredBudgetForProvider(KEY, "claude").allowed, true);
});
