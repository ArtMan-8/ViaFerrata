import assert from "node:assert/strict";
import test from "node:test";

import { parseDocumentMetadata, readDocumentIdentity } from "./metadata.ts";

void test("identity extraction accepts incomplete fields while full metadata validation reports them", () => {
  const input = {
    file: "intent.md",
    raw: "---\nid: change-000042/intent\nstatus: unknown\n---\n# Черновик\nTODO(VF)\n",
  };
  const identity = readDocumentIdentity(input);
  assert.equal(identity.value?.identity.id, "change-000042/intent");
  assert.deepEqual(identity.diagnostics, []);
  const metadata = parseDocumentMetadata(input);
  assert.equal(metadata.value?.identity.id, identity.value?.identity.id);
  assert.deepEqual(
    metadata.diagnostics.map((d) => d.ruleId),
    ["calendar-date", "calendar-date", "state-fields"],
  );
  assert.deepEqual(readDocumentIdentity(input), identity);
  for (const raw of ["# Нет YAML", "---\nid: invalid\n---\n# Ошибка"]) {
    const result = readDocumentIdentity({ file: "invalid.md", raw });
    assert.equal(result.value, null);
    assert.equal(result.diagnostics.length, 1);
  }
});

for (const [id, allowed] of [
  ["change-000001/intent", []],
  ["change-000001/spec", []],
  ["change-000001/plan", ["draft", "approved", "in_progress", "blocked", "completed"]],
  ["srs-000001", ["draft", "approved"]],
  ["adr-000001", ["draft", "approved"]],
  ["research-000001", ["draft", "completed"]],
] as const) {
  void test(`state-fields checks presence and scalar status for ${id}`, () => {
    const check = (fields: string) =>
      parseDocumentMetadata({
        file: id + ".md",
        raw: `---\nid: ${id}\ncreated: "2026-11-10"\nupdated: "2026-11-10"\n${fields}---\n# Экспорт\n`,
      }).diagnostics.map((d) => [d.ruleId, d.code]);
    const warning = [["state-fields", "W_FORM"]];
    assert.deepEqual(check(""), allowed.length ? warning : []);
    for (const status of [
      "draft",
      "approved",
      "in_progress",
      "blocked",
      "completed",
      "superseded",
      "cancelled",
      "null",
      "[draft]",
    ]) {
      assert.deepEqual(
        check(`status: ${status}\n`),
        (allowed as readonly string[]).includes(status) ? [] : warning,
        status,
      );
    }
    const valid = allowed.length ? `status: ${allowed[0]}\n` : "";
    assert.deepEqual(check(valid + "execution: null\n"), warning);
    assert.deepEqual(check(valid + "execution: not_started\n"), warning);
  });
}
