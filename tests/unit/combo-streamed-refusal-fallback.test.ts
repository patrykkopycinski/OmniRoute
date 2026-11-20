import test from "node:test";
import assert from "node:assert/strict";

import { handleComboChat, validateResponseQuality } from "../../open-sse/services/combo.ts";
import { hasTrustedEmptyTurn, markEmptyTurnExecution } from "../../open-sse/utils/emptyTurnPolicy.ts";
import { resetAllCircuitBreakers } from "../../src/shared/utils/circuitBreaker.ts";

test.beforeEach(() => {
  resetAllCircuitBreakers();
});

const enc = new TextEncoder();

function createLog() {
  const entries: Array<Record<string, unknown>> = [];
  return {
    info: (tag: unknown, msg: unknown) => entries.push({ level: "info", tag, msg }),
    warn: (tag: unknown, msg: unknown) => entries.push({ level: "warn", tag, msg }),
    error: (tag: unknown, msg: unknown) => entries.push({ level: "error", tag, msg }),
    debug: (tag: unknown, msg: unknown) => entries.push({ level: "debug", tag, msg }),
    entries,
  };
}

function sse(frames: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const f of frames) c.enqueue(enc.encode(f));
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

const claudeEvent = (type: string, payload: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;

/** Anthropic-native refusal: message_start, message_delta(refusal), message_stop, no blocks. */
function claudeRefusalStream(): Response {
  return sse([
    claudeEvent("message_start", {
      message: { id: "msg_r", role: "assistant", content: [], usage: { input_tokens: 10 } },
    }),
    claudeEvent("message_delta", {
      delta: { stop_reason: "refusal" },
      usage: { output_tokens: 0 },
    }),
    claudeEvent("message_stop", {}),
  ]);
}

/** Anthropic-native empty turn: end_turn, zero blocks, zero output tokens. */
function claudeEmptyEndTurnStream(): Response {
  return sse([
    claudeEvent("message_start", {
      message: { id: "msg_e", role: "assistant", content: [], usage: { input_tokens: 10 } },
    }),
    claudeEvent("message_delta", {
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 0 },
    }),
    claudeEvent("message_stop", {}),
  ]);
}

const oaChunk = (delta: Record<string, unknown>, finish: string | null) =>
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** What chatCore emits to the combo after claude->openai translation of a refusal. */
function openAiContentFilterStream(): Response {
  return sse([
    oaChunk({ role: "assistant", content: "" }, null),
    oaChunk({}, "content_filter"),
    "data: [DONE]\n\n",
  ]);
}

function openAiEmptyStopStream(): Response {
  return sse([
    oaChunk({ role: "assistant", content: "" }, null),
    oaChunk({}, "stop"),
    "data: [DONE]\n\n",
  ]);
}

function okStream(content: string): Response {
  return sse([
    oaChunk({ role: "assistant", content }, null),
    oaChunk({}, "stop"),
    "data: [DONE]\n\n",
  ]);
}

function refusalJson(): Response {
  return new Response(
    JSON.stringify({
      id: "msg_r",
      object: "chat.completion",
      choices: [
        { index: 0, message: { role: "assistant", content: "" }, finish_reason: "content_filter" },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function okJson(content: string): Response {
  return new Response(
    JSON.stringify({
      id: "ok",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

async function runCombo(
  legs: Record<string, () => Response>,
  opts: { stream: boolean } = { stream: true }
) {
  const calls: string[] = [];
  const result = (await handleComboChat({
    body: { stream: opts.stream, messages: [{ role: "user", content: "hello" }] },
    combo: {
      name: "refusal-fallback",
      strategy: "priority",
      models: Object.keys(legs).map((model) => ({ model, weight: 0 })),
      config: { maxRetries: 0, retryDelayMs: 0 },
    },
    handleSingleModel: async (_b: unknown, modelStr: string) => {
      calls.push(modelStr);
      return legs[modelStr]();
    },
    isModelAvailable: async () => true,
    log: createLog(),
    settings: null,
    allCombos: null,
    relayOptions: null as never,
  } as never)) as Response;
  const bytes = await result.clone().text();
  return { calls, result, bytes };
}

const REFUSING_SHAPES: Array<[string, () => Response]> = [
  ["claude-shape refusal (stop_reason=refusal, zero blocks)", claudeRefusalStream],
  ["openai-shape content_filter with zero content (translated refusal)", openAiContentFilterStream],
  ["openai-shape empty stop with zero tokens", openAiEmptyStopStream],
  ["claude-shape end_turn with zero blocks and zero output tokens", claudeEmptyEndTurnStream],
];

for (const [label, make] of REFUSING_SHAPES) {
  test(`combo streamed: ${label} falls back, no bytes from failed leg`, async () => {
    const { calls, bytes } = await runCombo({
      "claude/claude-opus-5": make,
      "glm/glm-5.3": () => okStream("second leg content"),
    });
    assert.deepEqual(calls, ["claude/claude-opus-5", "glm/glm-5.3"]);
    assert.ok(
      bytes.includes("second leg content"),
      `client should get leg 2 content, got: ${bytes}`
    );
    assert.ok(!bytes.includes("refusal"), `no refusal bytes: ${bytes}`);
    assert.ok(!bytes.includes("content_filter"), `no content_filter bytes: ${bytes}`);
    assert.ok(!bytes.includes("msg_r") && !bytes.includes("msg_e"), `no leg-1 preamble: ${bytes}`);
  });
}

for (const [label, make] of REFUSING_SHAPES) {
  test(`peek: ${label} is invalid for an untrusted origin`, async () => {
    const r = await validateResponseQuality(make(), true, createLog());
    assert.equal(r.valid, false);
  });
}

test("peek: refusal / content_filter is never a trusted empty turn, even for a trusted origin", async () => {
  for (const make of [claudeRefusalStream, openAiContentFilterStream]) {
    const r = await validateResponseQuality(make(), true, createLog(), null, null, () => true);
    assert.equal(
      r.valid,
      false,
      "refusal/content_filter must fail over even when origin is trusted"
    );
  }
});

test("peek: [content_filter, stop] in one chunk is never a trusted empty turn (sticky non-stop finish_reason)", async () => {
  const mixed = () =>
    sse([
      oaChunk({ role: "assistant", content: "" }, null),
      `data: ${JSON.stringify({
        id: "c1",
        object: "chat.completion.chunk",
        choices: [
          { index: 0, delta: {}, finish_reason: "content_filter" },
          { index: 1, delta: {}, finish_reason: "stop" },
        ],
      })}\n\n`,
      "data: [DONE]\n\n",
    ]);
  const r = await validateResponseQuality(mixed(), true, createLog(), null, null, () => true);
  assert.equal(r.valid, false, "a later stop must not erase an earlier content_filter");
});

test("peek: [content_filter] then a separate [stop] chunk fails over for a trusted origin (normalStop is not sticky)", async () => {
  const chunk = (choices: unknown[]) =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices })}\n\n`;
  const marked = markEmptyTurnExecution(
    sse([
      oaChunk({ role: "assistant", content: "" }, null),
      chunk([{ index: 0, delta: {}, finish_reason: "content_filter" }]),
      chunk([{ index: 1, delta: {}, finish_reason: "stop" }]),
      "data: [DONE]\n\n",
    ]),
    "https://api.openai.com/v1/chat/completions",
    { connectionId: "c", apiKey: "k" }
  );
  const r = await validateResponseQuality(marked, true, createLog(), null, null, () =>
    hasTrustedEmptyTurn(marked)
  );
  assert.equal(r.valid, false, "a later stop-only chunk must not launder an earlier content_filter");
});

test("combo streamed: every leg refuses -> distinct content_filter refusal surfaced, not an empty-completion 502", async () => {
  const { calls, result, bytes } = await runCombo({
    "claude/claude-opus-5": openAiContentFilterStream,
    "claude/claude-sonnet-5": openAiContentFilterStream,
  });
  assert.deepEqual(calls, ["claude/claude-opus-5", "claude/claude-sonnet-5"]);
  assert.equal(result.status, 400);
  const body = JSON.parse(bytes) as {
    error: { code: string; type: string; message: string };
    diagnostics: { attempted: number; terminalReason: string };
  };
  assert.equal(body.error.code, "content_filter");
  assert.match(
    body.error.message,
    /claude\/claude-sonnet-5: content refusal — upstream refusal \(finish_reason: content_filter\)/
  );
  assert.doesNotMatch(body.error.message, /empty completion/);
  assert.equal(body.diagnostics.attempted, 2);
  assert.match(body.diagnostics.terminalReason, /upstream refusal \(finish_reason: content_filter\)/);
  assert.ok(!bytes.includes('"finish_reason"'), `no leg stream bytes leaked: ${bytes}`);
});

test("combo streamed: refusal then a provider error -> mixed kinds normalize to 502 without a code", async () => {
  const { calls, result, bytes } = await runCombo({
    "claude/claude-opus-5": openAiContentFilterStream,
    "glm/glm-5.3": () =>
      new Response(JSON.stringify({ error: { message: "upstream down" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      }),
  });
  assert.deepEqual(calls.slice(0, 2), ["claude/claude-opus-5", "glm/glm-5.3"]);
  assert.equal(result.status, 502);
  const body = JSON.parse(bytes) as { error: { code: string; message: string } };
  assert.notEqual(body.error.code, "content_filter");
  assert.match(body.error.message, /content refusal — upstream refusal/);
});

for (const [label, make, finish] of [
  ["claude-shape stop_reason=refusal", claudeRefusalStream, "refusal"],
  ["openai-shape finish_reason=content_filter", openAiContentFilterStream, "content_filter"],
] as const) {
  test(`peek: ${label} is reported as a request-scoped refusal, not an empty completion`, async () => {
    const r = await validateResponseQuality(make(), true, createLog());
    assert.equal(r.valid, false);
    assert.equal(r.reason, `upstream refusal (finish_reason: ${finish})`);
    assert.deepEqual(
      {
        code: r.upstreamFailure?.code,
        requestScoped: r.upstreamFailure?.requestScoped,
        retryable: r.upstreamFailure?.retryable,
      },
      { code: "content_filter", requestScoped: true, retryable: false }
    );
  });
}

test("non-stream: content_filter with no content is reported as a refusal", async () => {
  const r = await validateResponseQuality(refusalJson(), false, createLog());
  assert.equal(r.valid, false);
  assert.equal(r.reason, "upstream refusal (finish_reason: content_filter)");
  assert.equal(r.upstreamFailure?.code, "content_filter");
  assert.equal(r.upstreamFailure?.requestScoped, true);
});

test("peek: empty stop (not a refusal) keeps the empty-completion reason", async () => {
  const r = await validateResponseQuality(openAiEmptyStopStream(), true, createLog());
  assert.equal(r.valid, false);
  assert.equal(r.reason, "streaming openai terminated with empty completion");
  assert.equal(r.upstreamFailure, undefined);
});

test("combo non-streamed: every leg refuses -> content_filter refusal surfaced", async () => {
  const { result, bytes } = await runCombo(
    { "claude/claude-opus-5": refusalJson, "claude/claude-sonnet-5": refusalJson },
    { stream: false }
  );
  assert.equal(result.status, 400);
  const body = JSON.parse(bytes) as { error: { code: string; message: string } };
  assert.equal(body.error.code, "content_filter");
  assert.match(body.error.message, /content refusal — upstream refusal/);
});

test("combo streamed: content already forwarded keeps current behaviour (no mid-stream switch)", async () => {
  const { calls, bytes } = await runCombo({
    "claude/claude-opus-5": () =>
      sse([
        oaChunk({ role: "assistant", content: "partial" }, null),
        oaChunk({}, "content_filter"),
        "data: [DONE]\n\n",
      ]),
    "glm/glm-5.3": () => okStream("second leg content"),
  });
  assert.deepEqual(calls, ["claude/claude-opus-5"]);
  assert.ok(bytes.includes("partial"));
  assert.ok(!bytes.includes("second leg content"));
});

test("combo non-streamed: refusal JSON (content_filter, empty) falls back to next leg", async () => {
  const { calls, bytes } = await runCombo(
    {
      "claude/claude-opus-5": refusalJson,
      "glm/glm-5.3": () => okJson("second leg content"),
    },
    { stream: false }
  );
  assert.deepEqual(calls, ["claude/claude-opus-5", "glm/glm-5.3"]);
  assert.ok(bytes.includes("second leg content"), bytes);
});

test("combo streamed: trusted-origin content_filter terminal falls back (pins existing behaviour)", async () => {
  const { calls, bytes } = await runCombo({
    "claude/claude-opus-5": () =>
      markEmptyTurnExecution(
        openAiContentFilterStream(),
        "https://api.openai.com/v1/chat/completions",
        {
          connectionId: "c",
          apiKey: "k",
        }
      ),
    "glm/glm-5.3": () => okStream("second leg content"),
  });
  assert.deepEqual(calls, ["claude/claude-opus-5", "glm/glm-5.3"]);
  assert.ok(bytes.includes("second leg content"), bytes);
  assert.ok(!bytes.includes("content_filter"), bytes);
});
