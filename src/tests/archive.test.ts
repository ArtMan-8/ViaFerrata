import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";

import { completeChange } from "../commands/complete.ts";
import { currentReport } from "../commands/current.ts";
import { createDraft } from "../commands/new.ts";
import { checkScope } from "../commands/scope.ts";
import { validateProject } from "../commands/validate.ts";
import { loadConfig } from "../config.ts";
import { exitCode } from "../diagnostics.ts";
import { requireDocumentIdentity } from "../documents/metadata.ts";
import { project, write, snapshot, edit, run, runMocked } from "./helpers.ts";

function document(
  id: string,
  body: string,
  fields = id.startsWith("change-") ? "" : "status: approved\n",
) {
  return `---\nid: ${id}\n${fields}created: "2026-11-21"\nupdated: "2026-11-21"\n---\n# Экспорт\n\n${body}\n`;
}
const srs =
  "## Purpose and Boundaries\nЭкспорт записей пользователем.\n\n## System Overview\nЭкспорт возвращает файл с выбранными записями.\n\n## Requirements\n\n### R-2: JSON\nЭкспорт должен поддерживать JSON.\n\n## Verification\nРазобрать файл JSON и сравнить записи.\n";
function changes(operation: string, target = "srs-000001/R-1") {
  return `## Requirements\n\n### R-1: CSV\n\n- Changes:\n  - ${operation} [${target}]`;
}

async function bundle(root: string, location: string, status: string, body: string) {
  const id = location.split("/").at(-1)!;
  await write(root, `${location}/intent.md`, document(`${id}/intent`, "## Goal\nЭкспорт."));
  await write(root, `${location}/spec.md`, document(`${id}/spec`, body));
  await write(
    root,
    `${location}/plan.md`,
    document(`${id}/plan`, "## Steps\nПроверить экспорт.", `status: ${status}\n`),
  );
}
async function check(root: string) {
  return validateProject(await loadConfig(root));
}

for (const documentsRoot of ["viaferrata", "process/docs"]) {
  void test(`archive index, retired local identity and current references: ${documentsRoot}`, async (t) => {
    const root = await project(t, false);
    await write(root, "viaferrata.toml", `profile = "lite"\ndocuments_root = "${documentsRoot}"\n`);
    await write(root, `${documentsRoot}/specs/export.md`, document("srs-000001", srs));
    const archive = `${documentsRoot}/archive/changes/change-000009`;
    await bundle(root, archive, "completed", changes("remove"));
    const before = await snapshot(root);
    const archived = await check(root);
    assert.deepEqual(archived.diagnostics, []);
    assert.deepEqual(await snapshot(root), before);
    await fs.mkdir(path.join(root, documentsRoot, "archive/changes/change-000050"), {
      recursive: true,
    });
    assert.equal(
      (await createDraft(await loadConfig(root), "change", "Следующая задача")).id,
      "change-000051",
    );
    await write(
      root,
      `${documentsRoot}/specs/export.md`,
      document("srs-000001", srs + "\n[srs-000001/R-1]\n"),
    );
    assert(
      (await check(root)).diagnostics.some(
        (d) => d.code === "E_REFERENCE_TARGET" && d.message.includes("srs-000001/R-1"),
      ),
    );
  });
}

void test("future add does not exempt ordinary links; malformed operation and ordinary link still fail", async (t) => {
  const root = await project(t, false);
  const location = "viaferrata/changes/change-000001";
  await bundle(root, location, "draft", changes("add"));
  assert.equal(exitCode((await check(root)).diagnostics), 0);
  await edit(root, `${location}/spec.md`, (s) => s + "\n[srs-000001/R-1]\n");
  assert((await check(root)).diagnostics.some((d) => d.code === "E_REFERENCE_TARGET"));
  await write(
    root,
    `${location}/spec.md`,
    document("change-000001/spec", changes("add").replace("add [", "unknown [")),
  );
  const invalid = await check(root);
  assert(invalid.diagnostics.some((d) => d.code === "E_REFERENCE_SYNTAX"));
  assert(invalid.diagnostics.some((d) => d.code === "E_REFERENCE_TARGET"));
});

void test("completed add retains its target address and a partial archive is an error", async (t) => {
  const root = await project(t, false);
  const location = "viaferrata/changes/change-000001";
  await bundle(root, location, "completed", changes("add"));
  const completed = await check(root);
  assert.deepEqual(
    completed.diagnostics.filter((d) => d.code !== "W_FORM"),
    [],
  );
  assert.deepEqual(completed.incoming.get("srs-000001/R-1"), [
    { source: "change-000001/spec/R-1", kind: "Changes", operation: "add" },
  ]);
  await write(
    root,
    "viaferrata/specs/export.md",
    document(
      "srs-000001",
      srs
        .replace("R-2: JSON", "R-1: CSV")
        .replace("Экспорт должен поддерживать JSON.", "CSV с точкой с запятой."),
    ),
  );
  assert.doesNotMatch(run(["validate"], root).text, /W_SYNC_PENDING/);
  const archive = path.join(root, "viaferrata/archive/changes/change-000001");
  await fs.mkdir(archive, { recursive: true });
  const move = (name: string) =>
    fs.rename(path.join(root, location, name), path.join(archive, name));
  await move("spec.md");
  const partial = run(["validate"], root);
  assert.equal(partial.status, 1, partial.text);
  assert.match(partial.stderr, /E_ARCHIVE_STATE/);
  await move("intent.md");
  await move("plan.md");
  const archived = run(["validate"], root);
  assert.equal(archived.status, 0, archived.text);
  assert.doesNotMatch(archived.text, /W_SYNC_PENDING/);
});

void test("historical SRS addresses survive removal without a matching change", async (t) => {
  const root = await project(t, false);
  const current = srs + "\n## Scenarios\n\n### S-1: Экспорт\n\n- Covers:\n  - [srs-000001/R-2]\n";
  await write(root, "viaferrata/specs/export.md", document("srs-000001", current));
  const body = [
    "## Requirements\n\n### R-1: Экспорт",
    "[srs-000001/R-2] [srs-000001/S-1]",
    "[srs-000001/R-1] [srs-000001/S-2]",
  ].join("\n");
  const archived = "viaferrata/archive/changes/change-000001";
  await bundle(root, archived, "completed", changes("add") + "\n\n[srs-000001/S-2]");
  await bundle(root, "viaferrata/changes/change-000002", "completed", body);

  const result = await check(root);
  assert.deepEqual(
    result.diagnostics.filter((d) => d.code !== "W_FORM"),
    [],
  );
  assert.deepEqual(result.incoming.get("srs-000001/R-1"), [
    { source: "change-000001/spec/R-1", kind: "Changes", operation: "add" },
  ]);
  const validation = run(["validate"], root);
  assert.doesNotMatch(validation.text, /W_SYNC_PENDING/);
  const complete = run(["complete", "change-000002"], root);
  for (const command of [validation, complete]) {
    assert.equal(command.status, 0, command.text);
    assert.doesNotMatch(command.stderr, /srs-000001\/[RS]-[12]/);
  }

  await bundle(root, "viaferrata/changes/change-000004", "in_progress", body);
  const errors = (await check(root)).diagnostics.filter((d) => d.code === "E_REFERENCE_TARGET");
  assert.equal(errors.length, 2);
  assert(errors.every((d) => d.file.endsWith("change-000004/spec.md")));
  assert.match(errors[0].message, /srs-000001\/R-1/);
  assert.match(errors[1].message, /srs-000001\/S-2/);
});

void test("historical references still require valid addresses and whole documents", async (t) => {
  const root = await project(t, false);
  const body = "## Requirements\n\n### R-1: CSV\n[srs-000001/AC-1] [srs-000002]";
  await bundle(root, "viaferrata/archive/changes/change-000001", "completed", body);
  const { diagnostics } = await check(root);
  assert.deepEqual(
    diagnostics.map((d) => d.code),
    ["E_REFERENCE_SYNTAX", "E_REFERENCE_TARGET"],
  );
});

void test("current archive references warn with purpose; same-type supersedes does not", async (t) => {
  const root = await project(t, false);
  await write(root, "viaferrata/archive/specs/old.md", document("srs-000001", srs));
  await write(
    root,
    "viaferrata/specs/new.md",
    document(
      "srs-000002",
      srs + "\n## Scenarios\n\n### S-1: Экспорт\n\n- Covers:\n  - [srs-000001/R-2]\n",
      "status: approved\nsupersedes:\n  - srs-000001\n",
    ),
  );
  const result = await check(root);
  assert.equal(exitCode(result.diagnostics), 0);
  const warnings = result.diagnostics.filter((d) => d.code === "W_ARCHIVE_REFERENCE");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /srs-000002 → srs-000001\/R-2 \(Covers\)/);
  await edit(root, "viaferrata/specs/new.md", (s) => s.replace("- srs-000001\n", "- srs-999999\n"));
  assert((await check(root)).diagnostics.some((d) => d.code === "E_REFERENCE_TARGET"));
});

void test("an ADR names its predecessors and cannot replace itself or an SRS", async (t) => {
  const root = await project(t, false);
  const previous = ["adr-000001", "adr-000002"];
  for (const id of previous) {
    await write(root, `viaferrata/archive/adr/${id}.md`, document(id, "Прежнее решение."));
  }
  const successor = "adr-000003";
  const file = "viaferrata/adr/current.md";
  const writeAdr = (ids: string[]) =>
    write(
      root,
      file,
      document(
        successor,
        "Общее решение.",
        "status: approved\nsupersedes:\n  - " + ids.join("\n  - ") + "\n",
      ),
    );
  await writeAdr(previous);
  const result = await check(root);
  assert.equal(exitCode(result.diagnostics), 0);
  for (const id of previous) {
    assert.deepEqual(result.incoming.get(id), [{ source: successor, kind: "supersedes" }]);
  }
  await write(root, requirements, document("srs-000001", srs));
  await writeAdr([successor, "srs-000001"]);
  const invalid = await check(root);
  assert(invalid.diagnostics.some((d) => d.ruleId === "relation-self"));
  assert(invalid.diagnostics.some((d) => d.ruleId === "reference-type"));
  assert(!invalid.incoming.has(successor));
  assert(!invalid.incoming.has("srs-000001"));
});

for (const [category, type, expected] of [
  ["specs", "srs", "approved"],
  ["adr", "adr", "approved"],
  ["research", "research", "completed"],
] as const) {
  void test(`archive final states and minimal shape: ${type}`, async (t) => {
    const root = await project(t, false);
    const file = `viaferrata/archive/${category}/old.md`;
    for (const status of [
      "approved",
      "completed",
      `[${expected}]`,
      "draft",
      "cancelled",
      "superseded",
    ]) {
      await write(
        root,
        file,
        document(
          `${type}-000001`,
          "Причина вывода: область больше не применяется.\nTODO(VF)",
          `status: ${status}\n`,
        ),
      );
      const result = await check(root);
      const valid = status === expected;
      assert.equal(exitCode(result.diagnostics), valid ? 0 : 1, status);
      assert.equal(
        result.diagnostics.some((d) => d.code === "E_ARCHIVE_STATE" && d.file === file),
        !valid,
      );
      assert(!result.diagnostics.some((d) => ["W_FORM", "E_DRAFT_PLACEHOLDER"].includes(d.code)));
    }
  });
}

void test("archive retains duplicate, YAML, location and reference integrity errors", async (t) => {
  const root = await project(t, false);
  await write(root, "viaferrata/specs/export.md", document("srs-000001", srs));
  await write(root, "viaferrata/archive/specs/export.md", document("srs-000001", srs));
  assert((await check(root)).diagnostics.some((d) => d.code === "E_DUPLICATE_ID"));
  await write(root, "viaferrata/archive/specs/broken.md", "---\nid: [\n---\n");
  assert((await check(root)).diagnostics.some((d) => d.code === "E_YAML"));
  await write(root, "viaferrata/archive/specs/wrong.md", document("adr-000002", "[adr-000099]"));
  const result = await check(root);
  assert(result.diagnostics.some((d) => d.code === "E_LOCATION"));
  assert(result.diagnostics.some((d) => d.code === "E_REFERENCE_TARGET"));
});

void test("the same missing section warns outside archive; active placeholders remain errors", async (t) => {
  const root = await project(t, false);
  const text = document("srs-000001", "## Requirements\n\n### R-1: JSON\nJSON обязателен.");
  await write(root, "viaferrata/specs/old.md", text);
  assert((await check(root)).diagnostics.some((d) => d.code === "W_FORM"));
  await fs.mkdir(path.join(root, "viaferrata/archive/specs"), { recursive: true });
  await fs.rename(
    path.join(root, "viaferrata/specs/old.md"),
    path.join(root, "viaferrata/archive/specs/old.md"),
  );
  assert.deepEqual((await check(root)).diagnostics, []);
  await write(root, "viaferrata/specs/new.md", document("srs-000002", srs + "\nTODO(VF)\n"));
  assert((await check(root)).diagnostics.some((d) => d.code === "E_DRAFT_PLACEHOLDER"));
});

void test("new reserves an occupied archive filename as well as incomplete directories", async (t) => {
  const root = await project(t, false);
  await write(root, "viaferrata/archive/changes/change-000075", "Остаток неполного переноса");
  assert.equal(
    (await createDraft(await loadConfig(root), "change", "Следующая задача")).id,
    "change-000076",
  );
});

void test("deleting an unstarted bundle releases its number", async (t) => {
  const root = await project(t, false);
  const config = await loadConfig(root);
  const first = await createDraft(config, "change", "Неначатая задача");
  assert.equal(first.id, "change-000001");
  const directory = path.join(root, "viaferrata/changes/change-000001");
  assert.deepEqual((await fs.readdir(directory)).sort(), ["intent.md", "plan.md", "spec.md"]);
  await fs.rm(directory, { recursive: true });
  assert.deepEqual((await check(root)).diagnostics, []);
  assert.equal((await createDraft(config, "change", "Новая задача")).id, "change-000001");
  assert.deepEqual((await fs.readdir(directory)).sort(), ["intent.md", "plan.md", "spec.md"]);
});

void test("vf new example becomes a Changes relation only after the author activates it", async (t) => {
  const root = await project(t, false);
  const config = await loadConfig(root);
  await createDraft(config, "change", "Проверка миграции");
  const spec = "viaferrata/changes/change-000001/spec.md";
  const generated = await fs.readFile(path.join(root, spec), "utf8");
  const example = /^(`{3,})markdown\n([\s\S]*?)\n\1$/m.exec(generated);
  assert(example);
  const relevant = async () =>
    (await check(root)).diagnostics.filter(
      (d) =>
        d.file.endsWith("/spec.md") &&
        ["changes-syntax", "reference-address", "reference-target"].includes(d.ruleId ?? ""),
    );
  assert.deepEqual(await relevant(), []);
  await write(root, spec, document("change-000001/spec", "## Requirements\n\n" + example[2]));
  const missing = await relevant();
  assert(missing.some((d) => d.code === "E_REFERENCE_TARGET"));
  await write(
    root,
    "viaferrata/specs/export.md",
    document("srs-000001", srs.replace("R-2", "R-1")),
  );
  assert.deepEqual(await relevant(), []);
  await edit(root, spec, (body) => body.replace("srs-000001/R-1", "srs-000001/AC-1"));
  const invalid = await relevant();
  assert(invalid.some((d) => d.ruleId === "changes-syntax"));
  assert(invalid.some((d) => d.code === "E_REFERENCE_SYNTAX"));
});

const change = "change-000001";
const work = "viaferrata/changes/" + change;
const archive = "viaferrata/archive/changes/" + change;
const local = ".viaferrata/changes/" + change;
const receipt = local + "/completed-deltas.yaml";
const requirements = "viaferrata/specs/export.md";
const plan = work + "/plan.md";
const spec = work + "/spec.md";

void test("unknown metadata fields do not create links in any document type", async (t) => {
  for (const archived of [false, true]) {
    const root = await project(t, false);
    const location = archived ? archive : work;
    await bundle(root, location, "completed", "## Requirements\nЭкспорт.");
    const prefix = archived ? "viaferrata/archive" : "viaferrata";
    for (const [dir, id] of [
      ["specs", "srs-000001"],
      ["research", "research-000001"],
      ["adr", "adr-000001"],
    ]) {
      await write(
        root,
        `${prefix}/${dir}/export.md`,
        document(id, "Экспорт.", dir === "research" ? "status: completed\n" : undefined),
      );
    }

    const { documents } = await check(root);
    assert.equal(documents.length, 6);
    for (const value of ["value", "[]", "[srs-999999]"]) {
      for (const doc of documents) {
        await write(root, doc.file, doc.raw.replace("created:", `extra: ${value}\ncreated:`));
      }
      const before = await snapshot(root);
      const result = await check(root);
      assert.equal(exitCode(result.diagnostics), 0);
      assert(!result.incoming.has("srs-999999"));
      for (const doc of result.documents) {
        const warnings = result.diagnostics.filter(
          (d) => d.file === doc.file && d.ruleId === "known-metadata-fields",
        );
        assert.equal(warnings.length, archived ? 0 : 1);
        if (!archived) {
          assert.equal(warnings[0].code, "W_FORM");
          assert.match(warnings[0].message, /\bextra\b/);
        }
        assert.deepEqual(doc.metadata?.references, []);
      }
      assert.deepEqual(await snapshot(root), before);
    }
  }
});

void test("issue indexes exact URL strings once per Intent across archiving", async (t) => {
  const root = await project(t);
  const url = "https://tracker.example.org:443/t/42?filter=a@b#note";
  const distinct = [
    url,
    url.replace("tracker", "TRACKER"),
    url.replace(":443", ""),
    url.replace("filter=a", "filter=b"),
    url.replace("#note", "#details"),
  ];
  const context = "https://tracker.example.org/t/43";
  await bundle(root, work, "completed", "## Requirements\nЭкспорт.");
  const list = (urls: string[]) => "issue:\n" + urls.map((link) => "  - " + link + "\n").join("");
  await edit(root, work + "/intent.md", (s) =>
    s.replace("created:", list([url, url, url, ...distinct.slice(1)]) + "created:"),
  );
  await edit(root, "viaferrata/changes/change-000042/intent.md", (s) =>
    s
      .replace("created:", list([url]) + "created:")
      .replace("## Context", `## Context\n\n[Справка](${context})`),
  );
  for (const archived of [false, true]) {
    if (archived) {
      await fs.mkdir(path.dirname(path.join(root, archive)), { recursive: true });
      await fs.rename(path.join(root, work), path.join(root, archive));
    }
    const before = await snapshot(root);
    const result = await check(root);
    assert.equal(exitCode(result.diagnostics), 0);
    const duplicates = result.diagnostics.filter((d) => d.ruleId === "duplicate-external-url");
    assert.deepEqual(
      duplicates.map((d) => [d.code, d.line, d.column]),
      archived
        ? []
        : [
            ["W_FORM", 5, 5],
            ["W_FORM", 6, 5],
          ],
    );
    assert(!result.incoming.has(context));
    const links = [...result.incoming].flatMap(([target, edges]) =>
      edges.filter((e) => e.kind === "issue").map((e) => [e.source, target]),
    );
    assert.equal(links.length, distinct.length + 1);
    assert.deepEqual(
      new Set(links),
      new Set([
        ...distinct.map((link) => [change + "/intent", link]),
        ["change-000042/intent", url],
      ]),
    );
    assert.deepEqual(await snapshot(root), before);
  }
});

void test("duplicate Intent files keep one issue edge and still fail ID validation", async (t) => {
  const root = await project(t, false);
  const url = "https://tracker.invalid/t/42";
  const intent = document(change + "/intent", "## Goal\nЭкспорт.", "issue:\n  - " + url + "\n");
  await write(root, work + "/intent.md", intent);
  await write(root, archive + "/intent.md", intent);
  const result = await check(root);
  assert(result.diagnostics.some((d) => d.ruleId === "unique-document-id"));
  assert.deepEqual(result.incoming.get(url), [{ source: change + "/intent", kind: "issue" }]);
});

void test("metadata links survive archiving without changing current or requirement edges", async (t) => {
  const root = await project(t, false);
  await write(root, requirements, document("srs-000001", srs));
  await write(root, "viaferrata/archive/specs/old.md", document("srs-000002", srs));
  await write(root, "viaferrata/adr/export.md", document("adr-000001", "Решение."));
  await write(
    root,
    "viaferrata/research/export.md",
    document("research-000001", "Данные.", "status: completed\n"),
  );
  await bundle(root, work, "in_progress", changes("add", "srs-000003/R-1") + "\n\n[srs-000001]\n");
  const before = currentReport(await check(root), "srs-000001/R-2");
  await edit(root, spec, (s) =>
    s.replace(
      "created:",
      [
        "srs:",
        "  - srs-000001",
        "  - srs-000002",
        "  - srs-000003",
        "adr:",
        "  - adr-000001",
        "research:",
        "  - research-000001",
        "created:",
      ].join("\n"),
    ),
  );
  for (const archived of [false, true]) {
    if (archived) {
      await write(
        root,
        "viaferrata/specs/target.md",
        document("srs-000003", srs.replace("R-2", "R-1")),
      );
      await edit(root, plan, (s) => s.replace("in_progress", "completed"));
      await fs.mkdir(path.dirname(path.join(root, archive)), { recursive: true });
      await fs.rename(path.join(root, work), path.join(root, archive));
    }
    const result = await check(root);
    assert.equal(exitCode(result.diagnostics), 0);
    assert.equal(
      result.diagnostics.some((d) => d.code === "W_ARCHIVE_REFERENCE" && d.message.includes("srs")),
      !archived,
    );
    for (const [target, kind] of [
      ["srs-000001", "srs"],
      ["srs-000002", "srs"],
      ["srs-000003", "srs"],
      ["adr-000001", "adr"],
      ["research-000001", "research"],
    ] as const) {
      assert.deepEqual(result.incoming.get(target), [{ source: change + "/spec", kind }]);
    }
    assert(!result.incoming.has("srs-000001/R-2"));
    assert.deepEqual(result.incoming.get("srs-000003/R-1"), [
      { source: change + "/spec/R-1", kind: "Changes", operation: "add" },
    ]);
    assert.equal(currentReport(result, "srs-000001/R-2"), before);
  }
});

void test("future srs requires a valid add in the same Spec for that document", async (t) => {
  const root = await project(t, false);
  await bundle(root, work, "in_progress", changes("add"));
  await edit(
    root,
    spec,
    (s) =>
      s.replace("created:", "srs:\n  - srs-000001\n  - srs-000002\ncreated:") + "\n[srs-000001]\n",
  );
  await bundle(
    root,
    "viaferrata/changes/change-000002",
    "in_progress",
    changes("add", "srs-000002/R-1"),
  );
  const missing = async () =>
    (await check(root)).diagnostics.filter(
      (d) => d.file === spec && d.code === "E_REFERENCE_TARGET",
    );
  const errors = await missing();
  assert.equal(errors.length, 2);
  assert.equal(errors[0].line, 5);
  assert.match(errors[0].message, /srs-000002/);
  assert.match(errors[1].message, /srs-000001/);
  await edit(root, spec, (s) => s.replace("add [", "invalid ["));
  assert((await missing()).some((d) => d.line === 4));
});

void test("srs coverage warns once per missing document in working Specs only", async (t) => {
  const root = await project(t, false);
  const blocks = [
    changes("add"),
    changes("add", "srs-000001/R-2").replace("### R-1:", "### R-2:"),
    changes("modify", "srs-000002/R-2").replace("### R-1:", "### R-3:"),
    changes("remove", "srs-000003/R-2").replace("### R-1:", "### R-4:"),
  ].join("\n\n");
  for (const id of ["srs-000002", "srs-000003"]) {
    await write(root, "viaferrata/specs/" + id + ".md", document(id, srs));
  }
  const warnings = async () =>
    (await check(root)).diagnostics.filter((d) => d.ruleId === "srs-changes-coverage");
  await bundle(root, work, "in_progress", "## Requirements\nДействующих SRS нет.");
  assert.deepEqual(await warnings(), []);
  await bundle(root, work, "in_progress", blocks);
  const issues = await warnings();
  assert.equal(issues.length, 3);
  assert(issues.every((d) => d.code === "W_FORM" && d.file === spec));
  assert.equal(exitCode((await check(root)).diagnostics), 0);
  await edit(root, spec, (s) =>
    s.replace("created:", "srs:\n  - srs-000001\n  - srs-000003\ncreated:"),
  );
  const partial = await warnings();
  assert.equal(partial.length, 1);
  assert.match(partial[0].message, /srs-000002/);
  await edit(root, plan, (s) => s.replace("in_progress", "completed"));
  await fs.mkdir(path.dirname(path.join(root, archive)), { recursive: true });
  await fs.rename(path.join(root, work), path.join(root, archive));
  assert.deepEqual(await warnings(), []);
  await edit(root, archive + "/spec.md", (s) => s.replace("  - srs-000003", "  - srs-000099"));
  assert(
    (await check(root)).diagnostics.some(
      (d) => d.code === "E_REFERENCE_TARGET" && d.message.includes("srs-000099"),
    ),
  );
});

for (const location of [work, archive]) {
  void test(`only scalar completed status marks a final Plan at ${location}`, async (t) => {
    const root = await project(t, false);
    await write(root, requirements, document("srs-000001", srs));
    for (const status of [
      "draft",
      "approved",
      "in_progress",
      "blocked",
      "completed",
      "[completed]",
      "cancelled",
    ]) {
      await bundle(root, location, status, "## Requirements\n\n### R-1: CSV\n[srs-000001/R-1]");
      const { diagnostics } = await check(root);
      const valid = status === "completed";
      assert.equal(exitCode(diagnostics), valid ? 0 : 1, status);
      assert.deepEqual(
        diagnostics.filter((d) => d.code !== "W_FORM").map((d) => d.code),
        valid ? [] : [location === archive ? "E_ARCHIVE_STATE" : "E_REFERENCE_TARGET"],
      );
    }
  });
  void test(`no change document can supersede another at ${location}`, async (t) => {
    const root = await project(t, false);
    await bundle(root, location, "completed", "## Requirements\nЭкспорт.");
    for (const type of ["intent", "spec", "plan"]) {
      await edit(root, `${location}/${type}.md`, (s) =>
        s.replace("created:", `supersedes:\n  - change-000002/${type}\ncreated:`),
      );
    }
    const { diagnostics } = await check(root);
    assert.deepEqual(
      diagnostics.filter((d) => d.ruleId === "supersedes-document-type").map((d) => d.code),
      Array(3).fill("E_UNSUPPORTED"),
    );
  });
}

void test("completed Research keeps current references until archived", async (t) => {
  const root = await project(t, false);
  await write(root, requirements, document("srs-000001", srs));
  const file = "research/export.md";
  await write(
    root,
    "viaferrata/" + file,
    document("research-000001", "[srs-000001/R-1]", "status: completed\n"),
  );
  assert((await check(root)).diagnostics.some((d) => d.code === "E_REFERENCE_TARGET"));
  await fs.mkdir(path.join(root, "viaferrata/archive/research"), { recursive: true });
  await fs.rename(path.join(root, "viaferrata", file), path.join(root, "viaferrata/archive", file));
  assert.deepEqual((await check(root)).diagnostics, []);
});

function csv(text: string) {
  return document(
    "srs-000001",
    text ? srs.replace("### R-2", "### R-1: CSV\n\n" + text + "\n\n### R-2") : srs,
  );
}

async function verifyExport(root: string, revision: number) {
  await write(
    root,
    "export.cjs",
    revision === 1 ? 'module.exports = "a;b";' : 'module.exports = ["a","b"].join(";");',
  );
  await write(
    root,
    "test.cjs",
    'require("node:assert/strict").equal(require("./export.cjs"), "a;b");' +
      (revision === 1
        ? ""
        : '\nrequire("node:assert/strict").equal(require("./export.cjs").length, 3);'),
  );
  execFileSync(process.execPath, ["test.cjs"], { cwd: root });
  await write(
    root,
    local + "/checks.yaml",
    `checks:
  - {subject: test, outcome: passed, source: node test.cjs, revision: "export.cjs and test.cjs v${revision}", verifies: [AC-1]}
`,
  );
  await edit(root, plan, (s) => s.replace("[ ] P-1", "[x] P-1"));
}

async function consumer(t: TestContext, operation: string, profile = "lite", permit = false) {
  const root = await project(t, false);
  await write(root, "viaferrata.toml", `profile = "${profile}"\n`);
  await write(root, ".gitignore", "/.viaferrata/\n");
  await write(root, requirements, csv(""));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "test: set up export",
  );
  // R-1 may have existed only in the working SRS, never in the base commit.
  await write(root, requirements, csv("CSV с запятой."));
  await write(
    root,
    work + "/intent.md",
    document(
      change + "/intent",
      `## Goal
Выгрузить пару значений.
## Constraints
Сохранить порядок.
## Context
${permit ? "При прерывании вернуть известный Intent." : "Экспорт CSV."}
## Acceptance Criteria

### AC-1: Пара

Получить a;b.

- Covers:
  - [${change}/spec/R-1]
- Verification: node test.cjs`,
    ),
  );
  await write(
    root,
    spec,
    document(
      change + "/spec",
      "## Change Boundaries\nЭкспорт пары.\n\n" +
        changes(operation) +
        "\n\n## Definition of Done\n\nПара экспортируется.",
      "srs:\n  - srs-000001\n",
    ),
  );
  await write(
    root,
    local + "/conditions.yaml",
    `scope:
${permit ? "  - " + archive + "/intent.md\n" : ""}  - ${requirements}
  - viaferrata/archive/specs/export.md
  - export.cjs
  - test.cjs
completion_checks: [test]
`,
  );
  await write(
    root,
    plan,
    document(
      change + "/plan",
      `## Steps

### W-1: Экспорт

Execution: sequential

- [ ] P-1: Проверить пару.
  - Covers:
    - [${change}/intent/AC-1]`,
      "status: approved # keep\n",
    ).replaceAll("\n", "\r\n"),
  );
  const config = await loadConfig(root);
  await checkScope(config, change, "record");
  await checkScope(config, change, "check");
  await edit(root, plan, (s) => s.replace("approved", "in_progress"));
  await verifyExport(root, 1);
  return { root, config };
}

void test("complete follows srs even without Changes", async (t) => {
  const { root, config } = await consumer(t, "modify");
  await edit(root, spec, (s) =>
    s.replace(changes("modify"), "## Requirements\n\n### R-1: CSV\nЭкспорт."),
  );
  await edit(root, requirements, (s) => s + "\n[srs-000999]\n");
  const complete = () => completeChange(config, change, () => {});
  await assert.rejects(complete, { code: "E_REFERENCE_TARGET", message: /srs-000999/ });
  await edit(root, requirements, (s) => s.replace("[srs-000999]", ""));
  await complete();
});

async function finish(t: TestContext, operation: string, profile = "lite", permit = false) {
  const { root, config } = await consumer(t, operation, profile, permit);
  await write(root, requirements, csv(operation === "remove" ? "" : "CSV с точкой с запятой."));
  const previous = await fs.readFile(path.join(root, plan), "utf8");
  const result = run(["complete", change], root);
  assert.equal(result.status, 0, result.text);
  assert.equal(
    await fs.readFile(path.join(root, plan), "utf8"),
    previous.replace("in_progress", "completed"),
  );
  return { root, config };
}

void test("archive recovery distinguishes placement, scope and ownership", async (t) => {
  for (const scenario of [
    "whole",
    "spec",
    "intent",
    "occupied",
    "unknown",
    "return",
    "archive occupied",
  ]) {
    await t.test(scenario, async (sub) => {
      const { root, config } = await finish(
        sub,
        "remove",
        "lite",
        ["occupied", "unknown", "return", "archive occupied"].includes(scenario),
      );
      const original = await snapshot(path.join(root, work));
      const destination = path.join(root, archive);
      if (scenario !== "whole") {
        await fs.mkdir(destination, { recursive: true });
        const name = scenario === "spec" ? "spec.md" : "intent.md";
        const from = path.join(root, work, name);
        const to = path.join(destination, name);
        await assert.rejects(fs.lstat(to), { code: "ENOENT" });
        await fs.rename(from, to);
        if (scenario === "occupied") {
          await fs.writeFile(from, (await fs.readFile(to, "utf8")) + "\nИная версия.\n");
        }
        if (scenario === "unknown") {
          await fs.appendFile(to, "\nНеизвестная правка.\n");
        }
        const before = await snapshot(root);
        const partial = await check(root);
        const codes = partial.diagnostics.map((d) => d.code);
        assert(codes.includes("E_ARCHIVE_STATE"));
        if (scenario === "occupied") {
          assert.throws(() => currentReport(partial), { code: "E_DUPLICATE_ID" });
        } else {
          assert.equal(currentReport(partial).includes(change), scenario !== "spec");
        }
        const scope = checkScope(config, change, "check");
        if (scenario === "spec") {
          await assert.rejects(scope, { code: "E_DOCUMENT_NOT_FOUND" });
        } else if (scenario === "intent") {
          await assert.rejects(scope, {
            code: "E_SCOPE",
            message: /untracked: .*archive.*intent\.md/,
          });
        } else {
          await scope;
        }
        assert.deepEqual(await snapshot(root), before);
        if (scenario !== "return" && scenario !== "archive occupied") {
          return;
        }
        assert.equal((await snapshot(destination))[name].content, original[name].content);
        await assert.rejects(fs.lstat(from), { code: "ENOENT" });
        await fs.rename(to, from);
        assert.deepEqual(await fs.readdir(destination), []);
      }
      await checkScope(config, change, "check");
      assert(currentReport(await check(root)).includes(change));
      if (scenario === "whole") {
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await assert.rejects(fs.lstat(destination), { code: "ENOENT" });
        await fs.rename(path.join(root, work), destination);
      } else {
        if (scenario === "archive occupied") {
          await fs.writeFile(path.join(destination, "intent.md"), "Чужой файл");
          const before = await snapshot(root);
          assert.deepEqual(await fs.readdir(destination), ["intent.md"]);
          await checkScope(config, change, "check");
          assert.deepEqual(await snapshot(root), before);
          return;
        }
        for (const name of Object.keys(original)) {
          await assert.rejects(fs.lstat(path.join(destination, name)), { code: "ENOENT" });
          await fs.rename(path.join(root, work, name), path.join(destination, name));
        }
      }
      assert.deepEqual(await snapshot(destination), original);
      const final = await check(root);
      assert.equal(exitCode(final.diagnostics), 0);
      assert(!currentReport(final).includes(change));
    });
  }
});

for (const profile of ["lite", "strict"]) {
  for (const operation of ["add", "modify", "remove"]) {
    void test(`complete and reopen ${operation} in ${profile} without transfer records`, async (t) => {
      const { root, config } = await consumer(t, operation, profile);
      const remove = operation === "remove";
      const complete = () => completeChange(config, change, () => {});
      const read = () => fs.readFile(path.join(root, plan), "utf8");
      const previous = await read();
      await write(root, receipt, "invalid: [");
      for (const revision of [1, 2]) {
        if (revision === 2) {
          await edit(root, plan, (s) => s.replace("completed", "in_progress"));
          await verifyExport(root, revision);
        }
        await write(root, requirements, csv(remove ? "CSV." : ""));
        await assert.rejects(complete, {
          code: operation === "modify" ? "E_REFERENCE_TARGET" : "E_COMPLETION_BLOCKED",
        });
        assert.equal(await read(), previous);
        await write(root, requirements, csv("CSV.").replace("status: approved", "status: draft"));
        await assert.rejects(complete, { code: "E_COMPLETION_BLOCKED" });
        await write(root, requirements, csv(remove ? "" : "CSV с разделителем."));
        if (remove) {
          const original = await fs.readFile(path.join(root, spec), "utf8");
          await write(root, spec, original + "\n[srs-000001/R-1]\n");
          await assert.rejects(complete, { code: "E_REFERENCE_TARGET" });
          await write(root, spec, original);
        }
        await complete();
        assert.equal(await read(), previous.replace("in_progress", "completed"));
        assert.match(await complete(), /уже completed/);
        assert.equal(await fs.readFile(path.join(root, receipt), "utf8"), "invalid: [");
      }
    });
  }

  for (const [scenario, files, code] of [
    ["empty working SRS", {}, "E_COMPLETION_BLOCKED"],
    ["misplaced archive", { "adr/export.md": csv("CSV.") }, "E_LOCATION"],
    [
      "duplicate R in archive",
      { "specs/export.md": csv("CSV.").replace("R-2", "R-1") },
      "E_DUPLICATE_ID",
    ],
    ["duplicate first", { "specs/a.md": csv(""), "specs/b.md": csv("CSV.") }, "E_DUPLICATE_ID"],
    ["duplicate last", { "specs/a.md": csv("CSV."), "specs/b.md": csv("") }, "E_DUPLICATE_ID"],
  ] as const) {
    void test(`remove rejects ${scenario} in ${profile} without changing Plan`, async (t) => {
      const { root, config } = await consumer(t, "remove", profile);
      const before = await fs.readFile(path.join(root, plan));
      if (scenario === "empty working SRS") {
        await write(root, requirements, document("srs-000001", srs.replace(/### R-2[^#]+/, "")));
      } else {
        await edit(root, local + "/conditions.yaml", (s) =>
          s.replace("archive/specs/export.md", "archive/**"),
        );
        await checkScope(config, change, "record");
        await fs.rename(path.join(root, requirements), path.join(root, local, "saved.md"));
        for (const [file, body] of Object.entries(files)) {
          await write(root, "viaferrata/archive/" + file, body);
        }
      }
      await checkScope(config, change, "check");
      await assert.rejects(
        completeChange(config, change, () => {}),
        { code },
      );
      assert.deepEqual(await fs.readFile(path.join(root, plan)), before);
    });
  }
}

void test("multiple removals require all targets in the final SRS, ignoring unrelated archive errors", async (t) => {
  const { root, config } = await consumer(t, "remove");
  await edit(root, spec, (s) =>
    s.replace(changes("remove"), changes("remove") + "\n  - remove [srs-000001/R-2]"),
  );
  await edit(root, local + "/conditions.yaml", (s) =>
    s.replace("archive/specs/export.md", "archive/**"),
  );
  await checkScope(config, change, "record");
  const file = "viaferrata/archive/specs/export.md";
  await fs.rename(path.join(root, requirements), path.join(root, local, "saved.md"));
  await write(root, file, document("srs-000001", srs.replace("R-2", "R-1")));
  const complete = () => completeChange(config, change, () => {});
  await assert.rejects(complete, { code: "E_COMPLETION_BLOCKED", message: /R-2/ });
  await write(root, file, csv("CSV."));
  await write(root, "viaferrata/archive/adr/unrelated.md", document("srs-000002", srs));
  assert((await check(root)).diagnostics.some((d) => d.code === "E_LOCATION"));
  await complete();
});

void test("complete rejects --check-deltas without modifying project files", async (t) => {
  const root = await project(t);
  const before = await snapshot(root);
  const obsolete = run(["complete", "change-000042", "--check-deltas"], root);
  assert.equal(obsolete.status, 2);
  assert.match(obsolete.stderr, /E_CLI_COMMAND_USAGE/);
  assert.deepEqual(await snapshot(root), before);
});

void test("future SRS can be queried before creation and must be approved before completion", async (t) => {
  const { root, config } = await consumer(t, "add");
  const complete = () => completeChange(config, change, () => {});
  const saved = path.join(root, local, "saved.md");
  await fs.rename(path.join(root, requirements), saved);
  const before = await fs.readFile(path.join(root, plan), "utf8");
  const target = "srs-000001/R-1";
  const future = await check(root);
  assert.equal(exitCode(future.diagnostics), 0);
  assert.match(
    currentReport(future, target),
    /отсутствует[\s\S]*change-000001\/spec\/R-1 \(in_progress\) — add/,
  );
  await assert.rejects(complete, { code: "E_COMPLETION_BLOCKED" });
  assert.equal(await fs.readFile(path.join(root, plan), "utf8"), before);
  await fs.rename(saved, path.join(root, requirements));
  assert.match(currentReport(await check(root), target), /CSV с запятой[\s\S]* — add/);
  await complete();
});

void test("removing the last R requires keeping the final SRS in the archive", async (t) => {
  const { root, config } = await consumer(t, "remove");
  const complete = () => completeChange(config, change, () => {});
  const last = document("srs-000001", srs.replace("R-2", "R-1"));
  const saved = path.join(root, local, "saved.md");
  await fs.rename(path.join(root, requirements), saved);
  await assert.rejects(complete, { code: "E_REFERENCE_TARGET" });
  await write(root, "viaferrata/archive/specs/export.md", last.replace("R-1", "R-2"));
  await assert.rejects(complete, { code: "E_COMPLETION_BLOCKED" });
  await write(root, "viaferrata/archive/specs/export.md", last.replace("approved", "draft"));
  assert((await check(root)).diagnostics.some((d) => d.code === "E_ARCHIVE_STATE"));
  await assert.rejects(complete, { code: "E_COMPLETION_BLOCKED" });
  await write(root, "viaferrata/archive/specs/export.md", last);
  await complete();
});

void test("future adds do not reserve IDs after discarding an uncommitted change", async (t) => {
  const root = await project(t, false);
  await bundle(root, work, "in_progress", changes("add"));
  await edit(root, spec, (s) => s.replace("created:", "srs:\n  - srs-000001\ncreated:"));
  assert.equal(exitCode((await check(root)).diagnostics), 0);
  const config = await loadConfig(root);
  assert.equal((await createDraft(config, "srs", "Проверка")).id, "srs-000001");
  assert.equal((await createDraft(config, "change", "Вторая")).id, "change-000002");
  await fs.rename(path.join(root, "viaferrata/specs"), path.join(root, "discarded-specs"));
  await fs.rename(path.join(root, "viaferrata/changes"), path.join(root, "discarded"));
  assert.equal((await createDraft(config, "srs", "После отмены")).id, "srs-000001");
  assert.equal((await createDraft(config, "change", "Новая")).id, "change-000001");
});

for (const eol of ["\n", "\r\n"]) {
  for (const style of ["'in_progress'", "|-", ">-"]) {
    void test(`complete preserves Plan bytes for ${style} and ${JSON.stringify(eol)}`, async (t) => {
      const { root, config } = await consumer(t, "modify");
      const absolute = path.join(root, plan);
      const original = (await fs.readFile(absolute, "utf8"))
        .replaceAll("\r\n", eol)
        .replace(
          "in_progress # keep",
          style + " # preserve" + (style === "'in_progress'" ? "" : eol + "  in_progress"),
        );
      await fs.writeFile(absolute, original);
      const complete = () => completeChange(config, change, () => {});
      await complete();
      const raw = await fs.readFile(absolute, "utf8");
      const metadata = requireDocumentIdentity({ file: plan, raw }, change + "/plan");
      assert.equal(metadata.fields.status, "completed");
      assert.equal(raw, original.replace(/'in_progress'|in_progress/, "completed"));
      const before = await snapshot(path.dirname(absolute));
      assert.match(await complete(), /уже completed/);
      assert.deepEqual(await snapshot(path.dirname(absolute)), before);
    });
  }
}

for (const [field, value, code] of [
  ["id", "[", "E_YAML"],
  ["id", "change-000002/plan", "E_LOCATION"],
  ["status", "blocked", "E_FIELD"],
]) {
  void test(`complete rejects a corrupt prepared Plan: ${field} = ${value}`, async (t) => {
    const { root } = await consumer(t, "modify");
    const before = await snapshot(path.join(root, work));
    const open = fs.open;
    t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (String(args[0]).includes(".vf-complete-")) {
        const writeFile = handle.writeFile.bind(handle);
        t.mock.method(handle, "writeFile", (bytes: Buffer) =>
          writeFile(
            bytes.toString().replace(new RegExp(field + ": [^\\r\\n]+"), field + ": " + value),
          ),
        );
      }

      return handle;
    });
    const result = await runMocked(t, ["complete", change], root);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes(code), result.stderr);
    assert.deepEqual(await snapshot(path.join(root, work)), before);
    await assert.rejects(fs.stat(path.join(root, receipt)), { code: "ENOENT" });
  });
}
