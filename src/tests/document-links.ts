import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { plain } from "../documents/markdown-nodes.ts";

const parser = unified().use(remarkParse);

export async function assertLocalLinks(root: string, files: string[], repositoryPrefix?: string) {
  const headings = new Map<string, Set<string>>();
  const links: { file: string; url: string }[] = [];
  for (const file of files.filter((name) => name.endsWith(".md"))) {
    const tree = parser.parse(await fs.readFile(path.join(root, file), "utf8"));
    const ids = new Set<string>();
    headings.set(path.resolve(root, file), ids);
    function visit(node: Nodes) {
      if (node.type === "heading") {
        const base = plain(node)
          .toLowerCase()
          .replace(/[^\p{L}\p{N} _-]/gu, "")
          .replaceAll(" ", "-");
        let id = base;
        for (let i = 1; ids.has(id); i++) {
          id = `${base}-${i}`;
        }
        ids.add(id);
      }
      if ("url" in node && node.url) {
        links.push({ file, url: node.url });
      }
      for (const child of "children" in node ? node.children : []) {
        visit(child);
      }
    }
    visit(tree);
  }

  for (const { file, url } of links) {
    const inRepo = repositoryPrefix && url.startsWith(repositoryPrefix);
    if (!inRepo && /^[a-z][a-z\d+.-]*:/i.test(url)) {
      continue;
    }
    const [href, fragment] = (inRepo ? url.slice(repositoryPrefix.length) : url).split("#");
    const name = decodeURIComponent(href.split("?")[0]);
    const target = name
      ? path.resolve(root, inRepo ? "" : path.dirname(file), name)
      : path.resolve(root, file);
    const relative = path.relative(root, target);
    assert(
      !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith("../"),
      `${file}: ссылка выходит за пределы поставки: ${url}`,
    );
    assert((await fs.stat(target)).isFile(), `${file}: нет файла ${url}`);
    if (fragment && target.endsWith(".md")) {
      assert(
        headings.get(target)?.has(decodeURIComponent(fragment)),
        `${file}: нет раздела ${url}`,
      );
    }
  }
}
