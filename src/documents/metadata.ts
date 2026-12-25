import { parseDocument, visit, isAlias, isScalar, isSeq, isMap, isNode } from "yaml";

import { CommandError, errorMessage } from "../diagnostics.ts";
import type { Rule } from "../rules.ts";
import { identityRules } from "../rules/identity.ts";
import { metadataRules } from "../rules/metadata.ts";
import { referenceRules } from "../rules/reference.ts";
import { SourceDiagnostics } from "./diagnostics.ts";
import { identity, statuses, executions } from "./schema.ts";
import type { DocumentSource, DocumentMetadata, Reference, Result } from "./types.ts";

interface FrontMatter {
  start: number;
  nodeFor: (key: string) => ReturnType<typeof mappingNode>;
  field: (key: string, rule: Rule, message: string) => void;
  value: DocumentMetadata;
}

const fieldNames = new Set([
  "id",
  "status",
  "execution",
  "created",
  "updated",
  "issue",
  "srs",
  "research",
  "adr",
  "supersedes",
]);

function nonemptyStrings(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item: unknown) => typeof item === "string" && item.trim().length > 0)
  );
}

function isIssueUrl(value: string): boolean {
  // The URL parser can repair missing slashes, strip whitespace and discard empty credentials.
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  return (
    !!authority && !authority.includes("@") && !/[\\\s\p{Cc}]/u.test(value) && URL.canParse(value)
  );
}

function mappingNode(yaml: ReturnType<typeof parseDocument>, key: string) {
  const node: unknown = yaml.get(key, true);
  return isNode(node) ? node : undefined;
}

function readFrontMatter(
  source: DocumentSource,
  diagnostics: SourceDiagnostics,
): FrontMatter | null {
  const { raw } = source;
  const match = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (!match) {
    diagnostics.add(
      metadataRules.frontMatterDelimiters,
      "Нет закрытого YAML front matter в начале файла; добавьте строки --- и метаданные.",
    );

    return null;
  }

  const bodyOffset = match[0].length;
  const start = raw.indexOf("\n") + 1;
  // Diagnostics already carry a position. YAML excerpts could expose a private ticket URL.
  const yaml = parseDocument(match[1], { version: "1.2", uniqueKeys: true, prettyErrors: false });
  for (const error of yaml.errors) {
    diagnostics.add(
      metadataRules.validYaml,
      `${errorMessage(error)}; исправьте YAML.`,
      start + (error.pos?.[0] ?? 0),
    );
  }

  if (yaml.errors.length) {
    return null;
  }

  let unsupported = false;
  visit(yaml, (key, node) => {
    if (
      isAlias(node) ||
      ((isScalar(node) || isMap(node) || isSeq(node)) &&
        (node.anchor || (node.tag && !node.tag.startsWith("tag:yaml.org,2002:")))) ||
      (key === "key" && isScalar(node) && node.value === "<<")
    ) {
      unsupported = true;
    }
  });

  if (unsupported || yaml.warnings.length || yaml.directives.yaml.version !== "1.2") {
    diagnostics.add(
      metadataRules.supportedYaml,
      "Требуется YAML 1.2 без tags, anchors, aliases и merge keys; запишите обычные значения.",
      start,
    );

    return null;
  }

  if (!isMap(yaml.contents)) {
    diagnostics.add(
      metadataRules.metadataMapping,
      "Front matter должен быть mapping; используйте поля key: value.",
      start,
    );

    return null;
  }

  // A YAML mapping produces an object; its values remain unknown until checked.
  const fields = yaml.toJS() as Record<string, unknown>;
  const documentIdentity = identity(fields.id);
  const nodeFor = (key: string) => mappingNode(yaml, key);
  const offsetFor = (key: string) => start + (nodeFor(key)?.range?.[0] ?? 0);
  const field = (key: string, rule: Rule, message: string) =>
    diagnostics.add(rule, message, offsetFor(key));
  if (!documentIdentity) {
    field(
      "id",
      identityRules.documentId,
      "id отсутствует или не соответствует формату ViaFerrata; задайте полный ID.",
    );

    return null;
  }

  return {
    start,
    nodeFor,
    field,
    value: { identity: documentIdentity, fields, bodyOffset, references: [] },
  };
}

export function readDocumentIdentity(source: DocumentSource): Result<DocumentMetadata | null> {
  const diagnostics = new SourceDiagnostics(source);
  const front = readFrontMatter(source, diagnostics);
  return { value: front?.value ?? null, diagnostics: diagnostics.items };
}

// Commands reading one named artifact need the same parse diagnostics as validate.
export function requireDocumentIdentity(
  source: DocumentSource,
  expected: string,
): DocumentMetadata {
  const parsed = readDocumentIdentity(source);
  if (!parsed.value) {
    throw CommandError.fromDiagnostic(parsed.diagnostics[0]);
  }

  if (parsed.value.identity.id !== expected) {
    throw new CommandError(
      identityRules.documentLocation,
      `По этому пути ожидается документ ${expected}, найден ${parsed.value.identity.id}. Проверьте размещение.`,
      source.file,
    );
  }

  return parsed.value;
}

export function parseDocumentMetadata(source: DocumentSource): Result<DocumentMetadata | null> {
  const diagnostics = new SourceDiagnostics(source);
  const front = readFrontMatter(source, diagnostics);
  if (!front) {
    return { value: null, diagnostics: diagnostics.items };
  }

  const { start, field, nodeFor } = front;
  const references: Reference[] = [];
  const { type } = front.value.identity;
  for (const key of Object.keys(front.value.fields)) {
    if (["type", "kind", "change_id"].includes(key)) {
      field(
        key,
        metadataRules.derivedIdentityFields,
        `${key} запрещён; тип и change определяются из id.`,
      );
    } else if (!fieldNames.has(key)) {
      field(
        key,
        metadataRules.knownMetadataFields,
        `Неизвестное поле ${key}: сохранено, не интерпретировано; проверьте назначение или написание.`,
      );
    }
  }

  for (const key of ["created", "updated"]) {
    const value = front.value.fields[key];
    const node = nodeFor(key);
    const valid =
      typeof value === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      isScalar(node) &&
      (node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE") &&
      !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
      new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
    if (!valid) {
      field(
        key,
        metadataRules.calendarDate,
        `${key} должен содержать реальную дату YYYY-MM-DD в кавычках.`,
      );
    }
  }

  if (
    typeof front.value.fields.updated === "string" &&
    typeof front.value.fields.created === "string" &&
    front.value.fields.updated < front.value.fields.created
  ) {
    field("updated", metadataRules.chronologicalDates, "updated раньше created; исправьте дату.");
  }

  for (const key of ["status", "execution"]) {
    const required = key === "status" || type === "plan";
    const value = front.value.fields[key];
    if (!required && value !== undefined) {
      field(key, metadataRules.stateFields, `${key} не разрешён для ${type}; удалите поле.`);
    }

    if (required && typeof value !== "string") {
      field(key, metadataRules.stateFields, `Требуется строковое поле ${key}.`);
    } else if (required && typeof value === "string") {
      const values =
        key === "execution"
          ? executions
          : type === "research"
            ? ["draft", "completed", "superseded", "cancelled"]
            : statuses;
      if (!values.includes(value)) {
        field(key, metadataRules.stateFields, `${key}: допустимо ${values.join(", ")}.`);
      }
    }
  }

  for (const key of ["issue", "srs", "research", "adr", "supersedes"]) {
    if (!(key in front.value.fields)) {
      continue;
    }

    if (key === "supersedes" && !["intent", "srs", "research", "adr"].includes(type)) {
      field(key, metadataRules.supersedesDocumentType, `supersedes для ${type} не поддерживается.`);
    }

    if (key === "issue" && type !== "intent") {
      field(
        key,
        referenceRules.relationType,
        "Поле issue допустимо только в Intent. Удалите его из этого документа.",
      );
      continue;
    }

    const values = front.value.fields[key];
    if (key === "srs" && type !== "spec") {
      const targets = nonemptyStrings(values) ? " → " + values.join(", ") : "";
      field(
        key,
        referenceRules.relationType,
        `${front.value.identity.id}${targets}: srs допустимо только в Spec.`,
      );
    }

    const node = nodeFor(key);
    if (!isSeq(node) || !nonemptyStrings(values)) {
      field(
        key,
        referenceRules.referenceList,
        `${key} должен быть непустым массивом строк через дефисы; исправьте форму.`,
      );

      continue;
    }

    if (node.flow) {
      field(key, referenceRules.referenceListStyle, `${key}: используйте список через дефисы.`);
    }

    const issues = key === "issue" ? new Set<string>() : undefined;
    values.forEach((value, i) => {
      const offset = start + (isNode(node.items[i]) ? (node.items[i].range?.[0] ?? 0) : 0);
      if (issues) {
        if (!isIssueUrl(value)) {
          diagnostics.add(
            referenceRules.externalUrl,
            "Неверный URL в issue. Укажите полный адрес HTTP или HTTPS с узлом, без данных пользователя, пробелов, управляющих символов и обратных косых черт.",
            offset,
          );

          return;
        }

        if (issues.has(value)) {
          diagnostics.add(
            referenceRules.duplicateExternalUrl,
            "URL в issue повторяется. Удалите повтор.",
            offset,
          );

          return;
        }

        issues.add(value);
      }

      references.push({ value, key, offset });
    });
  }

  return {
    value: { ...front.value, references },
    diagnostics: diagnostics.items,
  };
}
