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
  await write(
    root,
    "custom/docs/archive/specs/old.md",
    srs("srs-000004", "### R-1: Архив", "cancelled"),
  );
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
  execution: string,
  blocks: string[],
  archive = false,
) {
  const name = "change-00000" + number;
  const dir = path.join(root, "viaferrata", archive ? "archive" : "", "changes", name);
  const requirements = blocks
    .map((block, i) => `### R-${i + 1}: Лимит\n\n` + "```yaml\n" + block + "\n```")
    .join("\n\n");
  const covers = blocks.map((_, i) => `    - [${name}/spec/R-${i + 1}]`).join("\n");
  await write(dir, "intent.md", source(name + "/intent", intentBody).raw);
  await write(
    dir,
    "spec.md",
    source(
      name + "/spec",
      `# Экспорт\n\n## Change Boundaries\n\n## Requirements\n\n${requirements}\n\n## Definition of Done\n`,
      'scope:\n  - "src/**"\n',
    ).raw,
  );
  await write(
    dir,
    "plan.md",
    source(
      name + "/plan",
      `# Экспорт\n\n## Steps\n\n### W-1: Проверка\n\nExecution: sequential\n\n- [x] P-1: Проверить\n  - Covers:\n${covers}\n`,
      `execution: ${execution}\n`,
    ).raw,
  );
}

for (const profile of ["lite", "strict"]) {
  void test(`current warns about omitted deltas in ${profile}`, async (t) => {
    const root = await project(t, false);
    await write(root, "viaferrata.toml", `profile = "${profile}"\n`);
    await write(root, "viaferrata/specs/export.md", srs(id, "### R-1: Лимит\n\nДо 100."));
    const modify = `operation: modify\nchanges: ${first}\nbefore: До 100.\nafter: До 150.`;
    const add = `operation: add\nchanges: ${second}\nafter: Фон.`;
    const extra = `operation: add\nchanges: ${id}/R-3\nafter: Очередь.`;
    const repeated = add + "\n```\n\n```yaml\n" + extra;
    await change(root, 1, "completed", [modify, repeated]);
    await change(root, 2, "cancelled", [repeated]);
    await change(root, 3, "completed", [repeated], true);
    const before = await snapshot(root);
    for (const args of [[], [id], [first]]) {
      const { stdout, stderr } = success(root, "current", ...args);
      assert.match(stdout, /change-000001.*modify/);
      assert.doesNotMatch(stdout, /W_FORM|\badd\b/);
      assert.match(stderr, /change-000001[/\\]spec.md:\d+:\d+ W_FORM: \[requirement-delta\]/);
      assert.match(stderr, /может быть неполным/);
      assert.doesNotMatch(stderr, /change-00000[23]/);
    }
    assert.deepEqual(await snapshot(root), before);
    await change(root, 1, "completed", [modify, add, extra]);
    const fixed = success(root, "current");
    assert.equal(fixed.stderr, "");
    assert.equal(fixed.stdout.match(/ — change-000001 /g)?.length, 3);
  });

  void test(`current and validate compare each delta independently in ${profile}`, async (t) => {
    const root = await project(t, false);
    await write(root, "viaferrata.toml", `profile = "${profile}"\n`);
    const modify = `operation: modify\nchanges: ${first}\nbefore: |-\n  До 100.\n  CSV.\nafter: "До 150."`;
    const add = `operation: add\nchanges: ${second}\nafter: "Фон."`;
    const remove = `operation: remove\nchanges: ${id}/R-3\nbefore: "Старое."`;
    const save = (text: string) =>
      write(
        root,
        "viaferrata/specs/export.md",
        srs(id, "### R-1: Лимит\n\n" + text).replaceAll("\n", "\r\n"),
      );
    await save("До 100.\nCSV.\n\n### R-3: Режим\n\nСтарое.");
    await change(root, 1, "completed", [modify, add, remove]);
    await change(root, 2, "cancelled", [add]);
    await change(root, 3, "completed", [add], true);
    const pending = success(root, "current", second).stdout;
    assert.match(pending, /change-000001.*completed.*add.*ожидает/);
    assert.doesNotMatch(pending, /change-00000[23]|modify|remove/);
    assert.doesNotMatch(success(root, "validate").stderr, /W_DELTA_CONFLICT/);
    await save("До 150.\n\n### R-3: Режим\n\nСтарое.");
    const partial = success(root, "current", id).stdout;
    assert.match(partial, /modify.*совпадает/);
    assert.match(partial, /remove.*ожидает/);
    assert.doesNotMatch(success(root, "validate").stderr, /W_DELTA_CONFLICT/);
    await save("До 150.\n\n### R-2: Новый\n\nФон.");
    assert.equal(success(root, "current").stdout.match(/совпадает/g)?.length, 3);
    assert.doesNotMatch(success(root, "validate").stderr, /W_DELTA_CONFLICT/);
    await save("До 120.");
    assert.match(success(root, "current", first).stdout, /конфликт.*export.md/);
    const warning = success(root, "validate").stderr;
    assert.match(
      warning,
      /change-000001[/\\]spec.md:.*W_DELTA_CONFLICT.*srs-000001\/R-1.*export.md/,
    );
    assert.equal(warning.match(/W_DELTA_CONFLICT/g)?.length, 1);
    await change(root, 4, "in_progress", [add.replace("Фон.", "Другое.")]);
    const before = await snapshot(root);
    assert.match(success(root, "validate").stderr, /W_DELTA_CONFLICT.*R-2.*change-000004/);
    assert.match(success(root, "current", second).stdout, /change-000004.*конфликт.*change-000001/);
    assert.deepEqual(await snapshot(root), before);
  });
}
