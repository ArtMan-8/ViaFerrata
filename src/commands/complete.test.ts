import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { Socket } from "node:net";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { loadConfig } from "../config.ts";
import { intentBody, parse, source } from "../tests/document-data.ts";
import { edit, project, run, runMocked, snapshot, write } from "../tests/helpers.ts";
import { completeChange } from "./complete.ts";
import { verifyReport } from "./completion-report.ts";
import { checkScope } from "./scope.ts";

const change = "change-000042";
const dir = "viaferrata/changes/" + change + "/";
const planPath = dir + "plan.md";
const intentPath = dir + "intent.md";
const local = ".viaferrata/changes/" + change + "/";
const conditionsFile = local + "conditions.yaml";
const acceptance = local + "approval.yaml";
const results = local + "checks.yaml";
const strict = 'profile = "strict"\n';
const lite = 'profile = "lite"\n';
const liteCoverage = lite + 'required_checks = ["verification-coverage"]\n';
const conditions = "scope: [src/export.js, viaferrata.toml]\ncompletion_checks: [test]\n";
const report =
  "checks:\n  - {subject: test, outcome: passed, source: CI, revision: inputs, verifies: [AC-1]}\n";
const advice =
  "Проверьте, есть ли применимый успешный результат. Если есть, укажите его в отчёте. Если исход внешней операции неизвестен, запросите её состояние по ID запуска. Если исход по-прежнему неизвестен и повтор опасен, не повторяйте операцию и отложите зависимый шаг. Повторяйте проверку, только если это безопасно, разрешено и нет применимого успешного результата.";

async function fixture(t: TestContext, settings = strict) {
  const root = await project(t);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { cwd: root, encoding: "utf8" },
    ).trim();
  await write(root, "viaferrata.toml", settings);
  await write(root, ".gitignore", "/.viaferrata/\n");
  git("init", "-q");
  git("add", "viaferrata", ".gitignore");
  git("commit", "-qm", "before setup");
  git("add", ".");
  git("commit", "-qm", "base");
  await edit(root, planPath, (s) =>
    s
      .replace("status: draft", "status: 'in_progress' # preserve")
      .replace("- [ ] P-1", "- [x] P-1"),
  );
  const plan = await fs.readFile(path.join(root, planPath), "utf8");
  await write(root, conditionsFile, conditions);
  await write(root, results, report);
  const config = await loadConfig(root);
  await checkScope(config, change, "record");
  const cli = () => run(["complete", change], root);
  return { root, git, config, plan, cli };
}

void test("complete counts open and closed steps even with extra spacing before the ID", async (t) => {
  const { root, plan, cli } = await fixture(t);
  const steps = plan + "\n- [ ]  P-2: Проверить заголовок.\n";
  const file = path.join(root, planPath);
  for (const spacing of [" ", "  ", "\t"]) {
    const input = steps.replace("  P-2", spacing + "P-2");
    await write(root, planPath, input);
    const open = cli();
    assert.equal(open.status, 2, open.text);
    assert.match(open.stderr, /E_COMPLETION_BLOCKED:.*P-2/);
    assert.equal(open.stderr.includes("[step-declaration]"), spacing !== " ");
    assert.equal(await fs.readFile(file, "utf8"), input);
  }
  await edit(root, dir + "spec.md", (s) =>
    s.replace("## Requirements", "## Requirements\n\n### R-1: Заголовок"),
  );
  await write(
    root,
    planPath,
    steps.replace("[ ]  P-2", "[x]  P-2") +
      "  - Covers:\n    - [change-000042/spec/R-1]\n" +
      "\n- Обычный пункт.\n\n~~~md\n- [ ] P-3: Пример.\n~~~\n",
  );
  const closed = cli();
  assert.match(closed.stderr, /plan\.md:\d+:\d+ W_FORM: \[step-declaration\]/);
  assert.equal(closed.status, 0, closed.text);
});

void test("complete rejects a Plan without steps even in lite", async (t) => {
  const { root, plan, cli } = await fixture(t, lite);
  const empty = plan.split("- [x] P-1")[0];
  await write(root, planPath, empty);
  const result = cli();
  assert.equal(result.status, 2, result.text);
  assert.match(result.stderr, /E_COMPLETION_BLOCKED: В Plan отсутствуют шаги/);
  assert.equal(await fs.readFile(path.join(root, planPath), "utf8"), empty);
});

void test("complete distinguishes a blocked Plan from rejected check results", async (t) => {
  const { root, plan } = await fixture(t);
  const failurePrefix = results + ":1:1 E_COMPLETION_BLOCKED: ";
  const subject = failurePrefix + "Для проверки №1 в completion_checks («test») ";
  const blocked = report.replace("outcome: passed", "outcome: blocked");
  const stopped = plan.replace("'in_progress'", "'blocked'");
  const checkRefusal = async (input: string, message: string, expectedPlan = plan) => {
    await write(root, results, input);
    const result = await runMocked(t, ["complete", change], root);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.trimEnd().endsWith(message), result.stderr);
    assert.equal(await fs.readFile(path.join(root, results), "utf8"), input);
    assert.equal(await fs.readFile(path.join(root, planPath), "utf8"), expectedPlan);
  };
  await write(root, planPath, stopped);
  await checkRefusal(
    blocked,
    dir + "plan.md:1:1 E_COMPLETION_BLOCKED: Для завершения требуется in_progress.",
    stopped,
  );
  await write(root, planPath, plan);
  for (const outcome of ["blocked", "failed", "unknown"]) {
    await checkRefusal(
      report.replace("outcome: passed", "outcome: " + outcome),
      subject + `исход «${outcome}». Выясните причину. ` + advice,
    );
  }
  await checkRefusal(
    blocked.replace("revision: inputs", "revision: null"),
    subject + "исход «blocked». Выясните причину. " + advice,
  );
  await checkRefusal(
    report.replace("subject: test", "subject: build"),
    subject + "нет записи. " + advice,
  );
  await checkRefusal(
    report.replace(
      "checks:",
      "checks:\n  - {subject: test, outcome: passed, source: CI, revision: inputs}",
    ),
    subject + "несколько записей. Сверьте результаты и оставьте одну актуальную запись.",
  );
  await checkRefusal(
    report.replace("revision: inputs", "revision: null"),
    subject + "неизвестна редакция. Установите проверенные входы. " + advice,
  );
  await checkRefusal(
    report.replace("source: CI", 'source: ""'),
    results + ":1:1 E_FIELD: Проверьте subject, outcome, source и revision записи checks.",
  );
  await checkRefusal(
    report.replace("verifies: [AC-1]", "verifies: []"),
    failurePrefix +
      "[verification-coverage] Нет успешной проверки для AC-1: Заголовок пустой выгрузки. " +
      "Verification: выполнить экспорт пустого списка и сравнить байты с ожидаемой строкой.\n" +
      "Сопоставьте ожидаемый результат с фактическим. Укажите в verifies только подтверждённые критерии. " +
      advice,
  );
  await checkRefusal(
    report.replace("verifies: [AC-1]", "verifies: [AC-2]"),
    results + ":1:1 E_FIELD: Проверьте ID критериев в verifies.",
  );
});

void test("every required subject must pass and only successful records can verify an AC", () => {
  const intent = parse(
    source(
      change + "/intent",
      intentBody + "\n### AC-2: Строки\n\n- Verification: Сверить строки.\n",
    ),
  );
  const main = {
    subject: "test",
    outcome: "passed",
    source: "CI",
    revision: "inputs",
    verifies: ["AC-1"],
  };
  const extra = { ...main, subject: "extra", verifies: ["AC-2"] };
  const verify = (record: Record<string, unknown>, checks = ["test"]) =>
    verifyReport({ file: results, data: { checks: [main, record] } }, checks, intent, true);
  assert.throws(() => verify(extra, ["test", "build"]), {
    code: "E_COMPLETION_BLOCKED",
    message: /№2.*build.*нет записи/,
  });
  for (const patch of [{ outcome: "failed" }, { revision: null }]) {
    assert.throws(() => verify({ ...extra, ...patch }), {
      code: "E_COMPLETION_BLOCKED",
      message: /AC-2/,
    });
  }
  verify(extra);
});

void test("validate and complete check issue offline and tolerate repeats", async (t) => {
  const { root, plan } = await fixture(t);
  const intent = await fs.readFile(path.join(root, intentPath), "utf8");
  const offline = () => assert.fail("unexpected network request");
  const fetch = t.mock.method(globalThis, "fetch", offline);
  const connect = t.mock.method(Socket.prototype, "connect", offline);
  await write(root, intentPath, intent.replace("created:", "issue:\n  - PROJ-123\ncreated:"));
  const rejected = await runMocked(t, ["complete", change], root);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /E_REFERENCE_SYNTAX: \[external-url\]/);
  assert.equal(await fs.readFile(path.join(root, planPath), "utf8"), plan);

  const issue = "  - https://tracker.invalid/123\n";
  await write(
    root,
    intentPath,
    intent.replace("created:", "issue:\n" + issue.repeat(2) + "created:"),
  );
  for (const args of [["validate"], ["complete", change]]) {
    const { status, stderr } = await runMocked(t, args, root);
    assert.equal(status, 0, stderr);
    assert.match(stderr, /W_FORM: \[duplicate-external-url\]/);
  }
  assert.equal(
    await fs.readFile(path.join(root, planPath), "utf8"),
    plan.replace("'in_progress'", "completed"),
  );
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
});

void test("complete identifies the missing AC and quotes only unambiguous verification", async (t) => {
  const { root, cli } = await fixture(t);
  const intent = await fs.readFile(path.join(root, intentPath), "utf8");
  const second = intent + "\n### AC-2: Порядок колонок\n\n";
  const example = "\n```md\n- Verification: пример\n```\n";
  for (const details of ["", "- Verification: один\n- Verification: два\n"]) {
    await write(root, intentPath, second + details + example);
    const failure = cli();
    assert.equal(failure.status, 2);
    assert.match(failure.stderr, /AC-2.*intent\.md:\d+/);
    assert.doesNotMatch(failure.stderr, /пример|Verification: один|Verification: два/);
  }
  await write(
    root,
    intentPath,
    second + "- Verification: сверить id\u001b[31m " + "x".repeat(500) + example,
  );
  const failure = cli();
  assert.match(failure.stderr, /AC-2.*Порядок колонок.*сверить id.*…/);
  assert.doesNotMatch(failure.stderr, /пример|x{300}/);
  assert.ok(!failure.stderr.includes("\u001b"));
  await write(root, results, report.replace("[AC-1]", "[AC-1, AC-2]"));
  const both = cli();
  assert.equal(both.status, 0, both.text);
});

void test("complete refuses a missing or malformed report and accepts the corrected file", async (t) => {
  const { root, plan, cli } = await fixture(t);
  await write(root, results, report + "checks: []\n");
  assert.match(cli().stderr, /E_YAML/);
  await fs.unlink(path.join(root, results));
  const missing = cli();
  assert.equal(missing.status, 2);
  assert.ok(
    missing.stderr
      .trimEnd()
      .endsWith(
        results +
          ":1:1 E_DOCUMENT_NOT_FOUND: Отчёт отсутствует. " +
          advice +
          " Восстановите отчёт по подтверждённым данным.",
      ),
    missing.stderr,
  );
  assert.equal(await fs.readFile(path.join(root, planPath), "utf8"), plan);
  await assert.rejects(fs.stat(path.join(root, results)), { code: "ENOENT" });
  await write(root, results, report);
  const covered = cli();
  assert.equal(covered.status, 0, covered.text);
  assert.equal(await fs.readFile(path.join(root, results), "utf8"), report);
  assert.equal(
    await fs.readFile(path.join(root, planPath), "utf8"),
    plan.replace("'in_progress'", "completed"),
  );
});

void test("complete checks the recorded scope, check names and original profile", async (t) => {
  const { root, git, plan, cli } = await fixture(t);
  const masks = path.join(root, conditionsFile);
  const initialApproval = await fs.readFile(path.join(root, acceptance));
  await fs.rename(masks, masks + ".saved");
  assert.match(cli().stderr, /conditions\.yaml:1:1 E_DOCUMENT_NOT_FOUND/);
  assert.equal(await fs.readFile(path.join(root, planPath), "utf8"), plan);
  await fs.rename(masks + ".saved", masks);
  await write(root, conditionsFile, "scope: [");
  assert.match(cli().stderr, /conditions\.yaml:1:1 E_YAML/);
  await write(root, conditionsFile, conditions.replace("[test]", "[test, build]"));
  assert.equal(run(["scope", change, "--check"], root).status, 0);
  const policyChanged = cli();
  assert.equal(policyChanged.status, 2);
  assert.match(policyChanged.stderr, /E_COMPLETION_BLOCKED:.*completion_digest/);
  assert.equal(await fs.readFile(path.join(root, planPath), "utf8"), plan);
  assert.deepEqual(await fs.readFile(path.join(root, acceptance)), initialApproval);
  await write(root, conditionsFile, conditions);
  await write(root, "outside", "outside scope");
  assert.match(cli().stderr, /outside/);
  await fs.unlink(path.join(root, "outside"));
  await write(root, conditionsFile, 'scope: ["*"]\ncompletion_checks: [test]\n');
  assert.match(cli().stderr, /E_SCOPE:.*conditions\.yaml/);
  assert.equal(await fs.readFile(path.join(root, planPath), "utf8"), plan);
  await write(root, conditionsFile, conditions);
  const base = git("rev-parse", "HEAD");
  const beforeSetup = git("rev-parse", "HEAD^");
  await edit(root, acceptance, (s) => s.replace(base, beforeSetup));
  const invalidApproval = await fs.readFile(path.join(root, acceptance));
  const recordInvalid = run(["scope", change, "--record"], root);
  assert.equal(recordInvalid.status, 2, recordInvalid.text);
  assert.match(recordInvalid.stderr, /E_CONFIG.*доступность исходного коммита.*viaferrata.toml/);
  assert.doesNotMatch(recordInvalid.stderr, /отдельным коммитом/);
  assert.deepEqual(await fs.readFile(path.join(root, acceptance)), invalidApproval);
  const missingConfig = cli();
  assert.notEqual(missingConfig.status, 0);
  assert.match(missingConfig.stderr, /E_CONFIG.*базовом коммите/);
  assert.equal(await fs.readFile(path.join(root, planPath), "utf8"), plan);
  await edit(root, acceptance, (s) => s.replace(beforeSetup, base));
  await write(root, "viaferrata.toml", 'profile = "lite"\n');
  assert.match(cli().stderr, /E_COMPLETION_BLOCKED:.*профиль strict/);
});

void test("complete rejects removal of an enabled rule within lite", async (t) => {
  const { root, plan, cli } = await fixture(t, liteCoverage);
  await write(root, "viaferrata.toml", lite);
  const refused = cli();
  assert.equal(refused.status, 2, refused.text);
  assert.match(refused.stderr, /E_COMPLETION_BLOCKED:.*verification-coverage/);
  assert.equal(await fs.readFile(path.join(root, planPath), "utf8"), plan);
  await write(root, "viaferrata.toml", liteCoverage);
  assert.equal(cli().status, 0);
});

void test("only verification-coverage requires at least one recognized AC", async (t) => {
  const { root, plan, cli } = await fixture(t, lite);
  const intent = await fs.readFile(path.join(root, intentPath), "utf8");
  const spec = await fs.readFile(path.join(root, dir, "spec.md"), "utf8");
  await write(root, results, report.replace("verifies: [AC-1]", "verifies: []"));
  await write(root, "viaferrata.toml", liteCoverage);
  assert.match(cli().stderr, /AC-1.*Заголовок пустой выгрузки/);
  await write(root, "viaferrata.toml", lite);
  assert.equal(cli().status, 0);
  const withoutAC = plan.split("  - Covers:")[0];
  await write(root, intentPath, intent.split("### AC-1:")[0] + "Сохранить заголовок CSV.\n");
  await write(root, dir + "spec.md", spec.replace("[change-000042/intent/AC-1]", "Intent"));
  for (const [toml, required] of [
    [strict, true],
    [liteCoverage, true],
    ['profile = "lite"\nrequired_checks = ["plan-requirement-coverage"]', false],
    [lite, false],
  ] as const) {
    await write(root, "viaferrata.toml", toml);
    await write(root, planPath, withoutAC);
    const attempt = cli();
    assert.match(attempt.stderr, /W_FORM: \[intent-criteria\]/);
    assert.equal(attempt.status, required ? 2 : 0, attempt.text);
    if (required) {
      assert.match(
        attempt.stderr,
        /intent\.md:1:1 E_COMPLETION_BLOCKED: \[verification-coverage\]/,
      );
      assert.match(attempt.stderr, /Acceptance Criteria.*### AC-1:.*Verification:/);
    }
    assert.equal(
      await fs.readFile(path.join(root, planPath), "utf8"),
      required ? withoutAC : withoutAC.replace("'in_progress'", "completed"),
    );
  }
});

void test("complete preserves the original Plan on I/O failure or concurrent edits", async (t) => {
  const { root, plan, config } = await fixture(t);
  const file = path.join(root, planPath);
  const complete = () => completeChange(config, change, () => {});
  await t.test(
    "filesystem failure preserves the Plan and cleans the temporary file",
    async (subtest) => {
      subtest.mock.method(fs, "rename", async () => {
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      });
      await assert.rejects(complete, { code: "E_IO", message: /no space/ });
      assert.equal(await fs.readFile(path.join(root, planPath), "utf8"), plan);
      assert.equal(
        (await fs.readdir(path.join(root, dir))).some((name) => name.startsWith(".vf-complete-")),
        false,
      );
    },
  );
  await t.test(
    "Plan disappearing before opening the temporary file is a conflict",
    async (subtest) => {
      const originalStat = fs.stat;

      subtest.mock.method(fs, "stat", async (...args: Parameters<typeof fs.stat>) => {
        if (args[0] === file) {
          throw Object.assign(new Error("missing"), { code: "ENOENT", path: file });
        }
        return originalStat(...args);
      });
      await assert.rejects(complete, { code: "E_CONFLICT" });
    },
  );
  await t.test("a concurrent edit survives the final check", async (subtest) => {
    const read = fs.readFile;
    const edited = plan + "\nЧужая правка.\n";
    subtest.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
      const value = await read(...args);
      if (typeof args[0] === "string" && args[0].includes(".vf-complete-")) {
        await fs.writeFile(file, edited);
      }
      return value;
    });
    await assert.rejects(complete, { code: "E_CONFLICT", message: /Сверьте редакции/ });
    assert.equal(await fs.readFile(file, "utf8"), edited);
    assert.deepEqual((await fs.readdir(path.dirname(file))).sort(), [
      "intent.md",
      "plan.md",
      "spec.md",
    ]);
    await fs.writeFile(file, plan);
  });
  await t.test("cleanup failure keeps the original IO error", async (subtest) => {
    subtest.mock.method(fs, "rename", async () => {
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    });
    subtest.mock.method(fs, "unlink", async () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    await assert.rejects(complete, { code: "E_IO", message: /denied.*no space/s });
  });
});

void test("complete preserves Plan permissions and checks only relevant drafts before retry", async (t) => {
  const { root, git, plan, cli } = await fixture(t);
  const masks = path.join(root, conditionsFile);
  // An unrelated, pre-existing draft must not veto this transition.
  await write(root, "viaferrata/changes/change-000043/intent.md", "# Неполный комплект");
  git("add", "viaferrata/changes/change-000043");
  git("commit", "-qm", "other draft");
  await edit(root, acceptance, (s) =>
    s.replace(git("rev-parse", "HEAD^"), git("rev-parse", "HEAD")),
  );
  const file = path.join(root, planPath);
  const mode = async () => (await fs.stat(file)).mode & 0o777;
  if (process.platform !== "win32") {
    await fs.chmod(file, 0o664);
  }
  await edit(root, intentPath, (s) => s.replace("srs-000007/R-1", "srs-000007/R-999"));
  const missingTarget = cli()
    .stderr.trim()
    .split("\n")
    .find((line) => line.includes("R-999"));
  assert.ok(missingTarget);
  assert.match(
    missingTarget,
    /intent\.md:[1-9]\d*:[1-9]\d* E_REFERENCE_TARGET: \[reference-target\]/,
  );
  assert.equal(missingTarget.split("E_REFERENCE_TARGET").length, 2);
  await edit(root, intentPath, (s) => s.replace("srs-000007/R-999", "srs-000007/R-1"));
  if (process.platform !== "win32") {
    assert.equal(await mode(), 0o664);
  }
  await write(root, "viaferrata/ideas/note.md", "idea");
  const previous = process.umask(0o022);
  try {
    const first = cli();
    assert.equal(first.status, 0, first.text);
    assert.equal(first.stdout.trim(), change + ": completed.");
    assert.doesNotMatch(first.stderr, /W_SYNC_PENDING/);
  } finally {
    process.umask(previous);
  }
  if (process.platform !== "win32") {
    assert.equal(await mode(), 0o664);
  }
  const readPlan = () => fs.readFile(path.join(root, planPath));
  await assert.rejects(fs.stat(path.join(root, local, "completed-deltas.yaml")), {
    code: "ENOENT",
  });
  const completed = await readPlan();
  assert.equal(completed.toString(), plan.replace("'in_progress'", "completed"));
  await write(root, "other/notes.txt", "outside scope");
  const scope = run(["scope", change, "--check"], root);
  assert.equal(scope.status, 2, scope.text);
  assert.match(scope.stderr, /E_SCOPE:[\s\S]*untracked: "other\/notes\.txt" — путь вне scope\./);
  assert.doesNotMatch(scope.stderr, /ideas/);
  assert.deepEqual(await readPlan(), completed);
  await fs.rename(masks, masks + ".saved");
  const retry = cli();
  assert.equal(retry.status, 0, retry.text);
  const limits =
    change +
    ": уже completed. Границы заново не проверялись. Актуальность прежних результатов не подтверждена.";
  assert.equal(retry.stdout.trim(), limits);
  assert.doesNotMatch(retry.stderr, /W_SYNC_PENDING/);
  assert.deepEqual(await readPlan(), completed);
});

void test("complete distinguishes an absent, incomplete and archived change", async (t) => {
  const config = await loadConfig(await project(t));
  const invoke = (id: string) => completeChange(config, id, () => {});
  await assert.rejects(() => invoke("change-000099"), { code: "E_DOCUMENT_NOT_FOUND" });
  await fs.mkdir(path.join(config.directories.changes, "change-000099"));
  await assert.rejects(() => invoke("change-000099"), { code: "E_STRUCTURE" });

  await assert.rejects(() => invoke(change), { code: "E_COMPLETION_BLOCKED" });
  await edit(config.root, planPath, (s) => s.replace("status: draft", "status: completed"));
  const archive = path.join(config.documentsRoot, "archive", "changes");
  await fs.mkdir(archive, { recursive: true });
  await fs.rename(path.join(config.directories.changes, change), path.join(archive, change));
  await assert.rejects(() => invoke(change), { code: "E_COMPLETION_BLOCKED", message: /архивный/ });
});

void test("complete rejects mixed, missing or invalid status before writing or accepting a retry", async (t) => {
  const root = await project(t);
  for (const [type, fields, code] of [
    ["plan", "status: approved", "E_COMPLETION_BLOCKED"],
    ["plan", "status: blocked", "E_COMPLETION_BLOCKED"],
    ["plan", "", "E_FIELD"],
    ["plan", "status: done", "E_FIELD"],
    ["plan", "status: [completed]", "E_FIELD"],
    ["plan", "status: [", "E_YAML"],
    ["plan", "status: approved\nexecution: in_progress", "E_FIELD"],
    ["plan", "status: completed\nexecution: completed", "E_FIELD"],
    ["intent", "status: approved", "E_FIELD"],
    ["spec", "status: null", "E_FIELD"],
    ["spec", "execution: null", "E_FIELD"],
  ]) {
    const file = dir + type + ".md";
    const original = await fs.readFile(path.join(root, file), "utf8");
    const updated =
      type === "plan"
        ? original.replace("status: draft", fields)
        : original.replace("created:", fields + "\ncreated:");
    await write(root, file, updated);
    const before = await snapshot(root);
    const result = await runMocked(t, ["complete", change], root);
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes(code), result.stderr);
    if (type === "plan" && fields.includes("execution:")) {
      assert.match(result.stderr, /plan\.md:4:12 W_FORM: \[state-fields\]/);
      assert.match(result.stderr, /plan\.md:4:12 E_FIELD:/);
    }
    assert.deepEqual(await snapshot(root), before);
    await write(root, file, original);
  }
});
