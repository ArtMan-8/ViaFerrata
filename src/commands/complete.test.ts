import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { Socket } from "node:net";
import path from "node:path";
import test from "node:test";

import { loadConfig } from "../config.ts";
import { edit, project, run, runMocked, write } from "../tests/helpers.ts";
import { completeChange } from "./complete.ts";

void test("complete evaluates the working change, preserves rejected plans and supports retries", async (t) => {
  const root = await project(t);
  const change = "change-000042";
  const dir = "viaferrata/changes/" + change + "/";
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  await write(root, "viaferrata.toml", 'profile = "strict"\n');
  await write(root, ".gitignore", "/.viaferrata/\n");
  git("init", "-q");
  git("add", "viaferrata");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "before setup",
  );
  const beforeSetup = git("rev-parse", "HEAD");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  const base = git("rev-parse", "HEAD");
  for (const name of ["intent", "spec", "plan"]) {
    await edit(root, dir + name + ".md", (s) =>
      s
        .replace("status: draft", "status: approved")
        .replace("execution: not_started", "execution: 'in_progress' # preserve"),
    );
  }
  await edit(root, dir + "spec.md", (s) => s + "\n```yaml\ncompletion_checks: [test]\n```\n");
  const local = ".viaferrata/changes/" + change + "/";
  const scopeFile = local + "scope.yaml";
  await write(root, scopeFile, "scope: [src/export.js]\n");
  const digest = run(["scope", change, "--digest"], root).stdout.trim();
  const policy = createHash("sha256").update('["test"]').digest("hex");
  const acceptance = local + "approval.yaml";
  const results = local + "checks.yaml";
  const approval = `scope_check: {base: "${base}", digest: "${digest}"}\ncompletion_digest: "${policy}"\n`;
  const report =
    "checks:\n  - {subject: test, outcome: passed, source: CI, revision: inputs, verifies: [AC-1]}\n";
  const recorded = run(["scope", change, "--record"], root);
  assert.equal(recorded.status, 0, recorded.text);
  const initialApproval = await fs.readFile(path.join(root, acceptance));
  const cli = () => run(["complete", change], root);
  await write(root, results, report);
  const openPlan = await fs.readFile(path.join(root, dir, "plan.md"));
  const open = cli();
  assert.equal(open.status, 2);
  assert.match(open.stderr, /E_COMPLETION_BLOCKED:.*P-1/);
  assert.deepEqual(await fs.readFile(path.join(root, dir, "plan.md")), openPlan);
  await assert.rejects(fs.stat(path.join(root, local, "completed-deltas.yaml")), {
    code: "ENOENT",
  });
  await edit(root, dir + "plan.md", (s) => s.replace("- [ ] P-1", "- [x] P-1"));
  const plan = await fs.readFile(path.join(root, dir, "plan.md"), "utf8");
  const masks = path.join(root, scopeFile);
  await fs.rename(masks, masks + ".saved");
  assert.match(cli().stderr, /scope\.yaml:1:1 E_DOCUMENT_NOT_FOUND/);
  assert.equal(await fs.readFile(path.join(root, dir, "plan.md"), "utf8"), plan);
  await fs.rename(masks + ".saved", masks);
  const advice =
    "Проверьте, есть ли применимый успешный результат. Если есть, укажите его в отчёте. Если исход внешней операции неизвестен, запросите её состояние по ID запуска. Если исход по-прежнему неизвестен и повтор опасен, не повторяйте операцию и отложите зависимый шаг. Повторяйте проверку, только если это безопасно, разрешено и нет применимого успешного результата.";
  const failurePrefix = results + ":1:1 E_COMPLETION_BLOCKED: ";
  const subject = failurePrefix + "Для проверки №1 в completion_checks («test») ";
  const blocked = report.replace("outcome: passed", "outcome: blocked");
  const stopped = plan.replace("'in_progress'", "'blocked'");
  const checkRefusal = async (input: string, message: string, expectedPlan = plan) => {
    await write(root, results, input);
    const result = cli();
    assert.equal(result.status, 2, result.text);
    assert.ok(result.stderr.trimEnd().endsWith(message), result.stderr);
    assert.equal(await fs.readFile(path.join(root, results), "utf8"), input);
    assert.equal(await fs.readFile(path.join(root, dir, "plan.md"), "utf8"), expectedPlan);
  };
  await write(root, dir + "plan.md", stopped);
  await checkRefusal(
    blocked,
    dir + "plan.md:1:1 E_COMPLETION_BLOCKED: Для завершения требуется in_progress.",
    stopped,
  );
  await write(root, dir + "plan.md", plan);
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
  await write(root, results, report);
  const intentPath = dir + "intent.md";
  const intent = await fs.readFile(path.join(root, intentPath), "utf8");

  await t.test("validate and complete check issue offline and tolerate repeats", async (sub) => {
    sub.after(async () => {
      await write(root, intentPath, intent);
      await write(root, dir + "plan.md", plan);
    });
    const offline = () => assert.fail("unexpected network request");
    const fetch = sub.mock.method(globalThis, "fetch", offline);
    const connect = sub.mock.method(Socket.prototype, "connect", offline);
    await write(root, intentPath, intent.replace("status:", "issue:\n  - PROJ-123\nstatus:"));
    const rejected = await runMocked(sub, ["complete", change], root);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /E_REFERENCE_SYNTAX: \[external-url\]/);
    assert.equal(await fs.readFile(path.join(root, dir, "plan.md"), "utf8"), plan);

    const issue = "  - https://tracker.invalid/123\n";
    await write(
      root,
      intentPath,
      intent.replace("status:", "issue:\n" + issue.repeat(2) + "status:"),
    );
    for (const args of [["validate"], ["complete", change]]) {
      const { status, stderr } = await runMocked(sub, args, root);
      assert.equal(status, 0, stderr);
      assert.match(stderr, /W_FORM: \[duplicate-external-url\]/);
    }
    assert.equal(
      await fs.readFile(path.join(root, dir, "plan.md"), "utf8"),
      plan.replace("'in_progress'", "completed"),
    );
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(connect.mock.callCount(), 0);
  });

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
  await write(root, dir + "plan.md", plan);
  await write(root, intentPath, intent);
  await write(root, results, report);
  await edit(root, dir + "spec.md", (s) =>
    s.replace("completion_checks: [test]", "completion_checks: ["),
  );
  assert.match(cli().stderr, /E_YAML:.*Некорректный YAML/);
  await edit(root, dir + "spec.md", (s) =>
    s.replace("completion_checks: [\n", "completion_checks: [test]\n"),
  );

  await write(root, results, report + "checks: []\n");
  assert.match(cli().stderr, /E_YAML/);
  await fs.unlink(path.join(root, results));
  const missing = cli();
  assert.equal(missing.status, 2);
  await t.test("missing report gives the same safe retry conditions as a missing subject", () => {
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
  });
  assert.equal(await fs.readFile(path.join(root, dir, "plan.md"), "utf8"), plan);
  await assert.rejects(fs.stat(path.join(root, results)), { code: "ENOENT" });
  await write(root, results, report);
  const covered = cli();
  assert.equal(covered.status, 0, covered.text);
  assert.equal(await fs.readFile(path.join(root, results), "utf8"), report);
  assert.equal(
    await fs.readFile(path.join(root, dir, "plan.md"), "utf8"),
    plan.replace("'in_progress'", "completed"),
  );
  await write(root, dir + "plan.md", plan);
  await write(root, results, report);
  const configPath = path.join(root, "viaferrata.toml");
  const originalConfig = await fs.readFile(configPath, "utf8");
  await edit(root, dir + "spec.md", (s) =>
    s.replace("completion_checks: [test]", "completion_checks: [test, build]"),
  );
  assert.equal(run(["scope", change, "--check"], root).status, 0);
  const policyChanged = cli();
  assert.equal(policyChanged.status, 2);
  assert.match(policyChanged.stderr, /E_COMPLETION_BLOCKED:.*completion_digest/);
  assert.equal(await fs.readFile(path.join(root, dir, "plan.md"), "utf8"), plan);
  assert.deepEqual(await fs.readFile(path.join(root, acceptance)), initialApproval);
  await edit(root, dir + "spec.md", (s) =>
    s.replace("completion_checks: [test, build]", "completion_checks: [test]"),
  );
  await write(root, "outside", "outside scope");
  assert.match(cli().stderr, /outside/);
  await fs.unlink(path.join(root, "outside"));
  await write(root, scopeFile, 'scope: ["*"]\n');
  assert.match(cli().stderr, /E_SCOPE:.*scope\.yaml/);
  assert.equal(await fs.readFile(path.join(root, dir, "plan.md"), "utf8"), plan);
  await write(
    root,
    acceptance,
    approval.replace(digest, run(["scope", change, "--digest"], root).stdout.trim()),
  );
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
  assert.equal(await fs.readFile(path.join(root, dir, "plan.md"), "utf8"), plan);
  await edit(root, acceptance, (s) => s.replace(beforeSetup, base));
  await write(root, "viaferrata.toml", 'profile = "lite"\n');
  assert.match(cli().stderr, /E_COMPLETION_BLOCKED:.*профиль strict/);
  await fs.writeFile(configPath, originalConfig);
  await write(
    root,
    acceptance,
    approval.replace(digest, run(["scope", change, "--digest"], root).stdout.trim()),
  );
  // An unrelated, pre-existing draft must not veto this transition.
  await write(root, "viaferrata/changes/change-000043/intent.md", "# Неполный комплект");
  git("add", "viaferrata/changes/change-000043");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "other draft",
  );
  const updatedBase = git("rev-parse", "HEAD");
  await edit(root, acceptance, (s) => s.replace(base, updatedBase));
  await edit(root, dir + "intent.md", (s) => s.replace("srs-000007/R-1", "srs-000007/R-999"));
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
  await edit(root, dir + "intent.md", (s) => s.replace("srs-000007/R-999", "srs-000007/R-1"));
  const config = await loadConfig(root);
  const complete = () => completeChange(config, change, () => {});
  await t.test(
    "filesystem failure preserves the Plan and cleans the temporary file",
    async (subtest) => {
      subtest.mock.method(fs, "rename", async () => {
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      });
      await assert.rejects(complete, { code: "E_IO", message: /no space/ });
      assert.equal(await fs.readFile(path.join(root, dir, "plan.md"), "utf8"), plan);
      assert.equal(
        (await fs.readdir(path.join(root, dir))).some((name) => name.startsWith(".complete-")),
        false,
      );
    },
  );
  await t.test(
    "Plan disappearing before opening the temporary file is a conflict",
    async (subtest) => {
      const originalStat = fs.stat;
      const planPath = path.join(root, dir, "plan.md");
      subtest.mock.method(fs, "stat", async (...args: Parameters<typeof fs.stat>) => {
        if (args[0] === planPath) {
          throw Object.assign(new Error("missing"), { code: "ENOENT", path: planPath });
        }
        return originalStat(...args);
      });
      await assert.rejects(complete, { code: "E_CONFLICT" });
    },
  );
  await t.test("cleanup failure keeps the original IO error", async (subtest) => {
    subtest.mock.method(fs, "rename", async () => {
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    });
    subtest.mock.method(fs, "rm", async () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    await assert.rejects(complete, { code: "E_IO", message: /no space.*denied/s });
  });
  for (const file of await fs.readdir(path.join(root, dir))) {
    if (file.startsWith(".complete-")) {
      await fs.unlink(path.join(root, dir, file));
    }
  }
  const result = cli();
  assert.equal(result.status, 0, result.text);
  assert.equal(
    await fs.readFile(path.join(root, dir, "plan.md"), "utf8"),
    plan.replace("'in_progress'", "completed"),
  );
  assert.equal(result.stdout.trim(), change + ": completed.");
  await assert.rejects(fs.stat(path.join(root, local, "completed-deltas.yaml")), {
    code: "ENOENT",
  });
  const repeated = cli();
  assert.equal(repeated.status, 0, repeated.text);
  const limits =
    change +
    ": уже completed. Границы заново не проверялись. Актуальность прежних результатов не подтверждена.";
  await t.test("repeat without deltas explains its limits without requesting sync", () => {
    assert.equal(repeated.stdout.trim(), limits);
  });
  assert.doesNotMatch(result.stderr + repeated.stderr, /W_SYNC_PENDING/);
  // Test lite against its own policy base, then enable just verification-coverage.
  await write(root, dir + "plan.md", plan);
  await write(root, "viaferrata.toml", 'profile = "lite"\n');
  git("add", "viaferrata.toml");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "lite project",
  );
  await edit(root, acceptance, (s) => s.replace(updatedBase, git("rev-parse", "HEAD")));
  await write(root, results, report.replace("verifies: [AC-1]", "verifies: []"));
  await write(
    root,
    "viaferrata.toml",
    'profile = "lite"\nrequired_checks = ["verification-coverage"]\n',
  );
  assert.match(cli().stderr, /AC-1.*Заголовок пустой выгрузки/);
  await write(root, "viaferrata.toml", 'profile = "lite"\n');
  const lite = cli();
  assert.equal(lite.status, 0, lite.text);

  await t.test(
    "only verification-coverage requires at least one recognized AC",
    async (subtest) => {
      const spec = await fs.readFile(path.join(root, dir, "spec.md"), "utf8");
      subtest.after(async () => {
        await write(root, "viaferrata.toml", 'profile = "lite"\n');
        await write(root, intentPath, intent);
        await write(root, dir + "spec.md", spec);
      });
      const withoutAC = plan.split("  - Covers:")[0];
      await write(root, intentPath, intent.split("### AC-1:")[0] + "Сохранить заголовок CSV.\n");
      await write(root, dir + "spec.md", spec.replace("[change-000042/intent/AC-1]", "Intent"));
      for (const [toml, required] of [
        ['profile = "strict"', true],
        ['profile = "lite"\nrequired_checks = ["verification-coverage"]', true],
        ['profile = "lite"\nrequired_checks = ["plan-requirement-coverage"]', false],
        ['profile = "lite"', false],
      ] as const) {
        await write(root, "viaferrata.toml", toml + "\n");
        await write(root, dir + "plan.md", withoutAC);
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
          await fs.readFile(path.join(root, dir, "plan.md"), "utf8"),
          required ? withoutAC : withoutAC.replace("'in_progress'", "completed"),
        );
      }
    },
  );

  await write(root, dir + "plan.md", plan);
  await edit(root, dir + "spec.md", (s) =>
    s
      .replace("status:", "srs:\n  - srs-000007\nstatus:")
      .replace(
        "## Requirements",
        [
          "## Requirements",
          "",
          "### R-1: Дополнительная выборка",
          "",
          "```yaml",
          "operation: add",
          "changes: srs-000007/R-2",
          "after: Поддерживается выборка по дате.",
          "```",
        ].join("\n"),
      ),
  );
  await write(root, "viaferrata/ideas/note.md", "idea");
  const first = cli();
  assert.equal(first.status, 0, first.text);
  await t.test("first completion with deltas checks future paths before transfer", () => {
    assert.match(
      first.stdout,
      /completed\.\nСверьте дельту с SRS.*будущие пути со scope.*В пределах поручения.*обновите связанные разделы.*Только после полного переноса архивируйте комплект и выполните vf validate/,
    );
  });
  const readPlan = () => fs.readFile(path.join(root, dir, "plan.md"));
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
  await t.test("repeat after an out-of-scope edit requires a check before further writes", () => {
    assert.ok(retry.stdout.startsWith(limits), retry.stdout);
    assert.match(
      retry.stdout,
      /Если вам поручено продолжение.*проверьте границы до записи.*состояние SRS и комплекта.*оставшиеся действия/,
    );
  });
  assert.ok(
    retry.stderr.includes(
      dir +
        "spec.md:1:1 W_SYNC_PENDING: [pending-synchronization] " +
        change +
        ": Plan завершён. Если вам поручено продолжить эту задачу, проверьте границы до записи. При отказе по путям оставьте файлы и индекс без изменений. При успехе сверьте дельту с SRS и учтите уже внесённые изменения. При конфликте редакций отложите связанные правки и запросите решение владельца. Переносите независимые редакции только после успешной проверки границ, не дожидаясь ответа владельца. Только после полного переноса архивируйте комплект и выполните vf validate.",
    ),
    retry.stderr,
  );
  assert.deepEqual(await readPlan(), completed);
});

void test("complete distinguishes an absent, incomplete and archived change", async (t) => {
  const config = await loadConfig(await project(t));
  const invoke = (change: string) => completeChange(config, change, () => {});
  await assert.rejects(() => invoke("change-000099"), { code: "E_DOCUMENT_NOT_FOUND" });
  await fs.mkdir(path.join(config.directories.changes, "change-000099"));
  await assert.rejects(() => invoke("change-000099"), { code: "E_STRUCTURE" });

  const change = "change-000042";
  await assert.rejects(() => invoke(change), { code: "E_COMPLETION_BLOCKED" });
  await edit(config.root, "viaferrata/changes/" + change + "/plan.md", (s) =>
    s.replace("not_started", "cancelled"),
  );
  const archive = path.join(config.documentsRoot, "archive", "changes");
  await fs.mkdir(archive, { recursive: true });
  await fs.rename(path.join(config.directories.changes, change), path.join(archive, change));
  await assert.rejects(() => invoke(change), { code: "E_COMPLETION_BLOCKED", message: /архивный/ });
});
