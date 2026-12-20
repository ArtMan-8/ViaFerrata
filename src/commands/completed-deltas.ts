import { createHash } from "node:crypto";
import fs from "node:fs/promises";

import { stringify } from "yaml";

import { CommandError, errorCode, errorMessage, isFileError } from "../diagnostics.ts";
import { requiredChangeTypes } from "../documents/schema.ts";
import type { DocumentIndex, ParsedDocument, RequirementDelta } from "../documents/types.ts";
import { applyEdit, readTarget, unchanged, type Edit, type FileState } from "../file-edit.ts";
import { checkPath } from "../filesystem.ts";
import { changeInputPath, parseChangeInput, readChangeInput } from "./change-input.ts";
import { approvedSrs, normalize } from "./current.ts";
import { readScopeCheck } from "./scope-approval.ts";

interface RecordState {
  file: string;
  before: FileState | null;
  base?: string;
  digests: Set<string>;
}

function digest(delta: RequirementDelta) {
  const fields = [
    delta.local,
    delta.operation,
    delta.target,
    normalize(delta.before),
    normalize(delta.after),
  ];

  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function fileError(error: unknown, file: string) {
  if (error instanceof CommandError) {
    return error;
  }

  if (errorCode(error) === "EEXIST") {
    return new CommandError("E_CONFLICT", "Путь записи занят.", file);
  }

  if (isFileError(error) || errorCode(error) === "ERR_ENCODING_INVALID_ENCODED_DATA") {
    return new CommandError("E_IO", errorMessage(error), file, { cause: error });
  }

  throw error;
}

async function readRecord(root: string, change: string): Promise<RecordState | CommandError> {
  const file = changeInputPath(root, change, "completed-deltas");
  try {
    await checkPath(file);
    const before = await readTarget(file, fs);
    if (!before) {
      return { file, before, digests: new Set() };
    }

    const { data } = parseChangeInput(before.bytes, file);
    const values = data.digests;
    if (
      Object.keys(data).length !== 3 ||
      typeof data.change !== "string" ||
      typeof data.base !== "string" ||
      !Array.isArray(values) ||
      !values.every(
        (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s),
      ) ||
      new Set(values).size !== values.length
    ) {
      throw new CommandError(
        "E_FIELD",
        "Проверьте поля change, base и digests в completed-deltas.yaml.",
        file,
      );
    }

    const approval = await readChangeInput(root, change, "approval");
    const { base, digest: scopeDigest } = readScopeCheck(approval.data.scope_check, approval.file);
    for (const sum of [scopeDigest, approval.data.completion_digest]) {
      if (typeof sum !== "string" || !/^[a-f0-9]{64}$/.test(sum)) {
        throw new CommandError(
          "E_FIELD",
          "Проверьте контрольные суммы в approval.yaml.",
          approval.file,
        );
      }
    }

    if (data.change !== change || data.base !== base) {
      throw new CommandError(
        "E_CONFLICT",
        "В completed-deltas.yaml указана другая задача или база.",
        file,
      );
    }

    return { file, before, base, digests: new Set(values) };
  } catch (error) {
    return fileError(error, file);
  }
}

export async function checkDeltaRecords(
  root: string,
  change: string,
  deltas: readonly RequirementDelta[],
) {
  const applicable = deltas.filter((delta) => delta.operation !== "add");
  if (!applicable.length) {
    return change + ": Нет дельт modify или remove. Подтверждения не требуются.";
  }

  const record = await readRecord(root, change);
  if (record instanceof CommandError) {
    throw record;
  }

  const lines = [change + ": подтверждения дельт"];
  let missing = false;
  for (const delta of applicable) {
    const found = record.digests.has(digest(delta));
    missing ||= !found;
    lines.push(
      `${delta.local} ${delta.operation} ${delta.target} — ${found ? "найдено" : "не найдено"}`,
    );
  }

  lines.push("Проверьте происхождение записи и фактический перенос в SRS отдельно.");
  if (missing) {
    const reason = record.before
      ? "Не все подтверждения найдены."
      : "Файл подтверждений отсутствует.";
    lines.push("После снятия требования без его подтверждения не открывайте Plan для доработки.");
    throw new CommandError("E_COMPLETION_BLOCKED", [reason, ...lines].join("\n"), record.file);
  }

  return lines.join("\n");
}

// Keep the exact input used for validation until publication. A broken local
// record cannot grant an exception, and complete must not overwrite it.
export async function inspectTransfers(root: string, index: DocumentIndex<ParsedDocument>) {
  const records = new Map<string, RecordState | CommandError>();
  const confirmed = new Set<RequirementDelta>();
  const reasons = new Map<RequirementDelta, string>();
  for (const [change, bundle] of index.bundles) {
    const execution = bundle.get("plan")?.metadata?.fields.execution;
    if (execution !== "in_progress" && execution !== "blocked") {
      continue;
    }

    if (
      !requiredChangeTypes.every((kind) => {
        const doc = bundle.get(kind);
        return doc?.metadata?.fields.status === "approved" && !doc.archived;
      })
    ) {
      continue;
    }

    const deltas = bundle.get("spec")?.body?.deltas?.filter((d) => d.operation !== "add");
    if (!deltas?.length) {
      continue;
    }

    const record = await readRecord(root, change);
    records.set(change, record);
    for (const delta of deltas) {
      const [id, local] = delta.target.split("/");
      const body = approvedSrs(index.documents.get(id));
      if (!body) {
        reasons.set(delta, "Нет действующей SRS.");
      } else if (record instanceof CommandError) {
        reasons.set(delta, record.message);
      } else if (!record.digests.has(digest(delta))) {
        reasons.set(
          delta,
          record.before ? "Контрольная сумма дельты не найдена." : "Нет completed-deltas.yaml.",
        );
      } else if (normalize(body.sections.get(local)?.text) === normalize(delta.after)) {
        confirmed.add(delta);
      }
    }
  }

  return { records, confirmed, reasons };
}

export async function prepareTransfers(
  change: string,
  base: string,
  index: DocumentIndex<ParsedDocument>,
  transfers: Awaited<ReturnType<typeof inspectTransfers>>,
) {
  const record = transfers.records.get(change);
  if (!record) {
    return;
  }

  if (record instanceof CommandError) {
    throw record;
  }

  const { file, before } = record;
  try {
    if (record.base && record.base !== base) {
      throw new CommandError("E_CONFLICT", "База изменилась во время проверки.", file);
    }

    const digests: string[] = [];
    for (const delta of index.bundles.get(change)?.get("spec")?.body?.deltas ?? []) {
      if (delta.operation === "add") {
        continue;
      }

      const [id, local] = delta.target.split("/");
      const text = approvedSrs(index.documents.get(id))?.sections.get(local)?.text;
      if (transfers.confirmed.has(delta) || normalize(text) === normalize(delta.before)) {
        digests.push(digest(delta));
      }
    }

    await unchanged({ file, before }, fs);
    if (digests.length === record.digests.size && digests.every((d) => record.digests.has(d))) {
      return;
    }

    const after = Buffer.from(stringify({ change, base, digests }));
    return { file, before, after };
  } catch (error) {
    throw fileError(error, file);
  }
}

export async function publishTransfers(edit: Edit) {
  const completed: string[] = [];
  try {
    await applyEdit(edit, fs, { command: "complete", completed });
  } catch (error) {
    const cause = fileError(error, edit.file);
    const status = completed.length ? "Запись уже сохранена." : "Новая запись не опубликована.";
    throw new CommandError(
      cause.code,
      `Plan уже завершён. ${status} ${cause.message} Сверьте Plan и completed-deltas.yaml.`,
      edit.file,
      { cause },
    );
  }
}
