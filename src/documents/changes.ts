import type { ListItem } from "mdast";

import { referenceRules } from "../rules/reference.ts";
import type { SourceDiagnostics } from "./diagnostics.ts";
import type { SourcePosition } from "./markdown-nodes.ts";
import { addressIdentity } from "./schema.ts";
import type { Reference } from "./types.ts";

export function readChanges(
  node: ListItem & { position: SourcePosition },
  source: string,
  owner: string | null,
  targets: Map<number, Pick<Reference, "key" | "owner" | "operation">>,
  diagnostics: SourceDiagnostics,
) {
  const start = node.position.start.offset;
  const [header, list] = node.children;
  if (
    node.children.length !== 2 ||
    header?.type !== "paragraph" ||
    source.slice(start, header.position?.end.offset).trimEnd() !== "- Changes:" ||
    list?.type !== "list" ||
    list.ordered
  ) {
    diagnostics.add(
      referenceRules.changesSyntax,
      "После «- Changes:» требуется вложенный список операций.",
      start,
    );
    return;
  }

  for (const item of list.children) {
    const paragraph = item.children[0];
    const offset = paragraph?.position?.start.offset;
    const match =
      paragraph?.type === "paragraph" &&
      item.children.length === 1 &&
      paragraph.children.length === 1 &&
      paragraph.children[0].type === "text" &&
      offset !== undefined
        ? /^(\w+) \[([^\]\r\n]+)\]$/.exec(
            source.slice(offset, paragraph.position?.end.offset).trimEnd(),
          )
        : null;
    const operation = match?.[1];
    const target = addressIdentity(match?.[2]);
    if (
      !target ||
      offset === undefined ||
      (operation !== "add" && operation !== "modify" && operation !== "remove")
    ) {
      diagnostics.add(
        referenceRules.changesSyntax,
        "Changes: укажите add, modify или remove и один адрес в квадратных скобках, например modify [srs-000001/R-1].",
        item.position?.start.offset ?? start,
      );
      continue;
    }

    if (!owner || target.type !== "srs" || !target.local?.startsWith("R-")) {
      diagnostics.add(
        referenceRules.relationType,
        `Changes: ${owner ?? "вне R задачной Spec"} → ${match?.[2]}. Свяжите R в Requirements задачной Spec с R в SRS.`,
        offset,
      );
      continue;
    }

    targets.set(offset + operation.length + 1, { key: "Changes", owner, operation });
  }
}
