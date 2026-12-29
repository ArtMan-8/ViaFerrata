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
  name: "approval" | "checks" | "conditions",
) {
  return path.join(root, ".viaferrata", "changes", change, name + ".yaml");
}

export const retryAdvice =
  "Проверьте, есть ли применимый успешный результат. Если есть, укажите его в отчёте. Если исход внешней операции неизвестен, запросите её состояние по ID запуска. Если исход по-прежнему неизвестен и повтор опасен, не повторяйте операцию и отложите зависимый шаг. Повторяйте проверку, только если это безопасно, разрешено и нет применимого успешного результата.";

export async function readInputBytes(file: string, missing: string) {
  try {
    await checkPath(file, false);
    if (!(await fs.lstat(file)).isFile()) {
      throw new CommandError("E_IO", "Требуется обычный файл.", file);
    }

    return await fs.readFile(file);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new CommandError("E_DOCUMENT_NOT_FOUND", missing, file);
    }

    if (isFileError(error)) {
      throw new CommandError("E_IO", errorMessage(error), file);
    }

    throw error;
  }
}

export async function readChangeInput(
  root: string,
  change: string,
  name: "approval" | "checks" | "conditions",
) {
  const file = changeInputPath(root, change, name);
  const missing = {
    approval: `Для новой задачи после согласования выполните vf scope ${change} --record. Для начатой задачи установите исходную базу и сверьте оба списка в conditions.yaml с принятым решением. Если условия подтверждены, выполните vf scope ${change} --recover <commit>.`,
    checks: "Отчёт отсутствует. " + retryAdvice + " Восстановите отчёт по подтверждённым данным.",
    conditions:
      "Нет conditions.yaml. Подготовьте списки scope и completion_checks для согласования или восстановите их по принятому решению этой задачи.",
  };
  const bytes = await readInputBytes(file, missing[name]);
  try {
    const { data } = parseChangeInput(bytes, file);
    return { file, data, bytes };
  } catch (error) {
    if (errorCode(error) === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw new CommandError("E_IO", errorMessage(error), file);
    }

    throw error;
  }
}
