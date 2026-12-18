import { headerText } from "@scarlet/shared";

/** Read flat display fields, retaining the complete header for edits. */
interface Frontmatter {
  name?: string;
  description?: string;
  [key: string]: string | undefined;
}

export interface SplitSkill {
  frontmatter: Frontmatter;
  header?: string;
  body: string;
}

export function splitFrontmatter(content: string): SplitSkill {
  const opening = /^---\r?\n/.exec(content);
  if (!opening) return { frontmatter: {}, body: content };
  const rest = content.slice(opening[0].length);
  const closing = /^---(?:\r?\n|$)/m.exec(rest);
  if (!closing) return { frontmatter: {}, body: content };
  const headerEnd = opening[0].length + closing.index + closing[0].length;
  const fm: Frontmatter = {};
  const lines = rest.slice(0, closing.index).split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    const kv = /^(["']?)([A-Za-z0-9_-]+)\1:[ \t]*(.*)$/.exec(line);
    if (!kv) continue;
    fm[kv[2]!] = headerText(kv[3]!, lines.slice(i + 1));
  }
  return { frontmatter: fm, header: content.slice(0, headerEnd), body: content.slice(headerEnd) };
}

export function composeSkill(fields: { name: string; description: string }, body: string, original?: SplitSkill): string {
  const eol = original?.header?.startsWith("---\r\n") ? "\r\n" : "\n";
  let header = original?.header ?? "---\n---\n";
  for (const key of ["name", "description"] as const) {
    if (original?.header && original.frontmatter[key] === fields[key]) continue;
    const value = fields[key];
    const line = `${key}: ${/^[\w][\w .,-]*$/.test(value) ? value : JSON.stringify(value)}`;
    const existing = new RegExp(`^(["']?)${key}\\1:[^\\r\\n]*(?:\\r?\\n(?:[ \\t]*\\r?\\n)*[ \\t]+[^\\r\\n]*)*`, "m");
    if (existing.test(header)) header = header.replace(existing, () => line);
    else header = header.replace(/\r?\n---(?:\r?\n)?$/, match => eol + line + match);
  }
  if (!header.endsWith("\n") && body) header += eol;
  return header + (original?.header ? body : eol + body.replace(/^\n+/, ""));
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}
