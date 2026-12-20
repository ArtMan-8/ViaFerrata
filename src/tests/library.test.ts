import assert from "node:assert/strict";
import test from "node:test";

import { completionChecks } from "../commands/completion-checks.ts";
import { createDraft } from "../commands/new.ts";
import { validateProject } from "../commands/validate.ts";
import { loadConfig } from "../config.ts";
import { project, write } from "./helpers.ts";

void test("all six generated forms retain their structure and links after filling", async (t) => {
  const root = await project(t, false);
  await write(root, "viaferrata.toml", 'profile = "strict"\n');
  const config = await loadConfig(root);
  for (const type of ["change", "srs", "research", "adr"] as const) {
    const result = await createDraft(config, type, "Экспорт CSV");
    assert.equal(result.id, type + "-000001");
  }

  const draft = await validateProject(config);
  assert.equal(draft.documents.length, 6);
  assert.deepEqual(new Set(draft.diagnostics.map((d) => d.code)), new Set(["E_DRAFT_PLACEHOLDER"]));
  for (const { file, raw } of draft.documents) {
    assert(
      draft.diagnostics.some((d) => d.file === file),
      file,
    );
    assert.match(raw, /^status: draft$/m);
    assert.match(raw, /^# optional:/m);
    assert.match(raw, /<!-- optional:/);
    assert.doesNotMatch(raw, /\{\{/);
    // Keep optional sections, but remove author guidance and the inactive delta example.
    const text = raw
      .replace(/^# optional:[\s\S]*?(?=^---$)/m, "")
      .replace(/^[ \t]*<!--.*-->\n/gm, "")
      .replace(/^````markdown\n[\s\S]*?^````\n/m, "")
      .replace(/TODO\(VF\):[^\n]*/g, "Условие тестового примера.");
    await write(root, file, text);
  }

  const filled = await validateProject(config);
  assert.deepEqual(filled.diagnostics, []);
  const change = "change-000001/";
  for (const result of [draft, filled]) {
    const spec = result.index.documents.get(change + "spec");
    assert(spec?.metadata);
    assert.deepEqual(completionChecks(spec.raw.slice(spec.metadata.bodyOffset), spec.file), []);
    assert.deepEqual(spec.body?.locals, new Set(["R-1", "S-1", "DOD-1"]));
    assert.deepEqual(
      new Set(result.incoming.get(change + "spec/R-1")),
      new Set([
        { source: change + "intent/AC-1", kind: "Covers" },
        { source: change + "plan/P-1", kind: "Covers" },
      ]),
    );
    assert.deepEqual(result.incoming.get(change + "intent/AC-1"), [
      { source: change + "spec/S-1", kind: "Covers" },
    ]);
    assert.deepEqual(result.incoming.get(change + "plan/P-1"), [
      { source: change + "plan/P-2", kind: "Depends on" },
    ]);
    assert.deepEqual(result.incoming.get("srs-000001/R-1"), [
      { source: "srs-000001/S-1", kind: "Covers" },
    ]);
  }
});
