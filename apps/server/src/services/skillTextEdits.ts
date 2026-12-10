import type { Skill, SkillTextEditRequest } from "@scarlet/shared";
import { badRequest, conflict } from "../errors.js";

export function editSkillText(skill: Skill, request: SkillTextEditRequest): string {
  if (request.baseVersion !== undefined && request.baseVersion !== skill.version) {
    throw conflict("skill_changed", `This skill changed from version ${request.baseVersion} to version ${skill.version}. Read it again before editing.`);
  }
  const { content } = skill;
  const next = request.action === "append"
    ? append(content, request.text, request.afterHeading)
    : patch(content, request.edits);
  if (!next.trim()) throw badRequest("empty_skill", "These edits would leave the skill empty.");
  if (next.length > 60000 && next.length > content.length) throw badRequest("skill_too_long", "Keep the skill within 60,000 characters.");
  return next;
}

function patch(content: string, edits: { oldText: string; newText: string }[]): string {
  // Resolve every range against the original so replacements can't become matches for later edits.
  const ranges = edits.map(({ oldText, newText }, i) => {
    const start = content.indexOf(oldText);
    if (start < 0) throw conflict("skill_text_missing", `Edit ${i + 1} couldn't be found. Quote the original passage exactly.`);
    if (content.indexOf(oldText, start + 1) >= 0) {
      throw conflict("skill_text_ambiguous", `Edit ${i + 1} matches more than once. Include more surrounding text.`);
    }
    return { start, end: start + oldText.length, newText };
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
