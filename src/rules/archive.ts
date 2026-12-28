import type { RuleGroup } from "../diagnostics.ts";

export const archiveRules = {
  archiveChangeLocation: { id: "archive-change-location", code: "E_ARCHIVE_STATE" },
  archiveChangeExecution: { id: "archive-change-execution", code: "E_ARCHIVE_STATE" },
  archiveDocumentState: { id: "archive-document-state", code: "E_ARCHIVE_STATE" },
} as const satisfies RuleGroup;
