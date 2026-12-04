// Regression for the 2026-11-19 call_logs incident: streamed artifacts recorded
// finish_reason:"stop" while the client stream ended "length". The onComplete
// responseBody hardcoded the finish reason instead of carrying the observed one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSSEStream } from "../../open-sse/utils/stream.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

const enc = new TextEncoder();

type StreamOptions = NonNullable<Parameters<typeof createSSEStream>[0]>;
type Artifact = { choices?: Array<{ finish_reason?: string }>; _streamed?: boolean };

async function runStream(
  options: Partial<StreamOptions>,
  frames: unknown[]
): Promise<{ artifact: Artifact | null; clientText: string }> {
  let artifact: Artifact | null = null;
  const stream = createSSEStream({
    ...options,
    onComplete: (complete: { responseBody?: unknown }) => {
      artifact = complete.responseBody as Artifact;
    },
  } as StreamOptions) as TransformStream<Uint8Array, Uint8Array>;
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const drain = (async () => {
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  })();
  for (const frame of frames) {
    await writer.write(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
  }
  await writer.write(enc.encode("data: [DONE]\n\n"));
  await writer.close();
  const clientText = await drain;
  return { artifact, clientText };
}

const passthroughOptions = {
  mode: "passthrough" as const,
  body: { model: "m", messages: [{ role: "user", content: "hi" }], stream: true },
  sourceFormat: FORMATS.OPENAI,
  clientResponseFormat: FORMATS.OPENAI,
  provider: "test",
};

const chunk = (choice: Record<string, unknown>) => ({
  id: "chatcmpl-1",
  object: "chat.completion.chunk",
  choices: [{ index: 0, ...choice }],
});

function clientFinishReasons(text: string): string[] {
  return text
    .split("\n\n")
    .filter((b) => b.includes("data:"))
    .map((b) =>
      b
        .split("\n")
        .find((l) => l.startsWith("data:"))!
        .slice(5)
        .trim()
    )
    .filter((j) => j && j !== "[DONE]")
    .map((j) => JSON.parse(j).choices?.[0]?.finish_reason)
    .filter(Boolean);
}

test("passthrough artifact carries the upstream finish_reason (length), not a hardcoded stop", async () => {
  const { artifact, clientText } = await runStream(passthroughOptions, [
    chunk({ delta: { content: "hello world" }, finish_reason: null }),
    chunk({ delta: {}, finish_reason: "length" }),
    {
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 125861, completion_tokens: 2662, total_tokens: 128523 },
    },
  ]);
  assert.deepEqual(clientFinishReasons(clientText), ["length"], "client stream must end length");
  assert.ok(artifact, "onComplete must have fired");
  assert.equal(artifact.choices?.[0]?.finish_reason, "length");
  assert.equal(artifact._streamed, true);
});

test("passthrough artifact falls back to stop only when the upstream omitted finish_reason", async () => {
  const { artifact } = await runStream(passthroughOptions, [
    chunk({ delta: { content: "no finish frame" }, finish_reason: null }),
  ]);
  assert.ok(artifact, "onComplete must have fired");
  assert.equal(artifact.choices?.[0]?.finish_reason, "stop");
});

test("passthrough artifact keeps the length finish even after tool-call deltas (truncation stays visible)", async () => {
  const { artifact } = await runStream(passthroughOptions, [
    chunk({
      delta: {
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "lookup", arguments: "{" },
          },
        ],
      },
      finish_reason: null,
    }),
    chunk({
      delta: { tool_calls: [{ index: 0, function: { arguments: '"q":1}' } }] },
      finish_reason: null,
    }),
    chunk({ delta: {}, finish_reason: "length" }),
  ]);
  assert.ok(artifact, "onComplete must have fired");
  assert.equal(artifact.choices?.[0]?.finish_reason, "length");
});

test("translate-mode artifact maps Claude stop_reason max_tokens to length", async () => {
  const { artifact } = await runStream(
    {
      sourceFormat: FORMATS.OPENAI,
      targetFormat: FORMATS.CLAUDE,
      model: "claude-test",
    },
    [
      {
        type: "message_start",
        message: { id: "msg_1", type: "message", role: "assistant", content: [] },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "cut off" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 7 } },
      { type: "message_stop" },
    ]
  );
  assert.ok(artifact, "onComplete must have fired");
  assert.equal(artifact.choices?.[0]?.finish_reason, "length");
});
