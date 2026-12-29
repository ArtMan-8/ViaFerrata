import fs from "node:fs/promises";
import path from "node:path";

import { isScalar, parseDocument } from "yaml";

import type { Config } from "../config.ts";
import {
  CommandError,
  diagnostic,
  errorCode,
  errorMessage,
  isFileError,
  type Diagnostic,
} from "../diagnostics.ts";
import { requireDocumentIdentity } from "../documents/metadata.ts";
import { addressIdentity, requiredChangeTypes } from "../documents/schema.ts";
import type { ParsedDocument } from "../documents/types.ts";
import { applyEdit } from "../file-edit.ts";
import { checkPath } from "../filesystem.ts";
import { coverageRules } from "../rules/coverage.ts";
import { metadataRules } from "../rules/metadata.ts";
import { readChangeInput, type ChangeInput } from "./change-input.ts";
import { completionDigest } from "./completion-checks.ts";
import { verifyReport } from "./completion-report.ts";
import { approvedSrs } from "./current.ts";
import { baseConfig } from "./scope.git.ts";
import { checkAcceptedScope } from "./scope.ts";
import { validateProject, type ValidationResult } from "./validate.ts";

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
      if (ref.key === "issue" || ref.key === "supersedes") {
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

async function checkPolicy(config: Config, input: ChangeInput, checks: string[], base: string) {
  const digest = completionDigest(checks);
  const recordedDigest = input.data.completion_digest;
  if (typeof recordedDigest !== "string" || !/^[a-f0-9]{64}$/.test(recordedDigest)) {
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

  const original = await baseConfig(config.root, base);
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

const conflictAdvice = "Сверьте редакции Plan и применимость результатов до следующей попытки.";

async function writeCompleted(plan: ParsedDocument) {
  const start = plan.raw.indexOf("\n") + 1;
  const header = plan.raw
    .slice(start, plan.metadata!.bodyOffset)
    .replace(/\r?\n---[ \t]*(?:\r?\n)?$/, "");
  const node = parseDocument(header).get("status", true);
  if (!isScalar(node) || !node.range || node.value !== "in_progress") {
    throw new CommandError("E_FIELD", "Проверьте поле status.", plan.file);
  }

  // A block scalar's range includes its header comment and trailing newline.
  const [from, to] = node.range;
  const replacement =
    node.type === "BLOCK_LITERAL" || node.type === "BLOCK_FOLDED"
      ? header.slice(from, to).replace(/(\n[ \t]*)in_progress/, "$1completed")
      : "completed";
  const next = plan.raw.slice(0, start + from) + replacement + plan.raw.slice(start + to);
  try {
    await checkPath(plan.absolute, false);
    const before = { bytes: Buffer.from(plan.raw), stat: await fs.stat(plan.absolute) };
    await applyEdit({ file: plan.absolute, before, after: Buffer.from(next) }, fs, {
      command: "complete",
      async verifyInputs(temp) {
        const prepared = requireDocumentIdentity(
          { file: plan.file, raw: await fs.readFile(temp, "utf8") },
          plan.metadata!.identity.id,
        );
        if (prepared.fields.status !== "completed" || Object.hasOwn(prepared.fields, "execution")) {
          throw new CommandError(
            "E_FIELD",
            "В подготовленном Plan ожидалось status: completed без поля execution.",
            plan.file,
          );
        }
      },
    });
  } catch (error) {
    const missing =
      errorCode(error) === "ENOENT" &&
      error instanceof Error &&
      "path" in error &&
      error.path === plan.absolute;
    if (missing || (error instanceof CommandError && error.code === "E_CONFLICT")) {
      throw new CommandError(
        "E_CONFLICT",
        (missing ? "Plan исчез во время проверки. " : "Plan изменился во время проверки. ") +
          conflictAdvice,
        plan.file,
        { cause: error },
      );
    }
    if (isFileError(error)) {
      throw new CommandError(
        "E_IO",
        `Не удалось обновить Plan: ${errorMessage(error)}.`,
        plan.file,
        { cause: error },
      );
    }

    throw error;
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
  // An unreadable header also makes the index report a missing bundle member.
  const yamlError = project.diagnostics.find(
    (item) =>
      item.code === "E_YAML" &&
      requiredChangeTypes.some((type) => item.file === path.join(dir, type + ".md")),
  );
  if (yamlError) {
    throw CommandError.fromDiagnostic(yamlError);
  }

  const files = relevantFiles(project, change);
  const archiveDir = path.relative(
    config.root,
    path.join(config.documentsRoot, "archive", "changes", change),
  );
  for (const item of project.diagnostics) {
    if (item.severity === "warning") {
      warn(item);
      if (item.ruleId === metadataRules.stateFields.id && item.file.startsWith(dir + path.sep)) {
        throw CommandError.fromDiagnostic(
          diagnostic(
            item.file,
            "E_FIELD",
            "Исправьте поля состояния комплекта перед завершением.",
            item.line,
            item.column,
          ),
        );
      }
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

  if (plan.metadata?.fields.status === "completed") {
    return (
      change +
      ": уже completed. Границы заново не проверялись. Актуальность прежних результатов не подтверждена."
    );
  }

  if (plan.metadata?.fields.status !== "in_progress") {
    throw new CommandError(
      "E_COMPLETION_BLOCKED",
      "Для завершения требуется in_progress.",
      plan.file,
    );
  }

  for (const ref of spec.body?.references ?? []) {
    if (!ref.operation) {
      continue;
    }

    const [id, local] = ref.value.split("/");
    const srs = project.index.documents.get(id);
    const active = approvedSrs(srs);
    if (ref.operation !== "remove") {
      if (!active?.locals.has(local)) {
        throw new CommandError(
          "E_COMPLETION_BLOCKED",
          `Для ${ref.operation} требуется ${ref.value} в действующей SRS.`,
          spec.file,
        );
      }
      continue;
    }

    if (srs?.archived) {
      // Only the archived removal target needs identity checks, not its historical dependencies.
      const error = project.diagnostics.find(
        (item) =>
          item.file === srs.file && (item.code === "E_DUPLICATE_ID" || item.code === "E_LOCATION"),
      );
      if (error) {
        throw CommandError.fromDiagnostic(error);
      }

      if (srs.metadata?.fields.status === "approved" && srs.body?.locals.has(local)) {
        continue;
      }
    } else if (
      active &&
      !active.locals.has(local) &&
      [...active.locals].some((key) => key.startsWith("R-"))
    ) {
      continue;
    }

    throw new CommandError(
      "E_COMPLETION_BLOCKED",
      `Проверьте снятие ${ref.value}. При снятии последнего требования сохраните в архиве утверждённую SRS с этим требованием.`,
      spec.file,
    );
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
  const { base, checks } = await checkAcceptedScope(config, change, accepted);
  await checkPolicy(config, accepted, checks, base);
  verifyReport(
    await readChangeInput(config.root, change, "checks"),
    checks,
    intent,
    config.enabledRules.has(coverageRules.verificationCoverage.id),
  );

  await writeCompleted(plan);
  return change + ": completed.";
}
