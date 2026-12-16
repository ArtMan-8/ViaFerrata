import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { isScalar, parseDocument } from "yaml";

import type { Config } from "../config.ts";
import {
  CommandError,
  errorCode,
  errorMessage,
  isFileError,
  type Diagnostic,
} from "../diagnostics.ts";
import { addressIdentity, executions, statuses } from "../documents/schema.ts";
import type { ParsedDocument } from "../documents/types.ts";
import { checkPath, writeAndClose } from "../filesystem.ts";
import { coverageRules } from "../rules/coverage.ts";
import { readChangeInput, type ChangeInput } from "./change-input.ts";
import { prepareTransfers, publishTransfers } from "./completed-deltas.ts";
import { completionChecks, completionDigest } from "./completion-checks.ts";
import { readScopeCheck } from "./scope-approval.ts";
import { baseConfig } from "./scope.git.ts";
import { checkScope } from "./scope.ts";
import { validateProject, type ValidationResult } from "./validate.ts";

function mapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function string(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function relevantFiles(project: ValidationResult, change: string) {
  const files = new Set<string>();
  const pending = [...(project.index.bundles.get(change)?.values() ?? [])];
  while (pending.length) {
    const doc = pending.pop()!;
    if (files.has(doc.file)) {
      continue;
    }

    files.add(doc.file);
    for (const ref of [...(doc.metadata?.references ?? []), ...(doc.body?.references ?? [])]) {
      if (ref.key === "origin" || ref.key === "supersedes") {
        continue;
      }

      const addr = addressIdentity(ref.value);
      if (addr?.document) {
        const dep = project.index.documents.get(addr.document);
        if (dep && !dep.archived) {
          pending.push(dep);
        }
      } else if (addr?.bundle) {
        for (const dep of project.index.bundles.get(addr.bundle)?.values() ?? []) {
          if (!dep.archived) {
            pending.push(dep);
          }
        }
      }
    }
  }

  return files;
}

async function checkPolicy(config: Config, input: ChangeInput, checks: string[]) {
  const events = input.data;
  const digest = completionDigest(checks);
  const recordedDigest = events.completion_digest;
  if (!string(recordedDigest) || !/^[a-f0-9]{64}$/.test(recordedDigest)) {
    throw new CommandError("E_FIELD", "Требуется SHA-256 в completion_digest.", input.file);
  }

  if (recordedDigest !== digest) {
    throw new CommandError(
      "E_COMPLETION_BLOCKED",
      "Сверьте согласованный перечень completion_checks и completion_digest. Сумма текущего перечня: " +
        digest,
      input.file,
    );
  }

  const scope = readScopeCheck(events.scope_check, input.file);
  const original = await baseConfig(config.root, scope.base);
  if (original.profile === "strict" && config.profile !== "strict") {
    throw new CommandError(
      "E_COMPLETION_BLOCKED",
      "Исходный профиль strict ослаблен.",
      "viaferrata.toml",
    );
  }

  for (const rule of original.enabledRules) {
    if (!config.enabledRules.has(rule)) {
      throw new CommandError(
        "E_COMPLETION_BLOCKED",
        "Отключено исходное правило " + rule,
        "viaferrata.toml",
      );
    }
  }
}

function successful(record: Record<string, unknown>) {
  return record.outcome === "passed" && string(record.source) && string(record.revision);
}

function excerpt(value: string) {
  const text = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return text.length > 200 ? text.slice(0, 200) + "…" : text;
}

const retryAdvice =
  "Проверьте, есть ли применимый успешный результат. Если есть, укажите его в отчёте. Если исход внешней операции неизвестен, запросите её состояние по ID запуска. Если исход по-прежнему неизвестен и повтор опасен, не повторяйте операцию и отложите зависимый шаг. Повторяйте проверку, только если это безопасно, разрешено и нет применимого успешного результата.";

function checkFailure(matches: Record<string, unknown>[]) {
  if (!matches.length) {
    return "нет записи. " + retryAdvice;
  }

  if (matches.length > 1) {
    return "несколько записей. Сверьте результаты и оставьте одну актуальную запись.";
  }

  const [record] = matches;
  if (record.outcome !== "passed") {
    return `исход «${excerpt(String(record.outcome))}». Выясните причину. ${retryAdvice}`;
  }

  return "неизвестна редакция. Установите проверенные входы. " + retryAdvice;
}

function verifyReport(
  input: ChangeInput,
  checks: string[],
  intent: ParsedDocument,
  coverage: boolean,
) {
  const records = input.data.checks;
  if (!Array.isArray(records) || !records.every(mapping)) {
    throw new CommandError("E_FIELD", "Требуется список checks с результатами.", input.file);
  }

  for (const record of records) {
    if (
      !string(record.subject) ||
      !string(record.outcome) ||
      !string(record.source) ||
      !(record.revision === null || string(record.revision))
    ) {
      throw new CommandError(
        "E_FIELD",
        "Проверьте subject, outcome, source и revision записи checks.",
        input.file,
      );
    }

    if (
      record.verifies !== undefined &&
      (!Array.isArray(record.verifies) ||
        !record.verifies.every(
          (id: unknown) => string(id) && /^AC-[1-9]\d*$/.test(id) && intent.body!.locals.has(id),
        ))
    ) {
      throw new CommandError("E_FIELD", "Проверьте ID критериев в verifies.", input.file);
    }
  }

  for (const [index, subject] of checks.entries()) {
    const matches = records.filter((record) => record.subject === subject);
    if (matches.length !== 1 || !successful(matches[0])) {
      throw new CommandError(
        "E_COMPLETION_BLOCKED",
        `Для проверки №${index + 1} в completion_checks («${excerpt(subject)}») ${checkFailure(matches)}`,
        input.file,
      );
    }
  }

  if (!coverage) {
    return;
  }

  for (const ac of intent.body!.locals) {
    if (!ac.startsWith("AC-")) {
      continue;
    }

    if (
      !records.some(
        (row) => successful(row) && Array.isArray(row.verifies) && row.verifies.includes(ac),
      )
    ) {
      const criterion = intent.body!.criteria?.get(ac);
      const title = criterion ? ": " + excerpt(criterion.title) : "";
      const hint = criterion?.verification
        ? "Verification: " + excerpt(criterion.verification)
        : `См. ${intent.file}:${criterion?.line ?? 1}`;
      throw new CommandError(
        coverageRules.verificationCoverage,
        `Нет успешной проверки для ${ac}${title}. ${hint}\nСопоставьте ожидаемый результат с фактическим. Укажите в verifies только подтверждённые критерии. ${retryAdvice}`,
        input.file,
      );
    }
  }
}

async function writeCompleted(plan: ParsedDocument) {
  const start = plan.raw.indexOf("\n") + 1;
  const header = plan.raw
    .slice(start, plan.metadata!.bodyOffset)
    .replace(/\r?\n---[ \t]*(?:\r?\n)?$/, "");
  const node = parseDocument(header).get("execution", true);
  if (!isScalar(node) || !node.range || node.value !== "in_progress") {
    throw new CommandError("E_FIELD", "Проверьте поле execution.", plan.file);
  }

  const next =
    plan.raw.slice(0, start + node.range[0]) + "completed" + plan.raw.slice(start + node.range[1]);
  const temp = path.join(path.dirname(plan.absolute), ".complete-" + randomUUID());
  let ownsTemp = false;
  try {
    await checkPath(plan.absolute, false);
    const handle = await fs.open(temp, "wx", (await fs.stat(plan.absolute)).mode);
    ownsTemp = true;
    await writeAndClose(handle, () => handle.writeFile(next));
    const current = await fs.readFile(plan.absolute);
    if (!current.equals(Buffer.from(plan.raw))) {
      throw new CommandError(
        "E_CONFLICT",
        "Plan изменился во время проверки. Повторите завершение.",
        plan.file,
      );
    }
    await fs.rename(temp, plan.absolute);
  } catch (error) {
    let failed = error;
    if (isFileError(error)) {
      const missingPlan =
        errorCode(error) === "ENOENT" &&
        error instanceof Error &&
        "path" in error &&
        error.path === plan.absolute;
      failed = new CommandError(
        missingPlan ? "E_CONFLICT" : "E_IO",
        missingPlan
          ? "Plan исчез во время проверки. Проверьте изменения."
          : `Не удалось обновить Plan: ${errorMessage(error)}.`,
        plan.file,
        { cause: error },
      );
    }

    if (ownsTemp) {
      try {
        await fs.rm(temp, { force: true });
      } catch (cleanup) {
        const cause = new AggregateError([failed, cleanup], "Ошибки обновления Plan и очистки");
        if (!isFileError(cleanup) || !(failed instanceof CommandError)) {
          throw cause;
        }
        throw new CommandError(
          "E_IO",
          `${failed.message} Не удалось удалить временный файл: ${errorMessage(cleanup)}.`,
          temp,
          { cause },
        );
      }
    }

    throw failed;
  }
}

export async function completeChange(
  config: Config,
  change: string,
  warn: (item: Diagnostic) => void,
) {
  const project = await validateProject(config);
  const bundle = project.index.bundles.get(change);
  const dir = path.relative(config.root, path.join(config.directories.changes, change));
  const files = relevantFiles(project, change);
  const archiveDir = path.relative(
    config.root,
    path.join(config.documentsRoot, "archive", "changes", change),
  );
  for (const item of project.diagnostics) {
    if (item.severity === "warning") {
      warn(item);
    } else if (
      files.has(item.file) ||
      item.file === dir ||
      item.file.startsWith(dir + path.sep) ||
      (!bundle &&
        (item.code === "E_IO" || item.code === "E_UNSUPPORTED") &&
        (dir.startsWith(item.file + path.sep) ||
          archiveDir.startsWith(item.file + path.sep) ||
          archiveDir === item.file))
    ) {
      throw CommandError.fromDiagnostic(item);
    }
  }
  const plan = bundle?.get("plan"),
    intent = bundle?.get("intent"),
    spec = bundle?.get("spec");
  if (!bundle) {
    throw new CommandError("E_DOCUMENT_NOT_FOUND", "Комплект не найден. Проверьте ID.", dir);
  }

  if (plan?.archived) {
    throw new CommandError(
      "E_COMPLETION_BLOCKED",
      "Завершать можно только рабочий комплект. Выбран архивный Plan.",
      plan.file,
    );
  }

  if (!plan || !intent || !spec) {
    throw new CommandError("E_STRUCTURE", "Требуется полный рабочий комплект.", dir);
  }

  const hasDelta = Boolean(spec.body?.deltas?.length);
  if (plan.metadata?.fields.execution === "completed") {
    const result = change + ": уже completed.";
    return hasDelta
      ? result +
          "\nПовторный вызов не подтверждает актуальность прежних проверок. Сверьте состояние SRS и комплекта."
      : result;
  }

  const execution = plan.metadata?.fields.execution;
  if (execution !== "in_progress") {
    throw new CommandError(
      typeof execution === "string" && executions.includes(execution)
        ? "E_COMPLETION_BLOCKED"
        : "E_FIELD",
      "Для завершения требуется in_progress.",
      plan.file,
    );
  }

  for (const doc of [plan, intent, spec]) {
    const status = doc.metadata?.fields.status;
    if (status !== "approved") {
      throw new CommandError(
        typeof status === "string" && statuses.includes(status)
          ? "E_COMPLETION_BLOCKED"
          : "E_FIELD",
        "Требуется status approved.",
        doc.file,
      );
    }
  }

  if (!plan.body?.locals.size || ![...plan.body.locals].some((id) => id.startsWith("P-"))) {
    throw new CommandError("E_COMPLETION_BLOCKED", "В Plan отсутствуют шаги.", plan.file);
  }

  if (plan.body.openSteps?.length) {
    throw new CommandError(
      "E_COMPLETION_BLOCKED",
      "Открытые шаги: " + plan.body.openSteps.join(", "),
      plan.file,
    );
  }

  const accepted = await readChangeInput(config.root, change, "approval");
  await checkScope(config, change, "check", accepted);
  const checks = completionChecks(spec.raw.slice(spec.metadata!.bodyOffset), spec.file);
  await checkPolicy(config, accepted, checks);
  verifyReport(
    await readChangeInput(config.root, change, "checks"),
    checks,
    intent,
    config.enabledRules.has("verification-coverage"),
  );

  const { base } = readScopeCheck(accepted.data.scope_check, accepted.file);
  const edit = await prepareTransfers(change, base, project.index, project.transfers);
  await writeCompleted(plan);
  if (edit) {
    await publishTransfers(edit);
  }

  const result = change + ": completed.";
  return hasDelta
    ? result +
        "\nСверьте дельту с SRS, внесите изменения и обновите связанные разделы. Только после полного переноса архивируйте комплект и выполните vf validate."
    : result;
}
