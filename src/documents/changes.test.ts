import assert from "node:assert/strict";
import test from "node:test";

import { source } from "../tests/document-data.ts";
import { parseDocumentBody } from "./markdown.ts";
import { parseDocumentMetadata } from "./metadata.ts";

function parsed(body: string) {
  const input = source(
    "change-000001/spec",
    `# Формат\n\n## Requirements\n\n### R-1: Изменить формат\n\n${body}\n\n## Definition of Done\nПроверить.`,
  );
  const metadata = parseDocumentMetadata(input).value!;
  const { value, diagnostics } = parseDocumentBody(input, metadata);
  return {
    input,
    references: value.references,
    diagnostics: diagnostics.filter((d) => d.code !== "W_FORM"),
  };
}

void test("Changes binds one operation per nested item and preserves raw offsets", () => {
  const { input, references, diagnostics } = parsed(
    "[srs-000001/R-1]\r\n\r\n- Changes:\r\n  - modify [srs-000001/R-1]\r\n  - remove [srs-000002/R-3]\r\n  - add [srs-000001/R-2]",
  );
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(
    references.map((r) => [r.operation, r.owner, r.key]),
    [
      [undefined, undefined, undefined],
      ["modify", "R-1", "Changes"],
      ["remove", "R-1", "Changes"],
      ["add", "R-1", "Changes"],
    ],
  );
  for (const ref of references) {
    assert(input.raw.startsWith("[" + ref.value + "]", ref.offset));
  }
});

void test("Changes rejects malformed operations, targets and owners without granting exceptions", () => {
  for (const [text, code] of [
    ["- Changes:", "E_REFERENCE_SYNTAX"],
    ["1. Changes:\n   - remove [srs-000001/R-1]", "E_REFERENCE_SYNTAX"],
    ["1) Changes:\n   - remove [srs-000001/R-1]", "E_REFERENCE_SYNTAX"],
    ["- Changes\n  - add [srs-000001/R-2]", "E_REFERENCE_SYNTAX"],
    ["- Changes:\n  - [srs-000001/R-1]", "E_REFERENCE_SYNTAX"],
    ["- Changes: add [srs-000001/R-1]", "E_REFERENCE_SYNTAX"],
    ["- Changes:\n  - add [srs-000001/R-1] [srs-000002/R-1]", "E_REFERENCE_SYNTAX"],
    ["- Changes:\n  - replace [srs-000001/R-1]", "E_REFERENCE_SYNTAX"],
    ["- Changes:\n  - modify srs-000001/R-1", "E_REFERENCE_SYNTAX"],
    ["- Changes:\n  - add [srs-000000/R-1]", "E_REFERENCE_SYNTAX"],
    ["- Changes:\n  - add [srs-000001/S-1]", "E_FIELD"],
    ["- Changes:\n  - add [srs-000001]", "E_FIELD"],
    ["- Changes:\n  - remove [change-000001/spec/R-1]", "E_FIELD"],
    ["## Scenarios\n\n### S-1: CSV\n\n- Changes:\n  - add [srs-000001/R-1]", "E_FIELD"],
  ]) {
    const { references, diagnostics } = parsed(text);
    assert(
      diagnostics.some((d) => d.code === code),
      text,
    );
    assert(!references.some((ref) => ref.operation), text);
  }
});

void test("prose, quoted lists, code and HTML examples do not declare Changes", () => {
  const example = "- Changes:\n  - add [srs-000001/R-1]";
  const { references, diagnostics } = parsed(
    [
      "Changes: add [srs-000001/R-1]",
      "```markdown\n" + example + "\n```",
      "> " + example.replace("\n", "\n> "),
      "<!--\n" + example + "\n-->",
    ].join("\n\n"),
  );
  assert.deepEqual(diagnostics, []);
  assert.equal(references.length, 1);
  assert.equal(references[0].operation, undefined);
});
