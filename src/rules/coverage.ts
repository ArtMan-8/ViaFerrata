import type { RuleGroup } from "../diagnostics.ts";

export const coverageRules = {
  verificationCoverage: { id: "verification-coverage", code: "E_COMPLETION_BLOCKED" },
  planRequirementCoverage: { id: "plan-requirement-coverage", code: "E_PLAN_COVERAGE" },
} as const satisfies RuleGroup;
