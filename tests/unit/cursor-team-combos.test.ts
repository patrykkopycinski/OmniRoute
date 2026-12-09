/**
 * The shared team combos file (docs/providers/cursor-team-combos.json) must stay
 * importable through POST /api/combos/import and limited to the approved providers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { combosImportFileSchema, prepareComboImport } from "../../src/lib/combos/portable.ts";

const FILE = path.join(process.cwd(), "docs/providers/cursor-team-combos.json");
const ALLOWED_PROVIDERS = new Set([
  "claude",
  "cursor",
  "github",
  "codex",
  "openai-compatible-chat-elsgw",
]);

type Step = { kind?: string; model?: string; providerId?: string };

function loadFile() {
  const parsed = combosImportFileSchema.safeParse(JSON.parse(fs.readFileSync(FILE, "utf8")));
  assert.equal(parsed.success, true, "file matches the omniroute-combos-v1 schema");
  if (!parsed.success) throw new Error("unreachable");
  return parsed.data;
}

test("team combos file imports cleanly with every provider connected", () => {
  const file = loadFile();
  const result = prepareComboImport(file.combos, {
    existing: [],
    mode: "merge",
    knownProviders: new Set(ALLOWED_PROVIDERS),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value.toCreate.map((c) => c.name).sort(), [
    "best-coding-paid",
    "best-reasoning-paid",
  ]);
  assert.deepEqual(result.value.warnings, []);
});

test("team combos only route to the approved providers", () => {
  const file = loadFile();
  for (const combo of file.combos as Array<{ name: string; models: Step[] }>) {
    for (const step of combo.models) {
      assert.equal(step.kind, "model", `${combo.name}: plain model steps only`);
      assert.ok(
        ALLOWED_PROVIDERS.has(String(step.providerId)),
        `${combo.name}: provider ${step.providerId} is not approved`
      );
      assert.doesNotMatch(String(step.model), /^(zai|glm)\//, `${combo.name}: no zai legs`);
    }
  }
});

test("team combos still import without the gateway node, with a warning for that leg only", () => {
  const file = loadFile();
  const result = prepareComboImport(file.combos, {
    existing: [],
    mode: "merge",
    knownProviders: new Set(["claude", "cursor", "github", "codex"]),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.toCreate.length, 2);
  assert.ok(result.value.warnings.length > 0);
  for (const warning of result.value.warnings) {
    assert.match(warning, /openai-compatible-chat-elsgw/);
  }
});

test("team combos carry no ids, connection pins or credential-shaped keys", () => {
  const raw = fs.readFileSync(FILE, "utf8");
  assert.doesNotMatch(raw, /"(id|connectionId|allowedConnectionIds)"\s*:/);
  assert.doesNotMatch(raw, /"(apiKey|api_key|token|secret|password|authorization)"\s*:/i);
  assert.doesNotMatch(raw, /https?:\/\//, "no URLs in the public file");
});
