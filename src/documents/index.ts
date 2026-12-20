import path from "node:path";

import { diagnostic } from "../diagnostics.ts";
import type { Diagnostic } from "../diagnostics.ts";
import { bundleRules } from "../rules/bundle.ts";
import { identityRules } from "../rules/identity.ts";
import { requiredChangeTypes } from "./schema.ts";
import type { DocumentType, IndexedDocument, DocumentIndex, Result } from "./types.ts";

export function buildDocumentIndex<T extends IndexedDocument>(
  documents: readonly T[],
  changeDirectories: readonly string[] = [],
): Result<DocumentIndex<T>> {
  const diagnostics: Diagnostic[] = [];
  const index = new Map<string, T>();
  const bundles = new Map<string, Map<DocumentType, T>>(
    changeDirectories.map((directory) => [path.basename(directory), new Map()]),
  );

  for (const doc of documents) {
    if (!doc.metadata?.identity) {
      continue;
    }

    const { id, change, type } = doc.metadata.identity;
    const other = index.get(id);
    if (other) {
      diagnostics.push(
        diagnostic(
          doc.file,
          identityRules.uniqueDocumentId,
          `ID ${id} также объявлен в ${other.file}; устраните дубликат.`,
        ),
      );
      diagnostics.push(
        diagnostic(
          other.file,
          identityRules.uniqueDocumentId,
          `ID ${id} также объявлен в ${doc.file}; устраните дубликат.`,
        ),
      );
    } else {
      index.set(id, doc);
    }

    if (change) {
      const bundle = bundles.get(change) ?? new Map<DocumentType, T>();
      bundle.set(type, doc);
      bundles.set(change, bundle);
    }
  }

  return { value: { documents: index, bundles }, diagnostics };
}

export function validateBundles(
  index: DocumentIndex,
  changeDirectories: readonly string[],
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const paths = Map.groupBy(changeDirectories, (directory) => path.basename(directory));
  for (const [change, bundle] of index.bundles) {
    const first = bundle.values().next().value;
    for (const type of requiredChangeTypes) {
      if (!bundle.has(type)) {
        const message = `Нет обязательного ${type}.md; восстановите комплект.`;
        for (const file of first ? [first.file] : (paths.get(change) ?? [])) {
          diagnostics.push(diagnostic(file, bundleRules.completeChange, message));
        }
      }
    }
  }

  return diagnostics;
}
