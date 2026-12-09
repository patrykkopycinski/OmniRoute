/**
 * The monthly USD cap in CURSOR-TEAM-SETUP.md fails closed on any metered call it
 * cannot price. Once docs/providers/cursor-team-pricing.json is applied, every
 * metered leg of the shared team combos must resolve to a price row.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const { updatePricing } = await import("../../src/lib/db/settings/pricing.ts");
const { calculateCostDetailed } = await import("../../src/lib/usage/costCalculator.ts");
const { isFlatRateProvider } = await import("../../src/lib/usage/flatRateProviders.ts");

const DOCS = path.join(process.cwd(), "docs/providers");
const combos = JSON.parse(fs.readFileSync(path.join(DOCS, "cursor-team-combos.json"), "utf8"));
const pricing = JSON.parse(fs.readFileSync(path.join(DOCS, "cursor-team-pricing.json"), "utf8"));

type Step = { model: string; providerId: string };

const legs: Step[] = combos.combos.flatMap((combo: { models: Step[] }) => combo.models);
const meteredLegs = legs.filter((leg) => !isFlatRateProvider(leg.providerId));
const tokens = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 };

test("only the Claude subscription legs are flat-rate", () => {
  const flat = legs.filter((leg) => isFlatRateProvider(leg.providerId));
  assert.deepEqual([...new Set(flat.map((leg) => leg.providerId))], ["claude"]);
});

test("every metered combo leg is priced once the team pricing file is applied", async () => {
  await updatePricing(pricing);
  for (const { providerId, model } of meteredLegs) {
    const upstreamModel = model.slice(model.indexOf("/") + 1);
    const cost = await calculateCostDetailed(providerId, upstreamModel, tokens);
    assert.equal(cost.priced, true, `${providerId} ${upstreamModel} has no price`);
    assert.ok(cost.costUsd > 0, `${providerId} ${upstreamModel} is priced at $0`);
  }
});
