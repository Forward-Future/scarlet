import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { adapterReading } from "./localRuntime.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const windows = (text: string) => text.replaceAll("\n", "\r\n");
const before = "import torch\nread()\n", faster = ["import torch\n", "read_faster()\n"] as const;
const line = `# scarlet-reads-as: ${sha(before)} ${sha(windows(before))} ${sha(faster.join(""))}\n`;

it("keeps saved words under the adapter a faster one reads the same as, on either kind of line ending", () => {
  const now = faster.join(line);
  expect(adapterReading(Buffer.from(before))).toBe(sha(before));
  expect(adapterReading(Buffer.from(now))).toBe(sha(before));
  expect(adapterReading(Buffer.from(windows(now)))).toBe(sha(windows(before)));
});

it("gives an adapter its own hash once anything else in it changes", () => {
  const changed = faster.join(line) + "# later\n";
  expect(adapterReading(Buffer.from(changed))).toBe(sha(changed));
});

it("checks the line in Scarlet's own adapter still counts", () => {
  const text = readFileSync(join(import.meta.dirname, "../../../../integrations/transcription/crisperwhisper/crisper_cli.py"), "utf8").replaceAll("\r\n", "\n");
  const own = /^# scarlet-reads-as: (.*)\n/m.exec(text);
  // After a change that can alter a word or a time, delete the line: recordings are read again. After one that can't
  // (compare_loops.py), put the hash this expects at its end.
  if (own) expect(own[1]!.split(" ")[2]).toBe(sha(text.replace(own[0], "")));
});
