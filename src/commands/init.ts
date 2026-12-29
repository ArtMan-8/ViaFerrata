import fs from "node:fs/promises";
import path from "node:path";

import { stringify } from "smol-toml";

import { findProjectRoot } from "../cli/project.ts";
import { categories, documentsRootSetting, parseConfig, type Config } from "../config.ts";
import { CommandError, errorCode, errorMessage, isFileError } from "../diagnostics.ts";
import {
  applyEdit,
  readTarget,
  unchanged,
  type Edit,
  type FileEditIO,
  type FileState,
} from "../file-edit.ts";
import { checkPath } from "../filesystem.ts";
import { instructionFiles, type InstructionFiles } from "../resources.ts";
import { decode, agentsText, ignoreText } from "./init-text.ts";

export type InitIO = FileEditIO;

export interface InitResult {
  config: Config;
  files: { file: string; action: "создан" | "дополнен" | "заменён блок ViaFerrata" | "сохранён" }[];
  instructions: InstructionFiles;
}

async function checkDocumentDirectories(config: Config, io: InitIO) {
  for (const directory of [
    ...Object.values(config.directories),
    ...categories.map((category) => path.join(config.documentsRoot, "archive", category)),
  ]) {
    let cursor = config.root;
    for (const part of path.relative(config.root, directory).split(path.sep)) {
      cursor = path.join(cursor, part);
      if (
        ["AGENTS.md", ".gitignore", "viaferrata.toml"].some(
          (name) => cursor === path.join(config.root, name),
        )
      ) {
        throw new CommandError(
          "E_CONFIG",
          "documents_root пересекается с файлами подключения; выберите отдельный каталог документов.",
          path.join(config.root, "viaferrata.toml"),
        );
      }

      try {
        const stat = await io.lstat(cursor);
        if (stat.isSymbolicLink()) {
          throw new CommandError(
            "E_UNSUPPORTED",
            "Симлинки в пути документов не поддерживаются; используйте обычный каталог.",
            cursor,
          );
        }

        if (!stat.isDirectory()) {
          throw new CommandError(
            "E_CONFIG",
            "На месте каталога документов находится файл; исправьте documents_root или путь.",
            cursor,
          );
        }
      } catch (error) {
        // Still check remaining lexical components for collisions with planned files.
        if (errorCode(error) !== "ENOENT") {
          throw error;
        }
      }
    }
  }
}

export async function initProject(
  rootArgument: string,
  profile?: Config["profile"],
  {
    documentsRoot,
    io = fs,
    instructions = instructionFiles,
  }: { documentsRoot?: string; io?: InitIO; instructions?: InstructionFiles } = {},
): Promise<InitResult> {
  const root = path.resolve(rootArgument);
  const completed: string[] = [];

  let currentFile = root;
  try {
    try {
      await checkPath(root, false, io);
      if (!(await io.lstat(root)).isDirectory()) {
        throw new CommandError(
          "E_CONFIG",
          "Корень должен быть существующим каталогом; исправьте путь init.",
          root,
        );
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
        throw new CommandError(
          "E_CONFIG",
          "Корень не существует; создайте каталог проекта или исправьте путь init.",
          root,
        );
      }

      throw error;
    }

    const states = new Map<string, FileState | null>();
    for (const name of [".gitignore", "AGENTS.md", "viaferrata.toml"]) {
      currentFile = path.join(root, name);
      states.set(name, await readTarget(currentFile, io));
    }

    currentFile = path.join(root, "viaferrata.toml");
    const existing = states.get("viaferrata.toml") ?? null;
    if (!existing && path.dirname(root) !== root) {
      const parent = await findProjectRoot(path.dirname(root), io);
      if (parent) {
        throw new CommandError(
          "E_CONFIG",
          `Вложенное подключение запрещено: проект уже задан в ${parent}; используйте существующий проект.`,
          currentFile,
        );
      }
    }

    if (!existing && !profile) {
      throw new CommandError(
        "E_CONFIG",
        "Добавьте профиль к исходному вызову. Сохраните каталог проекта и значение --documents-root, если задали их. Варианты вызова без путей — vf init --profile lite и vf init --profile strict. В lite по умолчанию действуют базовые проверки документов. В strict для deep-задач vf validate дополнительно проверяет покрытие требований Spec шагами Plan, а vf complete при переходе в completed проверяет покрытие критериев приёмки успешными результатами.",
        currentFile,
      );
    }

    const selectedRoot =
      documentsRoot === undefined ? undefined : documentsRootSetting(documentsRoot, currentFile);
    const configBytes =
      existing?.bytes ?? Buffer.from(stringify({ profile, documents_root: selectedRoot }));

    const config = parseConfig(root, decode(configBytes, currentFile));
    if (profile && profile !== config.profile) {
      throw new CommandError(
        "E_CONFIG",
        "--profile не совпадает с конфигурацией; используйте существующий профиль, init его не меняет.",
        currentFile,
      );
    }

    if (
      selectedRoot !== undefined &&
      path.resolve(root, selectedRoot) !== path.resolve(config.documentsRoot)
    ) {
      throw new CommandError(
        "E_CONFIG",
        "--documents-root не совпадает с настройкой проекта. Проверьте viaferrata.toml и повторите init с настроенным корнем или без флага.",
        currentFile,
      );
    }

    await checkDocumentDirectories(config, io);

    for (const resource of [instructions.workflow, instructions.templates]) {
      currentFile = resource;
      await io.readFile(resource);
    }

    const edits: (Edit & { replacedBlock?: boolean })[] = [];
    for (const [name, before] of states) {
      currentFile = path.join(root, name);
      const text = before ? decode(before.bytes, currentFile) : "";
      const block = name === "AGENTS.md" ? agentsText(text, currentFile) : undefined;
      const after =
        name === "viaferrata.toml"
          ? configBytes
          : Buffer.from(block?.text ?? ignoreText(text, currentFile));
      edits.push({ file: currentFile, before, after, replacedBlock: block?.replaced });
    }

    for (const edit of edits) {
      currentFile = edit.file;
      await unchanged(edit, io);
    }

    const files: InitResult["files"] = [];
    for (const edit of edits) {
      currentFile = edit.file;
      const same = edit.before?.bytes.equals(edit.after);
      if (!same) {
        await applyEdit(edit, io, { command: "init", completed });
      }

      const update = edit.replacedBlock ? "заменён блок ViaFerrata" : "дополнен";
      files.push({
        file: path.basename(edit.file),
        action: same ? "сохранён" : edit.before ? update : "создан",
      });
    }

    return { config, files, instructions };
  } catch (error) {
    const code =
      error instanceof CommandError
        ? error.reason
        : errorCode(error) === "EEXIST"
          ? "E_CONFLICT"
          : isFileError(error)
            ? "E_IO"
            : "E_INTERNAL";

    const reason =
      error instanceof CommandError
        ? error.message
        : `${errorMessage(error)}; проверьте доступ и ресурсы пакета.`;

    throw new CommandError(
      code,
      `${reason} Выполненные изменения: ${completed.join(", ") || "нет"}. ${completed.length ? "Частичный результат сохранён; устраните причину и повторите init." : "Целевые файлы подключения не изменены."}`,
      error instanceof CommandError ? error.file : currentFile,
      { cause: error },
    );
  }
}
