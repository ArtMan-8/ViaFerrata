import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { parse } from "yaml";

import { loadConfig } from "../config.ts";
import { temporary, write, run, runMocked, snapshot } from "../tests/helpers.ts";
import { checkScope } from "./scope.ts";

const id = "change-000042";
const directory = `docs/changes/${id}`;
const conditionsFile = `.viaferrata/changes/${id}/conditions.yaml`;
const sorted = ["src/deep/**", "src/Flat/*.ts", "src/feature.*", "README.md", "readme.md"];

function sum(ordered: string[]) {
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
}

async function fixture(t: TestContext, profile = "lite", recorded = true, documentsRoot = "docs") {
  const root = await temporary(t);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { cwd: root, encoding: "utf8" },
    ).trim();
  await write(
    root,
    "viaferrata.toml",
    `profile = "${profile}"\ndocuments_root = "${documentsRoot}"\n`,
  );
  await write(root, ".gitignore", "*.ignored\n/.viaferrata/\n");
  await write(root, "outside", "old");
  await write(root, "src/feature.ts", "old");
  await write(root, "tracked.ignored", "old");
  git("init", "-q");
  git("add", ".");
  git("add", "-f", "tracked.ignored");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const cli = (...args: string[]) => run(["scope", id, ...args], root);
  const inputs = async (masks: string[], checks = ["unit", "lint"]) => {
    await write(root, conditionsFile, JSON.stringify({ scope: masks, completion_checks: checks }));
    await write(
      root,
      `${documentsRoot}/changes/${id}/spec.md`,
      `---\nid: "${id}/spec"\n---\n## Definition of Done\n\nГотово.\n`,
    );
  };
  const record = (digest: string, revision = base) =>
    `scope_check:\n  base: "${revision}"\n  digest: "${digest}"`;
  const approval = (fields: string) =>
    write(root, ".viaferrata/changes/" + id + "/approval.yaml", fields);
  const approve = (digest: string, revision = base) => approval(record(digest, revision));
  await inputs(sorted);
  const digest = sum(sorted);
  if (recorded) {
    await approve(digest);
  }
  return { root, git, base, cli, inputs, record, approval, approve, digest };
}

void test("scope uses one tree order for hashing and requires an explicit accepted delta", async (t) => {
  const { root, cli, inputs, record, approval, approve } = await fixture(t, "strict");
  await inputs(sorted.toReversed());
  const before = await fs.readFile(path.join(root, conditionsFile));
  assert.equal(cli().status, 0);
  assert.deepEqual(await fs.readFile(path.join(root, conditionsFile)), before);
  await inputs([...sorted, "extra.*"]);
  await write(root, "extra.ts", "new");
  assert.match(
    cli().stderr,
    /Контрольная сумма масок из conditions\.yaml.*approval\.yaml.*Сверьте.*до повторной записи/,
  );
  const updated = sum(sorted.toSpliced(3, 0, "extra.*"));
  await approve(updated);
  assert.equal(cli().status, 0);
  await approval(record(updated) + "\n" + record(updated));
  assert.match(cli().stderr, /E_YAML/);
  await approve(updated, "1".repeat(40));
  assert.match(cli().stderr, /E_IO/);
  for (const mask of ["/absolute", "C:/abs", "../up", "a//b", "x/**/y", "src/[ab]", "a\\b"]) {
    await inputs([mask]);
    assert.match(cli().stderr, /маска scope/);
  }
});

void test("all scope modes reject missing or invalid local conditions without writing", async (t) => {
  const { root } = await fixture(t, "lite", false);
  const file = path.join(root, conditionsFile);
  await fs.rename(file, file + ".saved");
  await write(root, `.viaferrata/changes/${id}/scope.yaml`, "scope: []\n");
  await fs.appendFile(
    path.join(root, directory, "spec.md"),
    "\n```yaml\ncompletion_checks: []\n```\n",
  );
  for (const [body, code] of [
    [undefined, "E_DOCUMENT_NOT_FOUND"],
    ["{}", "E_FIELD"],
    ["scope: []", "E_FIELD"],
    ["completion_checks: []", "E_FIELD"],
    ["scope: []\ncompletion_checks: []\nextra: true", "E_FIELD"],
    ["scope: []\ncompletion_checks: null", "E_FIELD"],
    ["scope: []\ncompletion_checks: test", "E_FIELD"],
    ["scope: []\ncompletion_checks: [false]", "E_FIELD"],
    ["scope: []\ncompletion_checks: ['  ']", "E_FIELD"],
    ["scope: []\ncompletion_checks: [a, a]", "E_FIELD"],
    ["scope: [", "E_YAML"],
    ["scope: []\nscope: []", "E_YAML"],
    ["scope: null\ncompletion_checks: []", "E_FIELD"],
    ["scope: [false]\ncompletion_checks: []", "E_FIELD"],
    ["scope: &m [*m]\ncompletion_checks: []", "E_FIELD"],
    ["scope: ['  ']\ncompletion_checks: []", "E_FIELD"],
    ["scope: [../bad]\ncompletion_checks: []", "E_FIELD"],
    [Buffer.from([0xff]), "E_IO"],
    [null, "E_UNSUPPORTED"],
  ] as const) {
    if (body === null) {
      await fs.rename(file, file + ".invalid");
      await fs.symlink(file + ".saved", file);
    } else if (body !== undefined) {
      await write(root, conditionsFile, body);
    }
    const before = await snapshot(root);
    for (const args of [
      ["scope", id],
      ["scope", id, "--record"],
    ]) {
      const result = await runMocked(t, args, root);
      assert.equal(result.status, 2, result.stderr);
      assert.ok(result.stderr.includes(conditionsFile + ":1:1 " + code), result.stderr);
      if (body === undefined) {
        assert.match(
          result.stderr,
          /новой задачи.*scope и completion_checks.*начатой задаче.*спросите пользователя/,
        );
      }
    }
    assert.deepEqual(await snapshot(root), before);
  }
});

void test("explicit empty scope allows only working documents", async (t) => {
  const { root, inputs, cli, base } = await fixture(t, "strict", false);
  await inputs([], []);
  assert.equal(cli("--record").status, 0);
  const file = path.join(root, ".viaferrata/changes", id, "approval.yaml");
  assert.deepEqual(parse(await fs.readFile(file, "utf8")), {
    scope_check: { base, digest: sum([]) },
    completion_digest: sum([]),
  });
  assert.equal(cli().status, 0);
  await write(root, `docs/archive/changes/${id}/intent.md`, "extra");
  assert.match(cli().stderr, /E_SCOPE:.*archive/);
});

for (const profile of ["lite", "strict"]) {
  for (const docs of ["viaferrata", "process/docs"]) {
    void test(`scope excludes the entire ideas directory in every Git layer: ${profile}, ${docs}`, async (t) => {
      const { root, git, cli, base } = await fixture(t, profile, true, docs);
      const ideas = docs + "/ideas";
      const before = cli();
      assert.equal(before.status, 0, before.text);
      for (const file of ["README.md", "skip", "hidden", "sub/file"]) {
        await write(root, ideas + "/" + file, "original");
      }
      git("add", ideas);
      git("commit", "-qm", "add ideas");
      await write(root, ideas + "/README.md", "staged");
      git("add", ideas);
      await write(root, ideas + "/README.md", "unstaged");
      await fs.rename(path.join(root, ideas, "sub/file"), path.join(root, ideas, "sub/new"));
      await fs.symlink("README.md", path.join(root, ideas, "link"));
      git("update-index", "--skip-worktree", ideas + "/skip");
      git("update-index", "--assume-unchanged", ideas + "/hidden");
      git("update-index", "--add", "--cacheinfo", `160000,${base},${ideas}/module`);
      const blob = git("rev-parse", "HEAD:outside");
      execFileSync("git", ["update-index", "--index-info"], {
        cwd: root,
        input: `100644 ${blob} 1\t${ideas}/conflict\n100644 ${blob} 2\t${ideas}/conflict\n`,
      });
      const after = cli();
      assert.equal(after.status, 0, after.text);
      assert.equal(after.stdout, before.stdout);
      await write(root, docs + "/ideas-old/new", "outside");
      await write(root, "ideas/new", "outside");
      const refused = cli();
      assert.equal(refused.status, 2, refused.text);
      assert.ok(refused.stderr.includes(`untracked: "${docs}/ideas-old/new"`));
      assert.match(refused.stderr, /untracked: "ideas\/new"/);
      assert.ok(!refused.stderr.includes(ideas + "/"));
    });
  }
}

void test("scope checks only the external endpoints of moves across ideas", async (t) => {
  const { root, git, cli } = await fixture(t);
  await write(root, "docs/ideas/one", "one");
  await write(root, "docs/ideas/two", "two");
  git("add", "docs/ideas");
  git("commit", "-qm", "add ideas");
  git("mv", "src/feature.ts", "docs/ideas/from-src");
  git("mv", "docs/ideas/one", "src/feature.txt");
  const allowed = cli();
  assert.equal(allowed.status, 0, allowed.text);
  // Two external paths and the untracked Spec.
  assert.match(allowed.stdout, /Записей путей: 3\./);
  git("mv", "outside", "docs/ideas/from-outside");
  git("mv", "docs/ideas/two", "forbidden");
  const refused = cli();
  assert.equal(refused.status, 2, refused.text);
  assert.match(refused.stderr, /staged: "outside"/);
  assert.match(refused.stderr, /staged: "forbidden"/);
  assert.doesNotMatch(refused.stderr, /docs\/ideas/);
});

void test("scope names every Git layer, including opposite edits and both rename directions", async (t) => {
  const { root, cli, git } = await fixture(t);
  await write(root, "src/feature.test.ts", "test");
  await write(root, "src/deep/nested/.dot", "ok");
  await write(root, "src/Flat/.new.ts", "ok");
  await write(root, "untracked.ignored", "ignored");
  const ok = cli();
  assert.equal(ok.status, 0, ok.text);
  await write(root, "outside", "changed");
  git("add", "outside");
  await write(root, "outside", "old");
  async function rejected() {
    const files = async () => {
      const tree = await snapshot(root);
      return Object.fromEntries(
        Object.entries(tree).filter(([name]) => !name.startsWith(".git" + path.sep)),
      );
    };
    const before = await files();
    const index = git("ls-files", "--stage");
    const out = cli();
    assert.equal(out.status, 2, out.text);
    assert.match(out.stderr, /E_SCOPE:/);
    assert.equal(git("ls-files", "--stage"), index);
    assert.deepEqual(await files(), before);
    assert.equal(
      out.stderr.trimEnd().split("\n").at(-1),
      "Сохраните файлы и индекс этой копии без изменений. Сверьте текущий diff с исходным. До успешной повторной проверки здесь допустим только анализ без записи. Если задаче нужны дополнительные пути, согласуйте их.",
    );
    return out;
  }
  const opposite = await rejected();
  assert.match(opposite.stderr, /staged: "outside" — путь вне scope\./);
  assert.match(opposite.stderr, /unstaged: "outside" — путь вне scope\./);
  git("commit", "-qm", "staged change");
  assert.match((await rejected()).stderr, /base → HEAD: "outside" — путь вне scope\./);
  git("mv", "outside", "src/feature.moved");
  git("mv", "src/feature.ts", "other-end");
  await write(root, "tracked.ignored", "changed");
  const outside = [
    "src/Feature.ts",
    "src/Flat/.new.md",
    "src/Flat/nested/new.ts",
    "src/sibling.ts",
    "a b\nc",
    directory + "/notes.md",
    "docs/changes/change-000043/spec.md",
  ];
  for (const name of outside) {
    await write(root, name, "new");
  }
  const out = await rejected();
  for (const name of outside) {
    assert(
      out.stderr.includes("untracked: " + JSON.stringify(name) + " — путь вне scope."),
      out.text,
    );
  }
  assert.match(out.stderr, /staged: "outside"/);
  assert.match(out.stderr, /staged: "other-end"/);
  assert.match(out.stderr, /unstaged: "tracked.ignored"/);
  assert(!out.stderr.includes("untracked.ignored"));
});

void test("scope rejects unsupported object types, conflicts and an unrelated base", async (t) => {
  const { root, cli, git, base, approve, digest } = await fixture(t);
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    git("update-index", "--" + flag, "src/feature.ts");
    const hidden = cli();
    assert.equal(hidden.status, 2, hidden.text);
    assert.match(hidden.stderr, /E_UNSUPPORTED.*src\/feature\.ts/);
    git("update-index", "--no-" + flag, "src/feature.ts");
  }
  await fs.symlink("missing", path.join(root, "src/feature.link"));
  assert.match(cli().stderr, /untracked: "src\/feature.link" — неподдерживаемый/);
  git("add", "src/feature.link");
  assert.match(cli().stderr, /staged: "src\/feature.link" — неподдерживаемый/);
  await fs.rm(path.join(root, "src/feature.link"));
  await write(root, "src/feature.link", "regular");
  assert.match(cli().stderr, /unstaged: "src\/feature.link" — неподдерживаемый/);
  git("update-index", "--add", "--cacheinfo", `160000,${base},src/feature.module`);
  assert.match(cli().stderr, /staged: "src\/feature.module" — неподдерживаемый/);
  const blob = git("rev-parse", "HEAD:outside");
  execFileSync("git", ["update-index", "--index-info"], {
    cwd: root,
    input: `100644 ${blob} 1\tconflict\n100644 ${blob} 2\tconflict\n`,
  });
  assert.match(cli().stderr, /staged: "conflict" — неподдерживаемый/);
  const unrelated = git("commit-tree", git("rev-parse", "HEAD^{tree}"), "-m", "unrelated");
  await approve(digest, unrelated);
  assert.match(cli().stderr, /E_IO/);
});

void test("scope requires the addressed file and preserves the reason for invalid placement", async (t) => {
  const root = await temporary(t);
  await write(root, "viaferrata.toml", 'profile = "lite"\ndocuments_root = "docs"\n');
  await fs.mkdir(path.join(root, directory), { recursive: true });
  const invoke = (...args: string[]) => run(["scope", id, ...args], root);
  const noSpec = invoke();
  assert.equal(noSpec.status, 2);
  assert.match(noSpec.stderr, /spec\.md:1:1 E_DOCUMENT_NOT_FOUND/);
  await write(root, directory + "/spec.md", `---\nid: ${id}/plan\n---\n`);
  assert.match(invoke().stderr, /E_LOCATION: \[document-location\]/);
  await write(root, directory + "/spec.md", `---\nid: ${id}/spec\n---\n`);
  await write(root, conditionsFile, "scope: []\ncompletion_checks: []\n");
  const noApproval = invoke();
  assert.equal(noApproval.status, 2);
  assert.match(noApproval.stderr, /approval\.yaml:1:1 E_DOCUMENT_NOT_FOUND/);
  assert.match(
    noApproval.stderr,
    /после согласования.*--record.*начатой задаче.*спросите пользователя/,
  );
  execFileSync("git", ["init", "-q"], { cwd: root });
  await write(
    root,
    directory + "/spec.md",
    `---\nid: ${id}/spec\n---\n## Definition of Done\n\nГотово.\n`,
  );
  assert.match(invoke("--record").stderr, /E_IO.*HEAD/);
});

void test("record creates approval, preserves an unchanged file, and retains the base after a delta", async (t) => {
  const { root, git, base, cli, inputs, digest } = await fixture(t, "strict", false);
  const dir = path.join(root, ".viaferrata/changes", id);
  const file = path.join(dir, "approval.yaml");
  const read = () => fs.readFile(file, "utf8");
  const record = () => {
    const result = cli("--record");
    assert.equal(result.status, 0, result.text);
    assert.ok(result.stdout.includes(base));
    assert.match(result.stdout, /approval\.yaml.*\nScope проверен/);
    return result.stdout;
  };

  assert.match(record(), /создан/);
  assert.deepEqual((await fs.readdir(dir)).sort(), ["approval.yaml", "conditions.yaml"]);
  assert.deepEqual(parse(await read()), {
    scope_check: { base, digest },
    completion_digest: sum(["lint", "unit"]),
  });
  await fs.chmod(file, 0o640);
  await fs.appendFile(file, "# решение владельца\n");
  await fs.utimes(file, 1000, 1000);
  const before = await read();
  const mtime = (await fs.stat(file)).mtimeMs;
  await inputs(sorted.toReversed(), ["lint", "unit"]);
  assert.match(record(), /База сохранена.*Суммы scope и completion_checks не изменились/);
  assert.equal(await read(), before);
  assert.equal((await fs.stat(file)).mtimeMs, mtime);

  git("commit", "--allow-empty", "-qm", "advance HEAD");
  assert.notEqual(git("rev-parse", "HEAD"), base);
  await inputs([...sorted, "extra.txt"], ["build"]);
  const rejected = cli();
  assert.equal(rejected.status, 2, rejected.text);
  assert.match(rejected.stderr, /E_SCOPE/);
  const newDigest = sum(sorted.toSpliced(3, 0, "extra.txt"));
  assert.notEqual(newDigest, digest);
  assert.equal(await read(), before);
  assert.equal((await fs.stat(file)).mtimeMs, mtime);
  assert.match(record(), /База сохранена.*Изменены суммы: scope, completion_checks/);
  assert.deepEqual(parse(await read()), {
    scope_check: { base, digest: newDigest },
    completion_digest: sum(["build"]),
  });
  assert.match(await read(), /решение владельца/);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  assert.equal(cli().status, 0);
  assert.deepEqual((await fs.readdir(dir)).sort(), ["approval.yaml", "conditions.yaml"]);
  await inputs(sorted, ["build"]);
  assert.match(record(), /Изменена сумма: scope\./);
  await inputs(sorted);
  assert.match(record(), /Изменена сумма: completion_checks\./);
  await fs.rename(file, file + ".original");
  assert.match(cli().stderr, /E_DOCUMENT_NOT_FOUND.*спросите пользователя/);
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
});

void test("record keeps the approval on path failure and checks again on every call", async (t) => {
  const { root, git, base, cli, inputs, digest } = await fixture(t, "strict", false);
  const dir = path.join(root, ".viaferrata/changes", id);
  const file = path.join(dir, "approval.yaml");
  await write(root, "outside", "changed");
  git("add", "outside");
  await write(root, "outside", "old");
  const index = git("ls-files", "--stage");

  for (const [message, checks] of [
    [/создан/, ["lint", "unit"]],
    [/оставлен без изменений/, ["lint", "unit"]],
    [/обновлён/, ["build"]],
  ] as const) {
    await inputs(sorted, [...checks]);
    const result = cli("--record");
    assert.equal(result.status, 2, result.text);
    assert.match(result.stdout, message);
    assert.ok(result.stdout.includes(base));
    assert.doesNotMatch(result.stdout, /Scope проверен/);
    assert.match(result.stderr, /E_SCOPE: staged: "outside"/);
    assert.match(result.stderr, /unstaged: "outside"/);
    assert.deepEqual(parse(await fs.readFile(file, "utf8")), {
      scope_check: { base, digest },
      completion_digest: sum([...checks]),
    });
    assert.equal(git("ls-files", "--stage"), index);
    assert.equal(await fs.readFile(path.join(root, "outside"), "utf8"), "old");
  }

  git("add", "outside");
  const before = await snapshot(dir);
  const retry = cli();
  assert.equal(retry.status, 0, retry.text);
  assert.match(retry.stdout, /^Scope проверен/);
  assert.deepEqual(await snapshot(dir), before);
});

void test("record preserves malformed input, invalid bases and symlinks for diagnosis", async (t) => {
  const { root, git, cli, approval, record, inputs, digest } = await fixture(t);
  const dir = path.join(root, ".viaferrata/changes", id);
  const file = path.join(dir, "approval.yaml");
  await inputs(sorted, ["unit", "unit"]);
  assert.match(cli("--record").stderr, /E_FIELD.*completion_checks/);
  await inputs(sorted);
  const unrelated = git("commit-tree", git("rev-parse", "HEAD^{tree}"), "-m", "unrelated");
  const full = (base: string) => record(digest, base) + "\ncompletion_digest: " + digest;
  for (const [content, reason] of [
    ["scope_check: [", /E_YAML/],
    [record(digest), /E_FIELD.*completion_digest.*Сохраните файл.*исходной записью этой задачи/],
    [
      record(digest) + "\ncompletion_digest: bad",
      /E_FIELD.*completion_digest.*Сохраните файл.*исходной записью этой задачи/,
    ],
    [
      record("bad") + "\ncompletion_digest: " + digest,
      /E_FIELD.*scope_check\.digest.*Сохраните файл.*исходной записью этой задачи/,
    ],
    [full("HEAD"), /E_FIELD/],
    [full(git("rev-parse", "HEAD:outside")), /E_FIELD/],
    [full("1".repeat(40)), /E_IO/],
    [full(unrelated), /E_IO/],
  ] as const) {
    await approval(content);
    const result = cli("--record");
    assert.equal(result.status, 2, result.text);
    assert.match(result.stderr, reason);
    assert.doesNotMatch(result.stderr, /Восстановите SHA|вычислите/i);
    assert.equal(await fs.readFile(file, "utf8"), content);
  }
  await fs.rename(file, file + ".original");
  await fs.symlink(file + ".original", file);
  assert.match(cli("--record").stderr, /E_UNSUPPORTED/);
  assert.equal(await fs.readlink(file), file + ".original");
  assert.equal(await fs.readFile(file, "utf8"), full(unrelated));
  await fs.rename(dir, dir + ".original");
  await fs.symlink(dir + ".original", dir);
  assert.match(cli("--record").stderr, /E_UNSUPPORTED/);
});

void test("record detects a concurrent edit and cleans the temporary file on write failure", async (t) => {
  const { root, cli, inputs } = await fixture(t, "lite", false);
  const config = await loadConfig(root);
  const dir = path.join(root, ".viaferrata/changes", id);
  const file = path.join(dir, "approval.yaml");
  const result = cli("--record");
  assert.equal(result.status, 0, result.text);
  const original = await fs.readFile(file, "utf8");
  await inputs(sorted, ["build"]);
  await t.test("replacement fails", async (subtest) => {
    subtest.mock.method(fs, "rename", async () => {
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    });
    await assert.rejects(checkScope(config, id, "record"), { code: "E_IO", message: /no space/ });
    assert.equal(await fs.readFile(file, "utf8"), original);
  });
  for (const target of [path.join(root, directory, "spec.md"), path.join(root, conditionsFile)]) {
    await t.test("record rejects changes to " + path.basename(target), async (subtest) => {
      const open = fs.open;
      subtest.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
        await fs.appendFile(target, "\n");
        return open(...args);
      });
      await assert.rejects(checkScope(config, id, "record"), { code: "E_CONFLICT", file: target });
      assert.equal(await fs.readFile(file, "utf8"), original);
    });
  }
  await t.test("approval changes during the write", async (subtest) => {
    const open = fs.open;
    subtest.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      await fs.appendFile(file, "# concurrent edit\n");
      return open(...args);
    });
    await assert.rejects(checkScope(config, id, "record"), { code: "E_CONFLICT" });
    assert.equal(await fs.readFile(file, "utf8"), original + "# concurrent edit\n");
  });
  assert.deepEqual((await fs.readdir(dir)).sort(), ["approval.yaml", "conditions.yaml"]);
});

void test("scope rejects unknown options before writing approval", async (t) => {
  const { root, cli, base } = await fixture(t, "strict", false);
  const before = await snapshot(root);
  for (const flags of [
    ["--check"],
    ["--digest"],
    ["--recover", base],
    [`--recover=${base.slice(0, 10)}`],
  ]) {
    const result = cli(...flags);
    assert.equal(result.status, 2, result.text);
    assert.match(
      result.stderr,
      /E_CLI_COMMAND_USAGE.*vf scope change-NNNNNN или vf scope change-NNNNNN --record/,
    );
    assert.doesNotMatch(result.stderr, /--recover|--check|--digest/);
    assert.deepEqual(await snapshot(root), before);
  }
});

void test("first record preserves concurrent changes to both inputs and approval", async (t) => {
  const { root } = await fixture(t, "lite", false);
  const config = await loadConfig(root);
  const file = path.join(root, ".viaferrata/changes", id, "approval.yaml");
  for (const target of [
    path.join(root, directory, "spec.md"),
    path.join(root, conditionsFile),
    file,
  ]) {
    await t.test(path.basename(target), async (subtest) => {
      const open = fs.open;
      subtest.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
        await fs.appendFile(target, "\n# concurrent edit\n");
        return open(...args);
      });
      await assert.rejects(checkScope(config, id, "record"), { code: "E_CONFLICT" });
      assert.deepEqual(
        (await fs.readdir(path.dirname(file))).sort(),
        target === file ? ["approval.yaml", "conditions.yaml"] : ["conditions.yaml"],
      );
      assert.match(await fs.readFile(target, "utf8"), /# concurrent edit/);
    });
  }
});

for (const operation of ["link", "unlink"] as const) {
  void test(`first record reports the outcome of a failed ${operation}`, async (t) => {
    const { root, base } = await fixture(t, "lite", false);
    const file = path.join(".viaferrata/changes", id, "approval.yaml");
    t.mock.method(fs, operation, async () => {
      throw Object.assign(new Error("access denied"), { code: "EACCES" });
    });
    const result = await runMocked(t, ["scope", id, "--record"], root);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /E_IO.*access denied/);
    if (operation === "link") {
      assert.doesNotMatch(result.stderr, /создан/);
      await assert.rejects(fs.stat(path.join(root, file)), { code: "ENOENT" });
    } else {
      assert.ok(result.stderr.includes(file), result.stderr);
      assert.ok(result.stderr.includes(base));
      assert.match(result.stderr, /создан.*Сверьте файл.*устраните причину.*до проверки путей/);
      assert.ok((await fs.readFile(path.join(root, file), "utf8")).includes(base));
    }
  });
}
