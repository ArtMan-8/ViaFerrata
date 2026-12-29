import { createHash } from "node:crypto";
import path from "node:path";

import type { Config } from "../config.ts";
import { CommandError, errorCode, errorMessage } from "../diagnostics.ts";
import { requireDocumentIdentity } from "../documents/metadata.ts";
import { requiredChangeTypes } from "../documents/schema.ts";
import { readChangeInput, readInputBytes, type ChangeInput } from "./change-input.ts";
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

function scopePatterns({ data, file }: ChangeInput): string[] {
  const value = data.scope;
  if (Object.keys(data).length !== 2 || !Array.isArray(value)) {
    throw new CommandError(
      "E_FIELD",
      "Укажите ровно два списка — scope и completion_checks. Если дополнительных путей нет, укажите scope: [].",
      file,
    );
  }

  const masks: string[] = [];
  for (const mask of value) {
    if (typeof mask !== "string" || !mask.trim()) {
      throw new CommandError("E_FIELD", "Каждая маска scope должна быть непустой строкой.", file);
    }

    if (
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
  const bytes = await readInputBytes(file, `Запрошенный документ ${change}/spec не найден.`);
  try {
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    requireDocumentIdentity({ file, raw }, change + "/spec");
    return { file, bytes };
  } catch (error) {
    if (errorCode(error) === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw new CommandError("E_IO", errorMessage(error), file);
    }

    throw error;
  }
}

async function readScope(config: Config, change: string) {
  const directory = path.join(config.directories.changes, change);
  const spec = await readSpec(directory, change);
  const conditions = await readChangeInput(config.root, change, "conditions");
  const masks = scopePatterns(conditions);
  const checks = completionChecks(conditions);
  const digest = createHash("sha256").update(JSON.stringify(masks)).digest("hex");
  return { directory, spec, conditions, masks, digest, checks };
}

export async function checkScope(
  config: Config,
  change: string,
  mode: "check" | "record",
  onRecorded?: (message: string) => void,
) {
  if (mode === "record") {
    const message = await recordScope(config, change);
    onRecorded?.(message);
  }

  return (await checkAcceptedScope(config, change)).message;
}

async function recordScope(config: Config, change: string) {
  const { spec, conditions, digest, checks } = await readScope(config, change);
  return recordApproval(config.root, change, digest, completionDigest(checks), async () => {
    for (const { file, bytes } of [spec, conditions]) {
      const current = await readInputBytes(file, "Входной файл исчез во время записи.");
      if (!current.equals(bytes)) {
        throw new CommandError(
          "E_CONFLICT",
          `Файл ${path.basename(file)} изменился во время записи. Сверьте принятые условия.`,
          file,
        );
      }
    }
  });
}

export async function checkAcceptedScope(config: Config, change: string, accepted?: ChangeInput) {
  const { directory, masks, digest, checks } = await readScope(config, change);
  const input = accepted ?? (await readChangeInput(config.root, change, "approval"));
  const scope = input.data.scope_check;
  const { base, digest: acceptedDigest } = readScopeCheck(scope, input.file);
  if (acceptedDigest !== digest) {
    throw new CommandError(
      "E_SCOPE",
      "Контрольная сумма масок из conditions.yaml не совпадает с суммой в approval.yaml. Сверьте маски с принятым решением до повторной записи.",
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

  return { base, message, checks };
}
