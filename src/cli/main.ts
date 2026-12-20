import fs from "node:fs/promises";
import path from "node:path";

import { completeChange } from "../commands/complete.ts";
import { currentReport, currentWarnings } from "../commands/current.ts";
import { initProject } from "../commands/init.ts";
import { createDraft } from "../commands/new.ts";
import { checkScope } from "../commands/scope.ts";
import { validateProject } from "../commands/validate.ts";
import { loadConfig } from "../config.ts";
import {
  CommandError,
  errorMessage,
  errorStack,
  isFileError,
  diagnostic,
  exitCode,
  formatDiagnostic,
} from "../diagnostics.ts";
import { packageRoot } from "../resources.ts";
import { argumentsFor } from "./arguments.ts";
import {
  help,
  initReport,
  createdReport,
  validationReport,
  failedValidationReport,
} from "./output.ts";
import { findProjectRoot } from "./project.ts";

export async function main(
  argv = process.argv.slice(2),
  output: Pick<Console, "log" | "error"> = console,
) {
  let root = ".";
  let validating = false;
  try {
    root = process.cwd();
    if (Number(process.versions.node.split(".")[0]) !== 24) {
      throw new CommandError(
        "E_RUNTIME",
        "Поддерживается Node.js 24.x; используйте этот runtime.",
        "vf",
      );
    }

    const args = argumentsFor(argv);
    validating = args.command === "validate";
    if (args.command === "help") {
      output.log(help);
      return 0;
    }

    if (args.command === "version") {
      let pkg: unknown;
      try {
        pkg = JSON.parse(await fs.readFile(new URL("package.json", packageRoot), "utf8"));
      } catch (error) {
        if (!(error instanceof SyntaxError) && !isFileError(error)) {
          throw error;
        }

        throw new CommandError(
          "E_IO",
          `Не удалось прочитать версию пакета: ${errorMessage(error)}; восстановите package.json.`,
          "package.json",
        );
      }
      if (
        typeof pkg !== "object" ||
        pkg === null ||
        !("version" in pkg) ||
        typeof pkg.version !== "string"
      ) {
        throw new CommandError(
          "E_IO",
          "Некорректная версия пакета; восстановите package.json.",
          "package.json",
        );
      }

      output.log(pkg.version);
      return 0;
    }

    if (args.command === "init") {
      root = path.resolve(root, args.path ?? ".");
      output.log(
        initReport(await initProject(root, args.profile, { documentsRoot: args.documentsRoot })),
      );

      return 0;
    }

    const found = await findProjectRoot(root);
    if (!found) {
      throw new CommandError(
        "E_CONFIG",
        "Проект не найден; выполните init или перейдите в подключённый проект.",
        path.join(root, "viaferrata.toml"),
      );
    }

    root = found;
    const config = await loadConfig(root);
    if (args.command === "complete") {
      output.log(
        await completeChange(
          config,
          args.change,
          (warning) => output.error(formatDiagnostic(warning)),
          args.checkDeltas,
        ),
      );

      return 0;
    }

    if (args.command === "scope") {
      const result = await checkScope(config, args.change, args.mode);
      if (typeof result === "string") {
        output.log(result);
        return 0;
      }

      output.log(result.message);
      if (result.cleanupError) {
        const file = path.relative(root, result.cleanupError.file);
        output.error(formatDiagnostic({ ...result.cleanupError, file }));
      }

      output.log(await checkScope(config, args.change, "check"));
      return result.cleanupError ? 2 : 0;
    }

    if (args.command === "new") {
      const result = await createDraft(config, args.type, args.title);
      for (const item of result.diagnostics) {
        output.error(formatDiagnostic(item));
      }

      if (result.id) {
        output.log(createdReport(config, result.id, result.created[0]));
      }

      return exitCode(result.diagnostics);
    }

    const result = await validateProject(config);
    if (args.command === "current") {
      const warnings = currentWarnings(result);
      for (const warning of warnings) {
        output.error(formatDiagnostic(warning));
      }

      if (warnings.length) {
        output.error("Список рабочих дельт проекта может быть неполным. Проверьте указанные Spec.");
      }

      output.log(currentReport(result, args.target));
      return 0;
    }

    for (const item of result.diagnostics) {
      output.error(formatDiagnostic(item));
    }

    for (const line of validationReport(config, result)) {
      output.log(line);
    }

    return exitCode(result.diagnostics);
  } catch (error) {
    const d =
      error instanceof CommandError
        ? error.diagnostic
        : diagnostic(
            "vf",
            "E_INTERNAL",
            `Не удалось выполнить команду: ${errorMessage(error)}; проверьте окружение и пакет.`,
          );
    const file = path.isAbsolute(d.file) ? path.relative(root, d.file) || "." : d.file;
    output.error(formatDiagnostic({ ...d, file }));
    if (d.code === "E_INTERNAL") {
      output.error(errorStack(error));
    }

    if (validating) {
      output.log(failedValidationReport(root));
    }

    return 2;
  }
}
