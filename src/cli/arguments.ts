import { parseArgs } from "node:util";

import { CommandError, errorCode } from "../diagnostics.ts";
import { addressIdentity } from "../documents/schema.ts";

export type DraftType = (typeof draftTypes)[number];

export type Arguments =
  | { command: "complete"; change: string; checkDeltas: boolean }
  | { command: "current"; target?: string }
  | { command: "help" }
  | { command: "version" }
  | { command: "validate" }
  | { command: "scope"; change: string; mode: (typeof scopeModes)[number] | { recover: string } }
  | { command: "init"; path?: string; documentsRoot?: string; profile?: "lite" | "strict" }
  | { command: "new"; type: DraftType; title: string };

const draftTypes = ["change", "srs", "adr", "research"] as const;
const scopeModes = ["check", "digest", "record"] as const;
const usageForms = {
  init: ["vf init [path] [--profile lite|strict] [--documents-root <path>]"],
  new: draftTypes.map((type) => `vf new ${type} "Название"`),
  current: ["vf current", "vf current srs-NNNNNN", "vf current srs-NNNNNN/R-N"],
  validate: ["vf validate"],
  scope: [
    ...scopeModes.map((mode) => `vf scope change-NNNNNN --${mode}`),
    "vf scope change-NNNNNN --recover <commit>",
  ],
  complete: ["vf complete change-NNNNNN", "vf complete change-NNNNNN --check-deltas"],
};

export const commandHelp = Object.values(usageForms).flat().join("\n");

function usageError([command, argument]: string[]) {
  if (!command || !Object.hasOwn(usageForms, command)) {
    return new CommandError(
      "E_CLI_SYNTAX",
      "Неверная команда или глобальная опция; см. vf --help.",
      "vf",
    );
  }

  const type =
    command === "new" ? draftTypes.find((candidate) => candidate === argument) : undefined;
  const forms = type
    ? [`vf new ${type} "Название"`]
    : usageForms[command as keyof typeof usageForms];

  return new CommandError("E_CLI_COMMAND_USAGE", `Используйте ${forms.join(" или ")}.`, "vf");
}

export function argumentsFor(argv: string[]): Arguments {
  const options = {
    help: { type: "boolean" },
    version: { type: "boolean" },
    profile: { type: "string" },
    "documents-root": { type: "string" },
    check: { type: "boolean" },
    "check-deltas": { type: "boolean" },
    digest: { type: "boolean" },
    record: { type: "boolean" },
    recover: { type: "string" },
  } as const;
  const globalInvocation = argv[0] === "--help" || argv[0] === "--version";
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options,
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch (error) {
    if (errorCode(error)?.startsWith("ERR_PARSE_ARGS_")) {
      // Recover positionals only to choose a hint. Strict parsing rejected this invocation.
      const { positionals } = parseArgs({
        args: argv,
        options,
        allowPositionals: true,
        strict: false,
      });
      throw usageError(globalInvocation ? [] : positionals);
    }

    throw error;
  }

  const usage = () => usageError(globalInvocation ? [] : parsed.positionals);
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") {
      continue;
    }

    if (seen.has(token.name)) {
      throw usage();
    }

    seen.add(token.name);
  }

  const { values, positionals } = parsed;
  const [command, argument] = positionals;
  if (values.help || values.version) {
    if (seen.size !== 1 || positionals.length) {
      throw usage();
    }

    return { command: values.help ? "help" : "version" };
  }

  if (command === undefined && !seen.size) {
    return { command: "help" };
  }

  const documentsRoot = values["documents-root"];
  if ((values.profile !== undefined || documentsRoot !== undefined) && command !== "init") {
    throw usage();
  }

  const checkDeltas = values["check-deltas"] === true;
  if (checkDeltas && command !== "complete") {
    throw usage();
  }

  const mode = scopeModes.find((name) => values[name]);
  const { recover } = values;
  if (command === "scope") {
    if (
      positionals.length !== 2 ||
      !argument ||
      !addressIdentity(argument)?.bundle ||
      seen.size !== 1
    ) {
      throw usage();
    }

    if (mode) {
      return { command, change: argument, mode };
    }

    if (!recover || !/^[a-f0-9]{4,64}$/i.test(recover)) {
      throw usage();
    }

    return { command, change: argument, mode: { recover } };
  }

  if (mode || recover !== undefined) {
    throw usage();
  }

  if (command === "init" && positionals.length <= 2) {
    if (argument !== undefined && (!argument.trim() || argument.startsWith("--"))) {
      throw usage();
    }

    if (values.profile !== undefined && values.profile !== "lite" && values.profile !== "strict") {
      throw usage();
    }

    return { command, path: argument, profile: values.profile, documentsRoot };
  }

  if (
    command === "complete" &&
    positionals.length === 2 &&
    argument &&
    addressIdentity(argument)?.bundle
  ) {
    return { command, change: argument, checkDeltas };
  }

  if (command === "current" && positionals.length <= 2) {
    const address = addressIdentity(argument);
    if (
      argument === undefined ||
      (address?.type === "srs" && (!address.local || address.local.startsWith("R-")))
    ) {
      return { command, target: argument };
    }
  }

  if (command === "validate" && positionals.length === 1) {
    return { command };
  }

  if (command === "new") {
    const type = draftTypes.find((candidate) => candidate === argument);
    const title = positionals[2];
    if (
      positionals.length === 3 &&
      type &&
      title?.trim() &&
      !title.startsWith("--") &&
      !/[\r\n]/.test(title)
    ) {
      return { command, type, title };
    }
  }

  throw usage();
}
