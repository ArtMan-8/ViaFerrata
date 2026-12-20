import fs from "node:fs/promises";
import path from "node:path";

import { parseDocument } from "yaml";

import { CommandError, errorCode, errorMessage, isFileError } from "../diagnostics.ts";
import { checkPath } from "../filesystem.ts";

export interface ChangeInput {
  file: string;
  data: Record<string, unknown>;
}

export function parseChangeInput(bytes: Buffer, file: string) {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const document = parseDocument(source);
  const issue = document.errors[0] ?? document.warnings[0];
  if (issue) {
    throw new CommandError("E_YAML", issue.message, file);
  }

  let data: unknown;
  try {
    data = document.toJS();
  } catch (error) {
    throw new CommandError("E_YAML", errorMessage(error), file);
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new CommandError("E_FIELD", "Требуется YAML-объект.", file);
  }

  return { document, data: data as Record<string, unknown> };
}

export function changeInputPath(
  root: string,
  change: string,
  name: "approval" | "checks" | "completed-deltas",
) {
  return path.join(root, ".viaferrata", "changes", change, name + ".yaml");
}

export const retryAdvice =
  "Проверьте, есть ли применимый успешный результат. Если есть, укажите его в отчёте. Если исход внешней операции неизвестен, запросите её состояние по ID запуска. Если исход по-прежнему неизвестен и повтор опасен, не повторяйте операцию и отложите зависимый шаг. Повторяйте проверку, только если это безопасно, разрешено и нет применимого успешного результата.";

export async function readChangeInput(
  root: string,
  change: string,
  name: "approval" | "checks",
): Promise<ChangeInput> {
  const file = changeInputPath(root, change, name);
  try {
    await checkPath(file, false);
    if (!(await fs.lstat(file)).isFile()) {
      throw new CommandError("E_IO", "Требуется обычный файл.", file);
    }

    const { data } = parseChangeInput(await fs.readFile(file), file);
    return { file, data };
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      const message =
        name === "approval"
          ? `Для новой задачи после согласования выполните vf scope ${change} --record. Для начатой задачи установите исходную базу и сверьте маски и проверки Spec с принятым решением. Если условия подтверждены, выполните vf scope ${change} --recover <commit>.`
          : "Отчёт отсутствует. " + retryAdvice + " Восстановите отчёт по подтверждённым данным.";
      throw new CommandError("E_DOCUMENT_NOT_FOUND", message, file);
    }

    if (isFileError(error) || errorCode(error) === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw new CommandError("E_IO", errorMessage(error), file);
    }

    throw error;
  }
}
