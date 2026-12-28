import type { Diagnostic } from "../diagnostics.ts";
import { referenceRules } from "../rules/reference.ts";
import { SourceDiagnostics } from "./diagnostics.ts";
import { addressIdentity, requiredChangeTypes } from "./schema.ts";
import type { AddressIdentity, DocumentType, ParsedDocument, DocumentIndex } from "./types.ts";

export function validReferenceType(
  key: string | undefined,
  source: DocumentType,
  target: AddressIdentity,
) {
  switch (key) {
    case "research":
    case "adr":
      return target.type === key && !target.local;
    case "srs":
      return target.type === "srs" && !target.local;
    case "supersedes":
      return target.type === source && !target.local;
    default:
      return true;
  }
}

export function validateReferences(
  documents: readonly ParsedDocument[],
  index: DocumentIndex<ParsedDocument>,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const doc of documents) {
    if (!doc.metadata) {
      continue;
    }

    const collector = new SourceDiagnostics(doc);
    const execution = doc.metadata.identity.change
      ? index.bundles.get(doc.metadata.identity.change)?.get("plan")?.metadata?.fields.execution
      : undefined;
    const historical = doc.archived || execution === "completed" || execution === "cancelled";
    const futureSrs = new Set<string>();
    if (doc.metadata.identity.type === "spec") {
      const listed = new Set(
        doc.metadata.references.filter((ref) => ref.key === "srs").map((ref) => ref.value),
      );
      for (const ref of doc.body?.references ?? []) {
        if (!ref.operation) {
          continue;
        }

        const id = ref.value.split("/")[0];
        if (ref.operation === "add" && (!historical || execution === "cancelled")) {
          futureSrs.add(id);
        }

        if (!doc.archived && !listed.has(id)) {
          collector.add(
            referenceRules.srsChangesCoverage,
            `В заголовке Spec пропущена цель Changes из ${ref.owner}. Добавьте ${id} в список srs.`,
            ref.offset,
          );
          listed.add(id);
        }
      }
    }
    for (const ref of [...doc.metadata.references, ...(doc.body?.references ?? [])]) {
      if (ref.key === "issue") {
        continue;
      }

      const target = addressIdentity(ref.value);
      if (!target) {
        collector.add(
          referenceRules.referenceAddress,
          `Некорректный адрес ${ref.value}; используйте полный логический ID.`,
          ref.offset,
        );

        continue;
      }

      if (!validReferenceType(ref.key, doc.metadata.identity.type, target)) {
        collector.add(
          referenceRules.referenceType,
          ref.key === "srs"
            ? `${doc.metadata.identity.id} → ${ref.value}: srs требует ID целой SRS.`
            : `${ref.key}: неверный тип адресата ${ref.value}; исправьте связь.`,
          ref.offset,
        );
      }

      if (historical && target.type === "srs" && target.local) {
        continue;
      }

      const bundle = target.bundle ? index.bundles.get(target.bundle) : undefined;
      const document = target.document ? index.documents.get(target.document) : undefined;
      const exists = target.bundle
        ? requiredChangeTypes.every((t) => bundle?.has(t))
        : document && (!target.local || document.body?.locals.has(target.local));
      const purpose = ref.key ?? "содержательная ссылка";
      if (!exists && ref.key === "srs" && futureSrs.has(ref.value)) {
        continue;
      }

      if (
        !exists &&
        !historical &&
        (ref.operation === "add" || (ref.operation === "remove" && document))
      ) {
        continue;
      }

      const archivedTarget =
        document?.archived || (bundle && [...bundle.values()].some((item) => item.archived));
      if (exists && !historical && archivedTarget && purpose !== "supersedes") {
        collector.add(
          referenceRules.activeReferenceTarget,
          `${doc.metadata.identity.id} → ${ref.value} (${purpose}): текущая зависимость от архивного документа.`,
          ref.offset,
        );
      }

      if (!exists) {
        collector.add(
          referenceRules.referenceTarget,
          `Нет адресата ${ref.value}; восстановите цель или исправьте ссылку.`,
          ref.offset,
        );
      }
    }

    diagnostics.push(...collector.items);
  }

  return diagnostics;
}
