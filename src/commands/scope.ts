import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type { Config } from "../config.ts";
import { CommandError, errorCode, errorMessage, isFileError } from "../diagnostics.ts";
import { requireDocumentIdentity } from "../documents/metadata.ts";
import { requiredChangeTypes } from "../documents/schema.ts";
import { checkPath } from "../filesystem.ts";
import { readChangeInput, type ChangeInput } from "./change-input.ts";
import { completionChecks, completionDigest } from "./completion-checks.ts";
import { recordApproval, readScopeCheck } from "./scope-approval.ts";
import { changedPaths } from "./scope.git.ts";

function treeOrder(left: string, right: string) {
  const a = left.split("/");
  const b = right.split("/");
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const leaf = Number(i === a.length - 1) - Number(i === b.length - 1);
    if (leaf) {
      return leaf;
    }

    const folded = Buffer.from(a[i].toLowerCase()).compare(Buffer.from(b[i].toLowerCase()));
    const order = folded || Buffer.from(a[i]).compare(Buffer.from(b[i]));
    if (order) {
      return order;
    }
  }

  return 0;
}

function scopePatterns(value: unknown, file: string): string[] {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value) || !value.length) {
    throw new CommandError(
      "E_FIELD",
      "Запишите scope непустым списком масок или опустите поле.",
      file,
    );
  }

  const masks: string[] = [];
  for (const mask of value) {
    if (
      typeof mask !== "string" ||
      !mask.trim() ||
      /^[a-z]:/i.test(mask) ||
      /[\\?[\]{}\0]/.test(mask) ||
      mask
        .split("/")
        .some(
          (part, i, parts) =>
            !part ||
            part === "." ||
            part === ".." ||
            (part.includes("**") && !(part === "**" && i > 0 && i === parts.length - 1)),
        )
    ) {
      throw new CommandError(
        "E_FIELD",
        `Недопустимая маска scope ${JSON.stringify(mask)}. Используйте относительный путь, * или конечное /**.`,
        file,
      );
    }

    masks.push(mask);
  }

  return masks.sort(treeOrder);
}

function matches(mask: string[], parts: string[]) {
  for (let i = 0; i < mask.length; i++) {
    if (i >= parts.length) {
      return false;
    }

    if (mask[i] === "**") {
      return true;
    }

    // Match literal runs between stars without interpreting Git pathspecs.
    const runs = mask[i].split("*");
    const first = runs.shift()!;
    if (!runs.length) {
      if (parts[i] !== first) {
        return false;
      }

      continue;
    }

    const last = runs.pop()!;
    const name = parts[i];
    if (!name.startsWith(first) || !name.endsWith(last)) {
      return false;
    }

    let cursor = first.length;
    for (const run of runs) {
      const offset = name.indexOf(run, cursor);
      if (offset < 0) {
        return false;
      }

      cursor = offset + run.length;
    }

    if (cursor > name.length - last.length) {
      return false;
    }
  }

  return mask.length === parts.length;
}

async function readSpec(directory: string, change: string) {
  const file = path.join(directory, "spec.md");
  try {
    await checkPath(file, false);
    if (!(await fs.lstat(file)).isFile()) {
      throw new CommandError("E_IO", "Требуется обычный файл.", file);
    }

    const raw = new TextDecoder("utf-8", { fatal: true }).decode(await fs.readFile(file));
    const metadata = requireDocumentIdentity({ file, raw }, change + "/spec");
    return { file, raw, metadata };
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new CommandError(
        "E_DOCUMENT_NOT_FOUND",
        `Запрошенный документ ${change}/spec не найден.`,
        file,
      );
    }

    if (!isFileError(error) && errorCode(error) !== "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw error;
    }

    throw new CommandError("E_IO", `Проверьте рабочий комплект: ${errorMessage(error)}`, file);
  }
}

async function readScope(config: Config, change: string) {
  const directory = path.join(config.directories.changes, change);
  const spec = await readSpec(directory, change);
  const masks = scopePatterns(spec.metadata.fields.scope, spec.file);
  const digest = createHash("sha256").update(JSON.stringify(masks)).digest("hex");
  return { directory, spec, masks, digest };
}

export async function checkScope(
  config: Config,
  change: string,
  mode: "check" | "digest" | "record" | { recover: string },
) {
  if (mode === "check") {
    return (await checkAcceptedScope(config, change)).message;
  }

  const { directory, spec, digest } = await readScope(config, change);
  if (mode === "digest") {
    return digest;
  }

  const checks = completionChecks(spec.raw.slice(spec.metadata.bodyOffset), spec.file);
  return recordApproval(
    config.root,
    change,
    digest,
    completionDigest(checks),
    async () => {
      if ((await readSpec(directory, change)).raw !== spec.raw) {
        throw new CommandError(
          "E_CONFLICT",
          "Spec изменилась во время записи. Сверьте принятые условия.",
          spec.file,
        );
      }
    },
    mode === "record" ? undefined : mode.recover,
  );
}

export async function checkAcceptedScope(config: Config, change: string, accepted?: ChangeInput) {
  const { directory, masks, digest } = await readScope(config, change);
  const input = accepted ?? (await readChangeInput(config.root, change, "approval"));
  const scope = input.data.scope_check;
  const { base, digest: acceptedDigest } = readScopeCheck(scope, input.file);
  if (acceptedDigest !== digest) {
    throw new CommandError(
      "E_SCOPE",
      "Контрольная сумма масок scope из Spec не совпадает с суммой в approval.yaml. Сверьте маски с принятым решением до повторной записи.",
      input.file,
    );
  }

  const relative = path.relative(config.root, directory).split(path.sep).join("/");
  const own = new Set(requiredChangeTypes.map((kind) => relative + "/" + kind + ".md"));
  const patterns = masks.map((mask) => mask.split("/"));
  const message = await changedPaths(config, base, (name) => {
    const parts = name.split("/");
    return own.has(name) || patterns.some((mask) => matches(mask, parts));
  });

  return { base, message };
}
