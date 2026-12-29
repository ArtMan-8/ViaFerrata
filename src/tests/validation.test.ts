import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { validateProject } from "../commands/validate.ts";
import { loadConfig } from "../config.ts";
import {
  runMocked,
  fixtureRoot,
  project,
  run,
  write,
  edit,
  snapshot,
  objectValue,
} from "./helpers.ts";

const intentPath = "viaferrata/changes/change-000042/intent.md";
const planPath = "viaferrata/changes/change-000042/plan.md";
const specPath = "viaferrata/changes/change-000042/spec.md";

for (const documentsRoot of ["viaferrata", "docs/process"]) {
  for (const folder of ["changes", "archive/changes"]) {
    void test(`empty change directory is diagnosed under ${documentsRoot}/${folder}`, async (t) => {
      const root = await project(t, false);
      await write(
        root,
        "viaferrata.toml",
        `profile = "lite"\ndocuments_root = "${documentsRoot}"\n`,
      );
      assert.equal((await runMocked(t, ["validate"], root)).status, 0);
      const directory = `${documentsRoot}/${folder}/change-000050`;
      await fs.mkdir(path.join(root, directory), { recursive: true });
      const before = await snapshot(root);
      const result = await runMocked(t, ["validate"], root);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stderr.match(/E_STRUCTURE/g)?.length, 3);
      for (const type of ["intent", "spec", "plan"]) {
        assert(
          result.stderr
            .split("\n")
            .some(
              (line) =>
                line.startsWith(`${directory}:1:1 E_STRUCTURE:`) && line.includes(`${type}.md`),
            ),
          result.stderr,
        );
      }
      assert.deepEqual(await snapshot(root), before);
      const created = await runMocked(t, ["new", "change", "Следующая задача"], root);
      assert.equal(created.status, 0, created.stdout);
      assert.match(created.stdout, /change-000051/);
    });
  }
}

void test("non-Markdown residue and malformed document do not hide an incomplete bundle", async (t) => {
  const root = await project(t, false);
  await write(root, "viaferrata/changes/change-000009/residue.txt", "partial write");
  assert.equal(run(["validate"], root).status, 1);
  await write(root, "viaferrata/changes/change-000009/intent.md", "# Нет метаданных\n");
  const result = run(["validate"], root);
  assert.equal(result.status, 1, result.text);
  assert.match(result.text, /E_YAML/);
  assert.match(result.text, /E_STRUCTURE/);
});

void test("complete existing bundle still requires missing members", async (t) => {
  const root = await project(t);
  await fs.unlink(path.join(root, specPath));
  await fs.unlink(path.join(root, planPath));
  const result = run(["validate"], root);
  assert.equal(result.status, 1, result.text);
  assert.match(result.text, /E_STRUCTURE: \[complete-change\] Нет обязательного spec\.md/);
  assert.match(result.text, /E_STRUCTURE: \[complete-change\] Нет обязательного plan\.md/);
});

void test("only immediate directories with valid change numbers define empty bundles", async (t) => {
  const root = await project(t, false);
  for (const name of ["change-000000", "change-1000000", "notes/change-000001"]) {
    await fs.mkdir(path.join(root, "viaferrata/changes", name), {
      recursive: true,
    });
  }
  await write(root, "viaferrata/changes/change-000002", "reserved filename");
  const result = run(["validate"], root);
  assert.equal(result.status, 0, result.text);
});

for (const value of [" ", "   ", "\u00a0"]) {
  void test(`whitespace documents_root rejected before writes: ${JSON.stringify(value)}`, async (t) => {
    const root = await project(t, false);
    await write(root, "viaferrata.toml", `profile = "lite"\ndocuments_root = "${value}"\n`);
    const before = await snapshot(root);
    for (const args of [["validate"], ["new", "change", "Ошибка конфигурации"]]) {
      const result = run(args, root);
      assert.equal(result.status, 2, result.text);
      assert.match(result.text, /E_CONFIG/);
    }
    assert.deepEqual(await snapshot(root), before);
  });
}

void test("nonempty documents_root retains leading, internal and trailing spaces", async (t) => {
  const root = await project(t, false);
  await write(root, "viaferrata.toml", 'profile = "lite"\ndocuments_root = " my docs "\n');
  const result = run(["new", "change", "Путь с пробелами"], root);
  assert.equal(result.status, 0, result.text);
  assert((await fs.stat(path.join(root, " my docs /changes/change-000001/intent.md"))).isFile());
  const checked = run(["validate"], root);
  assert.equal(checked.status, 1, checked.text);
  assert.match(checked.text, /E_DRAFT_PLACEHOLDER/);
  assert(!checked.text.includes("E_CONFIG"));
});

interface ValidationCase {
  name: string;
  overlay?: string;
  remove?: string[];
  exitCode: number;
  errors: { path: string; code: string }[];
  warnings: { path: string; code: string }[];
}
// Independently authored test data, kept separate from the runtime parser.
const rawCases: unknown = JSON.parse(
  await fs.readFile(path.join(fixtureRoot, "cases.json"), "utf8"),
);
assert(Array.isArray(rawCases));
const cases = rawCases.map((value: unknown): ValidationCase => {
  objectValue(value);
  assert(typeof value.name === "string" && typeof value.exitCode === "number");
  assert(value.overlay === undefined || typeof value.overlay === "string");
  const remove = value.remove;
  assert(
    remove === undefined ||
      (Array.isArray(remove) && remove.every((item: unknown) => typeof item === "string")),
  );
  function diagnostics(items: unknown) {
    assert(Array.isArray(items));
    return items.map((item: unknown) => {
      objectValue(item);
      assert(typeof item.path === "string" && typeof item.code === "string");
      return { path: item.path, code: item.code };
    });
  }
  return {
    name: value.name,
    exitCode: value.exitCode,
    overlay: value.overlay,
    remove,
    errors: diagnostics(value.errors),
    warnings: diagnostics(value.warnings),
  };
});
for (const fixture of cases) {
  void test(`independent fixture: ${fixture.name}`, async (t) => {
    const root = await project(t);
    if (fixture.overlay) {
      await fs.cp(path.join(fixtureRoot, fixture.overlay), root, {
        recursive: true,
      });
    }
    for (const file of fixture.remove ?? []) {
      await fs.unlink(path.join(root, file));
    }
    const result = run(["validate"], root);
    assert.equal(result.status, fixture.exitCode, result.text);
    assert.match(result.stdout, /vf validate проверяет структуру документов и связи между ними/);
    for (const expected of [...fixture.errors, ...fixture.warnings]) {
      assert(
        result.text
          .split("\n")
          .some((line) => line.startsWith(expected.path + ":") && line.includes(expected.code)),
        result.text,
      );
    }
    if (fixture.exitCode === 0) {
      assert(!/\bE_[A-Z_]+\b/.test(result.text), result.text);
    }
    assert(!result.text.includes("at Module"), result.text);
    if (fixture.name === "strict-structural-only") {
      assert.match(result.text, /Профиль: strict/);
      assert.match(result.stdout, /Включено правило plan-requirement-coverage/);
    }
  });
}

void test("validate twice leaves bytes, paths, dates and mtime unchanged", async (t) => {
  const root = await project(t);
  const before = await snapshot(root);
  assert.equal(run(["validate"], root).status, 0);
  assert.equal(run(["validate"], root).status, 0);
  assert.deepEqual(await snapshot(root), before);
});

void test("BOM and CRLF accepted without rewriting", async (t) => {
  const root = await project(t);
  await edit(root, intentPath, (s) => "\uFEFF" + s.replaceAll("\n", "\r\n"));
  const before = await snapshot(root);
  assert.equal(run(["validate"], root).status, 0);
  assert.deepEqual(await snapshot(root), before);
});

void test("a scalar containing << is not a merge key; standard string tags remain valid YAML", async (t) => {
  const root = await project(t);
  await edit(root, specPath, (s) => s.replace("created:", 'example: "<<"\ncreated:'));
  await edit(root, intentPath, (s) => s.replace("id:", "id: !!str"));
  const result = run(["validate"], root);
  assert.equal(result.status, 0, result.text);
});

void test("escaped and Markdown reference links do not create logical references", async (t) => {
  const root = await project(t);
  await edit(
    root,
    intentPath,
    (s) =>
      s +
      "\n\\[srs-099999/R-1]\n\n[srs-009998/R-1](https://example.org)\n\n[srs-009997/R-1]\n\n[srs-009997/R-1]: https://example.org\n",
  );
  const result = run(["validate"], root);
  assert.equal(result.status, 0, result.text);
});

void test("inline HTML is excluded, but an ordinary reference after it is checked", async (t) => {
  const root = await project(t);
  await edit(
    root,
    intentPath,
    (s) => s + "\n<span><em>[srs-099999/R-1]</em></span> [srs-000007/R-1]\n",
  );
  assert.equal(run(["validate"], root).status, 0);
  await edit(root, intentPath, (s) => s + "\n<span>example</span> [srs-000007/R-8]\n");
  const result = run(["validate"], root);
  assert.equal(result.status, 1);
  assert.match(result.text, /E_REFERENCE_TARGET.*srs-000007\/R-8/);
});

void test("unreadable UTF-8 is an incomplete scan, never structural success", async (t) => {
  const root = await project(t);
  await fs.writeFile(path.join(root, intentPath), Buffer.from([0xff, 0xfe, 0x80]));
  const result = run(["validate"], root);
  assert.equal(result.status, 2);
  assert.match(result.text, /E_IO/);
  assert.match(result.text, /Неполный охват/);
  assert(!result.text.includes("Базовая структура проверена."));
});

const mutations = [
  [
    "duplicate YAML key",
    intentPath,
    "created:",
    "created: 2026-11-10\ncreated:",
    "E_YAML: [valid-yaml]",
    1,
  ],
  ["anchor", intentPath, "id:", "id: &state", "E_UNSUPPORTED: [supported-yaml]", 2],
  ["custom tag", intentPath, "id:", "id: !state", "E_UNSUPPORTED: [supported-yaml]", 2],
  [
    "flow addresses",
    specPath,
    "created:",
    "srs: [srs-000007]\ncreated:",
    "W_FORM: [reference-list-style]",
    0,
  ],
  [
    "forbidden type",
    intentPath,
    "created:",
    "type: intent\ncreated:",
    "W_FORM: [derived-identity-fields]",
    0,
  ],
  ["status enum", planPath, "status: draft", "status: done", "W_FORM: [state-fields]", 0],
  ["missing Plan status", planPath, "status: draft\n", "", "W_FORM: [state-fields]", 0],
  [
    "missing Verification",
    intentPath,
    "- Verification:",
    "- Method:",
    "W_FORM: [criterion-verification]",
    0,
  ],
  ["bad heading level", intentPath, "### AC-1:", "#### AC-1:", "W_FORM: [local-heading]", 1],
  ["bad local number", intentPath, "### AC-1:", "### AC-01:", "W_FORM: [local-heading]", 1],
  [
    "bad wave execution",
    planPath,
    "Execution: sequential",
    "Execution: concurrent",
    "W_FORM: [wave-execution]",
    0,
  ],
  [
    "duplicate step",
    planPath,
    /$/,
    "\n- [ ] P-1: Повторный шаг.\n",
    "E_DUPLICATE_ID: [unique-local-id]",
    1,
  ],
  ["bad step syntax", planPath, "- [ ] P-1:", "- [X] P-1:", "W_FORM: [step-declaration]", 0],
  [
    "unsupported supersedes",
    specPath,
    "created:",
    "supersedes:\n  - change-000042/spec\ncreated:",
    "E_UNSUPPORTED: [supersedes-document-type]",
    2,
  ],
] as const;
for (const [name, file, from, to, code, status] of mutations) {
  void test(`schema: ${name}`, async (t) => {
    const root = await project(t);
    await edit(root, file, (s) => s.replace(from, to));
    const result = await runMocked(t, ["validate"], root);
    assert.equal(result.status, status, result.stderr);
    assert(
      result.stderr.split("\n").some((line) => line.startsWith(file + ":") && line.includes(code)),
      result.stderr,
    );
  });
}

void test("completed plans preserve typed document references", async (t) => {
  const root = await project(t);
  await write(
    root,
    "viaferrata/research/decision.md",
    '---\nid: research-000001\nstatus: completed\ncreated: "2026-11-10"\nupdated: "2026-11-10"\n---\n# Исследование\n',
  );
  await write(
    root,
    "viaferrata/adr/choice.md",
    '---\nid: adr-000001\nstatus: approved\ncreated: "2026-11-10"\nupdated: "2026-11-10"\n---\n# Решение\n',
  );
  await edit(root, intentPath, (s) =>
    s.replace("created:", "research:\n  - research-000001\nadr:\n  - adr-000001\ncreated:"),
  );
  await edit(root, planPath, (s) => s.replace("status: draft", "status: completed"));
  const result = run(["validate"], root);
  assert.equal(result.status, 0, result.text);
  assert.match(result.stdout, /не подтверждает согласование человеком и не запускает тесты/);
});

void test("wrong YAML target type and a missing standalone document are diagnosed", async (t) => {
  const root = await project(t);
  await edit(root, intentPath, (s) =>
    s.replace("created:", "research:\n  - srs-000007\nadr:\n  - adr-099999\ncreated:"),
  );
  const result = run(["validate"], root);
  assert.equal(result.status, 1);
  assert.match(result.text, /E_FIELD/);
  assert.match(result.text, /E_REFERENCE_TARGET/);
});

void test("duplicates point at both files and broken reference points at exact source", async (t) => {
  const root = await project(t);
  await edit(root, intentPath, (s) => s.replace("srs-000007/R-1", "srs-000007/R-8"));
  const data = await validateProject(await loadConfig(root));
  const d = data.diagnostics.find(
    (item) => item.code === "E_REFERENCE_TARGET" && item.file === intentPath,
  );
  const lines = (await fs.readFile(path.join(root, intentPath), "utf8")).split("\n");
  assert(d, "Expected diagnostic at the broken reference");
  assert.equal(lines[d.line - 1].slice(d.column - 1), "[srs-000007/R-8]");
});

void test("symlinked documents fail without following external targets", async (t) => {
  const root = await project(t);
  await fs.symlink("/does-not-exist", path.join(root, "viaferrata/specs/linked.md"));
  const result = run(["validate"], root);
  assert.equal(result.status, 2);
  assert.match(result.text, /E_UNSUPPORTED/);
  assert.match(result.text, /Неполный охват/);
});

void test("Plan coverage follows direct and same-change AC Covers edges under the selected profile", async (t) => {
  const root = await project(t);
  const requirement = "change-000042/spec/R-2";
  await edit(root, specPath, (s) =>
    s.replace(
      "## Requirements",
      "## Requirements\n\n### R-1: Колонки\n\nСохранить заголовок.\n\n### R-2: Строки",
    ),
  );
  await edit(root, planPath, (s) => s + "    - [change-000042/spec/R-1]\n");
  const validate = () => run(["validate"], root);
  assert.equal(validate().status, 0);
  await write(
    root,
    "viaferrata.toml",
    'profile="lite"\nrequired_checks=["plan-requirement-coverage"]',
  );
  let result = validate();
  assert.equal(result.status, 1, result.text);
  assert.match(
    result.stderr,
    /E_PLAN_COVERAGE: \[plan-requirement-coverage\].*change-000042\/spec\/R-2/,
  );
  assert.doesNotMatch(result.stderr, /E_PLAN_COVERAGE:.*spec\/R-1/);
  await write(root, "viaferrata.toml", 'profile="strict"\nrequired_checks=[]');
  await edit(root, planPath, (s) => s + "\nУпоминание [" + requirement + "].\n");
  assert.equal(validate().status, 1);
  await edit(root, intentPath, (s) => s.replace("[srs-000007/R-1]", "[" + requirement + "]"));
  result = validate();
  assert.equal(result.status, 0, result.text);
  await edit(root, planPath, (s) =>
    s.replace("[change-000042/intent/AC-1]", "[" + requirement + "]"),
  );
  assert.equal(validate().status, 0);
  await edit(root, planPath, (s) => s.replace("  - Covers:", "  - Verification:"));
  assert.equal(validate().status, 1);
  const vibe = await project(t, false);
  await write(vibe, "viaferrata.toml", 'profile="strict"');
  assert.equal(run(["validate"], vibe).status, 0);
});

void test("coverage uses declared Covers in the same working bundle and preserves core validation", async (t) => {
  const root = await project(t);
  await write(root, "viaferrata.toml", 'profile="strict"');
  await edit(root, specPath, (s) =>
    s.replace("## Requirements", "## Requirements\n\n### R-1: Требование"),
  );
  await edit(root, intentPath, (s) => s.replace("[srs-000007/R-1]", "`[change-000042/spec/R-1]`"));
  const base = path.join(root, "viaferrata/changes/change-000042");
  const other = path.join(root, "viaferrata/changes/change-000043");
  await fs.cp(base, other, { recursive: true });
  for (const name of ["intent", "spec", "plan"]) {
    await edit(root, "viaferrata/changes/change-000043/" + name + ".md", (s) =>
      s.replaceAll("change-000042", "change-000043"),
    );
  }
  await edit(root, "viaferrata/changes/change-000043/intent.md", (s) =>
    s.replace("`[change-000043/spec/R-1]`", "[change-000042/spec/R-1]"),
  );
  await edit(root, planPath, (s) =>
    s.replace("/intent/AC-1]", "/intent/AC-1]\n    - [change-000043/intent/AC-1]"),
  );
  let result = run(["validate"], root);
  assert.equal(result.status, 1);
  assert.match(result.text, /E_PLAN_COVERAGE:.*change-000042\/spec\/R-1/);
  await edit(root, planPath, (s) =>
    s.replace("[change-000043/intent/AC-1]", "[change-000042/spec/R-1]"),
  );
  await edit(root, "viaferrata/changes/change-000043/plan.md", (s) =>
    s.replace("status: draft", "status: completed"),
  );
  await fs.mkdir(path.join(root, "viaferrata/archive/changes"), { recursive: true });
  await fs.rename(other, path.join(root, "viaferrata/archive/changes/change-000043"));
  result = run(["validate"], root);
  assert.equal(result.status, 0, result.text);
  await write(root, "viaferrata.toml", 'profile="lite"\nrequired_checks=[]');
  await edit(root, planPath, (s) =>
    s.replace("[change-000042/spec/R-1]", "[change-000042/spec/R-99]"),
  );
  result = run(["validate"], root);
  assert.match(result.text, /E_REFERENCE_TARGET/);
  assert.equal(result.status, 1);
});

void test("configuration rule IDs survive command error handling", async (t) => {
  const root = await project(t, false);
  for (const [toml, id] of [
    ['profile="fast"', "supported-profile"],
    ['profile="lite"\nunexpected=true', "known-config-keys"],
    ['profile="lite"\nrequired_checks=["document-title"]', "selectable-check"],
  ]) {
    await write(root, "viaferrata.toml", toml);
    for (const args of [["init"], ["new", "change", "Проверка"], ["validate"]]) {
      const result = run(args, root);
      assert.equal(result.status, 2, result.text);
      assert.match(result.stderr, /E_CONFIG/);
      assert.ok(result.stderr.includes(`[${id}]`), result.stderr);
    }
  }
});

void test("form warnings preserve distinct rule IDs and apply only to working documents", async (t) => {
  const root = await project(t);
  const file = "viaferrata/specs/export.md";
  await edit(root, file, (text) =>
    text.replace(/^# .+$/m, "").replace("## Requirements", "## Items"),
  );
  const config = await loadConfig(root);
  const errors = async () =>
    (await validateProject(config)).diagnostics.filter((item) => item.code === "W_FORM");
  const ids = (await errors()).map((item) => item.ruleId);
  assert.ok(ids.includes("document-title"));
  assert.ok(ids.includes("required-sections"));
  const archived = path.join(root, "viaferrata/archive/specs");
  await fs.mkdir(archived, { recursive: true });
  await fs.rename(path.join(root, file), path.join(archived, "export.md"));
  assert.equal((await errors()).length, 0);
});

void test("archive skips unknown metadata fields but still validates reference lists", async (t) => {
  const root = await project(t);
  await edit(root, specPath, (s) => s.replace("created:", "extra: value\nsrs: bad\ncreated:"));
  const working = run(["validate"], root);
  assert.equal(working.status, 1, working.text);
  assert.match(working.stderr, /W_FORM: \[known-metadata-fields\].*extra/);
  assert.match(working.stderr, /E_REFERENCE_SYNTAX: \[reference-list\] srs/);

  await edit(root, planPath, (s) => s.replace("status: draft", "status: completed"));
  const archive = path.join(root, "viaferrata/archive/changes");
  await fs.mkdir(archive, { recursive: true });
  await fs.rename(path.join(root, path.dirname(specPath)), path.join(archive, "change-000042"));
  const archived = run(["validate"], root);
  assert.equal(archived.status, 1, archived.text);
  assert.doesNotMatch(archived.stderr, /\[known-metadata-fields\]/);
  assert.match(archived.stderr, /E_REFERENCE_SYNTAX: \[reference-list\] srs/);
});

void test("wave diagnostics identify each independent violation", async (t) => {
  const root = await project(t);
  const original = await fs.readFile(path.join(root, planPath), "utf8");
  for (const execution of [true, false]) {
    for (const steps of [true, false]) {
      let plan = original;
      if (!execution) {
        plan = plan.replace("Execution: sequential", "Execution: unknown");
      }
      if (!steps) {
        plan = plan.slice(0, plan.indexOf("- [ ] P-1"));
      }
      await write(root, planPath, plan);
      const result = run(["validate"], root);
      assert.equal(result.status, 0, result.text);
      assert.equal(result.stderr.includes("W_FORM: [wave-execution]"), !execution);
      assert.equal(result.stderr.includes("W_FORM: [wave-steps]"), !steps);
    }
  }
});

void test("archive location and Plan status violations are independent", async (t) => {
  const root = await project(t);
  const archive = path.join(root, "viaferrata/archive/changes/change-000042");
  await fs.mkdir(archive, { recursive: true });
  await fs.rename(path.join(root, specPath), path.join(archive, "spec.md"));
  for (const split of [true, false]) {
    if (!split) {
      for (const file of [intentPath, planPath]) {
        await fs.rename(path.join(root, file), path.join(archive, path.basename(file)));
      }
    }
    const file = split ? planPath : path.relative(root, path.join(archive, "plan.md"));
    for (const status of ["completed", "draft", "approved", "in_progress", "blocked"]) {
      await edit(root, file, (s) => s.replace(/^status: .+$/m, `status: ${status}`));
      const result = run(["validate"], root);
      const open = status !== "completed";
      assert.equal(result.status, split || open ? 1 : 0, result.text);
      assert.equal(result.stderr.includes("E_ARCHIVE_STATE: [archive-change-location]"), split);
      assert.equal(result.stderr.includes("E_ARCHIVE_STATE: [archive-change-execution]"), open);
    }
  }

  // A second copy with the same ID must not hide the split location.
  await fs.copyFile(path.join(archive, "spec.md"), path.join(root, specPath));
  const duplicate = run(["validate"], root);
  assert.match(duplicate.stderr, /E_DUPLICATE_ID: \[unique-document-id\]/);
  assert.match(duplicate.stderr, /E_ARCHIVE_STATE: \[archive-change-location\]/);
});

void test("ADR diagnostics identify the missing Confirmation subsection", async (t) => {
  const root = await project(t);
  const header = 'created: "2026-11-22"\nupdated: "2026-11-22"\n---\n';
  await write(
    root,
    "viaferrata/adr/export.md",
    "---\nid: adr-000001\nstatus: draft\n" +
      header +
      "# ADR\n\n## Context and Problem Statement\n\n## Decision Outcome\n\n### Consequences\n",
  );
  const result = run(["validate"], root);
  assert.equal(result.status, 0, result.text);
  assert.match(
    result.stderr,
    /W_FORM: \[required-sections\].*Confirmation внутри Decision Outcome/,
  );
});

void test("invalid YAML diagnostics do not quote issue URLs", async (t) => {
  const root = await project(t);
  const original = await fs.readFile(path.join(root, intentPath), "utf8");
  const url = "https://tracker.invalid/t/42";
  for (const fields of ["issue: [" + url, "issue:\n  - " + url + "\nissue: []"]) {
    await write(root, intentPath, original.replace("\n---\n", "\n" + fields + "\n---\n"));
    const report = await runMocked(t, ["validate"], root);
    assert.equal(report.status, 1);
    assert.match(report.stderr, /intent\.md:\d+:\d+ E_YAML: \[valid-yaml\]/);
    assert(!report.stderr.includes(url));
  }
});

void test("issue checks URL syntax and list shape in both profiles and locations", async (t) => {
  const root = await project(t);
  const original = await fs.readFile(path.join(root, intentPath), "utf8");
  await edit(
    root,
    "viaferrata/specs/export.md",
    (s) => s + "\n## System Overview\nCSV.\n\n## Verification\nСверить заголовок.\n",
  );
  const url = "http://jira/browse/PROJ-123";
  const invalid = [
    "PROJ-123",
    "srs-000007",
    "/issues/42",
    "ftp://tracker/42",
    "https:tracker",
    "https:///tracker",
    "https://?x",
    "https://tracker:99999",
    "https://tracker/a b",
    "https://tracker/\t42",
    "https://tracker/\\42",
    "https://user:pass@tracker/42",
    "https://@tracker",
    "http://tracker/\u0080",
  ];
  await edit(root, planPath, (s) => s.replace("status: draft", "status: completed"));
  for (const archived of [false, true]) {
    const dir = "viaferrata/archive/changes/change-000042";
    if (archived) {
      await fs.mkdir(path.dirname(path.join(root, dir)), { recursive: true });
      await fs.rename(path.join(root, path.dirname(intentPath)), path.join(root, dir));
    }
    const file = archived ? dir + "/intent.md" : intentPath;
    const setIssue = (value: string) =>
      write(root, file, original.replace("created:", "issue:" + value + "\ncreated:"));
    for (const profile of ["lite", "strict"]) {
      await write(root, "viaferrata.toml", `profile = "${profile}"\n`);
      const config = await loadConfig(root);
      for (const value of [" " + url, " []", ' [""]', ` ["${url}", 42]`]) {
        await setIssue(value);
        const result = await validateProject(config);
        assert.deepEqual(
          result.diagnostics.map((d) => [d.ruleId, d.code]),
          [["reference-list", "E_REFERENCE_SYNTAX"]],
        );
        assert(!result.incoming.has(url));
      }
      await setIssue(` ["${url}"]`);
      const flow = await validateProject(config);
      assert.deepEqual(
        flow.diagnostics.map((d) => d.ruleId),
        archived ? [] : ["reference-list-style"],
      );
      assert.equal(flow.incoming.get(url)?.length, 1);
      await setIssue([url, ...invalid].map((item) => "\n  - " + JSON.stringify(item)).join(""));
      const mixed = await validateProject(config);
      assert.equal(mixed.incoming.get(url)?.length, 1);
      assert.equal(mixed.diagnostics.length, invalid.length);
      for (const [i, value] of invalid.entries()) {
        const d = mixed.diagnostics[i];
        assert.deepEqual(
          [d.ruleId, d.code, d.file, d.line, d.column],
          ["external-url", "E_REFERENCE_SYNTAX", file, i + 5, 5],
        );
        assert(!d.message.includes(value));
        assert(!mixed.incoming.has(value));
      }
      const report = await runMocked(t, ["validate"], root);
      assert.equal(report.status, 1);
      assert.doesNotMatch(report.stderr, /user:pass|PROJ-123|tracker/);
    }
    await setIssue("\n  - " + url);
    const wrong = archived ? dir + "/spec.md" : specPath;
    const spec = await fs.readFile(path.join(root, wrong), "utf8");
    await write(root, wrong, spec.replace("created:", "issue:\n  - " + url + "\ncreated:"));
    const result = await validateProject(await loadConfig(root));
    assert.deepEqual(
      result.diagnostics.map((d) => [d.file, d.ruleId, d.code]),
      [[wrong, "relation-type", "E_FIELD"]],
    );
    assert.deepEqual(result.incoming.get(url), [{ source: "change-000042/intent", kind: "issue" }]);
    await write(root, wrong, spec);
  }
});

void test("srs requires a Spec and a list of existing whole SRS documents", async (t) => {
  const root = await project(t);
  const original = await fs.readFile(path.join(root, specPath), "utf8");
  for (const profile of ["lite", "strict"]) {
    await write(root, "viaferrata.toml", `profile = "${profile}"\n`);
    const config = await loadConfig(root);
    for (const [value, rule, code] of [
      [" []", "reference-list", "E_REFERENCE_SYNTAX"],
      [" [srs-000007]", "reference-list-style", "W_FORM"],
      ["\n  - srs-0", "reference-address", "E_REFERENCE_SYNTAX"],
      ["\n  - srs-000007/R-1", "reference-type", "E_FIELD"],
      ["\n  - change-000042", "reference-type", "E_FIELD"],
      ["\n  - srs-000008", "reference-target", "E_REFERENCE_TARGET"],
    ] as const) {
      await write(root, specPath, original.replace("created:", "srs:" + value + "\ncreated:"));
      const result = await validateProject(config);
      const issue = result.diagnostics.find((d) => d.ruleId === rule && d.file === specPath);
      assert.equal(issue?.code, code, value);
      assert.equal(issue?.line, value.startsWith("\n") ? 4 : 3);
      if (rule === "reference-type") {
        const target = value.trim().slice(2);
        assert(!result.incoming.get(target)?.some((e) => e.kind === "srs"));
      }
    }
  }
  await write(root, specPath, original);
  await edit(root, intentPath, (s) => s.replace("created:", "srs:\n  - srs-000007\ncreated:"));
  const result = await validateProject(await loadConfig(root));
  assert(
    result.diagnostics.some(
      (d) => d.ruleId === "relation-type" && d.code === "E_FIELD" && d.file === intentPath,
    ),
  );
  assert(!result.incoming.has("srs-000007"));
});

void test("indexing research and adr preserves existing self-reference rules", async (t) => {
  const root = await project(t);
  for (const kind of ["research", "adr"]) {
    const id = kind + "-000001";
    await write(
      root,
      `viaferrata/${kind}/test.md`,
      `---\nid: ${id}\nstatus: draft\ncreated: "2026-11-21"\nupdated: "2026-11-21"\n${kind}:\n  - ${id}\n---\n# CSV\n`,
    );
  }
  const result = await validateProject(await loadConfig(root));
  assert(!result.diagnostics.some((d) => d.severity === "error"));
  for (const [target, kind] of [
    ["research-000001", "research"],
    ["adr-000001", "adr"],
  ] as const) {
    assert.deepEqual(result.incoming.get(target), [{ source: target, kind }]);
  }
});

void test("scenario coverage follows typed incoming edges from the same change", async (t) => {
  const root = await project(t);
  const base = "change-000042/";
  const requirement = base + "spec/R-1";
  const criterion = base + "intent/AC-1";
  const scenario = base + "spec/S-1";
  await write(root, "viaferrata.toml", 'profile="strict"');
  await edit(root, planPath, (s) => s.replace(criterion, scenario));
  await edit(root, intentPath, (s) => s.replace("srs-000007/R-1", requirement));
  await edit(
    root,
    specPath,
    (s) =>
      s.replace("## Requirements", "## Requirements\n\n### R-1: Выгрузка") +
      "\n## Scenarios\n\n### S-1: Выборка\n\n- Covers:\n  - [" +
      criterion +
      "]\n",
  );
  const validate = async () => validateProject(await loadConfig(root));
  for (const target of [criterion, requirement]) {
    const data = await validate();
    assert(!data.diagnostics.some((d) => d.severity === "error"));
    assert(data.incoming.get(target)?.some((edge) => edge.source === scenario));
    await edit(root, specPath, (s) =>
      s.replace("  - [" + criterion + "]", "  - [" + requirement + "]"),
    );
  }
  await edit(root, specPath, (s) =>
    s.replace("  - [" + requirement + "]", "  - Пример [" + requirement + "]"),
  );
  await edit(root, planPath, (s) =>
    s.replace("created:", "extra:\n  - " + requirement + "\ncreated:"),
  );
  const uncovered = await validate();
  assert(!uncovered.incoming.get(requirement)?.some((edge) => edge.kind === "extra"));
  assert(uncovered.diagnostics.some((d) => d.code === "E_PLAN_COVERAGE"));
  await edit(root, specPath, (s) =>
    s.replace("Пример [" + requirement + "]", "[" + base + "plan/P-1]"),
  );
  assert(
    (await validate()).diagnostics.some((d) => d.ruleId === "relation-type" && d.file === specPath),
  );
  // Drop the declared target while leaving its consumer untouched.
  await edit(root, specPath, (s) => s.replace("### S-1:", "### S-2:"));
  assert(
    (await validate()).diagnostics.some(
      (d) => d.code === "E_REFERENCE_TARGET" && d.file === planPath,
    ),
  );
});

void test("Depends on rejects self, cross-plan and cyclic edges", async (t) => {
  const root = await project(t);
  const original = await fs.readFile(path.join(root, planPath), "utf8");
  const other = "change-000043";
  for (const file of [intentPath, planPath, specPath]) {
    const content = await fs.readFile(path.join(root, file), "utf8");
    await write(
      root,
      file.replace("change-000042", other),
      content.replaceAll("change-000042", other),
    );
  }
  const depends = (target: string) => "  - Depends on:\n    - [" + target + "]\n";
  const p = "change-000042/plan/P-";
  for (const [target, rule] of [
    [p + "1", "relation-self"],
    [other + "/plan/P-1", "relation-type"],
    [p + "2", "relation-cycle"],
  ]) {
    await write(
      root,
      planPath,
      original + depends(target) + "- [ ] P-2: Затем\n" + depends(p + "1"),
    );
    const result = run(["validate"], root);
    assert.equal(result.status, 1, result.text);
    assert.ok(
      result.stderr.includes("[" + rule + "]") && result.stderr.includes(target),
      result.stderr,
    );
    if (rule === "relation-cycle") {
      assert.ok(result.stderr.includes(p + "1"), result.stderr);
    }
  }
  await write(root, planPath, original + "- [ ] P-2: Затем\n" + depends(p + "1"));
  assert.equal(run(["validate"], root).status, 0);
});

void test("supersedes cycles are independent of other incoming references", async (t) => {
  const root = await project(t);
  const file = "viaferrata/research/7.md";
  for (const [id, target] of [
    ["7", "8"],
    ["8", "9"],
    ["9", "7"],
  ]) {
    const field = id === "9" ? "research" : "supersedes";
    await write(
      root,
      file.replace("7", id),
      `---\nid: research-00000${id}\nstatus: draft\ncreated: "2026-11-10"\nupdated: "2026-11-10"\n${field}:\n  - research-00000${target}\n---\n# CSV\n`,
    );
  }
  assert.equal(run(["validate"], root).status, 0);
  await edit(root, file.replace("7", "9"), (s) => s.replace("research:", "supersedes:"));
  const result = run(["validate"], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[relation-cycle\].*supersedes/);
  for (const id of ["research-000007", "research-000008", "research-000009"]) {
    assert.ok(result.stderr.includes(id), result.stderr);
  }
});

void test("typed links in an older form keep their identity in working and archived documents", async (t) => {
  const root = await project(t);
  await edit(root, intentPath, (s) => s.replace("## Acceptance Criteria", "## Criteria"));
  await edit(root, planPath, (s) => s.replace("status: draft", "status: completed"));
  let directory = path.dirname(intentPath);
  for (const archived of [false, true]) {
    if (archived) {
      const destination = directory.replace("/changes/", "/archive/changes/");
      await fs.mkdir(path.dirname(path.join(root, destination)), { recursive: true });
      await fs.rename(path.join(root, directory), path.join(root, destination));
      directory = destination;
    }
    const file = directory + "/intent.md";
    const validate = async () =>
      (await validateProject(await loadConfig(root))).diagnostics.filter((d) => d.file === file);
    const correct = await validate();
    assert(!correct.some((d) => d.severity === "error"));
    assert.equal(
      correct.some((d) => d.code === "W_FORM"),
      !archived,
    );
    await edit(root, file, (s) => s.replace("srs-000007/R-1", "change-000042/plan/P-1"));
    const invalid = await validate();
    assert(
      invalid.some(
        (d) =>
          d.ruleId === "relation-type" &&
          d.message.includes("intent/AC-1") &&
          d.message.includes("plan/P-1"),
      ),
    );
    await edit(root, file, (s) => s.replace("change-000042/plan/P-1", "srs-000007/R-1"));
  }
});
