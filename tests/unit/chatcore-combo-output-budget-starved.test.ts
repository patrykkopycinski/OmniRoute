// Regression for the starved-output combo leg incident (2026-11-19): a compaction
// leg landed on a target whose combo-resolved context limit (120,000) left only
// 2,662 tokens for output; enforceOutputTokenBudget silently clamped the client's
// max_completion_tokens (64,000) down to that, the upstream finished with
// finish_reason:"length" at exactly 2,662 tokens, and the client's compaction
// failed. A starved leg must fail the target so the combo loop fails over to the
// next tier; a pinned (non-combo) request keeps the historical silent clamp.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-starved-leg-"));
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const combosDb = await import("../../src/lib/db/combos.ts");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const { isContextOverflow400, isParamValidation400, isRequestScopedUpstreamFailure } =
  await import("../../open-sse/services/combo/comboPredicates.ts");

const PROVIDER = "starvedlegprov";
const MODEL = "starvedleg-model";
const LIMIT_ENV = "CONTEXT_LENGTH_STARVEDLEGPROV";
const LIMIT = 120_000;
const COMBO_NAME = "starvedleg-test-combo";

const originalFetch = globalThis.fetch;
const originalLimitEnv = process.env[LIMIT_ENV];
// The fixture prompt is sized in char/4 tokens; pin the gate divisor so the
// dense agent-JSON calibration does not push it over the context limit.
const originalGateCpt = process.env.OMNIROUTE_GATE_CHARS_PER_TOKEN;
process.env.OMNIROUTE_GATE_CHARS_PER_TOKEN = "4";

test.before(async () => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  process.env[LIMIT_ENV] = String(LIMIT);
  const compressionDb = await import("../../src/lib/db/compression.ts");
  await compressionDb.updateCompressionSettings({ enabled: false });
  await combosDb.createCombo({
    name: COMBO_NAME,
    models: [`${PROVIDER}/${MODEL}`],
  });
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: "unexpected" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
});

test.after(() => {
  globalThis.fetch = originalFetch;
  if (originalGateCpt === undefined) {
    delete process.env.OMNIROUTE_GATE_CHARS_PER_TOKEN;
  } else {
    process.env.OMNIROUTE_GATE_CHARS_PER_TOKEN = originalGateCpt;
  }
  if (originalLimitEnv === undefined) {
    delete process.env[LIMIT_ENV];
  } else {
    process.env[LIMIT_ENV] = originalLimitEnv;
  }
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// estimateTokens ~= chars/4 → ~117,338 estimated input tokens, leaving ~2,662.
const STARVED_CONTENT = "x".repeat(117_338 * 4);
// ~110,000 estimated input tokens → ~10,000 remain: the clamp binds but is not starved.
const ROOMY_CONTENT = "x".repeat(110_000 * 4);

function buildRequest(
  maxCompletionTokens: number,
  isCombo: boolean,
  content: string = STARVED_CONTENT
) {
  const body = {
    model: MODEL,
    messages: [{ role: "user", content }],
    stream: false,
    max_completion_tokens: maxCompletionTokens,
  };
  return {
    body,
    modelInfo: { provider: PROVIDER, model: MODEL, extendedContext: false },
    credentials: {
      apiKey: "sk-test",
      providerSpecificData: { baseUrl: "https://starvedleg.example.test" },
    },
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: new Headers({ accept: "application/json" }),
    },
    userAgent: "unit-test",
    isCombo,
    ...(isCombo ? { comboName: COMBO_NAME } : {}),
    log: { debug() {}, info() {}, warn() {}, error() {} },
  };
}

test("starved combo leg (binding clamp below 4096 remaining) fails the target for combo failover", async () => {
  const result = (await handleChatCore(buildRequest(64_000, true))) as {
    success: boolean;
    error?: string;
    rawMessage?: string;
    errorCode?: string;
  };
  assert.equal(result.success, false, "a starved combo leg must not dispatch");
  const message = result.rawMessage ?? result.error ?? "";
  assert.match(message, /Output budget starved/, `got: ${message}`);
  assert.match(message, /requested 64000 output tokens, only 2\d{3} remain after input/);
  assert.match(message, new RegExp(`120000 token context window`));
  assert.equal(result.errorCode, "context_length_exceeded");

  // The combo loop must treat the real message as a request-scoped, failover-eligible
  // context overflow, not a param-validation 400 and not a connection-health failure.
  assert.equal(isContextOverflow400(message), true);
  assert.equal(isParamValidation400(message), false);
  assert.equal(isRequestScopedUpstreamFailure({ code: "context_length_exceeded" }), true);
});

test("binding clamp that still leaves >= 4096 output tokens dispatches on a combo leg", async () => {
  const result = (await handleChatCore(buildRequest(64_000, true, ROOMY_CONTENT))) as {
    success: boolean;
  };
  assert.equal(result.success, true, "~10k tokens remain: clamped but usable, must dispatch");
});

test("non-binding clamp (client asked for less than what remains) still dispatches silently", async () => {
  const result = (await handleChatCore(buildRequest(2_000, true))) as { success: boolean };
  assert.equal(result.success, true, "2000 < 2662 remaining — not starved, dispatch normally");
});

test("pinned (non-combo) request keeps the historical silent clamp", async () => {
  const result = (await handleChatCore(buildRequest(64_000, false))) as { success: boolean };
  assert.equal(
    result.success,
    true,
    "direct requests have no next tier to fail over to — clamp silently as before"
  );
});
