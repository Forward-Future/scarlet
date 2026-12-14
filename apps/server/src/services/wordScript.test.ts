import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { textEntry, writeZip } from "../zip.js";
import { mimeFor, readFileDocument } from "./graphics.js";

let root: string, file: string, workspace: ScarletApp;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "scarlet-word-"));
  file = join(root, "Script.DOCX");
  workspace = createApp({ dataDir: join(root, "library"), env: {}, log: () => {} });
});
afterEach(async () => {
  await workspace.ctx.close();
  await rm(root, { recursive: true, force: true });
});

const script = (body: string) => writeFile(file, writeZip([
  textEntry("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`),
  textEntry("word/comments.xml", "<w:t>private comment</w:t>"),
  textEntry("word/_rels/document.xml.rels", "external relationship"),
]));
const read = (signal?: AbortSignal) => readFileDocument(workspace.ctx, file, "Script.DOCX", undefined, signal);

it("reads Word paragraphs, adjacent text runs, escapes, line breaks and tabs without field codes or metadata", async () => {
  await script(`<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr>
    <w:r><w:t>Wel</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">come &amp; </w:t></w:r>
    <w:r><w:t>enjoy &#x1F3A5;</w:t><w:br/><w:t>It&apos;s &lt;live&gt;</w:t></w:r></w:p>
    <!-- <w:t>hidden</w:t> --><w:p><w:r><w:instrText>metadata</w:instrText><w:t>&quot;Scene&#32;2&quot;</w:t>
    <w:tab/><w:t>&amp;lt;</w:t><w:cr/><w:t>Fin</w:t></w:r></w:p>`);
  expect(mimeFor("Script.DOCX")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  expect(await read()).toMatchObject({ mime: mimeFor("Script.docx"), text: "Welcome & enjoy 🎥\nIt's <live>\n\"Scene 2\"\t&lt;\nFin" });
});

it("limits text to the same length as a plain text attachment and bounds the decompressed XML", async () => {
  await script(`<w:p><w:r><w:t>${"a".repeat(210_000)}</w:t></w:r></w:p>`);
  expect((await read()).text).toHaveLength(200_000);
  await script(`<w:p><w:r><w:t>${"x".repeat(8 * 1024 ** 2)}</w:t></w:r></w:p>`);
  await expect(read()).rejects.toMatchObject({ code: "docx_too_large", status: 413 });
});

it("rejects malformed or missing document parts and entity declarations without returning ZIP bytes", async () => {
  await writeFile(file, "bad input");
  await expect(read()).rejects.toMatchObject({ code: "docx_unreadable" });
  await writeFile(file, writeZip([textEntry("other.xml", "not the script")]));
  await expect(read()).rejects.toMatchObject({ code: "docx_unreadable" });
  await script("<w:p><w:r><w:t>Truncated</w:r></w:p>");
  await expect(read()).rejects.toMatchObject({ code: "docx_unreadable" });
  await script('<!DOCTYPE x [<!ENTITY a "replace">]><w:p><w:r><w:t>&a;</w:t></w:r></w:p>');
  await expect(read()).rejects.toMatchObject({ code: "docx_unreadable" });
  await expect(read(AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
});
