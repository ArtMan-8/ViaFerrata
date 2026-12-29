import { CommandError, errorCode } from "../diagnostics.ts";

const begin = "<!-- viaferrata:begin -->";
const end = "<!-- viaferrata:end -->";

const agentBlock = `${begin}

## ViaFerrata

Прочитай локальные правила проекта. В начале сессии открой справку ViaFerrata принятым в проекте способом.
При запуске через npx выполни \`npx viaferrata@latest --help\`, при глобальной установке — \`vf --help\`.
Если проект закрепил версию, используй её вместо \`latest\`. Замену версии согласуй с владельцем проекта.
Открой workflow.md по пути из строки «Инструкции» и выбери инструкции для текущей задачи.
${end}
`;

export function decode(bytes: Buffer, file: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (errorCode(error) !== "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw error;
    }

    throw new CommandError(
      "E_UNSUPPORTED",
      "Требуется UTF-8; преобразуйте кодировку без потери текста.",
      file,
    );
  }
}

function append(original: string, addition: string): string {
  const eol = original.match(/\r?\n/)?.[0] ?? "\n";
  const separator = original && !original.endsWith("\n") ? eol : "";
  return original + separator + addition.replaceAll("\n", eol);
}

export function agentsText(original: string, file: string) {
  // Count literal markers as well as full lines: broken marker placement is a conflict.
  const starts = original.split(begin).length - 1;
  const ends = original.split(end).length - 1;
  if (!starts && !ends) {
    return { text: append(original, agentBlock), replaced: false };
  }

  const start = original.indexOf(begin);
  const finish = original.indexOf(end);
  const before = original.slice(0, start);
  const body = original.slice(start + begin.length, finish);
  const after = original.slice(finish + end.length);
  const eol = body.match(/^\r?\n/)?.[0];
  if (
    starts !== 1 ||
    ends !== 1 ||
    !eol ||
    !body.endsWith("\n") ||
    (before !== "" && before !== "\uFEFF" && !before.endsWith("\n")) ||
    (after !== "" && !/^\r?\n/.test(after))
  ) {
    throw new CommandError(
      "E_CONFLICT",
      "Проверьте границы блока ViaFerrata: нужны один начальный и один конечный маркер на отдельных строках в этом порядке.",
      file,
    );
  }

  return { text: before + agentBlock.trimEnd().replaceAll("\n", eol) + after, replaced: true };
}

export function ignoreText(original: string, file: string): string {
  const lines = original.replace(/^\uFEFF/, "").split(/\r?\n/);
  const lastRule = lines.findLastIndex(
    (line) => line === "/.viaferrata/" || line === ".viaferrata/",
  );

  if (lastRule < 0) {
    return append(original, "/.viaferrata/\n");
  }

  if (lines.slice(lastRule + 1).some((line) => line.startsWith("!"))) {
    throw new CommandError(
      "E_CONFLICT",
      "После исключения .viaferrata/ есть отрицание; проверьте правила и разместите исключение после отрицаний. Полный синтаксис gitignore не интерпретируется.",
      file,
    );
  }

  return original;
}
