import type { Category } from "../config.ts";
import type { Diagnostic } from "../diagnostics.ts";

export type DocumentType = "intent" | "spec" | "plan" | "srs" | "research" | "adr";

export type LocalType = "AC" | "R" | "S" | "DOD" | "W" | "P";

export interface DocumentIdentity {
  id: string;
  type: DocumentType;
  change: string | null;
}

export type AddressIdentity =
  | { bundle: string; document?: never; type?: never; local?: never }
  | { document: string; type: DocumentType; local?: string; bundle?: never };

export interface Result<T> {
  value: T;
  diagnostics: Diagnostic[];
}

export interface DocumentSource {
  readonly file: string;
  readonly raw: string;
}

export interface DocumentFile {
  readonly absolute: string;
  readonly file: string;
  readonly category: Category;
  readonly archived?: boolean;
}

export interface ReadDocument extends DocumentFile, DocumentSource {}

export interface Reference {
  readonly value: string;
  readonly offset: number;
  readonly key?: string;
  readonly owner?: string;
}

export interface DocumentMetadata {
  readonly identity: DocumentIdentity;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly bodyOffset: number;
  readonly references: readonly Reference[];
}

export interface RequirementDelta {
  readonly local: string;
  readonly operation: "add" | "modify" | "remove";
  readonly target: string;
  readonly offset: number;
  readonly before?: string;
  readonly after?: string;
}

export interface Criterion {
  readonly title: string;
  readonly line: number;
  readonly verification?: string;
}

export interface DocumentBody {
  readonly title: string;
  readonly sections: ReadonlyMap<string, { title: string; text: string }>;
  readonly criteria?: ReadonlyMap<string, Criterion>;
  readonly openSteps?: readonly string[];
  readonly deltas?: readonly RequirementDelta[];
  readonly locals: ReadonlySet<string>;
  readonly references: readonly Reference[];
}

export interface IndexedDocument extends ReadDocument {
  // Invalid documents remain in the result, together with their diagnostics.
  readonly metadata: DocumentMetadata | null;
}

export type ParsedDocument = ReadDocument &
  (
    | { readonly metadata: null; readonly body: null }
    | { readonly metadata: DocumentMetadata; readonly body: DocumentBody | null }
  );

export interface DocumentIndex<T extends IndexedDocument = IndexedDocument> {
  readonly documents: ReadonlyMap<string, T>;
  readonly bundles: ReadonlyMap<string, ReadonlyMap<DocumentType, T>>;
}
