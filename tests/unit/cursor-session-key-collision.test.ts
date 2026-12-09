import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { CursorExecutor } from "../../open-sse/executors/cursor";
import { cursorSessionManager } from "../../open-sse/services/cursorSessionManager.ts";

function v(n: number): Buffer {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
}
function lenPrefixed(field: number, payload: Buffer): Buffer {
  return Buffer.concat([v((field << 3) | 2), v(payload.length), payload]);
}
function varintField(field: number, n: number): Buffer {
  return Buffer.concat([v(field << 3), v(n)]);
}
function connectFrame(payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}
function textDelta(text: string): Buffer {
  return lenPrefixed(1, lenPrefixed(1, lenPrefixed(1, Buffer.from(text, "utf8"))));
}
function execMcp(toolCallId: string, execMsgId: number): Buffer {
  const mcpArgs = Buffer.concat([
    lenPrefixed(5, Buffer.from("read_file")),
    lenPrefixed(3, Buffer.from(toolCallId)),
  ]);
  return lenPrefixed(2, Buffer.concat([varintField(1, execMsgId), lenPrefixed(11, mcpArgs)]));
}
function turnEnded(): Buffer {
  return lenPrefixed(1, lenPrefixed(14, Buffer.concat([varintField(1, 10), varintField(2, 5)])));
}

/** One h2 stream that releases the next scripted segment each time the driver attaches. */
function scriptedStream(segments: Buffer[]) {
  const req = Object.assign(new EventEmitter(), {
    close() {},
    pause() {},
    write: () => true,
    resume() {
      const wire = segments.shift();
      if (wire) setImmediate(() => req.emit("data", wire));
    },
  });
  const client = Object.assign(new EventEmitter(), { close() {} });
  return { status: 200, req, client, initialBytes: Buffer.alloc(0) };
}

const toolSegment = (label: string, execMsgId: number) =>
  Buffer.concat([
    connectFrame(textDelta(`calling ${label}`)),
    connectFrame(execMcp(`cursor-${label}`, execMsgId)),
  ]);
const finalSegment = (label: string) =>
  Buffer.concat([connectFrame(textDelta(`done ${label}`)), connectFrame(turnEnded())]);

test(
  "two conversations sharing a prompt prefix keep their own open sessions",
  { timeout: 30000 },
  async () => {
    // Cron and eval runs send identical system + first user messages and no
    // conversation_id, so both derive the same session key.
    const streams = [
      [toolSegment("a", 1), finalSegment("a")],
      [toolSegment("b", 1), finalSegment("b")],
    ];
    const executor = new CursorExecutor("cursor");
    const internals = executor as unknown as {
      buildRequest: () => Promise<{ body: Buffer; blobStore: Map<string, Buffer> }>;
      openH2: () => Promise<ReturnType<typeof scriptedStream>>;
    };
    let opens = 0;
    internals.buildRequest = async () => ({ body: Buffer.alloc(0), blobStore: new Map() });
    // A cold start past the two scripted streams answers without the session.
    internals.openH2 = async () => scriptedStream(streams[opens++] ?? [finalSegment("cold")]);
    const realFetch = globalThis.fetch;
    const agentUrl = Buffer.from("https://api5.cursor.sh");
    globalThis.fetch = async () =>
      new Response(
        Uint8Array.from(
          lenPrefixed(27, Buffer.concat([lenPrefixed(1, agentUrl), lenPrefixed(2, agentUrl)]))
        ).buffer
      );

    const prefix = [
      { role: "system", content: "You are the nightly digest job." },
      { role: "user", content: "Summarise yesterday's failures." },
    ];
    const run = async (messages: Record<string, unknown>[]) => {
      const { response } = await executor.execute({
        model: "claude-opus-5-5-high",
        body: { messages },
        stream: false,
        credentials: { accessToken: "synthetic-token-collision" },
        signal: undefined,
        upstreamExtraHeaders: undefined,
        clientHeaders: undefined,
      });
      return response.json();
    };
    const followUp = (toolCallId: string) => [
      ...prefix,
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: toolCallId, type: "function", function: { name: "read_file", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: toolCallId, content: "file body" },
    ];

    try {
      const a1 = await run([...prefix]);
      const b1 = await run([...prefix]);
      const aCall = a1.choices[0].message.tool_calls?.[0]?.id;
      const bCall = b1.choices[0].message.tool_calls?.[0]?.id;
      assert.ok(aCall && bCall && aCall !== bCall);
      assert.equal(opens, 2);

      const a2 = await run(followUp(aCall));
      assert.ok(a2.choices, `follow-up a failed: ${JSON.stringify(a2).slice(0, 300)}`);
      assert.match(a2.choices[0].message.content, /done a/);
      const b2 = await run(followUp(bCall));
      assert.ok(b2.choices, `follow-up b failed: ${JSON.stringify(b2).slice(0, 300)}`);
      assert.match(b2.choices[0].message.content, /done b/);
      assert.equal(opens, 2, "each follow-up must resume its own h2 stream, not cold-start");
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(cursorSessionManager.size(), 0, "turn_ended closes both sessions");
  }
);
