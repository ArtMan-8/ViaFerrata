import fs from "node:fs/promises";
import path from "node:path";

import { Document, isAlias, isMap } from "yaml";

import { CommandError, errorCode, errorMessage, isFileError } from "../diagnostics.ts";
import { applyEdit, readTarget, unchanged } from "../file-edit.ts";
import { checkPath } from "../filesystem.ts";
import { changeInputPath, parseChangeInput } from "./change-input.ts";
import { baseConfig, gitHead, recoveryBase, verifyBase } from "./scope.git.ts";

export function readScopeCheck(data: unknown, file: string) {
  if (
    !data ||
    typeof data !== "object" ||
    !("base" in data) ||
    typeof data.base !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.base)
  ) {
    throw new CommandError(
      "E_FIELD",
      "Укажите полный SHA исходного коммита в scope_check.base.",
      file,
    );
  }

  return { base: data.base, digest: "digest" in data ? data.digest : undefined };
}

function sha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export async function recordApproval(
  root: string,
  change: string,
  digest: string,
  completion: string,
  verifySources: () => Promise<void>,
  recover?: string,
) {
  const file = changeInputPath(root, change, "approval");
  try {
    await checkPath(file);
    const before = await readTarget(file, fs);
    if (recover !== undefined && before) {
      throw new CommandError(
        "E_CONFLICT",
        "approval.yaml уже существует. Проверьте принадлежность записи и принятые условия.",
        file,
      );
    }

    const next = `Проверьте изменённые пути командой vf scope ${change} --check.`;
    const changed: string[] = [];
    let base: string;
    async function verifyInputs() {
      const current = await gitHead(root);
      if (!before && recover === undefined && current !== base) {
        throw new CommandError(
          "E_CONFLICT",
          "HEAD изменился во время записи. Проверьте исходную базу.",
          file,
        );
      }

      if (before || recover !== undefined) {
        await verifyBase(root, base, current);
      }

      await baseConfig(root, base);
      await verifySources();
    }

    let document;
    if (before) {
      const parsed = parseChangeInput(before.bytes, file);
      document = parsed.document;
      const scope = readScopeCheck(parsed.data.scope_check, file);
      for (const [field, value] of [
        ["scope_check.digest", scope.digest],
        ["completion_digest", parsed.data.completion_digest],
      ] as const) {
        if (!sha256(value)) {
          throw new CommandError(
            "E_FIELD",
            `Неверный формат SHA-256 в ${field}. Сохраните файл и сверьте его с исходной записью этой задачи.`,
            file,
          );
        }
      }

      base = scope.base;
      if (scope.digest !== digest) {
        changed.push("scope");
      }

      if (parsed.data.completion_digest !== completion) {
        changed.push("completion_checks");
      }

      if (!changed.length) {
        await verifyInputs();
        await unchanged({ file, before }, fs);
        return `${change}: approval.yaml оставлен без изменений. База сохранена (${base}). Суммы scope и completion_checks не изменились. ${next}`;
      }

      const scopeNode = document.get("scope_check", true);
      if (isMap(scopeNode)) {
        if (isAlias(scopeNode.get("base", true))) {
          scopeNode.set("base", base);
        }

        if (scope.digest !== digest) {
          scopeNode.set("digest", digest);
        }
      } else {
        // Materialize an aliased mapping before updating the accepted values.
        document.set("scope_check", { ...(parsed.data.scope_check as object), base, digest });
      }
      document.set("completion_digest", completion);
    } else {
      base = recover === undefined ? await gitHead(root) : await recoveryBase(root, recover);
      if (recover !== undefined) {
        await verifyInputs();
      }

      document = new Document({
        scope_check: { base, digest },
        completion_digest: completion,
      });
    }

    const directory = path.dirname(file);
    await checkPath(directory);
    await fs.mkdir(directory, { recursive: true });
    const completed: string[] = [];
    let cleanupError;
    try {
      await applyEdit({ file, before, after: Buffer.from(document.toString()) }, fs, {
        command: "scope",
        verifyInputs,
        completed,
      });
    } catch (error) {
      // A failed unlink can leave both the published approval and its temporary link.
      if (!completed.length || !(error instanceof CommandError)) {
        throw error;
      }

      if (recover === undefined) {
        throw new CommandError(
          error.code,
          `Файл ${path.relative(root, file)} создан. База: ${base}. ${error.message} Сверьте файл и устраните причину сбоя до проверки путей.`,
          error.file,
          { cause: error },
        );
      }

      cleanupError = error.diagnostic;
    }

    if (recover !== undefined) {
      return { message: `${change}: approval.yaml восстановлен. База: ${base}.`, cleanupError };
    }

    if (!before) {
      return `${change}: approval.yaml создан. База: ${base}. ${next}`;
    }

    const summary = changed.length === 1 ? "Изменена сумма" : "Изменены суммы";
    return `${change}: approval.yaml обновлён. База сохранена (${base}). ${summary}: ${changed.join(", ")}. ${next}`;
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      throw new CommandError(
        "E_CONFLICT",
        "Путь занят во время записи. Проверьте файл согласования.",
        file,
      );
    }

    if (isFileError(error) || errorCode(error) === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw new CommandError("E_IO", errorMessage(error), file, { cause: error });
    }

    throw error;
  }
}
