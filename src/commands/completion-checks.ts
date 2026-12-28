import { createHash } from "node:crypto";

import { CommandError } from "../diagnostics.ts";
import type { ChangeInput } from "./change-input.ts";

export function completionChecks({ data, file }: ChangeInput): string[] {
  const checks = data.completion_checks;
  if (
    !Array.isArray(checks) ||
    !checks.every(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    ) ||
    new Set(checks).size !== checks.length
  ) {
    throw new CommandError("E_FIELD", "Требуется список уникальных completion_checks.", file);
  }

  return checks;
}

export function completionDigest(checks: string[]) {
  return createHash("sha256").update(JSON.stringify(checks.toSorted())).digest("hex");
}
