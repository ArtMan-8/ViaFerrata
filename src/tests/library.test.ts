import assert from "node:assert/strict";
import test from "node:test";

import { createDraft } from "../commands/new.ts";
import { validateProject } from "../commands/validate.ts";
import { loadConfig } from "../config.ts";
import { edit, project, write } from "./helpers.ts";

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
    const links = [...raw.matchAll(/^# (\w+):$/gm)].map((match) => match[1]);
    const expected = new Set(["research", "adr"]);
    if (file.endsWith("/spec.md")) {
      expected.add("srs");
      assert.match(raw, /^# srs:\n#   - srs-\d{6}$/m);
    } else if (!file.includes("/changes/")) {
      expected.add("supersedes");
    }
    if (file.endsWith("/intent.md")) {
      expected.add("issue");
      assert.match(raw, /^# issue:\n#   - https:\/\/tracker\.example\.org\/browse\/PROJ-123$/m);
    }
    assert.deepEqual(new Set(links), expected, file);
    assert(
      draft.diagnostics.some((d) => d.file === file),
      file,
    );
    assert.doesNotMatch(raw, /^execution:/m);
    if (/\/(intent|spec)\.md$/.test(file)) {
      assert.doesNotMatch(raw, /^status:/m);
    } else {
      assert.match(raw, /^status: draft$/m);
    }
    assert.match(raw, /^# optional:/m);
    assert.match(raw, /<!-- optional:/);
    assert.match(raw, /^# guidance:/m, file);
    assert.match(raw, /<!-- guidance:/, file);
    assert.doesNotMatch(raw, /\{\{/);
    // Keep optional sections, but remove author guidance and the inactive Changes example.
    const text = raw
      .replace(/^# (?:optional|guidance):[\s\S]*?(?=^---$)/m, "")
      .replace(/^[ \t]*<!--.*-->\n/gm, "")
      .replace(/^(`{3,})markdown\n[\s\S]*?^\1\n/m, "")
      .replace(/TODO\(VF\):[^\n]*/g, "Условие тестового примера.");
    await write(root, file, text);
  }

  const filled = await validateProject(config);
  assert.deepEqual(filled.diagnostics, []);
  const change = "change-000001/";
  for (const result of [draft, filled]) {
    const spec = result.index.documents.get(change + "spec");
    assert(spec?.metadata);
    assert.doesNotMatch(spec.raw.slice(spec.metadata.bodyOffset), /```yaml|completion_checks/);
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

  await t.test("a minimal change can cite its AC after both Covers links are updated", async () => {
    const dir = "viaferrata/changes/" + change;
    const ac = change + "intent/AC-1";
    await edit(root, dir + "spec.md", (s) =>
      s
        .replace(/### R-1:[\s\S]*?## Definition of Done/, `[${ac}]\n\n## Definition of Done`)
        .replace(/### DOD-1:[\s\S]*/, ""),
    );
    const broken = await validateProject(config);
    assert.equal(broken.diagnostics.length, 2);
    assert.deepEqual(
      new Set(broken.diagnostics.map((d) => [d.file, d.code])),
      new Set([
        [dir + "intent.md", "E_REFERENCE_TARGET"],
        [dir + "plan.md", "E_REFERENCE_TARGET"],
      ]),
    );

    await edit(root, dir + "intent.md", (s) =>
      s
        .replace(/## Examples[\s\S]*?## Acceptance Criteria/, "## Acceptance Criteria")
        .replace(/- Covers:\n  - .*\n/, ""),
    );
    await edit(root, dir + "plan.md", (s) =>
      s
        .replace(/## Technical Approach[\s\S]*?## Steps/, "## Steps")
        .replace(/  - Targets:.*\n/, "")
        .replace(change + "spec/R-1", ac)
        .replace(/- \[ \] P-2:[\s\S]*/, ""),
    );
    const minimal = await validateProject(config);
    assert.deepEqual(minimal.diagnostics, []);
    const spec = minimal.index.documents.get(change + "spec")?.body;
    assert.deepEqual(spec?.locals, new Set());
    assert.deepEqual(
      spec?.references.map((ref) => ref.value),
      [ac],
    );
    assert.deepEqual(minimal.incoming.get(ac), [{ source: change + "plan/P-1", kind: "Covers" }]);
  });

  await t.test("standalone forms can omit optional sections and retain their links", async () => {
    const srs = "viaferrata/specs/srs-000001.md";
    const research = "viaferrata/research/research-000001.md";
    const adr = "viaferrata/adr/adr-000001.md";
    const link = draft.index.documents.get("adr-000001")?.raw.match(/^# research:\n#   - .+$/m);
    assert(link);
    await edit(root, srs, (s) => s.replace(/## Scenarios[\s\S]*/, ""));
    await edit(root, research, (s) =>
      s
        .replace(/## Options and Trade-offs[\s\S]*?## Conclusion/, "## Conclusion")
        .replace(/## Limitations and Open Questions[\s\S]*/, ""),
    );
    await edit(root, adr, (s) =>
      s
        .replace("status: draft", "status: draft\n" + link[0].replace(/^# /gm, ""))
        .replace(/## Decision Drivers[\s\S]*?## Decision Outcome/, "## Decision Outcome")
        .replace(/- Хорошо:[\s\S]*?### Confirmation/, "### Confirmation")
        .replace(/## Pros and Cons of the Options[\s\S]*/, ""),
    );
    const minimal = await validateProject(config);
    assert.deepEqual(minimal.diagnostics, []);
    assert.deepEqual(minimal.index.documents.get("srs-000001")?.body?.locals, new Set(["R-1"]));
    assert.equal(minimal.incoming.has("srs-000001/R-1"), false);
    const decision = minimal.index.documents.get("adr-000001");
    assert.deepEqual(decision?.metadata?.fields.research, ["research-000001"]);
  });
});
