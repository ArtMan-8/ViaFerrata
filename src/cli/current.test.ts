import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { source, intentBody } from "../tests/document-data.ts";
import { project, run, snapshot, write } from "../tests/helpers.ts";

const id = "srs-000001";
const first = id + "/R-1";
const second = id + "/R-2";

function srs(name: string, contents: string, status = "approved") {
  return source(
    name,
    "# Экспорт\n\n## Purpose and Boundaries\n\nCSV\n\n## Requirements\n\n" + contents,
  ).raw.replace("status: draft", "status: " + status);
}

function success(root: string, ...args: string[]) {
  const result = run(args, root);
  assert.equal(result.status, 0, result.text);
  return result;
}

void test("current selects approved requirements and incoming scenarios without writing", async (t) => {
  const root = await project(t, false);
  await write(root, "viaferrata.toml", 'profile = "lite"\ndocuments_root = "custom/docs"\n');
  const dir = path.join(root, "custom/docs/specs");
  await write(dir, "draft.md", srs("srs-000003", "### R-1: Черновик", "draft"));
  await write(root, "custom/docs/archive/specs/old.md", srs("srs-000004", "### R-1: Архив"));
  assert.match(success(dir, "current").stdout, /Нет принятых SRS/);
  await write(
    dir,
    "limits.md",
    srs(
      id,
      `### R-1: Интерактивный

До 100 записей.

### R-2: Фоновый

До 150 записей.

## Scenarios

### S-1: Ручная выгрузка

- Covers:
  - [${first}]`,
    ),
  );
  await write(
    dir,
    "jobs.md",
    srs(
      "srs-000002",
      `### R-1: Очередь

## Scenarios

### S-2: Большой файл

- Covers:
  - [${second}]`,
    ),
  );
  const before = await snapshot(root);
  assert.match(success(dir, "--help").stdout, /vf current srs-NNNNNN\/R-N/);
  const summary = success(dir, "current").stdout;
  assert.match(summary, /srs-000001.*Экспорт.*2.*custom[/\\]docs[/\\]specs[/\\]limits.md/);
  assert.doesNotMatch(summary, /000003|000004|R-1/);
  const list = success(dir, "current", id).stdout;
  assert.match(
    list,
    /R-1.*Интерактивный[\s\S]*S-1.*Ручная[\s\S]*R-2.*Фоновый[\s\S]*srs-000002\/S-2.*Большой/,
  );
  assert.doesNotMatch(list, /150/);
  const manual = success(dir, "current", first).stdout;
  assert.match(manual, /100[\s\S]*Ручная/);
  assert.doesNotMatch(manual, /150|Большой/);
  const background = success(dir, "current", second).stdout;
  assert.match(background, /150[\s\S]*Большой/);
  assert.doesNotMatch(background, /100|200|Ручная/);
  for (const args of [[id + "/S-1"], [id + "/R-0"], [id, first], ["--check"], ["srs-0"]]) {
    const failure = run(["current", ...args], dir);
    assert.equal(failure.status, 2);
    assert.match(failure.stderr, /E_CLI_COMMAND_USAGE.*vf current/);
  }
  for (const target of ["srs-000003", id + "/R-3"]) {
    const failure = run(["current", target], dir);
    assert.equal(failure.status, 2);
    assert.match(failure.stderr, /E_DOCUMENT_NOT_FOUND/);
  }
  assert.deepEqual(await snapshot(root), before);
});

async function change(
  root: string,
  number: number,
  status: string,
  blocks: string[],
  archive = false,
) {
  const name = "change-00000" + number;
  const dir = path.join(root, "viaferrata", archive ? "archive" : "", "changes", name);
  const requirements = blocks
    .map((block, i) => `### R-${i + 1}: Лимит\n\n` + "- Changes:\n  - " + block)
    .join("\n\n");
  const covers = blocks.map((_, i) => `    - [${name}/spec/R-${i + 1}]`).join("\n");
  await write(dir, "intent.md", source(name + "/intent", intentBody).raw);
  await write(
    dir,
    "spec.md",
    source(
      name + "/spec",
      `# Экспорт\n\n## Change Boundaries\n\n## Requirements\n\n${requirements}\n\n## Definition of Done\n`,
      `srs:\n  - ${id}\n`,
    ).raw,
  );
  await write(
    dir,
    "plan.md",
    source(
      name + "/plan",
      `# Экспорт\n\n## Steps\n\n### W-1: Проверка\n\nExecution: sequential\n\n- [x] P-1: Проверить\n  - Covers:\n${covers}\n`,
    ).raw.replace("status: draft", "status: " + status),
  );
}

for (const profile of ["lite", "strict"]) {
  void test(`current reports valid neighbours and warns about malformed Changes in ${profile}`, async (t) => {
    const root = await project(t, false);
    await write(root, "viaferrata.toml", `profile = "${profile}"\n`);
    await write(root, "viaferrata/specs/export.md", srs(id, "### R-1: Лимит\n\nДо 100."));
    const modify = `modify [${first}]`;
    const add = `add [${second}]`;
    const broken = `invalid [${first}]\n  - ${add}`;
    await change(root, 1, "in_progress", [modify, broken]);
    await change(root, 2, "draft", [modify]);
    await change(root, 5, "approved", [modify]);
    await change(root, 6, "blocked", [modify]);
    await change(root, 3, "completed", [broken], true);
    await change(root, 4, "completed", [modify]);
    const before = await snapshot(root);
    for (const args of [[], [id], [first], [second]]) {
      const { stdout, stderr } = success(root, "current", ...args);
      const rows = stdout.split("\n").filter((line) => line.includes("/spec/"));
      const expected = [
        `${first} — change-000001/spec/R-1 (in_progress) — modify`,
        `${first} — change-000002/spec/R-1 (draft) — modify`,
        `${first} — change-000004/spec/R-1 (completed) — modify`,
        `${first} — change-000005/spec/R-1 (approved) — modify`,
        `${first} — change-000006/spec/R-1 (blocked) — modify`,
        `${second} — change-000001/spec/R-2 (in_progress) — add`,
      ].filter((row) => row.startsWith(args[0] ?? ""));
      assert.equal(rows.length, expected.length, stdout);
      for (const prefix of expected) {
        assert.ok(
          rows.some((row) => row.startsWith(prefix + " — ")),
          stdout,
        );
      }
      assert.match(
        stderr,
        /change-000001[/\\]spec.md:\d+:\d+ E_REFERENCE_SYNTAX: \[changes-syntax\]/,
      );
      assert.match(stderr, /может быть неполным/);

      assert.doesNotMatch(stdout + stderr, /change-000003|W_DELTA_CONFLICT/);
    }
    const invalid = run(["validate"], root);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /E_REFERENCE_SYNTAX/);
    assert.deepEqual(await snapshot(root), before);
    await change(root, 1, "in_progress", [modify, add]);
    const fixed = success(root, "current", second);
    assert.equal(fixed.stderr, "");
    assert.match(fixed.stdout, /отсутствует/);
  });
}
