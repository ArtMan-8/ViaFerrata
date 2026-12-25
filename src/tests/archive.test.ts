import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";

import { parseChangeInput } from "../commands/change-input.ts";
import { completeChange } from "../commands/complete.ts";
import { currentReport } from "../commands/current.ts";
import { createDraft } from "../commands/new.ts";
import { checkScope } from "../commands/scope.ts";
import { validateProject } from "../commands/validate.ts";
import { loadConfig } from "../config.ts";
import { exitCode } from "../diagnostics.ts";
import { requireDocumentIdentity } from "../documents/metadata.ts";
import { cli, execute, project, write, snapshot, edit, run, runMocked } from "./helpers.ts";

function document(id: string, body: string, fields = "status: approved\n") {
  return `---\nid: ${id}\n${fields}created: "2026-11-21"\nupdated: "2026-11-21"\n---\n# Экспорт\n\n${body}\n`;
}
const srs =
  "## Purpose and Boundaries\nЭкспорт записей пользователем.\n\n## System Overview\nЭкспорт возвращает файл с выбранными записями.\n\n## Requirements\n\n### R-2: JSON\nЭкспорт должен поддерживать JSON.\n\n## Verification\nРазобрать файл JSON и сравнить записи.\n";
function delta(
  operation: string,
  target = "srs-000001/R-1",
  before = "CSV с запятой.",
  after = "CSV с точкой с запятой.",
) {
  const lines = [
    "## Requirements",
    "",
    "### R-1: CSV",
    "",
    "```yaml",
    "operation: " + operation,
    "changes: " + target,
  ];

  if (operation !== "add") {
    lines.push("before: " + JSON.stringify(before));
  }

  if (operation !== "remove") {
    lines.push("after: " + JSON.stringify(after));
  }

  return [...lines, "```"].join("\n");
}

async function bundle(root: string, location: string, execution: string, body: string) {
  const id = location.split("/").at(-1)!;
  await write(root, `${location}/intent.md`, document(`${id}/intent`, "## Goal\nЭкспорт."));
  await write(root, `${location}/spec.md`, document(`${id}/spec`, body));
  await write(
    root,
    `${location}/plan.md`,
    document(
      `${id}/plan`,
      "## Steps\nПроверить экспорт.",
      `status: approved\nexecution: ${execution}\n`,
    ),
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
    await bundle(root, archive, "completed", delta("remove"));
    const before = await snapshot(root);
    const archived = await check(root);
    assert.equal(exitCode(archived.diagnostics), 0);
    assert(!archived.diagnostics.some((d) => d.code === "W_FORM"));
    assert(!archived.diagnostics.some((d) => d.code === "W_HISTORICAL_REVISION"));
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

void test("future add does not exempt ordinary links; malformed delta and ordinary link still fail", async (t) => {
  const root = await project(t, false);
  const location = "viaferrata/changes/change-000001";
  await bundle(root, location, "not_started", delta("add"));
  assert.equal(exitCode((await check(root)).diagnostics), 0);
  await edit(root, `${location}/spec.md`, (s) => s + "\n[srs-000001/R-1]\n");
  assert((await check(root)).diagnostics.some((d) => d.code === "E_REFERENCE_TARGET"));
  await write(
    root,
    `${location}/spec.md`,
    document("change-000001/spec", delta("add").replace("after:", "text:")),
  );
  const invalid = await check(root);
  assert(invalid.diagnostics.some((d) => d.code === "W_FORM"));
  assert(invalid.diagnostics.some((d) => d.code === "E_REFERENCE_TARGET"));
});

void test("completed delta warns before and after SRS write, partial transfer is an error", async (t) => {
  const root = await project(t, false);
  const location = "viaferrata/changes/change-000001";
  await bundle(root, location, "completed", delta("add"));
  const pending = () => {
    const result = run(["validate"], root);
    assert.equal(result.status, 0, result.text);
    assert.deepEqual(
      result.stderr.split("\n").filter((line) => line.includes("W_SYNC_PENDING")),
      [
        location +
          "/spec.md:1:1 W_SYNC_PENDING: [pending-synchronization] change-000001: Plan завершён. Если вам поручено продолжить эту задачу, проверьте границы до записи. При отказе по путям оставьте файлы и индекс без изменений. При успехе сверьте дельту с SRS и учтите уже внесённые изменения. При конфликте редакций отложите связанные правки и запросите решение владельца. Переносите независимые редакции только после успешной проверки границ, не дожидаясь ответа владельца. Только после полного переноса архивируйте комплект и выполните vf validate.",
      ],
    );
  };
  pending();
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
  pending();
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

void test("only unresolved historical requirements and scenarios warn in validate and complete", async (t) => {
  const root = await project(t, false);
  await write(
    root,
    "viaferrata/specs/export.md",
    document(
      "srs-000001",
      srs + "\n## Scenarios\n\n### S-1: Экспорт\n\n- Covers:\n  - [srs-000001/R-2]\n",
    ),
  );
  await bundle(root, "viaferrata/archive/changes/change-000001", "completed", delta("remove"));
  const body = [
    "## Requirements",
    "",
    "### R-1: Экспорт",
    "[srs-000001/R-2] [srs-000001/S-1] [srs-000001/R-1]",
    "[srs-000002/R-1]",
    "[srs-000001/S-2]",
  ].join("\n");
  for (const [dir, state] of [
    ["archive/changes/change-000002", "completed"],
    ["changes/change-000003", "completed"],
    ["changes/change-000004", "cancelled"],
  ]) {
    await bundle(root, "viaferrata/" + dir, state, body);
  }
  const result = await check(root);
  const warnings = result.diagnostics.filter((d) => d.code === "W_HISTORICAL_REVISION");
  assert.equal(warnings.length, 6);
  for (const [i, d] of warnings.entries()) {
    assert.equal(d.line, 13 + (i % 2));
    assert.equal(d.column, 1);
    assert.equal(
      d.message,
      i % 2
        ? "Сценарий srs-000001/S-2 отсутствует в текущей SRS. Для восстановления исторической редакции используйте Git."
        : "srs-000002/R-1: историческая редакция не восстановлена; нет сохранённой дельты remove, используйте Git.",
    );
  }
  const validation = run(["validate"], root);
  assert.equal(validation.status, 0, validation.text);
  assert.ok(validation.stdout.includes(`предупреждений: ${result.diagnostics.length}.`));
  const complete = run(["complete", "change-000003"], root);
  assert.equal(complete.status, 0, complete.text);
  const historical = (text: string) =>
    text.split("\n").filter((line) => line.includes("W_HISTORICAL_REVISION"));
  assert.equal(historical(validation.stderr).length, 6);
  assert.deepEqual(historical(complete.stderr), historical(validation.stderr));
});

void test("cancelled changes do not provide accepted removal evidence; no-SRS completed changes need no sync", async (t) => {
  const root = await project(t, false);
  await bundle(root, "viaferrata/archive/changes/change-000001", "cancelled", delta("remove"));
  const cancelled = await check(root);
  assert.equal(exitCode(cancelled.diagnostics), 0);
  assert(
    cancelled.diagnostics.some(
      (d) => d.code === "W_HISTORICAL_REVISION" && d.message.includes("не восстановлена"),
    ),
  );
  await bundle(
    root,
    "viaferrata/changes/change-000002",
    "completed",
    "## Requirements\n\n### R-1: JSON\nJSON обязателен.",
  );
  assert(!(await check(root)).diagnostics.some((d) => d.code === "W_SYNC_PENDING"));
});

void test("current archive references warn with purpose; same-type supersedes does not", async (t) => {
  const root = await project(t, false);
  await write(
    root,
    "viaferrata/archive/specs/old.md",
    document("srs-000001", srs, "status: superseded\n"),
  );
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

for (const [category, type, allowed] of [
  ["specs", "srs", ["cancelled", "superseded"]],
  ["adr", "adr", ["cancelled", "superseded"]],
  ["research", "research", ["completed", "cancelled", "superseded"]],
] as const) {
  void test(`archive final states and minimal shape: ${type}`, async (t) => {
    const root = await project(t, false);
    const file = `viaferrata/archive/${category}/old.md`;
    for (const status of [
      ...allowed,
      ...allowed.map((state) => `[${state}]`),
      "draft",
      "approved",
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
      const valid = (allowed as readonly string[]).includes(status);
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
  await write(
    root,
    "viaferrata/archive/specs/export.md",
    document("srs-000001", srs, "status: cancelled\n"),
  );
  assert((await check(root)).diagnostics.some((d) => d.code === "E_DUPLICATE_ID"));
  await write(root, "viaferrata/archive/specs/broken.md", "---\nid: [\n---\n");
  assert((await check(root)).diagnostics.some((d) => d.code === "E_YAML"));
  await write(
    root,
    "viaferrata/archive/specs/wrong.md",
    document("adr-000002", "[adr-000099]", "status: cancelled\n"),
  );
  const result = await check(root);
  assert(result.diagnostics.some((d) => d.code === "E_LOCATION"));
  assert(result.diagnostics.some((d) => d.code === "E_REFERENCE_TARGET"));
});

void test("the same missing section warns outside archive; active placeholders remain errors", async (t) => {
  const root = await project(t, false);
  const text = document(
    "srs-000001",
    "## Requirements\n\n### R-1: JSON\nJSON обязателен.",
    "status: cancelled\n",
  );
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

void test("vf new example becomes a validated delta only after the author activates it", async (t) => {
  const root = await project(t, false);
  const config = await loadConfig(root);
  await createDraft(config, "change", "Проверка миграции");
  const spec = "viaferrata/changes/change-000001/spec.md";
  const generated = await fs.readFile(path.join(root, spec), "utf8");
  const example = /^````markdown\n([\s\S]*?)\n````$/m.exec(generated);
  assert(example);
  const relevant = async () =>
    (await check(root)).diagnostics.filter(
      (d) =>
        d.file.endsWith("/spec.md") &&
        ["requirement-delta", "reference-address", "reference-target"].includes(d.ruleId ?? ""),
    );
  assert.deepEqual(await relevant(), []);
  await write(root, spec, document("change-000001/spec", "## Requirements\n\n" + example[1]));
  const missing = await relevant();
  assert(missing.some((d) => d.code === "E_REFERENCE_TARGET"));
  await write(
    root,
    "viaferrata/specs/export.md",
    document("srs-000001", srs.replace("R-2", "R-1")),
  );
  assert.deepEqual(await relevant(), []);
  await edit(root, spec, (body) =>
    body.replace("changes: srs-000001/R-1", "changes: srs-000001/AC-1"),
  );
  const invalid = await relevant();
  assert(invalid.some((d) => d.ruleId === "requirement-delta"));
  assert(invalid.some((d) => d.code === "E_REFERENCE_SYNTAX"));
  await write(
    root,
    spec,
    document(
      "change-000001/spec",
      delta("modify", "srs-000001/R-1", "[srs-000001/R-2]", "[srs-000001/R-3]"),
    ),
  );
  assert.equal((await relevant()).filter((d) => d.code === "E_REFERENCE_TARGET").length, 2);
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
        document(id, "Экспорт.", "status: cancelled\n"),
      );
    }

    const { documents } = await check(root);
    assert.equal(documents.length, 6);
    for (const value of ["value", "[]", "[srs-999999]"]) {
      for (const doc of documents) {
        await write(root, doc.file, doc.raw.replace("status:", `extra: ${value}\nstatus:`));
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
    s.replace("status:", list([url, url, url, ...distinct.slice(1)]) + "status:"),
  );
  await edit(root, "viaferrata/changes/change-000042/intent.md", (s) =>
    s
      .replace("status:", list([url]) + "status:")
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
  const intent = document(
    change + "/intent",
    "## Goal\nЭкспорт.",
    "status: approved\nissue:\n  - " + url + "\n",
  );
  await write(root, work + "/intent.md", intent);
  await write(root, archive + "/intent.md", intent);
  const result = await check(root);
  assert(result.diagnostics.some((d) => d.ruleId === "unique-document-id"));
  assert.deepEqual(result.incoming.get(url), [{ source: change + "/intent", kind: "issue" }]);
});

void test("metadata links survive archiving without changing current or requirement edges", async (t) => {
  const root = await project(t, false);
  await write(root, requirements, document("srs-000001", srs));
  await write(
    root,
    "viaferrata/archive/specs/old.md",
    document("srs-000002", srs, "status: superseded\n"),
  );
  await write(root, "viaferrata/adr/export.md", document("adr-000001", "Решение."));
  await write(
    root,
    "viaferrata/research/export.md",
    document("research-000001", "Данные.", "status: completed\n"),
  );
  await bundle(root, work, "in_progress", delta("add", "srs-000003/R-1") + "\n[srs-000001]\n");
  const before = currentReport(await check(root), "srs-000001/R-2");
  await edit(root, spec, (s) =>
    s.replace(
      "status:",
      [
        "srs:",
        "  - srs-000001",
        "  - srs-000002",
        "  - srs-000003",
        "adr:",
        "  - adr-000001",
        "research:",
        "  - research-000001",
        "status:",
      ].join("\n"),
    ),
  );
  for (const archived of [false, true]) {
    if (archived) {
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
      { source: change + "/spec/R-1", kind: "Changes" },
    ]);
    assert.equal(currentReport(result, "srs-000001/R-2"), before);
  }
});

void test("future srs requires a valid add in the same Spec for that document", async (t) => {
  const root = await project(t, false);
  await bundle(root, work, "in_progress", delta("add"));
  await edit(
    root,
    spec,
    (s) =>
      s.replace("status:", "srs:\n  - srs-000001\n  - srs-000002\nstatus:") + "\n[srs-000001]\n",
  );
  await bundle(
    root,
    "viaferrata/changes/change-000002",
    "in_progress",
    delta("add", "srs-000002/R-1"),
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
  await edit(root, spec, (s) => s.replace("after:", "invalid:"));
  assert((await missing()).some((d) => d.line === 4));
});

void test("srs coverage warns once per missing document in working Specs only", async (t) => {
  const root = await project(t, false);
  const blocks = [
    delta("add"),
    delta("add", "srs-000001/R-2").replace("### R-1:", "### R-2:"),
    delta("modify", "srs-000002/R-2").replace("### R-1:", "### R-3:"),
    delta("remove", "srs-000003/R-2").replace("### R-1:", "### R-4:"),
  ].join("\n\n");
  for (const id of ["srs-000002", "srs-000003"]) {
    await write(root, "viaferrata/specs/" + id + ".md", document(id, srs));
  }
  const warnings = async () =>
    (await check(root)).diagnostics.filter((d) => d.ruleId === "srs-delta-coverage");
  await bundle(root, work, "in_progress", "## Requirements\nДействующих SRS нет.");
  assert.deepEqual(await warnings(), []);
  await bundle(root, work, "in_progress", blocks);
  const issues = await warnings();
  assert.equal(issues.length, 3);
  assert(issues.every((d) => d.code === "W_FORM" && d.file === spec));
  assert.equal(exitCode((await check(root)).diagnostics), 0);
  await edit(root, spec, (s) =>
    s.replace("status:", "srs:\n  - srs-000001\n  - srs-000003\nstatus:"),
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
  void test(`only scalar execution marks a final Plan at ${location}`, async (t) => {
    const root = await project(t, false);
    await write(root, "viaferrata/specs/export.md", document("srs-000001", srs));
    for (const state of ["completed", "cancelled"]) {
      for (const execution of [state, `[${state}]`]) {
        await bundle(
          root,
          location,
          execution,
          "## Requirements\n\n### R-1: CSV\n[srs-000001/R-1]",
        );
        const { diagnostics } = await check(root);
        const valid = execution === state;
        assert.equal(exitCode(diagnostics), valid ? 0 : 1, execution);
        const codes = diagnostics
          .filter((d) => d.code !== "W_FORM" || d.message.includes("execution"))
          .map((d) => d.code);
        assert.deepEqual(
          codes,
          valid
            ? ["W_HISTORICAL_REVISION"]
            : location === archive
              ? ["E_ARCHIVE_STATE", "W_HISTORICAL_REVISION"]
              : ["W_FORM", "E_REFERENCE_TARGET"],
        );
        assert.ok(
          diagnostics.some(
            (d) => d.file === location + "/spec.md" && d.message.includes("srs-000001/R-1"),
          ),
        );
      }
    }
  });
}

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
        delta(operation) +
        "\n\n## Definition of Done\n\n```yaml\ncompletion_checks: [test]\n```",
      "status: approved\nsrs:\n  - srs-000001\n",
    ),
  );
  await write(
    root,
    local + "/scope.yaml",
    `scope:
${permit ? "  - " + archive + "/intent.md\n" : ""}  - ${requirements}
  - export.cjs
  - test.cjs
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
      "status: approved\nexecution: not_started # keep\n",
    ).replaceAll("\n", "\r\n"),
  );
  const config = await loadConfig(root);
  await checkScope(config, change, "record");
  await checkScope(config, change, "check");
  await edit(root, plan, (s) => s.replace("not_started", "in_progress"));
  await verifyExport(root, 1);
  return { root, config };
}

void test("complete follows srs even without a delta", async (t) => {
  const { root, config } = await consumer(t, "modify");
  await edit(root, spec, (s) =>
    s.replace(delta("modify"), "## Requirements\n\n### R-1: CSV\nЭкспорт."),
  );
  await edit(root, requirements, (s) => s + "\n[srs-000999]\n");
  const complete = () => completeChange(config, change, () => {});
  await assert.rejects(complete, { code: "E_REFERENCE_TARGET", message: /srs-000999/ });
  await edit(root, requirements, (s) => s.replace("[srs-000999]", ""));
  await complete();
});

async function transfer(t: TestContext, operation: string, profile = "lite", permit = false) {
  const { root, config } = await consumer(t, operation, profile, permit);
  const previous = await fs.readFile(path.join(root, plan), "utf8");
  const result = run(["complete", change], root);
  assert.equal(result.status, 0, result.text);
  assert.equal(
    await fs.readFile(path.join(root, plan), "utf8"),
    previous.replace("in_progress", "completed"),
  );
  await write(root, requirements, csv(operation === "remove" ? "" : "CSV с точкой с запятой."));
  // Rewriting the original bytes can leave Git’s stat cache stale.
  execFileSync("git", ["diff", "--raw"], { cwd: root });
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
      const { root, config } = await transfer(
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
        assert(codes.includes("E_ARCHIVE_STATE") && !codes.includes("W_SYNC_PENDING"));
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
      assert((await check(root)).diagnostics.some((d) => d.code === "W_SYNC_PENDING"));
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
      assert(!final.diagnostics.some((d) => d.code === "W_SYNC_PENDING"));
      assert(!currentReport(final).includes(change));
    });
  }
});

for (const profile of ["lite", "strict"]) {
  for (const operation of ["remove", "modify"]) {
    void test(`reopen transferred ${operation} in ${profile}`, async (t) => {
      const { root, config } = await transfer(t, operation, profile);
      const record = await fs.readFile(path.join(root, receipt), "utf8");
      const completed = await check(root);
      const clean = await project(t, false);
      await fs.cp(path.join(root, "viaferrata"), path.join(clean, "viaferrata"), {
        recursive: true,
      });
      await fs.copyFile(path.join(root, "viaferrata.toml"), path.join(clean, "viaferrata.toml"));
      const without = await check(clean);
      assert.deepEqual(without.diagnostics, completed.diagnostics);
      assert.equal(currentReport(without), currentReport(completed));
      assert.match(
        await completeChange(await loadConfig(clean), change, () => {}),
        /уже completed/,
      );
      await assert.rejects(fs.stat(path.join(clean, receipt)), { code: "ENOENT" });
      assert(completed.diagnostics.some((d) => d.code === "W_SYNC_PENDING"));
      assert(!completed.diagnostics.some((d) => d.code === "W_HISTORICAL_REVISION"));
      await checkScope(config, change, "check");
      await edit(root, plan, (s) => s.replace("completed", "in_progress").replace("[x]", "[ ]"));
      await checkScope(config, change, "check");
      const complete = () => completeChange(config, change, () => {});
      await assert.rejects(complete, { code: "E_COMPLETION_BLOCKED", message: /P-1/ });
      await edit(root, plan, (s) => s.replace("in_progress", "blocked"));
      assert.match(currentReport(await check(root)), /blocked.*совпадает/);
      await assert.rejects(complete, { code: "E_COMPLETION_BLOCKED", message: /in_progress/ });
      await edit(root, plan, (s) => s.replace("blocked", "in_progress"));
      await verifyExport(root, 2);
      const current = await check(root);
      const result = run(["complete", change], root);
      assert.equal(result.status, 0, result.text);
      assert.match(currentReport(current), /in_progress.*совпадает с результатом переноса/);
      assert.deepEqual(current.diagnostics, []);
      assert.equal(await fs.readFile(path.join(root, receipt), "utf8"), record);
      assert((await check(root)).diagnostics.some((d) => d.code === "W_SYNC_PENDING"));
      for (const dir of [root, clean]) {
        await fs.mkdir(path.dirname(path.join(dir, archive)), { recursive: true });
        await fs.rename(path.join(dir, work), path.join(dir, archive));
      }
      const archived = await check(root);
      assert.equal(exitCode(archived.diagnostics), 0);
      assert.deepEqual((await check(clean)).diagnostics, archived.diagnostics);
      assert(!currentReport(archived).includes(change));
    });
  }
}

async function reopen(t: TestContext, op = "remove") {
  const { root, config } = await transfer(t, op);
  await edit(root, plan, (s) => s.replace("completed", "in_progress"));
  return { root, complete: () => completeChange(config, change, () => {}) };
}

void test("only the exact verified remove is exempt in an approved working change", async (t) => {
  const { root } = await reopen(t);
  const read = (file: string) => fs.readFile(path.join(root, file), "utf8");
  const missing = async (missingDocument = false) => {
    const result = await check(root);
    const errors = result.diagnostics.filter(
      (d) => d.code === "E_REFERENCE_TARGET" && d.file === spec,
    );
    assert.equal(errors.length, missingDocument ? 2 : 1, JSON.stringify(result.diagnostics));
    if (missingDocument) {
      assert.match(errors[0].message, /Нет адресата srs-000001;/);
    }
    const requirement = errors.at(-1)!;
    assert.match(requirement.message, /srs-000001\/R-[19]/);
    return requirement;
  };
  const original = await read(spec);
  await write(root, spec, original + "\n[srs-000001/R-1]\n");
  assert.equal((await missing()).line, original.split("\n").length + 1);
  const savedPlan = await read(plan);
  const refused = run(["complete", change], root);
  assert.equal(refused.status, 2, refused.text);
  assert.match(refused.stderr, /spec\.md:.*E_REFERENCE_TARGET/);
  assert.equal(await read(plan), savedPlan);
  await write(root, spec, original);
  for (const [file, from, to] of [
    [receipt, change, "change-000002"],
    [receipt, "base: ", "base: 1"],
    [receipt, "digests:", "bad:"],
    [receipt, "change:", "change: ["],
    [plan, "in_progress", "not_started"],
    [work + "/intent.md", "approved", "draft"],
    [requirements, "approved", "draft"],
    [spec, "R-1: CSV", "R-5: CSV"],
    [spec, "CSV с запятой.", "Иная редакция."],
    [spec, "srs-000001/R-1", "srs-000001/R-9"],
    [spec, "operation: remove", "operation: modify\nafter: новое"],
    [spec, "before:", "wrong:"],
  ]) {
    const saved = await read(file);
    assert(saved.includes(from));
    await write(root, file, saved.replace(from, to));
    await missing();
    await write(root, file, saved);
  }
  for (const file of [requirements, work + "/intent.md", local + "/approval.yaml"]) {
    await fs.rename(path.join(root, file), path.join(root, "saved"));
    await missing(file === requirements);
    await fs.rename(path.join(root, "saved"), path.join(root, file));
  }
  assert.deepEqual((await check(root)).diagnostics, []);
  await bundle(root, "viaferrata/changes/change-000002", "not_started", delta("add"));
  const conflicts = (await check(root)).diagnostics.filter((d) => d.code === "W_DELTA_CONFLICT");
  assert(conflicts.some((d) => d.file === spec && d.message.includes("change-000002")));
});

void test("another copy needs the record for remove, modify only warns", async (t) => {
  for (const operation of ["remove", "modify"]) {
    const { root } = await reopen(t, operation);
    const copy = await project(t, false);
    await fs.cp(root, copy, { recursive: true, filter: (src) => src !== path.join(root, receipt) });
    const config = await loadConfig(copy);
    const complete = () => completeChange(config, change, () => {});
    const result = await check(copy);
    assert(result.diagnostics.some((d) => d.code === "W_DELTA_CONFLICT"));
    if (operation === "remove") {
      await assert.rejects(complete, {
        code: "E_REFERENCE_TARGET",
        message: /completed-deltas.yaml/,
      });
      await fs.copyFile(path.join(root, receipt), path.join(copy, receipt));
    }
    await complete();
    if (operation === "modify") {
      await assert.rejects(fs.stat(path.join(copy, receipt)), { code: "ENOENT" });
    }
  }
});

void test("verified deltas do not bypass the report, scope or ordinary links", async (t) => {
  for (const failure of ["report", "scope", "link"]) {
    const { root, complete } = await reopen(t);
    if (failure === "report") {
      await write(root, local + "/checks.yaml", "checks: []\n");
    }
    if (failure === "scope") {
      await write(root, "unexpected", "outside");
    }
    if (failure === "link") {
      await fs.appendFile(path.join(root, work, "intent.md"), "\n[srs-000001/R-1]\n");
    }
    const saved = await snapshot(root);
    await assert.rejects(complete, {
      code:
        failure === "report"
          ? "E_COMPLETION_BLOCKED"
          : failure === "scope"
            ? "E_SCOPE"
            : "E_REFERENCE_TARGET",
    });
    assert.deepEqual(await snapshot(root), saved);
  }
});

async function checkDeltas(t: TestContext, root: string, status: number) {
  const before = await snapshot(root);
  const result = await runMocked(t, ["complete", change, "--check-deltas"], root);
  assert.deepEqual(await snapshot(root), before);
  assert.equal(result.status, status, result.stderr);
  return status === 0 ? result.stdout : result.stderr;
}

void test("check-deltas requires a completed working change and readable delta declarations", async (t) => {
  const root = await project(t, false);
  const setup = (execution: string, body: string) => bundle(root, work, execution, body);
  await setup("completed", delta("add"));
  assert.match(await checkDeltas(t, root, 0), /Нет дельт modify или remove/);
  await setup("completed", delta("remove").replace("before:", "after:"));
  assert.match(await checkDeltas(t, root, 2), /E_FIELD.*дельт/);
  await setup("completed", delta("remove") + "\n\n```yaml\noperation: remove\n```");
  assert.match(await checkDeltas(t, root, 2), /E_FIELD.*дельт/);
  await setup("completed", delta("remove"));
  assert.match(
    await checkDeltas(t, root, 2),
    /completed-deltas.yaml.*E_COMPLETION_BLOCKED[\s\S]*R-1.*remove.*srs-000001\/R-1/,
  );
  await edit(root, spec, (s) => s.replace("approved", "draft"));
  assert.match(await checkDeltas(t, root, 2), /E_COMPLETION_BLOCKED.*approved/);
  await setup("completed", delta("remove"));
  await fs.mkdir(path.dirname(path.join(root, archive)), { recursive: true });
  await fs.rename(path.join(root, work), path.join(root, archive));
  assert.match(await checkDeltas(t, root, 2), /E_COMPLETION_BLOCKED.*архив/);
});

void test("two deltas keep independent digests across rework and line endings", async (t) => {
  const { root, config } = await consumer(t, "remove");
  const second = delta(
    "modify",
    "srs-000001/R-2",
    "Экспорт должен поддерживать JSON.",
    "Новый JSON.",
  )
    .replace("## Requirements", "")
    .replace("R-1: CSV", "R-2: JSON");
  await edit(root, spec, (s) => s.replace("## Definition", second + "\n\n## Definition"));
  const complete = () => completeChange(config, change, () => {});
  const sums = async () => {
    const list: unknown = parseChangeInput(await fs.readFile(path.join(root, receipt)), receipt)
      .data.digests;
    assert(Array.isArray(list) && list.every((v: unknown): v is string => typeof v === "string"));
    return list;
  };
  assert.match(await checkDeltas(t, root, 2), /E_COMPLETION_BLOCKED.*completed/);
  await complete();
  const initial = await sums();
  assert.equal(initial.length, 2);
  await edit(root, spec, (s) => s.replaceAll("\n", "\r\n"));
  const report = await checkDeltas(t, root, 0);
  assert.match(report, /R-1 remove srs-000001\/R-1 — найдено/);
  assert.match(report, /R-2 modify srs-000001\/R-2 — найдено/);
  assert.match(report, /происхождение.*перенос/i);
  await edit(root, spec, (s) => s.replace("CSV с запятой.", "Изменённый текст."));
  const changed = await checkDeltas(t, root, 2);
  assert.match(changed, /R-1 remove srs-000001\/R-1 — не найдено/);
  assert.match(changed, /R-2 modify srs-000001\/R-2 — найдено/);
  await edit(root, spec, (s) => s.replace("Изменённый текст.", "CSV с запятой."));
  await edit(root, plan, (s) => s.replace("completed", "in_progress"));
  await write(
    root,
    requirements,
    csv("").replace("Экспорт должен поддерживать JSON.", "Новый JSON."),
  );
  assert.deepEqual((await check(root)).diagnostics, []);
  await edit(root, spec, (s) => s.replace("Новый JSON.", "Другой JSON."));
  const result = await check(root);
  assert.deepEqual(
    result.diagnostics.map((d) => d.code),
    ["W_DELTA_CONFLICT"],
  );
  assert.match(result.diagnostics[0].message, /R-2/);
  await complete();
  assert.deepEqual(await sums(), [initial[0]]);
  const partial = await checkDeltas(t, root, 2);
  assert.match(partial, /R-1 remove srs-000001\/R-1 — найдено/);
  assert.match(partial, /R-2.*modify.*srs-000001\/R-2.*не найдено/);
  assert.match(await complete(), /уже completed/);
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
      assert.equal(metadata.fields.execution, "completed");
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
  ["execution", "blocked", "E_FIELD"],
]) {
  void test(`complete rejects a corrupt prepared Plan: ${field} = ${value}`, async (t) => {
    const { root } = await consumer(t, "remove");
    const before = await snapshot(path.join(root, work));
    const open = fs.open;
    t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (String(args[0]).includes(".complete-")) {
        const writeFile = handle.writeFile.bind(handle);
        t.mock.method(handle, "writeFile", (text: string) =>
          writeFile(text.replace(new RegExp(field + ": [^\\r\\n]+"), field + ": " + value)),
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

void test("complete preserves invalid local records before the Plan transition", async (t) => {
  const { root, config } = await consumer(t, "remove");
  const file = path.join(root, receipt);
  const previous = await fs.readFile(path.join(root, plan), "utf8");
  const complete = () => completeChange(config, change, () => {});
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  for (const [content, code] of [
    ["change: [", "E_YAML"],
    [JSON.stringify({ change, base, digests: ["bad"] }), "E_FIELD"],
    [JSON.stringify({ change: "change-999999", base, digests: [] }), "E_CONFLICT"],
    [JSON.stringify({ change, base: "1".repeat(40), digests: [] }), "E_CONFLICT"],
  ]) {
    await write(root, receipt, content);
    await assert.rejects(complete, { code });
    assert.equal(await fs.readFile(file, "utf8"), content);
    assert.equal(await fs.readFile(path.join(root, plan), "utf8"), previous);
    await edit(root, plan, (s) => s.replace("in_progress", "completed"));
    assert.match(await checkDeltas(t, root, 2), new RegExp(code));
    await write(root, plan, previous);
  }
  await fs.rename(file, file + ".original");
  await fs.symlink(file + ".original", file);
  const before = await snapshot(root);
  await assert.rejects(complete, { code: "E_UNSUPPORTED" });
  assert.deepEqual(await snapshot(root), before);
});

for (const failure of ["plan", "publish", "replace", "race", "cleanup"]) {
  void test(`completed delta publication failure: ${failure}`, async (t) => {
    const { root, config } = await consumer(t, "remove");
    const file = path.join(root, receipt);
    const planFile = path.join(root, plan);
    const original = await fs.readFile(planFile, "utf8");
    const previous = JSON.stringify({
      change,
      base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      digests: [],
    });
    const replace = failure === "replace" || failure === "race";
    if (replace) {
      await write(root, receipt, previous);
    }
    const complete = () => completeChange(config, change, () => {});
    const fail = () => {
      throw Object.assign(new Error("test failure"), { code: "EIO" });
    };
    if (failure === "plan" || failure === "race") {
      const open = fs.open;
      t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
        if (failure === "plan" && String(args[0]).includes(".complete-")) {
          await fs.appendFile(planFile, "edit");
        }
        if (failure === "race" && String(args[0]).includes(".vf-complete-")) {
          await fs.writeFile(file, "foreign");
        }
        return open(...args);
      });
    } else if (failure === "replace") {
      const rename = fs.rename;
      t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
        if (args[1] === file) {
          fail();
        }
        return rename(...args);
      });
    } else {
      t.mock.method(fs, failure === "cleanup" ? "unlink" : "link", fail);
    }
    const result = await runMocked(t, ["complete", change], root);
    assert.equal(result.status, 2, result.stderr);
    if (failure === "plan") {
      assert.match(result.stderr, /E_CONFLICT.*Сверьте редакции.*применимость результатов/);
      assert.equal(await fs.readFile(planFile, "utf8"), original + "edit");
      await assert.rejects(fs.stat(file), { code: "ENOENT" });
      return;
    }
    assert.ok(result.stderr.includes(receipt), result.stderr);
    assert.match(
      result.stderr,
      failure === "race" ? /E_CONFLICT.*изменился/ : /E_IO.*test failure/,
    );
    assert.match(
      result.stderr,
      failure === "cleanup"
        ? /Plan уже завершён.*уже сохранена/
        : /Plan уже завершён.*не опубликована/,
    );
    assert.match(result.stderr, /Сверьте Plan и completed-deltas.yaml/);
    assert.equal(await fs.readFile(planFile, "utf8"), original.replace("in_progress", "completed"));
    assert.match(await complete(), /уже completed/);
    if (failure === "cleanup") {
      const fields = ["R-1", "remove", "srs-000001/R-1", "CSV с запятой.", null];
      assert.deepEqual(parseChangeInput(await fs.readFile(file), file).data, {
        change,
        base: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
        digests: [createHash("sha256").update(JSON.stringify(fields)).digest("hex")],
      });
    } else {
      assert(!(await fs.readdir(path.dirname(file))).some((f) => f.startsWith(".vf-complete-")));
      if (replace) {
        assert.equal(await fs.readFile(file, "utf8"), failure === "race" ? "foreign" : previous);
      } else {
        await assert.rejects(fs.stat(file), { code: "ENOENT" });
      }
    }
  });
}

void test("interruption after Plan rename cannot publish evidence or repair it on retry", async (t) => {
  const { root } = await consumer(t, "remove");
  const hook = `
    import fs from "node:fs/promises";
    const rename=fs.rename;
    fs.rename=async (from,to)=>{
      await rename(from,to);
      if(to.endsWith("plan.md")) process.exit(71);
    };
  `;
  const args = ["complete", change];
  const stopped = execute(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(hook), cli, ...args],
    { cwd: root, timeout: 30000 },
  );
  assert.equal(stopped.status, 71, stopped.text);
  assert.match(await fs.readFile(path.join(root, plan), "utf8"), /execution: completed/);
  await assert.rejects(fs.stat(path.join(root, receipt)), { code: "ENOENT" });
  const retry = run(args, root);
  assert.equal(retry.status, 0, retry.text);
  await assert.rejects(fs.stat(path.join(root, receipt)), { code: "ENOENT" });
});

void test("complete compares the base inspected for transfers with the approval used for admission", async (t) => {
  const { root, complete } = await reopen(t);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const base = git("rev-parse", "HEAD");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "same policy",
  );
  const head = git("rev-parse", "HEAD");
  const file = path.join(root, local, "approval.yaml");
  const original = await fs.readFile(file, "utf8");
  const planBefore = await fs.readFile(path.join(root, plan));
  const receiptBefore = await fs.readFile(path.join(root, receipt));
  const read = fs.readFile;
  let reads = 0;
  t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
    const bytes = await read(...args);
    if (args[0] === file && ++reads === 1) {
      await fs.writeFile(file, original.replace(base, head));
    }
    return bytes;
  });
  const result = await runMocked(t, ["complete", change], root);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /completed-deltas.yaml.*E_CONFLICT.*База изменилась/);
  assert.equal(reads, 2);
  assert.deepEqual(await fs.readFile(path.join(root, plan)), planBefore);
  assert.deepEqual(await fs.readFile(path.join(root, receipt)), receiptBefore);
  await fs.writeFile(file, original);
  assert.match(await complete(), /completed/);
});
