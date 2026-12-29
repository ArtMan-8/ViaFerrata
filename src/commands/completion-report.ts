import { CommandError } from "../diagnostics.ts";
import type { ParsedDocument } from "../documents/types.ts";
import { coverageRules } from "../rules/coverage.ts";
import { retryAdvice, type ChangeInput } from "./change-input.ts";

function mapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function string(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function successful(record: Record<string, unknown>) {
  return record.outcome === "passed" && string(record.source) && string(record.revision);
}

function excerpt(value: string) {
  const text = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return text.length > 200 ? text.slice(0, 200) + "…" : text;
}

function checkFailure(matches: Record<string, unknown>[]) {
  if (!matches.length) {
    return "нет записи. " + retryAdvice;
  }

  if (matches.length > 1) {
    return "несколько записей. Сверьте результаты и оставьте одну актуальную запись.";
  }

  const [record] = matches;
  if (record.outcome !== "passed") {
    return `исход «${excerpt(String(record.outcome))}». Выясните причину. ${retryAdvice}`;
  }

  return "неизвестна редакция. Установите проверенные входы. " + retryAdvice;
}

export function verifyReport(
  input: ChangeInput,
  checks: string[],
  intent: ParsedDocument,
  coverage: boolean,
) {
  const records = input.data.checks;
  if (!Array.isArray(records) || !records.every(mapping)) {
    throw new CommandError("E_FIELD", "Требуется список checks с результатами.", input.file);
  }

  for (const record of records) {
    if (
      !string(record.subject) ||
      !string(record.outcome) ||
      !string(record.source) ||
      !(record.revision === null || string(record.revision))
    ) {
      throw new CommandError(
        "E_FIELD",
        "Проверьте subject, outcome, source и revision записи checks.",
        input.file,
      );
    }

    if (
      record.verifies !== undefined &&
      (!Array.isArray(record.verifies) ||
        !record.verifies.every(
          (id: unknown) => string(id) && /^AC-[1-9]\d*$/.test(id) && intent.body!.locals.has(id),
        ))
    ) {
      throw new CommandError("E_FIELD", "Проверьте ID критериев в verifies.", input.file);
    }
  }

  for (const [index, subject] of checks.entries()) {
    const matches = records.filter((record) => record.subject === subject);
    if (matches.length !== 1 || !successful(matches[0])) {
      throw new CommandError(
        "E_COMPLETION_BLOCKED",
        `Для проверки №${index + 1} в completion_checks («${excerpt(subject)}») ${checkFailure(matches)}`,
        input.file,
      );
    }
  }

  if (!coverage) {
    return;
  }

  const criteria = intent.body!.criteria;
  if (!criteria?.size) {
    throw new CommandError(
      coverageRules.verificationCoverage,
      "В Intent не распознан ни один критерий приёмки. В разделе Acceptance Criteria оформите хотя бы один критерий с заголовком «### AC-1: Название» и строкой «- Verification: способ проверки».",
      intent.file,
    );
  }

  for (const [ac, criterion] of criteria) {
    if (
      !records.some(
        (row) => successful(row) && Array.isArray(row.verifies) && row.verifies.includes(ac),
      )
    ) {
      const hint = criterion.verification
        ? "Verification: " + excerpt(criterion.verification)
        : `См. ${intent.file}:${criterion.line}`;
      throw new CommandError(
        coverageRules.verificationCoverage,
        `Нет успешной проверки для ${ac}: ${excerpt(criterion.title)}. ${hint}\nСопоставьте ожидаемый результат с фактическим. Укажите в verifies только подтверждённые критерии. ${retryAdvice}`,
        input.file,
      );
    }
  }
}
