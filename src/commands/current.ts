import { CommandError } from "../diagnostics.ts";
import type { DocumentIndex, ParsedDocument } from "../documents/types.ts";
import { referenceRules } from "../rules/reference.ts";
import type { ValidationResult } from "./validate.ts";

type Index = DocumentIndex<ParsedDocument>;

export function approvedSrs(doc: ParsedDocument | undefined) {
  return doc?.metadata?.identity.type === "srs" &&
    !doc.archived &&
    doc.metadata.fields.status === "approved"
    ? doc.body
    : null;
}

function* workingSpecs(index: Index) {
  for (const [change, bundle] of index.bundles) {
    const spec = bundle.get("spec");
    const plan = bundle.get("plan");
    const state = plan?.metadata?.fields.execution;
    if (spec && !spec.archived && !plan?.archived && state !== "cancelled") {
      yield { spec, change, execution: typeof state === "string" ? state : "неизвестно" };
    }
  }
}

export function currentWarnings({ diagnostics, index }: ValidationResult) {
  const files = new Set(Array.from(workingSpecs(index), ({ spec }) => spec.file));
  return diagnostics.filter(
    (item) =>
      files.has(item.file) &&
      (item.ruleId === referenceRules.changesSyntax.id ||
        (item.ruleId === referenceRules.relationType.id && item.message.startsWith("Changes:"))),
  );
}

export function currentReport({ index, incoming, diagnostics }: ValidationResult, target?: string) {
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

  const rows = [];
  for (const { spec, change, execution } of workingSpecs(index)) {
    for (const ref of spec.body?.references ?? []) {
      if (
        ref.operation &&
        (!target || (local ? ref.value === target : ref.value.startsWith(target + "/")))
      ) {
        rows.push(
          `${ref.value} — ${change}/spec/${ref.owner} (${execution}) — ${ref.operation} — ${spec.file}`,
        );
      }
    }
  }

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
    lines.push("", "Рабочие связи Changes", ...rows);
  }

  return lines.join("\n");
}
