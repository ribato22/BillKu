import { readFile } from "node:fs/promises";
import path from "node:path";
import MarkdownIt from "markdown-it";

type Section = { id: string; title: string };

export async function loadGuide() {
  const source = await readFile(path.resolve("../../docs/instalasi-mandiri.md"), "utf8");
  const markdown = new MarkdownIt({ html: false });
  const environment = {};
  const tokens = markdown.parse(source, environment);
  const sections: Section[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === "heading_open" && token.tag === "h2") {
      const title = tokens[i + 1].content;
      const base = title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
      let id = base;
      for (let n = 2; ids.has(id); n++) id = base + "-" + n;
      token.attrSet("id", id);
      ids.add(id);
      sections.push({ id, title });
    }
    for (const child of token.children ?? []) {
      if (child.type !== "link_open") continue;
      const href = child.attrGet("href");
      if (typeof href === "string" && !href.startsWith("#") && !/^[a-z][\w+.-]*:/i.test(href)) {
        child.attrSet("href", new URL(href, "https://github.com/ribato22/BillKu/blob/main/docs/").href);
      }
    }
  }
  const title = tokens[tokens.findIndex(token => token.type === "heading_open" && token.tag === "h1") + 1]?.content;
  if (!title || !sections.length) throw new Error("Panduan instalasi memerlukan judul dan bagian bertajuk.");
  return { title, sections, html: markdown.renderer.render(tokens, markdown.options, environment) };
}
