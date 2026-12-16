import { CommandError, type Diagnostic } from "../diagnostics.ts";
import { SourceDiagnostics } from "../documents/diagnostics.ts";
import type { DocumentIndex, ParsedDocument, RequirementDelta } from "../documents/types.ts";
import { deltaRules } from "../rules/delta.ts";
import type { ValidationResult } from "./validate.ts";

type Index = DocumentIndex<ParsedDocument>;

export function approvedSrs(doc: ParsedDocument | undefined) {
  return doc?.metadata?.identity.type === "srs" &&
    !doc.archived &&
    doc.metadata.fields.status === "approved"
    ? doc.body
    : null;
}

interface WorkingDelta {
  spec: ParsedDocument;
  change: string;
  execution: string;
  delta: RequirementDelta;
}

export function normalize(text?: string) {
  return text?.replaceAll("\r\n", "\n");
}

export function compareDeltas(index: Index, confirmed: ReadonlySet<RequirementDelta>) {
  const workingSpecs = new Set<string>();
  const working: WorkingDelta[] = [];
  for (const [change, bundle] of index.bundles) {
    const spec = bundle.get("spec");
    const plan = bundle.get("plan");
    const state = plan?.metadata?.fields.execution;
    const execution = typeof state === "string" ? state : "неизвестно";
    if (!spec || spec.archived || plan?.archived || execution === "cancelled") {
      continue;
    }

    workingSpecs.add(spec.file);
    for (const delta of spec.body?.deltas ?? []) {
      working.push({ spec, change, execution, delta });
    }
  }

  const diagnostics: Diagnostic[] = [];
  const rows = [];
  for (const [target, group] of Map.groupBy(working, (item) => item.delta.target)) {
    const [id, local] = target.split("/");
    const srs = index.documents.get(id);
    const text = normalize(approvedSrs(srs)?.sections.get(local)?.text);
    for (const item of group) {
      const { spec, change, execution, delta } = item;
      const other = group.find(
        ({ delta: d }) =>
          d !== delta &&
          (d.operation === "add" ||
            d.operation !== delta.operation ||
            normalize(d.before) !== normalize(delta.before) ||
            normalize(d.after) !== normalize(delta.after)),
      );

      const applied =
        confirmed.has(delta) || (execution === "completed" && text === normalize(delta.after));
      let result = applied ? "совпадает с результатом переноса" : "ожидает переноса";
      if (other || (!applied && text !== normalize(delta.before))) {
        const reason = other
          ? `несовместимая дельта в ${other.spec.file} (${other.delta.local})`
          : `${srs?.file ?? id} — ${delta.operation === "add" ? "адрес занят" : text === undefined ? "требование отсутствует" : "текст отличается от before"}`;
        result = `конфликт — ${reason}`;

        const source = new SourceDiagnostics(spec);
        source.add(
          deltaRules.deltaConflict,
          `${target} — ${result}. Сверьте редакции до переноса.`,
          delta.offset,
        );

        diagnostics.push(...source.items);
      }

      rows.push({ target, change, execution, operation: delta.operation, result, file: spec.file });
    }
  }

  return { rows, diagnostics, workingSpecs };
}

export function currentWarnings({ diagnostics, deltas }: ValidationResult) {
  return diagnostics.filter(
    (item) => item.ruleId === deltaRules.requirementDelta.id && deltas.workingSpecs.has(item.file),
  );
}

export function currentReport(
  { index, incoming, deltas, diagnostics }: ValidationResult,
  target?: string,
) {
  const failure = diagnostics.find(
    (d) => d.code === "E_IO" || d.code === "E_DUPLICATE_ID" || d.code === "E_UNSUPPORTED",
  );
  if (failure) {
    throw CommandError.fromDiagnostic(failure);
  }

  const [requested, local] = target?.split("/") ?? [];
  const lines: string[] = [];
  for (const [id, doc] of index.documents) {
    const body = approvedSrs(doc);
    if (!body || (requested && id !== requested) || (local && !body.sections.has(local))) {
      continue;
    }

    const requirements = [...body.sections].filter(([key]) => key.startsWith("R-"));
    lines.push(`${id} — ${body.title} (требований: ${requirements.length}) — ${doc.file}`);
    if (!requested) {
      continue;
    }

    for (const [key, section] of requirements) {
      if (local && key !== local) {
        continue;
      }

      const address = id + "/" + key;
      lines.push(`${address} — ${section.title}`);
      if (local) {
        lines.push(section.text);
      }

      for (const edge of incoming.get(address) ?? []) {
        const [source, scenario] = edge.source.split("/");
        if (edge.kind !== "Covers" || !scenario?.startsWith("S-")) {
          continue;
        }

        const linked = approvedSrs(index.documents.get(source))?.sections.get(scenario);
        if (linked) {
          lines.push(`  ${edge.source} — ${linked.title}`);
        }
      }
    }
  }

  const rows = deltas.rows.filter(
    (row) => !target || (local ? row.target === target : row.target.startsWith(target + "/")),
  );
  if (!lines.length) {
    if (target && !rows.length) {
      throw new CommandError(
        "E_DOCUMENT_NOT_FOUND",
        `${target} не найден. Проверьте адрес через vf current.`,
        "vf",
      );
    }

    lines.push(target ? `${target} отсутствует в принятых SRS.` : "Нет принятых SRS.");
  }
  if (rows.length) {
    lines.push("", "Рабочие дельты");
    for (const row of rows) {
      lines.push(
        `${row.target} — ${row.change} (${row.execution}) — ${row.operation} — ${row.result} — ${row.file}`,
      );
    }
  }

  return lines.join("\n");
}
