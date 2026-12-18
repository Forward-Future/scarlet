import type { Skill, SkillTextEditRequest } from "@scarlet/shared";
import { badRequest, conflict } from "../errors.js";

/** Refuses a save written from an earlier version, which would undo what was saved since. */
export function requireVersion(skill: Skill, baseVersion: number | undefined) {
  if (baseVersion !== undefined && baseVersion !== skill.version) {
    throw conflict("skill_changed", `This skill changed from version ${baseVersion} to version ${skill.version}. Read it again before editing.`);
  }
}

export function editSkillText(skill: Skill, request: SkillTextEditRequest): string {
  requireVersion(skill, request.baseVersion);
  const { content } = skill;
  const next = request.action === "append"
    ? append(content, request.text, request.afterHeading)
    : patch(content, request.edits);
  if (!next.trim()) throw badRequest("empty_skill", "These edits would leave the skill empty.");
  if (next.length > 60000 && next.length > content.length) throw badRequest("skill_too_long", "Keep the skill within 60,000 characters.");
  return next;
}

function patch(content: string, edits: { oldText: string; newText: string }[]): string {
  // A quote has plain newlines where a skill from Windows has CRLF, so it is looked for with plain ones on both sides.
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const plain = content.replace(/\r\n/g, "\n");
  // Where each character of the plain text is in the skill itself, so only the passages change and the rest keeps its endings.
  const starts = Array.from({ length: content.length + 1 }, (_, i) => i).filter(i => content[i] !== "\n" || content[i - 1] !== "\r");
  // Resolve every range against the original so replacements can't become matches for later edits.
  const ranges = edits.map((edit, i) => {
    const oldText = edit.oldText.replace(/\r\n/g, "\n");
    const start = plain.indexOf(oldText);
    if (start < 0) throw conflict("skill_text_missing", `Edit ${i + 1} couldn't be found. Quote the original passage exactly.`);
    if (plain.indexOf(oldText, start + 1) >= 0) {
      throw conflict("skill_text_ambiguous", `Edit ${i + 1} matches more than once. Include more surrounding text.`);
    }
    return { start: starts[start]!, end: starts[start + oldText.length]!, newText: edit.newText.replace(/\r?\n/g, newline) };
  }).sort((a, b) => a.start - b.start);
  let next = "", offset = 0;
  for (const { start, end, newText } of ranges) {
    if (start < offset) throw badRequest("overlapping_skill_edits", "These edits overlap. Combine them into a single replacement.");
    next += content.slice(offset, start) + newText;
    offset = end;
  }
  return next + content.slice(offset);
}

/** A section includes its subheadings and ends at its next sibling or parent. */
function sectionEnd(content: string, heading: string): number {
  const header = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content)?.[0].length ?? 0;
  let offset = header, fence = "", level = 0, end: number | undefined;
  for (const line of content.slice(header).split("\n")) {
    const start = offset;
    offset += line.length + 1;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]!.trim()) fence = "";
      continue;
    }
    if (marker) {
      fence = marker[1]!;
      continue;
    }
    const match = /^ {0,3}(#{1,6})[ \t]+(.+)/.exec(line);
    if (!match) continue;
    const hashes = match[1]!;
    if (level && hashes.length <= level) end ??= start;
    const title = match[2]!.trim().replace(/[ \t]+#+$/, "");
    if (heading !== title && heading !== `${hashes} ${title}`) continue;
    if (level) throw conflict("skill_heading_ambiguous", "More than one section has that heading. Choose a unique heading.");
    level = hashes.length;
  }
  if (!level) throw conflict("skill_heading_missing", "That heading wasn't found. Read the skill and quote a Markdown heading exactly.");
  return end ?? content.length;
}

function append(content: string, text: string, heading?: string): string {
  const at = heading ? sectionEnd(content, heading) : content.length;
  const before = content.slice(0, at), after = content.slice(at);
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const gap = (s: string) => !s || s.endsWith(newline + newline) ? "" : s.endsWith(newline) ? newline : newline + newline;
  const addition = text.replace(/\r?\n/g, newline);
  const trailing = after ? gap(addition) : content.endsWith("\n") && !addition.endsWith("\n") ? newline : "";
  return before + gap(before) + addition + trailing + after;
}
