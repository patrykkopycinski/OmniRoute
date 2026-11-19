// Regression for the 2026-11-19 call_logs incident: streamed OpenAI-compat
// artifacts recorded finish_reason:"stop" while the upstream stream ended
// "length" (compaction truncated at a clamped budget). The onComplete artifact
// body hardcoded the finish reason instead of carrying the observed one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSSEStream } from "../../open-sse/utils/stream.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";

const enc = new TextEncoder();

type StreamOptions = Parameters<typeof createSSEStream>[0];

async function runPassthroughStream(onComplete: NonNullable<StreamOptions["onComplete"]>) {
  const stream = createSSEStream({
    mode: "passthrough" as const,
    body: { model: "m", messages: [{ role: "user", content: "hi" }], stream: true },
    sourceFormat: FORMATS.OPENAI,
    clientResponseFormat: FORMATS.OPENAI,
    provider: "test",
    onComplete,
  } as StreamOptions);
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const readAll = (async () => {
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  })();
  const chunk = (payload: unknown) =>
    writer.write(enc.encode(`data: ${JSON.stringify(payload)}\n\n`));
  await chunk({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content: "hello world" }, finish_reason: null }],
  });
  await chunk({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: {}, finish_reason: "length" }],
  });
  await chunk({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    choices: [],
    usage: { prompt_tokens: 125861, completion_tokens: 2662, total_tokens: 128523 },
  });
  await writer.write(enc.encode("data: [DONE]\n\n"));
  await writer.close();
  return readAll;
}

test("stored artifact carries the upstream finish_reason (length), not a hardcoded stop", async () => {
  let artifact: Record<string, unknown> | null = null;
  const text = await runPassthroughStream((complete) => {
    artifact = complete.responseBody as Record<string, unknown>;
  });
  const clientChunks = text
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
    .map((j) => JSON.parse(j));
  const clientFinish = clientChunks
    .map((c: { choices?: Array<{ finish_reason?: string }> }) => c.choices?.[0]?.finish_reason)
    .filter(Boolean)
    .pop();
  assert.equal(clientFinish, "length", "client stream must still end length");
  assert.ok(artifact, "onComplete must have fired");
  const choices = (artifact as { choices?: Array<{ finish_reason?: string }> }).choices;
  assert.ok(choices?.[0], "artifact must have choices[0]");
  assert.equal(choices[0].finish_reason, "length");
  assert.equal((artifact as { _streamed?: boolean })._streamed, true);
});

test("artifact falls back to stop only when the upstream omitted finish_reason", async () => {
  const stream = createSSEStream({
    mode: "passthrough" as const,
    body: { model: "m", messages: [{ role: "user", content: "hi" }], stream: true },
    sourceFormat: FORMATS.OPENAI,
    clientResponseFormat: FORMATS.OPENAI,
    provider: "test",
    onComplete: (complete) => {
      const choices = (complete.responseBody as { choices: Array<{ finish_reason: string }> })
        .choices;
      assert.equal(choices[0].finish_reason, "stop");
    },
  } as StreamOptions);
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const readAll = (async () => {
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
  })();
  const chunk = (payload: unknown) =>
    writer.write(enc.encode(`data: ${JSON.stringify(payload)}\n\n`));
  await chunk({
    id: "chatcmpl-2",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content: "no finish frame" }, finish_reason: null }],
  });
  await writer.write(enc.encode("data: [DONE]\n\n"));
  await writer.close();
  await readAll;
});
