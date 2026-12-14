import type { RuleGroup } from "../diagnostics.ts";

export const deltaRules = {
  deltaConflict: { id: "delta-conflict", code: "W_DELTA_CONFLICT" },
  requirementDelta: { id: "requirement-delta", code: "W_FORM" },
} as const satisfies RuleGroup;
