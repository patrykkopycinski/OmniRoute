import test from "node:test";
import assert from "node:assert/strict";

import {
  enforceOutputTokenBudget,
  MIN_MEANINGFUL_OUTPUT_TOKENS,
} from "../../open-sse/handlers/chatCore/outputTokenBudget.ts";

test("rejects a prompt that cannot leave one output token", () => {
  const result = enforceOutputTokenBudget({ max_tokens: 8192 }, 527_058, 128_000);

  assert.equal(result.ok, false);
  if (result.ok) assert.fail("expected the rejected output-budget branch");
  assert.equal(result.estimatedInputTokens, 527_058);
  assert.equal(result.contextLimit, 128_000);
  assert.deepEqual(result, {
    ok: false,
    estimatedInputTokens: 527_058,
    contextLimit: 128_000,
  });
});

test("caps a positive output budget to the target's remaining context", () => {
  const input = { messages: [], max_tokens: 12_000 };
  const result = enforceOutputTokenBudget(input, 127_000, 128_000);

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.body.max_tokens, 1_000);
  assert.equal(input.max_tokens, 12_000, "must not mutate the shared combo request body");
});

test("removes non-positive numeric output limits before upstream dispatch", () => {
  const result = enforceOutputTokenBudget(
    { max_tokens: -398_464, max_completion_tokens: 0 },
    1_000,
    128_000
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal("max_tokens" in result.body, false);
  assert.equal("max_completion_tokens" in result.body, false);
});

test("caps max_output_tokens to the target's remaining context", () => {
  const result = enforceOutputTokenBudget({ max_output_tokens: 12_000 }, 127_000, 128_000);

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.body.max_output_tokens, 1_000);
});

test("accepts a missing request body when output budget remains", () => {
  const result = enforceOutputTokenBudget(null, 1_000, 128_000);

  assert.deepEqual(result, {
    ok: true,
    body: {},
    availableOutputTokens: 127_000,
    adjustedFields: [],
    cappedBelowRequest: false,
    requestedOutputTokens: null,
  });
});

test("rejects when a Claude target's default output budget does not fit", () => {
  const result = enforceOutputTokenBudget({}, 70_000, 128_000, 64_000);

  assert.deepEqual(result, {
    ok: false,
    estimatedInputTokens: 70_000,
    contextLimit: 128_000,
  });
});

test("marks cappedBelowRequest only when a positive field was reduced below the request", () => {
  const capped = enforceOutputTokenBudget({ max_completion_tokens: 64_000 }, 117_338, 120_000);
  assert.equal(capped.ok, true);
  if (!capped.ok) return;
  assert.equal(capped.cappedBelowRequest, true);
  assert.equal(capped.requestedOutputTokens, 64_000);
  assert.equal(capped.body.max_completion_tokens, 2_662);

  const notBinding = enforceOutputTokenBudget({ max_completion_tokens: 2_000 }, 117_338, 120_000);
  assert.equal(notBinding.ok, true);
  if (!notBinding.ok) return;
  assert.equal(notBinding.cappedBelowRequest, false);
  assert.equal(notBinding.requestedOutputTokens, 2_000);
  assert.equal(notBinding.adjustedFields.length, 0);

  const removalOnly = enforceOutputTokenBudget({ max_completion_tokens: -1 }, 117_338, 120_000);
  assert.equal(removalOnly.ok, true);
  if (!removalOnly.ok) return;
  assert.equal(removalOnly.cappedBelowRequest, false);
  assert.equal(removalOnly.requestedOutputTokens, null);
});

test("cappedBelowRequest is binding at the MIN_MEANINGFUL_OUTPUT_TOKENS boundary", () => {
  const atThreshold = enforceOutputTokenBudget(
    { max_completion_tokens: 64_000 },
    120_000 - MIN_MEANINGFUL_OUTPUT_TOKENS,
    120_000
  );
  assert.equal(atThreshold.ok, true);
  if (!atThreshold.ok) return;
  assert.equal(atThreshold.availableOutputTokens, MIN_MEANINGFUL_OUTPUT_TOKENS);
  assert.equal(atThreshold.cappedBelowRequest, true);
  assert.equal(atThreshold.body.max_completion_tokens, MIN_MEANINGFUL_OUTPUT_TOKENS);

  const exactFit = enforceOutputTokenBudget(
    { max_completion_tokens: MIN_MEANINGFUL_OUTPUT_TOKENS },
    120_000 - MIN_MEANINGFUL_OUTPUT_TOKENS,
    120_000
  );
  assert.equal(exactFit.ok, true);
  if (!exactFit.ok) return;
  assert.equal(exactFit.cappedBelowRequest, false);
  assert.equal(exactFit.adjustedFields.length, 0);
});
