import type { Diagnostic } from "../diagnostics.ts";
import { referenceRules } from "../rules/reference.ts";
import { SourceDiagnostics } from "./diagnostics.ts";
import { requiredChangeTypes } from "./schema.ts";
import { addressIdentity } from "./schema.ts";
import type {
  AddressIdentity,
  DocumentType,
  ParsedDocument,
  DocumentIndex,
  RequirementDelta,
} from "./types.ts";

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
  transfers?: {
    confirmed: ReadonlySet<RequirementDelta>;
    reasons: ReadonlyMap<RequirementDelta, string>;
  },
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
      for (const delta of doc.body?.deltas ?? []) {
        const id = delta.target.split("/")[0];
        if (delta.operation === "add") {
          futureSrs.add(id);
        }

        if (!doc.archived && !listed.has(id)) {
          collector.add(
            referenceRules.srsDeltaCoverage,
            `В заголовке Spec пропущена цель дельты ${delta.local}. Добавьте ${id} в список srs.`,
            delta.offset,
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

      const bundle = target.bundle ? index.bundles.get(target.bundle) : undefined;
      const document = target.document ? index.documents.get(target.document) : undefined;
      const exists = target.bundle
        ? requiredChangeTypes.every((t) => bundle?.has(t))
        : document && (!target.local || document.body?.locals.has(target.local));
      const purpose = ref.key ?? "содержательная ссылка";
      if (!exists && ref.key === "srs" && futureSrs.has(ref.value)) {
        continue;
      }

      const delta =
        purpose === "Changes"
          ? doc.body?.deltas?.find(
              (item) => item.target === ref.value && item.offset === ref.offset,
            )
          : undefined;
      if (!exists && delta && (delta.operation === "add" || transfers?.confirmed.has(delta))) {
        continue;
      }

      if (!exists && historical && target.type === "srs" && target.local) {
        const removed =
          target.local.startsWith("R-") &&
          [...index.documents.values()].some((candidate) => {
            const plan = candidate.metadata?.identity.change
              ? index.bundles.get(candidate.metadata.identity.change)?.get("plan")
              : undefined;

            return (
              plan?.metadata?.fields.execution === "completed" &&
              candidate.body?.deltas?.some(
                (item) => item.operation === "remove" && item.target === ref.value && item.before,
              )
            );
          });

        if (!removed) {
          collector.add(
            referenceRules.historicalRevision,
            target.local.startsWith("S-")
              ? `Сценарий ${ref.value} отсутствует в текущей SRS. Для восстановления исторической редакции используйте Git.`
              : `${ref.value}: историческая редакция не восстановлена; нет сохранённой дельты remove, используйте Git.`,
            ref.offset,
          );
        }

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
          delta?.operation === "remove"
            ? `Нет адресата ${ref.value} для Changes дельты remove. ${transfers?.reasons.get(delta) ?? "Для исключения нужен полный согласованный рабочий комплект в in_progress или blocked."} Сверьте дельту и локальную запись исходной задачи.`
            : `Нет адресата ${ref.value}; восстановите цель или исправьте ссылку.`,
          ref.offset,
        );
      }
    }

    diagnostics.push(...collector.items);
  }

  return diagnostics;
}
