import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import { CommandError, errorCode, errorMessage, isFileError } from "./diagnostics.ts";
import { checkPath, writeAndClose } from "./filesystem.ts";

export interface FileEditIO {
  lstat(file: string): Promise<Stats>;
  readFile(file: string): Promise<Buffer>;
  open(
    file: string,
    flags: string,
    mode?: number,
  ): Promise<Pick<FileHandle, "writeFile" | "close" | "chmod">>;
  rename(from: string, to: string): Promise<void>;
  link(from: string, to: string): Promise<void>;
  unlink(file: string): Promise<void>;
}

export interface FileState {
  bytes: Buffer;
  stat: Stats;
}

export interface Edit {
  file: string;
  before: FileState | null;
  after: Buffer;
}

export async function readTarget(file: string, io: FileEditIO): Promise<FileState | null> {
  let stat;
  try {
    stat = await io.lstat(file);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }

    throw error;
  }

  if (stat.isSymbolicLink()) {
    throw new CommandError(
      "E_UNSUPPORTED",
      "Симлинки не поддерживаются; используйте обычный файл.",
      file,
    );
  }

  if (!stat.isFile()) {
    throw new CommandError("E_CONFLICT", "Нужен обычный файл; устраните конфликт типа пути.", file);
  }

  return { bytes: await io.readFile(file), stat };
}

export async function unchanged(edit: Pick<Edit, "file" | "before">, io: FileEditIO) {
  await checkPath(path.dirname(edit.file), false, io);
  const current = await readTarget(edit.file, io);
  const old = edit.before;
  if (old === null && current === null) {
    return;
  }

  if (
    old &&
    current &&
    old.bytes.equals(current.bytes) &&
    old.stat.ino === current.stat.ino &&
    old.stat.dev === current.stat.dev &&
    old.stat.mtimeMs === current.stat.mtimeMs &&
    old.stat.mode === current.stat.mode
  ) {
    return;
  }

  throw new CommandError(
    "E_CONFLICT",
    "Файл изменился после чтения; проверьте изменения и повторите команду.",
    edit.file,
  );
}

export async function applyEdit(
  edit: Edit,
  io: FileEditIO,
  options: {
    command: "init" | "scope" | "complete";
    completed?: string[];
    verifyInputs?: (temporary: string) => Promise<void>;
  },
) {
  const temporary = path.join(
    path.dirname(edit.file),
    `.vf-${options.command}-${randomUUID()}.tmp`,
  );
  let opened = false;
  let failure: { error: unknown } | undefined;

  try {
    await checkPath(path.dirname(edit.file), false, io);
    // Keep replacement data private until the original permissions are restored.
    const handle = await io.open(temporary, "wx", edit.before ? 0o600 : undefined);
    opened = true;
    await writeAndClose(handle, async () => {
      await handle.writeFile(edit.after);
      if (edit.before) {
        await handle.chmod(edit.before.stat.mode & 0o777);
      }
    });

    await options.verifyInputs?.(temporary);
    await unchanged(edit, io);
    // Rename replaces only a previously checked file. Link publishes a new file exclusively.
    if (edit.before) {
      await io.rename(temporary, edit.file);
      opened = false;
    } else {
      await io.link(temporary, edit.file);
    }

    options.completed?.push(path.basename(edit.file));
  } catch (error) {
    failure = { error };
  }

  if (opened) {
    try {
      await io.unlink(temporary);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw new CommandError(
          isFileError(error) &&
            (!failure ||
              isFileError(failure.error) ||
              (failure.error instanceof CommandError && failure.error.code !== "E_INTERNAL"))
            ? "E_IO"
            : "E_INTERNAL",
          `Не удалось удалить временный файл: ${errorMessage(error)}; проверьте остаток и доступ к нему.${failure ? ` Предыдущая ошибка: ${errorMessage(failure.error)}.` : ""}`,
          temporary,
          {
            cause: new AggregateError(
              failure ? [failure.error, error] : [error],
              "Ошибки операции и очистки",
            ),
          },
        );
      }
    }
  }

  if (failure) {
    throw failure.error;
  }
}
