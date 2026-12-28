import type { Heading } from "mdast";

import { identityRules } from "../rules/identity.ts";
import { structureRules } from "../rules/structure.ts";
import { readChanges } from "./changes.ts";
import { SourceDiagnostics } from "./diagnostics.ts";
import {
  activeMarkdownNodes,
  textReferences,
  plain,
  type SourcePosition,
  type LocatedNode,
} from "./markdown-nodes.ts";
import { requiredHeadings, localTypes } from "./schema.ts";
import type {
  Criterion,
  LocalType,
  DocumentSource,
  DocumentMetadata,
  DocumentBody,
  Reference,
  Result,
} from "./types.ts";

interface Wave {
  node: Heading & { position: SourcePosition };
  count: number;
  execution: string[];
}

const expectedSection: Record<LocalType, string> = {
  AC: "Acceptance Criteria",
  R: "Requirements",
  S: "Scenarios",
  DOD: "Definition of Done",
  W: "Steps",
  P: "Steps",
};

export function parseDocumentBody(
  input: DocumentSource,
  metadata: DocumentMetadata,
): Result<DocumentBody> {
  const diagnostics = new SourceDiagnostics(input);
  const documentType = metadata.identity.type;
  const locals = new Set<string>();
  const references: Reference[] = [];
  const sections = new Map<string, { title: string; text: string }>();

  const source =
    input.raw.slice(0, metadata.bodyOffset).replace(/[^\r\n]/g, " ") +
    input.raw.slice(metadata.bodyOffset);
  const events = activeMarkdownNodes(source);
  const headings = events.filter((n) => n.type === "heading");
  const h1 = headings.filter((n) => n.depth === 1);
  if (h1.length !== 1 || !plain(h1[0]).trim()) {
    diagnostics.add(
      structureRules.documentTitle,
      "Требуется один непустой H1; исправьте заголовок.",
    );
  }

  for (const name of requiredHeadings[documentType]) {
    if (headings.filter((n) => n.depth === 2 && plain(n) === name).length !== 1) {
      diagnostics.add(
        structureRules.requiredSections,
        `Требуется один H2 ${name}; добавьте раздел или удалите дубликат.`,
      );
    }
  }

  if (documentType === "adr") {
    const outcome = headings.find((node) => node.depth === 2 && plain(node) === "Decision Outcome");
    const end =
      headings.find(
        (node) =>
          node.depth <= 2 &&
          node.position.start.offset > (outcome?.position.start.offset ?? Infinity),
      )?.position.start.offset ?? source.length;

    for (const name of ["Consequences", "Confirmation"]) {
      if (
        !outcome ||
        headings.filter(
          (node) =>
            node.depth === 3 &&
            plain(node) === name &&
            node.position.start.offset > outcome.position.end.offset &&
            node.position.start.offset < end,
        ).length !== 1
      ) {
        diagnostics.add(
          structureRules.requiredSections,
          `Требуется один H3 ${name} внутри Decision Outcome.`,
        );
      }
    }
  }

  let section = "";
  let wave: Wave | null = null;
  const relationTargets = new Map<number, Pick<Reference, "key" | "owner" | "operation">>();
  const containers: LocatedNode[] = [];
  let headingOwner: string | null = null;
  let step: LocatedNode | null = null;
  let stepId: string | null = null;
  const openSteps: string[] = [];
  const waves: Wave[] = [];
  const ac: { node: Heading & { position: SourcePosition }; id: string }[] = [];
  function declare(id: string, node: LocatedNode, group: LocalType) {
    if (locals.has(id)) {
      diagnostics.add(
        identityRules.uniqueLocalId,
        `Повтор ${id}; сохраните уникальные локальные ID.`,
        node.position.start.offset,
      );
    } else {
      locals.add(id);
    }

    if (!localTypes[documentType].includes(group) || expectedSection[group] !== section) {
      diagnostics.add(
        structureRules.localDeclarationLocation,
        `${id} недопустим в этом типе/разделе; перенесите объявление.`,
        node.position.start.offset,
      );
    }
  }

  for (const node of events) {
    const offset = node.position.start.offset;
    if (node.type === "heading") {
      const title = plain(node);
      if (node.depth <= 3) {
        headingOwner = null;
        step = null;
      }

      if (node.depth === 2) {
        section = title;
        wave = null;
      }

      // An ID presented entirely as inline code is an example, not a declaration.
      const first = node.children?.[0];
      if (first?.type !== "text" || !/^(AC|R|S|DOD|W|P)-/.test(first.value)) {
        continue;
      }

      const m = /^(AC|R|S|DOD|W|P)-([1-9]\d*):\s+\S/.exec(title);
      if (!m || node.depth !== 3 || m[1] === "P") {
        diagnostics.add(
          structureRules.localHeading,
          "Некорректное локальное объявление; исправьте ID, уровень или название.",
          offset,
        );

        continue;
      }

      // The declaration regex limits the capture to LocalType.
      const group = m[1] as LocalType;
      const id = `${group}-${m[2]}`;
      declare(id, node, group);
      if (localTypes[documentType].includes(group)) {
        headingOwner = id;
      }

      if (documentType === "srs" && (group === "R" || group === "S")) {
        const end = headings.find((h) => h.depth <= 3 && h.position.start.offset > offset)?.position
          .start.offset;
        sections.set(id, {
          title: title.slice(id.length + 1).trim(),
          text: source.slice(node.position.end.offset, end).replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, ""),
        });
      }

      if (group === "AC") {
        ac.push({ node, id });
      }

      if (group === "W") {
        wave = { node, count: 0, execution: [] };
        waves.push(wave);
      }
    }

    if (node.type === "listItem") {
      const firstLine = source.slice(offset, node.position.end.offset).split(/\r?\n/)[0];
      while (containers.length && containers.at(-1)!.position.end.offset <= offset) {
        containers.pop();
      }

      const parent = containers.at(-1);
      containers.push(node);
      const owner = parent && parent === step ? stepId : !parent ? headingOwner : null;
      const changes = /^(?:[-+*]|\d+[.)])\s+Changes\s*(:|$)/.exec(firstLine);
      if (changes && (changes[1] || node.children[1]?.type === "list")) {
        const validOwner =
          !parent &&
          documentType === "spec" &&
          section === "Requirements" &&
          headingOwner?.startsWith("R-");
        readChanges(node, source, validOwner ? headingOwner : null, relationTargets, diagnostics);
      }

      const field = /^- (Covers|Depends on):\s*$/.exec(firstLine);
      if (field && (owner || !parent)) {
        for (const child of node.children) {
          if (child.type !== "list") {
            continue;
          }

          for (const item of child.children) {
            const paragraph = item.children[0];
            const target =
              paragraph?.type === "paragraph" && paragraph.children.length === 1
                ? paragraph.children[0]
                : undefined;
            const start = target?.position?.start.offset;
            const end = target?.position?.end.offset;
            if (
              target?.type === "text" &&
              start !== undefined &&
              end !== undefined &&
              /^\[(?:change|srs|adr|research)-[^\]\r\n]+\]$/.test(source.slice(start, end))
            ) {
              relationTargets.set(start, { key: field[1], owner: owner ?? "" });
            }
          }
        }
      }

      if (/^- \[[ x]\] P-/.test(firstLine)) {
        const m = /^- \[[ x]\] (P-[1-9]\d*):\s+\S/.exec(firstLine);
        if (!m) {
          diagnostics.add(
            structureRules.stepDeclaration,
            "Некорректный P-ID или пустой шаг; исправьте объявление.",
            offset,
          );
        } else {
          declare(m[1], node, "P");
          if (firstLine.startsWith("- [ ]")) {
            openSteps.push(m[1]);
          }

          if (!wave) {
            diagnostics.add(
              structureRules.stepWave,
              "Шаг должен находиться в волне W; добавьте волну.",
              offset,
            );
          } else {
            wave.count++;
            if (documentType === "plan" && section === "Steps") {
              stepId = m[1];
              step = node;
            }
          }
        }
      } else if (/^(?:[-+*]|\d+[.)])\s+(?:\[[^\]]*\]\s+)?P-/.test(firstLine)) {
        diagnostics.add(
          structureRules.stepDeclaration,
          "Шаг объявляется как - [ ] P-N: текст или - [x] P-N: текст.",
          offset,
        );
      }
    }

    if (node.type === "paragraph" && wave && plain(node).startsWith("Execution:")) {
      wave.execution.push(plain(node));
    }

    if (node.type !== "text") {
      continue;
    }

    // Use source ranges so escaped brackets remain distinguishable from real links.
    const rawText = source.slice(offset, node.position.end.offset);
    if (node.value.includes("TODO(VF)")) {
      diagnostics.add(
        structureRules.filledDocument,
        "Осталась заготовка TODO(VF); заполните или удалите неприменимый блок.",
        offset,
      );
    }

    references.push(...textReferences(rawText, offset));
  }

  const criteria = new Map<string, Criterion>();
  if (documentType === "intent") {
    if (!ac.length) {
      diagnostics.add(structureRules.intentCriteria, "Требуется хотя бы один AC с Verification.");
    }

    for (const item of ac) {
      const end =
        headings.find(
          (n) => n.position.start.offset > item.node.position.start.offset && n.depth <= 3,
        )?.position.start.offset ?? source.length;

      const texts = events
        .filter(
          (n) =>
            n.type === "listItem" &&
            n.position.start.offset > item.node.position.start.offset &&
            n.position.start.offset < end,
        )
        .map((n) => source.slice(n.position.start.offset, n.position.end.offset))
        .filter((text) => text.startsWith("- Verification:"))
        .map((text) => /^- Verification:\s+(\S[\s\S]*)/.exec(text)?.[1]);

      criteria.set(item.id, {
        title: plain(item.node)
          .slice(item.id.length + 1)
          .trim(),
        line: item.node.position.start.line,
        verification: texts.length === 1 ? texts[0] : undefined,
      });

      if (!texts.some(Boolean)) {
        diagnostics.add(
          structureRules.criterionVerification,
          `${item.id} требует непустой Verification; укажите способ проверки.`,
          item.node.position.start.offset,
        );
      }
    }
  }

  if (documentType === "srs" && ![...locals].some((id) => id.startsWith("R-"))) {
    diagnostics.add(
      structureRules.srsRequirements,
      "SRS требует хотя бы одно R; добавьте требование.",
    );
  }

  if (documentType === "plan") {
    if (!waves.length) {
      diagnostics.add(structureRules.planWaves, "Plan требует хотя бы одну волну W.");
    }

    for (const w of waves) {
      if (!w.count) {
        diagnostics.add(
          structureRules.waveSteps,
          "Волна должна содержать хотя бы один шаг P.",
          w.node.position.start.offset,
        );
      }

      if (
        w.execution.length !== 1 ||
        !["Execution: sequential", "Execution: parallel"].includes(w.execution[0])
      ) {
        diagnostics.add(
          structureRules.waveExecution,
          "В волне требуется одно объявление Execution: sequential или Execution: parallel.",
          w.node.position.start.offset,
        );
      }
    }
  }

  return {
    value: {
      title: h1[0] ? plain(h1[0]) : "",
      sections,
      locals,
      criteria,
      references: references.map((ref) => ({ ...ref, ...relationTargets.get(ref.offset) })),
      openSteps,
    },
    diagnostics: diagnostics.items,
  };
}
