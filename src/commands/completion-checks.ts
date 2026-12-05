import { createHash } from "node:crypto";

import { CommandError, errorMessage } from "../diagnostics.ts";
import { topLevelMarkdownNodes } from "../documents/markdown-nodes.ts";
import { markdownSections, parseYamlFence } from "../documents/yaml-blocks.ts";

export function completionChecks(source: string, file: string): string[] {
  const sectionName = "Definition of Done";
  const fields = new Map<string, unknown>();
  for (const { section, blocks } of markdownSections(topLevelMarkdownNodes(source))) {
    if (section !== sectionName) {
      continue;
    }

    for (const block of blocks) {
      const { document, closed } = parseYamlFence(block, source, "markdown");
      if (!closed || document.errors.length || document.warnings.length) {
        throw new CommandError(
          "E_YAML",
          `Некорректный YAML в ${section}: ${document.errors[0]?.message ?? document.warnings[0]?.message ?? "блок не закрыт"}`,
          file,
        );
      }

      let values: unknown;
      try {
        values = document.toJS();
      } catch (error) {
        throw new CommandError(
          "E_YAML",
          `Некорректный YAML в ${section}: ${errorMessage(error)}`,
          file,
          { cause: error },
        );
      }

      if (!values || typeof values !== "object" || Array.isArray(values)) {
        continue;
      }

      for (const [key, value] of Object.entries(values)) {
        if (fields.has(key)) {
          throw new CommandError("E_FIELD", "Повтор поля " + key, file);
        }

        fields.set(key, value);
      }
    }
  }

  const checks = fields.get("completion_checks");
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
